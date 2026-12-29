'use strict';

const { defaults } = require('./learningOptions');

function id(value) {
    if (!/^\d{1,20}$/.test(String(value))) throw new Error('invalid-id');
    return String(value);
}

function capacity({ size, pinned, pinPercent = 30, limit = 300 }) {
    return { add: size < limit, pin: pinned < Math.floor(limit * pinPercent / 100) };
}

function createAccess(store, { now = Date.now, cancel, channelChanged, excluded = [] }) {
    const grants = new Map();
    const key = guild => 'guild-' + id(guild);
    function change(guild, mutate) {
        return store.update(key(guild), current => {
            const state = current ?? { channels: [], modes: {} };
            mutate(state);
            if (state.memories) state.memoryRevision = (state.memoryRevision ?? 0) + 1;
            return state;
        });
    }

    async function channel(guild, channelId, enabled) {
        const target = id(channelId);
        let changed = false;
        const updated = await change(guild, state => {
            const channels = new Set(state.channels);
            if (enabled && excluded.includes(target)) throw new Error('excluded');
            changed = enabled !== channels.has(target);
            if (enabled && changed) {
                state.enabledAt ??= {};
                state.enabledAt[target] = now();
                state.learningOptions ??= {};
                state.learningOptions[target] = { ...defaults };
                state.chatTriggers ??= {};
                state.chatTriggers[target] = 'auto';
            }
            if (!enabled) {
                if (state.enabledAt) delete state.enabledAt[target];
                if (state.tones) delete state.tones[target];
                state.channelVersions ??= {};
                state.channelVersions[target] = (state.channelVersions[target] ?? 0) + 1;
            }
            if (!enabled && state.chatTriggers) delete state.chatTriggers[target];
            if (!enabled && state.learningOptions) delete state.learningOptions[target];
            if (enabled) channels.add(target);
            else channels.delete(target);
            if (channels.size > 3) throw new Error('channel-limit');
            if (state.learning && !enabled) delete state.learning[target];
            if (!enabled) for (const row of state.memories ?? []) {
                for (const source of row.sources) if (source.channel === target) source.lost ??= now();
            }
            state.channels = [...channels];
        });
        if (changed) channelChanged?.(id(guild),target,enabled,updated.channels.length);
        if (!enabled) {
            for (const [token, grant] of grants) {
                if (grant.binding[0] === id(guild) && grant.binding[4] === target) grants.delete(token);
            }
            cancel(id(guild), target);
        }
    }

    async function mode(guild, user, value) {
        if (!['normal', 'live', 'out'].includes(value)) throw new Error('mode');
        return updatePrivacy(guild, user, { value });
    }

    async function updatePrivacy(guild, user, { value, eraseSources = false }) {
        await change(guild, state => {
            if (!eraseSources) state.modes[id(user)] = value;
            if (eraseSources || value !== 'normal') {
                require('./tone').prune(state, (_,s) => s.author === id(user));
                for (const batch of Object.values(state.learning ?? {})) {
                    batch.items = batch.items.filter(item => item.author !== id(user));
                }
            }
            if (eraseSources) require('./memory').prune(state, s => s.author === id(user));
        });
        for (const [token, grant] of grants) {
            if (grant.binding[0] === id(guild) && grant.binding[1] === id(user)) grants.delete(token);
        }
        cancel(id(guild));
    }

    function confirm({ guild, author, actor, source, version, channelId }) {
        if (id(actor) !== id(author) || !version) throw new Error('consent');
        const token = Symbol();
        for (const [k, grant] of grants) if (grant.until <= now()) grants.delete(k);
        grants.set(token, { binding: [id(guild), id(author), id(source), String(version), id(channelId)], until: now() + 60000 });
        return token;
    }

    async function allows({ guild, channelId, author, actor, source, version, token, purpose, authorized }) {
        const grant = grants.get(token);
        grants.delete(token);
        if (authorized !== true || excluded.includes(id(channelId))) return false;
        const state = await store.read(key(guild));
        if (!state?.channels.includes(id(channelId))) return false;
        const privacy = state.modes[id(author)] ?? 'normal';
        if (privacy === 'normal') return ['chat', 'learn', 'teach'].includes(purpose);
        if (privacy !== 'live') return false;
        if (purpose === 'chat') return true;
        return Boolean(purpose === 'teach' && grant && grant.until > now() && id(actor) === id(author)
            && [id(guild), id(author), id(source), String(version), id(channelId)].every((v, i) => v === grant.binding[i]));
    }
    async function background(guild, channelId, resolveChannel, authorized) {
        const target = id(channelId);
        if (authorized !== true || excluded.includes(target)) return null;
        const state = await store.read(key(guild));
        if (!state?.channels.includes(target)) return null;
        const channel = await resolveChannel(target);
        if (!channel || channel.id !== target || channel.guildId !== id(guild) || !channel.readable) return null;
        return { name: channel.name, topic: channel.topic ?? '' };
    }

    async function erase(guild, user) {
        await updatePrivacy(guild, user, { eraseSources: true });
        // 帳務保留原週期與金額，移除教導紀錄中的本人關聯。
        await store.update('ledger', value => {
            const state = value ?? { entries: {}, paused: [] };
            for (const entry of Object.values(state.entries)) {
                if (entry.account === id(guild) + '-' + id(user)) entry.account = id(guild) + '-removed';
            }
            return state;
        });
    }
    return { channel, mode, background, erase, confirm, allows, revoke: token => grants.delete(token) };
}

module.exports = { createAccess, id, capacity };
