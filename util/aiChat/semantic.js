'use strict';

const { privacy } = require('./access');

const diag = require('./diagnostics');

const { modelRef } = require('./models');
const { unsafe, score, visible, belongs, snapshot } = require('./memory');

function unit(values, dimensions) {
    if (!Array.isArray(values) || values.length !== dimensions || !values.every(Number.isFinite)) return null;
    const norm = Math.hypot(...values);
    if (!norm || !Number.isFinite(norm)) return null;
    return Float32Array.from(values, n => n / norm);
}

function pack(vector) {
    const bytes = Buffer.alloc(vector.length * 4);
    vector.forEach((n, i) => bytes.writeFloatLE(n, i * 4));
    return bytes.toString('base64');
}

function unpack(data, dimensions) {
    if (typeof data !== 'string' || data.length !== 4 * Math.ceil(dimensions * 4 / 3)) return null;
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length !== dimensions * 4) return null;
    return unit(Array.from({ length: dimensions }, (_, i) => bytes.readFloatLE(i * 4)), dimensions);
}

function createSemantic({ settings, store, embed, now = Date.now }) {
    const { model, provider } = modelRef(settings.embeddingModel);
    const dimensions = settings.embeddingDimensions;
    const version = settings.embeddingVersion ?? 1;
    const enabled = Boolean(settings.memoryEnabled && model && dimensions);
    const cache = new Map();
    const pending = new Map();
    const key = guild => 'guild-' + guild;
    const compatible = row => row.vector?.model === model && row.vector.provider === provider
        && row.vector.dimensions === dimensions && row.vector.version === version && row.vector.revision === row.version;

    function expire() {
        for (const [guild, entry] of cache) if (now() - entry.time >= 1800000) cache.delete(guild);
    }
    function indexed(guild, revision, rows) {
        let entry = cache.get(guild);
        if (!entry || entry.revision !== revision || now() - entry.time >= 1800000) {
            entry = { revision, vectors: new Map() };
            cache.set(guild, entry);
        }
        entry.time = now();
        const found = new Map();
        for (const row of rows) {
            if (!compatible(row)) continue;
            let vector = entry.vectors.get(row.key);
            if (!vector) {
                vector = unpack(row.vector.data, dimensions);
                if (vector) entry.vectors.set(row.key, vector);
            }
            if (vector) found.set(row.key, vector);
        }
        return found;
    }
    async function search({ guild, channel, query, valid, signal }) {
        const read = () => store.read(key(guild));
        signal.throwIfAborted();
        const state = await read();
        const revision = snapshot(state,channel);
        const rows = visible(state, channel);
        if (!rows.length || !await valid()) return [];
        const vectors = enabled ? indexed(guild + '-' + channel, revision, rows) : new Map();
        let input;
        if (vectors.size && !unsafe(query)) {
            try {
                input = unit(await embed({ guild, channelId: channel, input: (settings.embeddingQueryPrefix ?? '') + query, signal, valid }), dimensions);
                if (!input) diag.warn('向量無效 降級關鍵字');
            } catch (error) {
                diag.warn('搜尋降級關鍵字', error);
                signal.throwIfAborted();
                // 超額、逾時或模型不可用仍可走關鍵字。
            }
        }
        signal.throwIfAborted();
        if (!await valid()) return [];
        const latest = await read();
        if (snapshot(latest,channel) !== revision) return [];
        const results = visible(latest, channel).map(row => {
            const lexical = score(row.summary, query);
            const vector = vectors.get(row.key);
            const similarity = input && vector ? input.reduce((n, x, i) => n + x * vector[i], 0) : 0;
            const weight = lexical >= 100 ? 100 : Math.min(lexical, 10);
            return { target: row.key, version: row.version, summary: row.summary,
                score: weight + (similarity >= (settings.embeddingThreshold ?? 0.7) ? 12 * similarity : 0) };
        }).filter(r => r.score > 0).sort((a,b) => b.score - a.score).slice(0, 5);
        diag.debug('搜尋 ' + (input ? '混合' : '關鍵字') + ' 命中=' + results.length);
        return results;
    }

    async function build(guild, signal, allowed) {
        const state = await store.read(key(guild));
        if (!state?.memories?.length) return false;
        for (const row of state.memories) {
            if (compatible(row) && typeof row.vector.data === 'string'
                && row.vector.data.length === 4 * Math.ceil(dimensions * 4 / 3)) continue;
            if (!belongs(row,row.sources[0]?.channel) || unsafe(row.summary) || !row.sources.every(s => state.channels.includes(s.channel)
                && privacy(state,s.channel,s.author) === 'normal')) continue;
            const channelId = row.sources[0].channel;
            const revision = snapshot(state,channelId);
            async function valid() {
                signal.throwIfAborted();
                const current = await store.read(key(guild));
                if (!current || snapshot(current,channelId) !== revision || !current.memories.some(r => r.key === row.key && r.version === row.version)) return false;
                for (const s of row.sources) {
                    if (!current.channels.includes(s.channel) || privacy(current,s.channel,s.author) !== 'normal'
                        || !await allowed(s, provider, signal)) return false;
                }
                return true;
            }
            if (!await valid()) continue;
            const values = await embed({ guild, channelId, input: (settings.embeddingDocumentPrefix ?? '') + row.summary, signal, valid });
            const vector = unit(values, dimensions);
            if (!vector) throw Error('embedding-dimensions');
            if (!await valid()) return false;
            const data = pack(vector);
            let saved = false;
            await store.update(key(guild), current => {
                signal.throwIfAborted();
                if (!current) throw Error('denied');
                const target = current.memories?.find(r => r.key === row.key);
                if (target && snapshot(current,channelId) === revision && target.version === row.version
                    && target.summary === row.summary && row.sources.every(s => current.channels.includes(s.channel)
                        && privacy(current,s.channel,s.author) === 'normal')) {
                    target.vector = { provider, model, version, dimensions, revision: row.version, data };
                    saved = true;
                }
                return current;
            });
            return saved;
        }
        return false;
    }
    function rebuild(guild, signal, allowed) {
        expire();
        if (!enabled) return Promise.resolve(false);
        if (!pending.has(guild)) pending.set(guild, build(guild, signal, allowed).finally(() => pending.delete(guild)));
        return pending.get(guild);
    }
    return { enabled, search, rebuild, expire, invalidate: guild => {
        for (const k of cache.keys()) if (k.startsWith(guild + '-')) cache.delete(k);
    }, clear(scope) {
        if (!scope?.startsWith('channel-')) return cache.clear();
        for (const k of cache.keys()) if (k.endsWith('-' + scope.slice(8))) cache.delete(k);
    },
        cached: () => cache.size };
}

module.exports = { createSemantic };
