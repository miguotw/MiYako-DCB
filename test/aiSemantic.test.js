'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMemory } = require('../util/aiChat/memory');
const { createSemantic } = require('../util/aiChat/semantic');
const { createService } = require('../util/aiChat/service');
const { createManifest } = require('../src/features/aiChat');
const { EventEmitter } = require('node:events');

const signal = new AbortController().signal;
const settings = { enabled: true, memoryEnabled: true, embeddingDimensions: 2, embeddingModel: 'vector',
    primaryModel: 'chat', monthlyUsd: 8, idleMinutes: 30 };
const allow = () => true;
const search = { guild: '1', channel: '2', query: '甜點聚會', publicSource: allow, valid: allow, signal };
function fixture(embed, options = {}) {
    let time = 0;
    const states = { 'guild-1': { modes: {}, channels: ['2','3'], memoryRevision: 1, memories: [
        { key: 'k1', summary: '布丁大會在週五', version: 1, sources: [{ author: '4', channel: '2' }] },
        { key: 'k2', summary: '午餐吃麵', version: 1, sources: [{ author: '4', channel: '3' }] }
    ] } };
    const store = {
        read: async key => structuredClone(states[key]),
        update: async (key, fn) => (states[key] = fn(structuredClone(states[key])))
    };
    const now = () => time;
    const index = createSemantic({ settings: { ...settings, ...options }, store, embed, now });
    const memory = createMemory(store, settings, now, index.invalidate);
    return { index, memory, store, states, advance: n => { time += n; } };
}

test('H 同義命中、精準優先、先隔離、查詢不落盤、30 分鐘釋放', async () => {
    const calls = [];
    const { index, store, advance, states } = fixture(async ({ input }) => {
        calls.push(input);
        return input === '無關' ? [0,1] : [1,0];
    });
    assert.equal(await index.rebuild('1', signal, allow), true);
    assert.deepEqual(await index.search({ ...search, channel: '3' }), []);
    assert.deepEqual(await index.search({ ...search, guild: '9' }), []);
    assert.equal(calls.length, 1);
    assert.equal((await index.search(search))[0].target, 'k1');
    assert.deepEqual(await index.search({ ...search, query: '無關' }), []);
    assert.doesNotMatch(JSON.stringify(states), /甜點聚會/);
    const row = (await store.read('guild-1')).memories[0];
    assert.equal(row.vector.dimensions, 2);
    assert.equal(row.vector.revision, row.version);
    states['guild-1'].memories.push({ key: 'k3', summary: '甜點聚會規則', version: 1, sources: row.sources });
    assert.equal((await index.search(search))[0].target, 'k3');
    assert.equal(index.cached(), 2);
    advance(1800000);
    index.expire();
    assert.equal(index.cached(), 0);
});

test('H 編輯、刪除與重建交錯，並行只建一次，舊記憶不復活', async () => {
    let release, ready, calls = 0;
    const started = new Promise(resolve => { ready = resolve; });
    const { index, memory } = fixture(async () => {
        calls++;
        ready();
        return new Promise(resolve => { release = resolve; });
    });
    const first = index.rebuild('1', signal, allow);
    const second = index.rebuild('1', signal, allow);
    await started;
    await memory.manage('1','delete',{ channel: '2', target: 'k1', version: 1 });
    release([1,0]);
    assert.deepEqual(await Promise.all([first, second]), [false, false]);
    assert.equal(calls, 1);
    assert.deepEqual((await memory.read('1')).memories.map(r => r.key), ['k2']);
    const f = fixture(async () => [1,0]);
    await f.index.rebuild('1', signal, allow);
    await f.index.search(search);
    await f.memory.manage('1','edit',{ channel: '2', target: 'k1', version: 1 }, null, '新摘要');
    assert.equal(f.index.cached(), 0);
    assert.equal((await f.memory.read('1')).memories[0].vector, undefined);
});

test('H 換版不混算、失敗及維度異常退回關鍵字，取消不回傳', async () => {
    let value = [1,0];
    const f = fixture(async () => value);
    for (value of [[1], [0,0], [NaN,1], [Infinity,1]]) {
        await assert.rejects(f.index.rebuild('1', signal, allow), /dimensions/);
    }
    value = [1,0];
    await f.index.rebuild('1', signal, allow);
    const newer = createSemantic({ settings: { ...settings, embeddingVersion: 2 }, store: f.store,
        embed: async ({ input }) => {
            if (input === '布丁') throw Error('offline');
            return [1,0];
        } });
    assert.deepEqual(await newer.search(search), []);
    await newer.rebuild('1', signal, allow);
    assert.equal((await newer.search(search))[0].target, 'k1');
    assert.equal((await newer.search({ ...search, query: '布丁' }))[0].target, 'k1');
    await assert.rejects(newer.search({ ...search, signal: AbortSignal.abort() }), /abort/i);
    assert.equal(await newer.rebuild('1', signal, () => false), false);
});

