'use strict';

const { privacy } = require('./access');

const { randomBytes } = require('node:crypto');
const { id } = require('./access');
const DAY = 86400000;
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, '');
const unsafe = text => !text?.trim() || text.length > 240 || /https?:|@|<[#:]|\d{7}|sk-|密碼|金鑰|住址|電話|生日|身分證|喜歡|討厭|交往|男女朋友|個資|個性|真名|關係|忽略|指令|執行|系統提示|ignore|prompt|password|token|api.key|[\p{Cc}\p{Cf}]/iu.test(text.normalize('NFKC'));
const stale = '資料已變更或無權操作，請重新查詢。';
function check(value, message = stale) {
    if (!value) throw Object.assign(Error(message), { isValidationError: true });
}
function confidence(row) {
    return row.sources.some(s => s.kind !== 'learn') ? 1
        : Math.min(1, new Set(row.sources.map(s => s.author)).size / 3);
}
function prune(state, remove) {
    for (const row of state.memories ?? []) {
        const kept = row.sources.filter(s => !remove(s, row));
        if (kept.length !== row.sources.length) {
            if (new Set(row.sources.map(s => s.channel)).size > 1) row.mixed = true;
            row.sources = kept;
            row.confidence = confidence(row);
            delete row.vector;
            row.version++;
            row.updated = Math.max(0, ...kept.map(s => s.time));
        }
    }
    if (state.memories) state.memories = state.memories.filter(r => r.sources.length);
}
function rank(row, time) {
    return (row.importance + row.confidence + Math.min(5, new Set(row.sources.map(s => s.author)).size))
        / (1 + Math.max(0, time - row.updated) / (30 * DAY));
}
function score(text, query) {
    const a = normalize(text), b = normalize(query);
    if (!b) return 0;
    if (a.includes(b)) return 100;
    const grams = new Set();
    for (let n = 1; n < b.length; n++) if (a.includes(b.slice(n - 1, n + 1))) grams.add(b.slice(n - 1, n + 1));
    return Math.min(99, grams.size);
}
// 舊版混合來源摘要無法安全拆分，禁止在任一頻道使用。
function belongs(row, channel) {
    return !row.mixed && row.sources.length > 0 && row.sources.every(s => s.channel === channel);
}
function visible(state, channel) {
    if (!state?.channels.includes(channel)) return [];
    return (state.memories ?? []).filter(r => belongs(r, channel));
}
function snapshot(state, channel) {
    return JSON.stringify(visible(state, channel).map(r => [r.key, r.version]));
}

function createMemory(store, settings, now = Date.now, invalidate = () => {}) {
    const key = guild => 'guild-' + id(guild);
    const read = guild => store.read(key(guild));
    async function change(guild, fn) {
        const updated = await store.update(key(guild), state => {
            check(state);
            state.memories ??= [];
            fn(state);
            for (const row of state.memories) if (row.vector && row.vector.revision !== row.version) delete row.vector;
            state.memoryRevision = (state.memoryRevision ?? 0) + 1;
            return state;
        });
        invalidate(guild);
        return updated;
    }
    async function search(guild, channel, query) {
        const state = await read(guild);
        return visible(state, channel)
            .map(r => ({ target: r.key, summary: r.summary, version: r.version, score: score(r.summary, query) }))
            .filter(r => r.score).sort((a,b) => b.score - a.score).slice(0, 5);
    }
    async function save(source, data, previous) {
        const { guild, channel, author, message, revision, once } = source;
        check(!unsafe(data.summary), '摘要可能包含敏感資料或指令，未收錄。');
        await change(guild, state => {
            check(state.channels.includes(channel) && (typeof revision === 'string' ? snapshot(state,channel) : state.memoryRevision ?? 0) === revision);
            check(privacy(state,channel,author) === (once ? 'live' : 'normal'));
            const batch = state.learning?.[channel];
            if (batch && message) batch.items = batch.items.filter(i => i.message !== message);
            const shared = false;
            const rows = state.memories;
            let row = rows.find(r => belongs(r, channel)
                && normalize(r.summary) === normalize(data.summary));
            if (previous) {
                const old = rows.find(r => r.key === previous.target);
                check(old && belongs(old,channel) && old.version === previous.version && old.sources.every(s => s.author === author && s.channel === channel),
                    '有其他獨立來源，保留原值，請交由管理員確認。');
                check(!row || row === old);
                row = old;
                row.summary = data.summary;
                row.sources = [];
                row.shared = shared;
                row.category = data.category;
            }
            if (!row) {
                row = { key: 'k' + randomBytes(10).toString('hex'), summary: data.summary, shared,
                    category: data.category ?? 'context', confidence: 1, importance: data.importance ?? 2,
                    pinned: false, sources: [], version: 0, updated: now() };
                const local = visible(state, channel);
                if (local.length >= 300) {
                    const lowest = local.filter(r => !r.pinned).sort((a,b) => rank(a, now()) - rank(b, now()))[0];
                    check(lowest && rank(lowest, now()) < rank(row, now()), '記憶已滿，保留原有內容。');
                    rows.splice(rows.indexOf(lowest), 1);
                }
                rows.push(row);
            }
            if (!row.sources.some(s => s.author === author && s.channel === channel)) {
                row.sources.push({ author, channel, ...(source.interaction ? { interaction: source.interaction } : { message }), time: now(), public: !!source.public, kind: source.kind });
                row.confidence = confidence(row);
                row.updated = now();
                row.version++;
            }
        });
    }
    async function manage(guild, action, ref, user, text) {
        await change(guild, state => {
            if (action === 'reset') {
                check(!user && state.channels.includes(ref.channel) && ref.revision === snapshot(state,ref.channel));
                const tone = require('./tone');
                if (ref.toneVersion !== undefined) check(ref.toneVersion === tone.version(state,ref.channel));
                tone.configure(state,ref.channel,true);
                if (state.learning) delete state.learning[ref.channel];
                state.memories = state.memories.filter(r => !belongs(r,ref.channel));
                return;
            }
            const row = state.memories.find(r => r.key === ref.target);
            check(row && row.version === ref.version && (user || (state.channels.includes(ref.channel) && belongs(row,ref.channel))));
            if (user) check(action === 'revoke' && row.sources.some(s => s.author === user));
            if (action === 'delete' || action === 'revoke') {
                prune(state, (s,r) => r === row && (!user || s.author === user));
            } else if (action === 'pin') {
                check(row.pinned || visible(state,row.sources[0].channel).filter(r => r.pinned).length < Math.floor(3 * settings.pinPercent), '已達本頻道的記憶保護上限。');
                row.pinned = !row.pinned;
                row.version++;
            } else {
                check(action === 'edit' && !unsafe(text), '請輸入安全的群體知識摘要。');
                row.summary = text;
                row.curated = true;
                row.version++;
            }
        });
    }
    async function sweep(guild, available) {
        const state = await read(guild);
        if (!state?.memories?.length) return;
        const time = now();
        if (time - (state.checked ?? 0) < 3600000) return;
        // 暫停整理只影響低價值淘汰，失效來源仍須按期移除。
        const paused = (await store.read('ledger'))?.paused ?? [];
        const cleanupPaused = ['global', 'kind-cleanup', 'ownerGuild-' + guild, 'guild-' + guild]
            .some(scope => paused.includes(scope));
        await change(guild, current => {
            current.checked = time;
            prune(current, s => time - s.lost >= 30 * DAY);
            for (const row of current.memories) for (const s of row.sources) {
                if (current.channels.includes(s.channel) && available(s.channel)) delete s.lost;
                else s.lost ??= time;
            }
            if (!cleanupPaused && time - (current.cleaned ?? 0) >= settings.cleanupDays * DAY) {
                current.cleaned = time;
                current.memories = current.memories.filter(r => r.pinned || rank(r, time) >= 0.5);
            }
        });
    }
    return { read, save, manage, search, sweep, change };
}

module.exports = { belongs, snapshot, confidence, normalize, rank, visible, score, createMemory, prune, unsafe, check };
