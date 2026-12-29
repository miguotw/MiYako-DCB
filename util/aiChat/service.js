'use strict';

const diag = require('./diagnostics');

const { createSemantic } = require('./semantic');
const { createMemory } = require('./memory');
const { createAccess } = require('./access');
const { createLedger, scopes, cost } = require('./ledger');
const { createQueue } = require('./queue');
const { candidates, priceFor, rateAt } = require('./models');
const { createProvider, createSdkRequest } = require('./provider');
const { decide } = require('./tools');

function createService(context, { now = Date.now, prices = {}, triggers = new Map(), channelChanged, request, random = Math.random, invalidate = () => {} } = {}) {
    const config = context.config.startup.aiChat;
    const store = context.store.aiChat;
    const ledger = createLedger(store, config.monthlyUsd, now);
    const queue = createQueue({ now });
    // 搜尋由聊天工作內呼叫。獨立單工佇列避免兩個聊天工作互等，仍共用 RPM 及帳本。
    const embeddings = createQueue({ now, parallel: 1 });
    const semantic = createSemantic({ settings: config, store, now, embed({ guild, channelId, input, signal, valid }) {
        const [ref] = candidates(config, { kind: 'embedding' });
        const { maximum, local } = priceFor(prices, ref) ?? {};
        return run({ kind: 'embedding', guild, channelId, input, maximum, local,
            signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), authorize: valid, recheck: valid });
    } });
    const provider = createProvider(config, request ?? createSdkRequest(context.http, config), now);
    function cancel(scope) {
        queue.cancel(scope);
        embeddings.cancel(scope);
        semantic.clear(scope);
        invalidate(scope);
    }
    const access = createAccess(store, {
        now, channelChanged(guild, channel, enabled, count) {
            if (enabled) triggers.set(channel,'auto');
            else triggers.delete(channel);
            channelChanged?.(guild,channel,enabled,count);
        }, excluded: [config.ownerChannelId, context.config.log.channel],
        cancel: (guild, channel) => {
            cancel(channel ? 'channel-' + channel : 'guild-' + guild);
        }
    });
    function setTrigger(channel, mode) {
        triggers.set(channel, mode);
        cancel('channel-' + channel);
    }
    async function pause(scope, value) {
        await ledger.pause(scope, value);
        if (value) cancel(scope);
    }
    function run(job) {
        return diag.trace(context.logger, '工作 ' + job.kind, () => dispatch(job));
    }
    function dispatch(job) {
        const background = ['learn', 'cleanup'].includes(job.kind);
        const signal = AbortSignal.any([context.signal, job.signal]);
        const activeScopes = scopes(job);
        const providers = candidates(config, job).map(ref => ref.provider);
        if (!providers.length) return Promise.reject(new Error('offline'));
        const paused = async name => (await store.read('ledger'))?.paused.includes('provider-' + name);
        const lane = job.kind === 'embedding' ? embeddings : queue;
        return lane.enqueue({ scopes: activeScopes, signal, background }, async signal => {
            if ([config.ownerChannelId, context.config.log.channel].includes(String(job.channelId))) throw new Error('excluded');
            if (await job.authorize() !== true) throw new Error('denied');
            let ticket;
            try { ticket = await ledger.reserve({ ...job, providers }); }
            catch (error) {
                // 只在尚未發出模型請求的預扣階段允許縮減輸入。
                if (error.message !== 'budget' || !job.withoutTone) throw error;
                job = job.withoutTone();
                ticket = await ledger.reserve({ ...job, providers });
            }
            diag.debug('預留 微美元=' + ticket.amount);
            const attempts = [];
            let counted = false, amount = 0, unknown = false;
            async function attempt(model, send, ref) {
                const price = priceFor(prices, ref);
                const bound = job.bound ?? price?.maximum;
                if (!Number.isSafeInteger(bound) || bound < 0
                    || (bound === 0 && !(job.kind === 'embedding' && price?.local)) || amount + bound > ticket.amount
                    || attempts.length >= 8) throw new Error('request-limit');
                cost({ input: 0, output: 0, cached: 0, reasoning: 0 }, price);
                if (job.recheck && await job.recheck(ref.provider) !== true) throw new Error('denied');
                if (ref.provider !== providers[0] && !job.recheck) throw new Error('denied');
                const scope = 'provider-' + ref.provider;
                // 佇列持有相同的 scopes 陣列，切換前只取消實際參與這次工作的平台。
                if (!activeScopes.includes(scope)) activeScopes.push(scope);
                if (await paused(ref.provider)) throw new Error('paused');
                signal.throwIfAborted();
                queue.permit();
                const record = { provider: ref.provider, model, success: false, fallback: ref.fallback };
                attempts.push(record);
                unknown = true;
                try {
                    const billingTime = now();
                    if (ref.fallback && !attempts.at(-2)?.fallback && candidates(config, job).length > 1) diag.info('切換備援模型 ' + ref.provider + '/' + model);
                    diag.debug('請求 ' + ref.provider + '/' + model + ' 備援=' + ref.fallback + ' 次序=' + attempts.length);
                    const value = await send();
                    const fee = cost(value.usage, rateAt(price, billingTime));
                    amount += fee;
                    diag.debug('回應 輸入=' + value.usage.input + ' 輸出=' + value.usage.output + ' 微美元=' + fee);
                    Object.assign(record, { ...value.usage, amount: fee, success: !value.error });
                    unknown = false;
                    if (fee > bound) throw new Error('estimate');
                    if (value.error) throw Object.assign(new Error(value.error), { code: value.error });
                    return value;
                } catch (error) {
                    diag.warn('請求失敗 ' + ref.provider, error);
                    if (error.code === 'unavailable' || error.code === 'budget') unknown = false;
                    throw error;
                }
            }
            let corrected = false;
            const ask = async payload => {
                if (!corrected && payload.messages) {
                    try {
                        return await requestModel(payload);
                    } catch (error) {
                        if (error.code !== 'format') throw error;
                        corrected = true;
                        diag.debug('格式修正重試');
                        payload.messages.push({ role: 'system', content: '僅回傳合法工具呼叫。' });
                    }
                }
                return requestModel(payload);
            };
            async function requestModel(payload) {
                const result = await provider.run({ ...payload, vision: ref => priceFor(prices, ref)?.vision, bytes: job.bytes, paused, kind: job.kind, lowCost: ticket.rules.lowCost, signal }, attempt);
                signal.throwIfAborted();
                return result.calls ?? result.vector;
            }
            try {
                if (job.randomTrigger && random() >= (config.autoTriggerPercent ?? 50) / 100 * ticket.rules.probability) { diag.debug('略過 機率抽樣'); return []; }
                if (job.kind === 'embedding') return await ask({ input: job.input });
                const handlers = {};
                let recalled = false;
                for (const [name, handler] of Object.entries(job.handlers)) {
                    if (job.kind !== 'chat' && name === 'sendMessage' && job.kind !== 'teach' && !(job.kind === 'recall' && !ticket.special)) continue;
                    if (job.kind === 'recall' && !['readContext', 'recallMessage', 'staySilent', 'sendMessage'].includes(name)) continue;
                    if (job.kind === 'reaction' && !['readContext', 'setReaction', 'staySilent'].includes(name)) continue;
                    handlers[name] = async (args, signal) => {
                        const mark = (sent, recipient) => {
                            counted = !recalled;
                            if (sent) job.delivered?.(sent, recipient);
                        };
                        const result = await handler(args, signal, mark);
                        if (name === 'recallMessage' && result !== false) recalled = true;
                        if (name === 'sendMessage' && result !== false) mark();
                        return result;
                    };
                }
                const result = await decide({ ...job, handlers, ask, signal });
                if (job.kind === 'learn' && job.commit) {
                    signal.throwIfAborted();
                    await job.commit(signal);
                }
                if (background || job.kind === 'teach') counted = true;
                return result;
            } finally {
                if (!unknown || ticket.amount === 0) {
                    await ledger.settle(ticket.key, { amount, counted, attempts });
                    diag.debug('結算 微美元=' + amount);
                } else diag.warn('用量不明 保留預扣');
            }
        });
    }
    function queueStatus() {
        const a = queue.status(), b = embeddings.status();
        return { active: a.active + b.active, pending: a.pending + b.pending };
    }
    async function stop() {
        await Promise.all([queue.stop(), embeddings.stop()]);
        semantic.clear();
    }
    return { run, pause, access, setTrigger, invalidate, semantic, compact: () => ledger.compact(config), memory: createMemory(store, config, now, semantic.invalidate), queueStatus, stop, health: provider.health, verified: provider.verified };
}

module.exports = { createService };