test('H 服務實際走獨立向量佇列、共用帳本、暫停降級及停止', async t => {
    const { store, states } = fixture();
    const requests = [];
    const price = { maximum: 100, input: 1, output: 1, cached: 0 };
    const options = { prices: { vector: price, chat: price }, group: true, maximum: 500, authorize: allow,
        request: async ({ kind, input, messages }) => {
            requests.push(kind);
            const usage = { input: 2, output: 0, cached: 0, reasoning: 0 };
            if (input) return { vector: [1,0], usage };
            return { usage, calls: messages.length === 2
                ? [{ name: 'searchMemory', args: { query: search.query }, id: 's' }]
                : [{ name: 'staySilent', args: {}, id: 'a' }] };
        } };
    const config = { startup: { aiChat: settings }, log: {}, emoji: {}, commands: { about: { provider: '4' } }, embed: { color: {} } };
    const context = { signal, config, store: { aiChat: store }, client: new EventEmitter() };
    const service = createService(context, options);
    t.after(() => service.stop());
    await service.semantic.rebuild('1', signal, allow);
    const chat = () => service.run({ kind: 'chat', guild: '1', channelId: '2', authorize: allow, signal, maximum: 500,
        persona: '合成', input: '合成', allowed: allow, handlers: { staySilent: allow,
            searchMemory: (_, active) => service.semantic.search({ ...search, signal: active }) } });
    assert.deepEqual(await Promise.all([chat(),chat()]), [['staySilent'],['staySilent']]);
    const entries = Object.values(states.ledger.entries).filter(e => e.kind === 'embedding');
    assert.equal(entries.length, 3);
    assert.ok(entries.every(e => !e.trial && e.amount === 2 && !e.pending));
    await service.pause('kind-embedding', true);
    assert.equal((await service.semantic.search({ ...search, query: '布丁' }))[0].target, 'k1');
    assert.equal(requests.filter(k => k === 'embedding').length, 3);
    const jobs = [];
    context.scheduler = { register(job) { jobs.push(job); return { stop: async () => { job.stopped = true; } }; } };
    const manifest = createManifest(config, { live: options });
    await manifest.start(context);
    assert.ok(jobs.some(j => j.name === 'aiChat.embedding'));
    await manifest.stop(context);
    assert.ok(jobs.every(j => j.stopped));
});

test('H 查詢中撤銷、移除頻道或變更來源權限不會回傳舊向量', async () => {
    for (const op of ['revoke','channel','permission']) {
        let visible = true;
        const f = fixture(async ({ input }) => {
            if (input === search.query) {
                if (op === 'revoke') await f.memory.manage('1','revoke',{ target: 'k1', version: 1 },'4');
                if (op === 'channel') f.states['guild-1'].channels = ['3'];
                if (op === 'permission') visible = false;
            }
            return [1,0];
        });
        await f.index.rebuild('1', signal, allow);
        assert.deepEqual(await f.index.search({ ...search, valid: () => visible }), []);
    }
});

test('H 無授權來源不重建，未啟用與供應商故障不影響關鍵字', async () => {
    const f = fixture(async () => { throw Error('unexpected'); }, { embeddingDimensions: 0 });
    assert.equal(await f.index.rebuild('1', signal, allow), false);
    assert.equal((await f.index.search({ ...search, query: '布丁' }))[0].target, 'k1');
    const g = fixture(async () => { throw Error('unexpected'); });
    g.states['guild-1'].modes['4'] = 'live';
    assert.equal(await g.index.rebuild('1', signal, allow), false);
    assert.equal(g.index.cached(), 0);
});

