'use strict';

const { pauseScopes } = require('./providers');

const { randomUUID } = require('node:crypto');
const { id } = require('./access');

const limits = { chat: [50, 1000], learn: [3, 75], teach: [5, Infinity] };
const reservePool = 100000;

function period(now) {
    const date = new Date(now + 4 * 3600000);
    const day = date.toISOString().slice(0, 10);
    const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
    return { day, month: day.slice(0, 7), days: last.getUTCDate() - date.getUTCDate() + 1 };
}

function policy(spent, budget) {
    const percent = spent * 100 / budget;
    return {
        notify: percent >= 70, probability: percent >= 90 ? 0.5 : percent >= 80 ? 0.75 : 1,
        lowCost: percent >= 90, directOnly: percent >= 95, exhausted: percent >= 100
    };
}

// 單位為微美元。推理已包含於輸出，快取已包含於輸入。
function cost(usage, price) {
    const { input, cached, output, reasoning } = usage;
    if (![input, cached, output, reasoning].every(v => Number.isSafeInteger(v) && v >= 0)
        || cached > input || reasoning > output || !price
        || ![price.input, price.cached, price.output].every(v => Number.isFinite(v) && v >= 0)
        || (!price.input && !price.local)) throw new Error('pricing');
    const write = usage.cacheWrite ?? 0;
    if (!Number.isSafeInteger(write) || write < 0 || cached + write > input
        || (write && !(price.cacheWrite > 0))) throw new Error('pricing');
    return Math.ceil((input - cached - write) * price.input + write * (price.cacheWrite ?? 0)
        + cached * price.cached + output * price.output);
}

function scopes({ guild, channelId, kind }) {
    return ['global', 'ownerGuild-' + id(guild), 'guild-' + id(guild), 'channel-' + id(channelId), 'kind-' + kind];
}

function createLedger(store, monthlyUsd, now = Date.now) {
    const budget = Math.round(monthlyUsd * 1e6);
    const change = mutate => store.update('ledger', value => {
        const state = value ?? { paused: [], entries: {} };
        mutate(state);
        return state;
    });
    async function pause(scope, enabled) {
        if (!pauseScopes.includes(scope) && !/^(global|(?:guild|ownerGuild|channel)-[0-9]{1,20}|kind-(?:chat|learn|teach|reaction|recall|cleanup|embedding))$/.test(scope)) {
            throw new Error('invalid-scope');
        }
        await change(state => {
            const set = new Set(state.paused);
            if (enabled) set.add(scope);
            else set.delete(scope);
            state.paused = [...set];
        });
    }
    async function reserve(job) {
        const { guild, channelId, kind, maximum, direct, user } = job;
        if (!Number.isSafeInteger(maximum) || maximum < 0
            || (maximum === 0 && !(kind === 'embedding' && job.local && job.providers?.[0] === 'compatible'))
            || !['chat', 'learn', 'teach', 'reaction', 'recall', 'cleanup', 'embedding'].includes(kind)) {
            throw new Error('reservation');
        }
        const key = randomUUID();
        const time = now();
        const { day, month, days } = period(time);
        const account = id(guild) + (kind === 'teach' ? '-' + id(user) : '');
        const state = await change(state => {
            const providers = job.providers ?? ['openai'];
            if (kind === 'learn' && job.commit && Object.values(state.entries).some(item =>
                item.kind === kind && item.account === account && item.pending)) throw Error('reservation');
            const available = providers.filter(p => !state.paused.includes('provider-' + p));
            if (!available.length || scopes(job).some(s => state.paused.includes(s))) throw new Error('paused');
            let trialSpent = state.archivedTrial ?? 0;
            let regular = 0, special = 0, today = 0, daily = 0, monthly = 0;
            for (const item of Object.values(state.entries)) {
                if (job.trial && item.trial) trialSpent += item.amount;
                if (item.month !== month) continue;
                if (item.special) special += item.amount;
                else {
                    regular += item.amount;
                    if (item.day === day) today += item.amount;
                }
                if (item.account === account && item.kind === kind && item.count) {
                    monthly++;
                    if (item.day === day) daily++;
                }
            }
            if (job.trial && trialSpent + maximum > (job.trialBudget ?? 100000)) throw new Error('budget');
            const rules = policy(regular + special, budget);
            if (rules.directOnly && kind !== 'recall' && !(kind === 'chat' && direct === true)) throw new Error('restricted');
            const remaining = budget - reservePool - regular;
            const dailyLimit = Math.floor((remaining + today) * 1.5 / days);
            const dedicated = kind === 'recall' && (maximum > remaining || today + maximum > dailyLimit);
            if (rules.exhausted || (dedicated ? special + maximum > reservePool : maximum > remaining || today + maximum > dailyLimit)) {
                throw new Error('budget');
            }
            if (limits[kind] && (daily >= limits[kind][0] || monthly >= limits[kind][1])) {
                throw Object.assign(new Error('quota'), { chatQuota: kind === 'chat' });
            }
            state.entries[key] = {
                time, day, month, account, provider: available[0], channel: id(channelId), kind, special: dedicated, amount: maximum,
                ...(job.trial ? { trial: true } : {}), count: Boolean(limits[kind]), pending: true, rules
            };
        });
        return { key, ...state.entries[key] };
    }
    async function settle(key, { amount, counted, attempts = [] }) {
        await change(state => {
            const item = state.entries[key];
            if (!item?.pending) return;
            if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('amount');
            item.amount = amount;
            item.count = item.count && counted === true;
            item.pending = false;
            if (attempts.length) item.provider = attempts.at(-1).provider ?? item.provider;
            item.attempts = attempts.map(({ provider, model, input, output, cached, reasoning, cacheWrite, estimated, amount, success, fallback }) =>
                ({ provider: provider ?? item.provider, model, input, output, cached, reasoning,
                    ...(cacheWrite && { cacheWrite }), ...(estimated && { estimated }), amount, success, fallback }));
        });
    }
    async function compact({ detailDays = 90, reportMonths = 12 }) {
        const time = now();
        const { month, day } = period(time);
        const snapshot = await store.read('ledger');
        if (!snapshot || snapshot.compacted === day) return;
        const index = value => Number(value.slice(0, 4)) * 12 + Number(value.slice(5, 7));
        await change(state => {
            state.compacted = day;
            state.reports ??= {};
            for (const [key, item] of Object.entries(state.entries)) {
                // 未結及本期預算仍以原帳為準，不因清理或重啟放大驗收額度。
                if (item.pending || item.month >= month || time - item.time < detailDays * 86400000) continue;
                state.reports[item.month] = (state.reports[item.month] ?? 0) + item.amount;
                if (item.trial) state.archivedTrial = (state.archivedTrial ?? 0) + item.amount;
                delete state.entries[key];
            }
            for (const key of Object.keys(state.reports)) {
                if (index(month) - index(key) >= reportMonths) delete state.reports[key];
            }
        });
    }
    return { pause, reserve, settle, compact };
}

module.exports = { createLedger, cost, period, policy, scopes };
