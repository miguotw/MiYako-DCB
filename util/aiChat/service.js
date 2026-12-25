'use strict';

const { createAccess } = require('./access');
const { createLedger, scopes, cost } = require('./ledger');
const { createQueue } = require('./queue');
const { createProvider, createOpenAI } = require('./provider');
const { decide } = require('./tools');

function createService(context, { now = Date.now, prices = {}, request, random = Math.random } = {}) {
    const config = context.config.startup.aiChat;
    const store = context.store.aiChat;
    const ledger = createLedger(store, config.monthlyUsd, now);
    const queue = createQueue({ now });
    const provider = createProvider(config, request ?? createOpenAI(context.http, config.apiKey), now);
    const access = createAccess(store, {
        now, excluded: [config.ownerChannelId, context.config.log.channel],
        cancel: (guild, channel) => queue.cancel(channel ? 'channel-' + channel : 'guild-' + guild)
    });
    async function pause(scope, value) {
        await ledger.pause(scope, value);
        if (value) queue.cancel(scope);
    }
    function run(job) {
        const background = ['learn', 'cleanup'].includes(job.kind);
        const signal = AbortSignal.any([context.signal, job.signal]);
        return queue.enqueue({ scopes: scopes(job), signal, background }, async signal => {
            if ([config.ownerChannelId, context.config.log.channel].includes(String(job.channelId))) throw new Error('excluded');
            if (await job.authorize() !== true) throw new Error('denied');
            const ticket = await ledger.reserve(job);
            const attempts = [];
            let counted = false, amount = 0, unknown = false;
            async function attempt(model, send) {
                const price = Object.hasOwn(prices, model) && prices[model];
                const bound = price?.maximum;
                if (!Number.isSafeInteger(bound) || bound <= 0 || amount + bound > ticket.amount
                    || attempts.length >= 8) throw new Error('request-limit');
                cost({ input: 0, output: 0, cached: 0, reasoning: 0 }, price);
                if (job.recheck && await job.recheck() !== true) throw new Error('denied');
                signal.throwIfAborted();
                queue.permit();
                const record = { model, success: false, fallback: model === config.fallbackModel };
                attempts.push(record);
                unknown = true;
                try {
                    const value = await send();
                    const fee = cost(value.usage, price);
                    amount += fee;
                    Object.assign(record, { ...value.usage, amount: fee, success: !value.error });
                    if (job.kind === 'teach' && !value.error) counted = true;
                    unknown = false;
                    if (fee > bound) throw new Error('estimate');
                    if (value.error) throw Object.assign(new Error(value.error), { code: value.error });
                    return value;
                } catch (error) {
                    if (error.code === 'unavailable') unknown = false;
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
                const result = await provider.run({ ...payload, kind: job.kind, lowCost: ticket.rules.lowCost, signal }, attempt);
                signal.throwIfAborted();
                return result.calls ?? result.vector;
            }
            try {
                if (job.randomTrigger && random() >= 0.5 * ticket.rules.probability) return [];
                if (job.kind === 'embedding') return await ask({ input: job.input });
                const handlers = {};
                for (const [name, handler] of Object.entries(job.handlers)) {
                    if (job.kind !== 'chat' && name === 'sendMessage' && job.kind !== 'teach') continue;
                    if (job.kind === 'recall' && !['readContext', 'recallMessage', 'staySilent'].includes(name)) continue;
                    if (job.kind === 'reaction' && !['readContext', 'setReaction', 'staySilent'].includes(name)) continue;
                    handlers[name] = async (args, signal) => {
                        const mark = () => { counted = true; };
                        const result = await handler(args, signal, mark);
                        if (name === 'sendMessage' && result !== false) mark();
                        return result;
                    };
                }
                const result = await decide({ ...job, handlers, ask, signal });
                if (background) counted = true;
                return result;
            } finally {
                if (!unknown) await ledger.settle(ticket.key, { amount, counted, attempts });
            }
        });
    }
    return { run, pause, access, queueStatus: queue.status, stop: queue.stop, health: provider.health, verified: provider.verified };
}

module.exports = { createService };