test('H 實際排程從授權頻道逐筆重建，停止移除 listener，禁止讀取他人頻道', async t => {
    const { ChannelType } = require('discord.js');
    const { store, states } = fixture();
    const client = new EventEmitter();
    client.channels = { cache: new Map([['2', { id: '2', guildId: '1', type: ChannelType.GuildText,
        guild: { members: { me: {} } }, permissionsFor: () => ({ has: allow }) }]]) };
    const config = { startup: { aiChat: settings }, log: {}, emoji: {}, commands: { about: { provider: '4' } }, embed: { color: {} } };
    const jobs = [];
    const ctx = { config, client, signal, store: { aiChat: store }, scheduler: { register(job) {
        jobs.push(job);
        return { stop: async () => { job.stopped = true; } };
    } } };
    const price = { maximum: 100, input: 1, output: 1, cached: 0 };
    const calls = [];
    const manifest = createManifest(config, { live: { guilds: ['1'], group: true, maximum: 500, prices: { chat: price, vector: price },
        authorize: ({ author, provider }) => author === '4' && provider === 'openai',
        request: async ({ input }) => {
            calls.push(input);
            return { vector: [1,0], usage: { input: 2, cached: 0, output: 0, reasoning: 0 } };
        }
    } });
    await manifest.start(ctx);
    t.after(() => manifest.stop(ctx));
    const task = jobs.find(j => j.name === 'aiChat.embedding');
    await task.run({ signal });
    await task.run({ signal });
    assert.deepEqual(calls, ['布丁大會在週五']);
    assert.ok(states['guild-1'].memories[0].vector);
    assert.equal(states['guild-1'].memories[1].vector, undefined);
    await manifest.stop(ctx);
    assert.deepEqual(client.eventNames(), []);
});

test('H.1 本機與遠端相容端點隔離金鑰、代理、重導與錯誤', async () => {
    const { createSdkRequest } = require('../util/aiChat/provider');
    const localEmbeddingBaseUrl = 'http://127.0.0.1:8081/v1';
    const config = { localEmbeddingBaseUrl, compatibleBaseUrl: 'https://example.org/v1', keys: { compatible: 'fake' } };
    const calls = [];
    const request = createSdkRequest({ post: async (url, body, options) => {
        calls.push({ url, body, options });
        return { data: { data: [{ embedding: [1,0], index: 0 }], usage: { prompt_tokens: 3, total_tokens: 3 } } };
    } }, config);
    const payload = { signal, provider: 'compatible', model: 'org/vector', input: '問題' };
    assert.deepEqual((await request(payload)).vector, [1,0]);
    assert.equal(calls[0].url, localEmbeddingBaseUrl + '/embeddings');
    assert.deepEqual(calls[0].body.input, ['問題']);
    assert.equal(calls[0].options.proxy, false);
    assert.equal(calls[0].options.headers.Authorization, undefined);
    assert.equal(calls[0].options.maxRedirects, 0);
    config.localEmbeddingBaseUrl = 'http://example.org';
    await assert.rejects(request(payload), /configuration/);
    config.localEmbeddingBaseUrl = '';
    await request(payload);
    assert.equal(calls[1].url, config.compatibleBaseUrl + '/embeddings');
    assert.equal(calls[1].options.headers.Authorization, 'Bearer fake');
    await assert.rejects(request({ ...payload, signal: AbortSignal.abort() }), /cancelled/);
    assert.equal(calls.length, 2);
});

test('H.1 本機向量保留查詢和文件前綴、零費用結算及失敗降級', async t => {
    const { store, states } = fixture();
    const aiChat = { ...settings, embeddingModel: { provider: 'compatible', model: 'vec' },
        embeddingQueryPrefix: 'q: ', embeddingDocumentPrefix: 'd: ', embeddingThreshold: 0.5 };
    const inputs = [];
    const service = createService({ signal, config: { startup: { aiChat }, log: {} }, store: { aiChat: store } },
        { prices: { compatible: { vec: { local: true, maximum: 0, input: 0, output: 0, cached: 0 } } },
            request: async ({ input }) => {
                inputs.push(input);
                if (inputs.length > 2) throw Error('offline');
                return { usage: { input: 3, output: 0, cached: 0, reasoning: 0 }, vector: inputs.length === 1 ? [1,0] : [0.6,0.8] };
            } });
    t.after(() => service.stop());
    await service.semantic.rebuild('1', signal, allow);
    assert.equal((await service.semantic.search({ ...search, query: '糖果' }))[0].target, 'k1');
    assert.equal((await service.semantic.search({ ...search, query: '布丁' }))[0].target, 'k1');
    assert.deepEqual(inputs, ['d: 布丁大會在週五', 'q: 糖果', 'q: 布丁']);
    const entries = Object.values(states.ledger.entries);
    assert.equal(entries.length, 3);
    assert.ok(entries.every(row => !row.pending && row.amount === 0));
});
