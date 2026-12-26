'use strict';

const { createMemory } = require('./memory');
const { createAccess } = require('./access');
const { createLedger, scopes, cost } = require('./ledger');
const { createQueue } = require('./queue');
const { candidates, priceFor, rateAt } = require('./models');
const { createProvider, createSdkRequest } = require('./provider');
const { decide } = require('./tools');

function createService(context, { now = Date.now, prices = {}, request, random = Math.random, invalidate = () => {} } = {}) {
    const config = context.config.startup.aiChat;
    const store = context.store.aiChat;
    const ledger = createLedger(store, config.monthlyUsd, now);
    const queue = createQueue({ now });
    const provider = createProvider(config, request ?? createSdkRequest(context.http, config), now);
    function cancel(scope) {
        queue.cancel(scope);
        invalidate(scope);
    }
    const access = createAccess(store, {
        now, excluded: [config.ownerChannelId, context.config.log.channel],
        cancel: (guild, channel) => cancel(channel ? 'channel-' + channel : 'guild-' + guild)
    });
    async function pause(scope, value) {
        await ledger.pause(scope, value);
        if (value) cancel(scope);
    }
    function run(job) {
        const background = ['learn', 'cleanup'].includes(job.kind);
        const signal = AbortSignal.any([context.signal, job.signal]);
        const activeScopes = scopes(job);
        const providers = candidates(config, job).map(ref => ref.provider);
        if (!providers.length) return Promise.reject(new Error('offline'));
        const paused = async name => (await store.read('ledger'))?.paused.includes('provider-' + name);
        return queue.enqueue({ scopes: activeScopes, signal, background }, async signal => {
            if ([config.ownerChannelId, context.config.log.channel].includes(String(job.channelId))) throw new Error('excluded');
            if (await job.authorize() !== true) throw new Error('denied');
            const ticket = await ledger.reserve({ ...job, providers, trialBudget: Math.round((config.trialBudgetUsd ?? 0.1) * 1e6) });
            const attempts = [];
            let counted = false, amount = 0, unknown = false;
            async function attempt(model, send, ref) {
                const price = priceFor(prices, ref);
                const bound = job.bound ?? price?.maximum;
                if (!Number.isSafeInteger(bound) || bound <= 0 || amount + bound > ticket.amount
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
                    const value = await send();
                    const fee = cost(value.usage, rateAt(price, billingTime));
                    amount += fee;
                    Object.assign(record, { ...value.usage, amount: fee, success: !value.error });
                    unknown = false;
                    if (fee > bound) throw new Error('estimate');
                    if (value.error) throw Object.assign(new Error(value.error), { code: value.error });
                    return value;
                } catch (error) {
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
                if (job.randomTrigger && random() >= (config.autoTriggerPercent ?? 50) / 100 * ticket.rules.probability) return [];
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
                if (background || job.kind === 'teach') counted = true;
                return result;
            } finally {
                if (!unknown) await ledger.settle(ticket.key, { amount, counted, attempts });
            }
        });
    }
    return { run, pause, access, invalidate, compact: () => ledger.compact(config), memory: createMemory(store, config, now), queueStatus: queue.status, stop: queue.stop, health: provider.health, verified: provider.verified };
}

module.exports = { createService };
