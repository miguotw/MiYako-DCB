'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStoreRegistry } = require('../core/storeRegistry');
const { createManifest } = require('../src/features/aiChat');
const { createService } = require('../util/aiChat/service');
const { createProvider, createSdkRequest } = require('../util/aiChat/provider');
const { tools, decide } = require('../util/aiChat/tools');
const { createQueue } = require('../util/aiChat/queue');
const { createLedger, cost, period, policy } = require('../util/aiChat/ledger');

const signal = new AbortController().signal;
const config = { startup: { aiChat: { enabled: true, monthlyUsd: 8, primaryModel: 'main',
    fallbackModel: 'cheap', embeddingModel: 'vector', ownerChannelId: '98' } }, log: { channel: '99' } };
const job = { guild: '1', channelId: '2', maximum: 100, kind: 'chat', signal,
    authorize: () => true, allowed: () => true, input: '合成', persona: '測試' };
const usage = { input: 10, output: 5, cached: 2, reasoning: 3 };
const price = { input: 2, cached: 1, output: 4, maximum: 50 };
const send = { id: 'a', name: 'sendMessage', args: { segments: ['測試'], replyTo: null } };
const read = { id: 'b', name: 'readContext', args: { target: 'm1' } };
function fixture(t) {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-test-'));
    t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
    return { config: { ...config, commands: { about: { provider: '9' } }, emoji: {}, embed: { color: {} } },
        scheduler: { register: () => ({ stop: async () => {} }) }, store: createStoreRegistry({ dataRoot }), signal, client: new EventEmitter() };
}

test('啟停不產生外部請求，分服隱私、單次確認與頻道上限', async t => {
    const ctx = fixture(t);
    const feature = createManifest(config, { live: {} });
    assert.equal(createManifest({ startup: {} }).enabled, false);
    await feature.start(ctx);
    await feature.stop(ctx);
    await feature.stop(ctx);
    assert.deepEqual(ctx.client.eventNames(), []);
    const service = createService(ctx);
    const a = service.access;
    for (const channel of [2, 3, 4]) await a.channel(1, channel, true);
    await assert.rejects(a.channel(1, 5, true), /limit/);
    await assert.rejects(a.channel(1, 99, true), /excluded/);
    const source = { guild: 1, channelId: 2, author: 3, actor: 3, source: 5, version: 1, purpose: 'teach', authorized: true };
    assert.equal(await a.allows(source), true);
    assert.equal(await a.allows({ ...source, guild: 2 }), false);
    assert.equal(await a.allows({ ...source, authorized: false }), false);
    await a.mode(1, 3, 'live');
    assert.throws(() => a.confirm({ ...source, actor: 4 }));
    const token = a.confirm(source);
    assert.equal(await a.allows({ ...source, token }), true);
    assert.equal(await a.allows({ ...source, token }), false);
    assert.equal(await a.allows({ ...source, token: a.confirm(source), version: 2 }), false);
    await a.mode(1, 3, 'out');
    assert.equal(await a.allows({ ...source, purpose: 'chat' }), false);
    await a.channel(1, 2, false);
    await service.stop();
});

test('工具整批驗證、觀察兩輪及一次行動替換', async () => {
    assert.equal(tools.length, 12);
    const sent = [];
    const handlers = { readContext: () => ['合成'], sendMessage: args => sent.push(args) };
    const run = (responses, extra) => decide({ ...job, handlers, ask: () => responses.shift(), ...extra });
    for (const batch of [[read, send], [send, send], [{ ...send, name: 'toString' }],
        [{ ...send, args: { ...send.args, extra: 1 } }], [{ ...send, args: { segments: ['1','2','3','4'], replyTo: null } }]]) {
        await assert.rejects(run([batch]));
    }
    await assert.rejects(run([[send]], { allowed: () => false }));
    await assert.rejects(run([[read], [read]]));
    assert.equal(sent.length, 0);
    const latest = { ...send, id: 'd', args: { ...send.args, segments: ['新'] } };
    await run([[read], [{ ...read, id: 'c' }], [send], [latest]], { refresh: () => '更新' });
    assert.deepEqual(sent, [latest.args]);
});

test('OpenAI 使用注入 HTTP，解析工具、向量及拒絕，不洩漏原始錯誤', async () => {
    const data = { usage: { prompt_tokens: 10, total_tokens: 15, completion_tokens: 5 }, choices: [{ index: 0, finish_reason: 'tool_calls',
        message: { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: send.name, arguments: JSON.stringify(send.args) } }] } }] };
    const params = { signal, provider: 'openai', model: 'mock', tools,
        messages: [{ role: 'user', content: 'test' }] };
    const ask = createSdkRequest({ post: async () => ({ data }) }, { apiKey: 'fake' });
    assert.deepEqual((await ask(params)).calls, [send]);
    data.choices[0].message.refusal = '拒絕';
    assert.equal((await ask(params)).error, 'refused');
    data.data = [{ index: 0, embedding: [1, 2] }];
    assert.deepEqual((await ask({ ...params, input: '合成' })).vector, [1, 2]);
    delete data.usage;
    await assert.rejects(ask(params), /usage/);
    for (const status of [401, 429, 500, 403]) {
        const fail = createSdkRequest({ post: async () => { throw { response: { status }, message: 'fake' }; } }, { apiKey: 'fake' });
        await assert.rejects(fail(params), status === 403 ? /refused/ : status === 500 ? /unknown/ : /unavailable/);
    }
});

test('主備退避只透過後續正常工作復原，背景不切主模型', async () => {
    let time = 0, down = true;
    const provider = createProvider(config.startup.aiChat, ({ model }) => {
        if (model === 'main' && down) throw Object.assign(new Error(), { code: 'unavailable' });
        return model;
    }, () => time);
    const ask = (params = {}) => provider.run({ ...job, ...params }, (_, send) => send());
    for (const delay of [5, 15, 30, 60, 60]) {
        assert.equal(await ask(), 'cheap');
        time += delay * 60000;
        assert.equal(provider.health.get('main').until, time);
    }
    down = false;
    assert.equal(await ask({ kind: 'learn' }), 'cheap');
    assert.equal(await ask({ lowCost: true }), 'cheap');
    assert.equal(await ask(), 'main');
    assert.equal(provider.health.size, 0);
});

test('台灣 04:00、價格及預算門檻', () => {
    assert.equal(period(Date.parse('2026-12-31T19:59:59Z')).month, '2026-12');
    assert.equal(period(Date.parse('2026-12-31T20:00:00Z')).month, '2027-01');
    assert.equal(cost(usage, price), 38);
    assert.throws(() => cost(usage));
    for (const [percent, field] of [[70,'notify'], [90,'lowCost'], [95,'directOnly'], [100,'exhausted']]) {
        assert.equal(policy(percent * 80000 - 1, 8000000)[field], false);
        assert.equal(policy(percent * 80000, 8000000)[field], true);
    }
    assert.equal(policy(6400000, 8000000).probability, 0.75);
});

test('兩服競爭全域最後預算、專款、跨月結算及重啟', async t => {
    const store = fixture(t).store.aiChat;
    let time = Date.parse('2026-12-31T12:00Z');
    const ledger = createLedger(store, 8, () => time);
    const results = await Promise.allSettled([1, 2].map(guild => ledger.reserve({ ...job, guild, maximum: 7900000 })));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const { key } = results.find(r => r.value).value;
    const restarted = createLedger(store, 8, () => time);
    await assert.rejects(restarted.reserve({ ...job, direct: true }), /budget/);
    await restarted.reserve({ ...job, kind: 'recall', maximum: 100000 });
    await assert.rejects(restarted.reserve({ ...job, kind: 'recall' }), /budget/);
    time += 86400000;
    await restarted.settle(key, { amount: 10, counted: true });
    await restarted.settle(key, { amount: 0, counted: false });
    assert.equal((await store.read('ledger')).entries[key].amount, 10);
    assert.equal((await restarted.reserve(job)).month, '2027-01');
});

test('十個觸發只剩一次，反應、暫停及跨服額度獨立', async t => {
    const ledger = createLedger(fixture(t).store.aiChat, 8, () => 0);
    for (let i = 0; i < 49; i++) await ledger.reserve(job);
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => ledger.reserve(job)));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    await ledger.reserve({ ...job, kind: 'reaction' });
    await ledger.reserve({ ...job, guild: 2 });
    await ledger.pause('global', true);
    await ledger.pause('guild-1', true);
    await ledger.pause('global', false);
    await assert.rejects(ledger.reserve(job), /paused/);
});

test('排隊、背壓、即時優先、限速及取消', async () => {
    const q = createQueue({ parallel: 1, capacity: 2, rpm: 1 });
    const options = { scopes: ['global'], signal };
    const order = [];
    const block = Promise.withResolvers();
    const first = q.enqueue(options, () => block.promise);
    const slow = q.enqueue({ ...options, background: true }, () => order.push(2));
    const fast = q.enqueue(options, () => order.push(1));
    await assert.rejects(q.enqueue(options, () => {}), /busy/);
    block.resolve();
    await Promise.all([first, fast, slow]);
    assert.deepEqual(order, [1, 2]);
    q.permit();
    assert.throws(q.permit, /rate/);
    await q.stop();
    await assert.rejects(q.enqueue(options, () => {}));
});

test('沉默、部分送達及未知支出分開結算', async t => {
    const ctx = fixture(t);
    let calls = [send];
    const service = createService(ctx, { prices: { main: price }, request: () => {
        if (!calls) throw new Error('unknown');
        return { calls, usage };
    } });
    const handlers = { sendMessage: (_, _signal, mark) => { mark(); throw new Error('partial'); }, staySilent: () => {} };
    await assert.rejects(service.run({ ...job, handlers }), /partial/);
    calls = [{ name: 'staySilent', id: 's', args: {} }];
    await service.run({ ...job, handlers });
    calls = null;
    await assert.rejects(service.run({ ...job, handlers }), /unknown/);
    await service.pause('global', true);
    await assert.rejects(service.run({ ...job, handlers }), /paused/);
    const entries = Object.values((await ctx.store.aiChat.read('ledger')).entries);
    assert.deepEqual(entries.map(e => [e.count, e.amount, e.pending]), [[true,38,false],[false,38,false],[true,100,true]]);
    await service.stop();
});

test('同服 AI 頻道互斥，暫停不回退，移除後恢復文字與反應', async t => {
    const ctx = fixture(t);
    const service = createService(ctx);
    const sent = [];
    const init = require('../src/modules/event/keywords').createInitializer({
        ...config, commands: {}, modules: { keywords: { channels: [], whitelist: false, cooldown: 0,
            triggers: { hello: { keywords: ['hi'], reaction: ['a'], message: ['hello'] } } } }
    });
    const stop = init(ctx.client, ctx);
    const listener = ctx.client.listeners('messageCreate')[0];
    const trigger = id => listener({ content: 'hi', guildId: '1', author: {},
        channel: { id, send: async () => sent.push(id) }, react: async () => sent.push(id) });
    await service.access.channel(1, 2, true);
    await service.pause('global', true);
    await trigger('2');
    await trigger('3');
    await service.access.channel(1, 2, false);
    await trigger('2');
    assert.deepEqual(sent, ['3','3','2','2']);
    stop();
    await service.stop();
});

test('所有工具依契約執行，跨批目標及相依失敗阻止發言', async () => {
    const args = { observeTone: { terms: [] }, sendMessage: send.args, staySilent: {}, searchMemory: { query: 'hi' },
        createMemory: { source: 'm1', summary: 'hi' }, updateMemory: { target: 'm1', source: 'm1', summary: 'hi' },
        setReaction: { target: 'm1', emoji: '👍', remove: false } };
    for (const { function: { name } } of tools) {
        const call = { name, id: 'x', args: args[name] ?? read.args };
        const calls = [];
        await decide({ ...job, handlers: { sendMessage: () => {}, [name]: () => { calls.push(name); return []; } },
            ask: () => calls.length ? [send] : [call] });
        assert.deepEqual(calls, [name]);
    }
    let sent = false;
    const handlers = { sendMessage: () => { sent = true; }, createMemory: () => { throw new Error('write'); } };
    const ask = () => [{ id: 'm', name: 'createMemory', args: args.createMemory }, send];
    await assert.rejects(decide({ ...job, ask, handlers, allowed: call => call.args.source !== 'm1' }), /denied/);
    await assert.rejects(decide({ ...job, ask, handlers }), /write/);
    assert.equal(sent, false);
});

test('降低記憶限制只阻止新增，背景及教導獨立計次', async t => {
    const { capacity } = require('../util/aiChat/access');
    assert.deepEqual(capacity({ size: 300, pinned: 90, pinPercent: 20 }), { add: false, pin: false });
    assert.deepEqual(capacity({ size: 299, pinned: 89 }), { add: true, pin: true });
    const ledger = createLedger(fixture(t).store.aiChat, 8);
    for (const [kind, limit] of [['learn', 3], ['teach', 5]]) {
        const reserve = () => ledger.reserve({ ...job, kind, user: 3 });
        for (let i = 0; i < limit; i++) await reserve();
        await assert.rejects(reserve(), /quota/);
    }
});

test('模式變更取消進行中的付費工作，不發送晚到結果', async t => {
    const ctx = fixture(t);
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const service = createService(ctx, { prices: { main: price }, request: async () => {
        started.resolve();
        await finish.promise;
        return { calls: [send], usage };
    } });
    let sent = false;
    const work = service.run({ ...job, handlers: { sendMessage: () => { sent = true; } } });
    await started.promise;
    await service.access.mode(1, 3, 'out');
    finish.resolve();
    await assert.rejects(work, { name: 'AbortError' });
    assert.equal(sent, false);
    await service.stop();
});

test('格式修正最多一次，兩次用量入帳', async t => {
    const ctx = fixture(t);
    const service = createService(ctx, { prices: { main: price }, request: () => ({ error: 'format', usage }) });
    await assert.rejects(service.run({ ...job, handlers: {} }), /format/);
    const [entry] = Object.values((await ctx.store.aiChat.read('ledger')).entries);
    assert.equal(entry.amount, 76);
    assert.equal(entry.count, false);
    await service.stop();
});

test('日額、月額、供應商暫停與調整預算後的固定專款', async t => {
    const store = fixture(t).store.aiChat;
    let time = Date.parse('2026-12-01T12:00Z');
    const ledger = createLedger(store, 1, () => time);
    await assert.rejects(ledger.reserve({ ...job, maximum: 43549 }), /budget/);
    await ledger.reserve({ ...job, maximum: 43548 });
    await ledger.pause('provider-openai', true);
    await assert.rejects(ledger.reserve(job), /paused/);
    await ledger.pause('provider-openai', false);
    time += 86400000;
    await ledger.reserve(job);
    await store.update('ledger', state => {
        const record = Object.values(state.entries)[0];
        for (let i = 0; i < 1000; i++) state.entries['seed' + i] = { ...record, amount: 0 };
        return state;
    });
    await assert.rejects(ledger.reserve(job), /quota/);
    const dedicated = createLedger(store, 0.1, () => time + 32 * 86400000);
    await dedicated.reserve({ ...job, kind: 'recall', maximum: 70000 });
    await assert.rejects(dedicated.reserve({ ...job, kind: 'recall', maximum: 30001 }), /budget/);
    await dedicated.reserve({ ...job, kind: 'recall', maximum: 30000 });
});

test('未定價、授權不明、日誌頻道和隨機篩選均不呼叫模型', async t => {
    const ctx = fixture(t);
    let count = 0;
    const service = createService(ctx, { request: () => count++, random: () => 0.51 });
    const handlers = { sendMessage: () => {} };
    await assert.rejects(service.run({ ...job, handlers }), /request-limit/);
    await assert.rejects(service.run({ ...job, handlers, authorize: () => undefined }), /denied/);
    await assert.rejects(service.run({ ...job, handlers, channelId: 99 }), /excluded/);
    await service.run({ ...job, handlers, randomTrigger: true });
    assert.equal(count, 0);
    await service.stop();
});

test('J.1 交錯暫停中止待送文字，重啟後逐層解除，隱私操作不中斷', async t => {
    const ctx = fixture(t);
    const start = Promise.withResolvers(), end = Promise.withResolvers();
    let sent = 0;
    const make = () => createService(ctx, { prices: { main: price }, request: async () => {
        start.resolve();
        await end.promise;
        return { calls: [send], usage };
    } });
    const task = { ...job, handlers: { sendMessage: () => { sent++; } } };
    const first = make();
    const result = first.run(task).catch(error => error);
    await start.promise;
    const layers = ['kind-chat','channel-2','guild-1','ownerGuild-1','global','provider-openai'];
    for (const scope of layers) await first.pause(scope, true);
    end.resolve();
    await result;
    assert.equal(sent, 0);
    await first.stop();
    const next = make();
    await next.access.mode('1','3','out');
    await next.access.erase('1','3');
    assert.equal((await ctx.store.aiChat.read('guild-1')).modes['3'], 'out');
    for (const scope of layers.reverse()) {
        await assert.rejects(next.run(task), /paused/);
        await next.pause(scope, false);
    }
    await next.run(task);
    assert.equal(sent, 1);
    await next.stop();
});

test('J.1 跨服滿載、定向取消及重複停止，所有工作均結束', async () => {
    const queue = createQueue();
    const jobs = Array.from({ length: 32 }, (_, i) => queue.enqueue({
        scopes: ['guild-' + (i % 4)], signal: new AbortController().signal
    }, s => new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason), { once: true }))));
    const done = Promise.allSettled(jobs);
    await Promise.resolve();
    assert.deepEqual(queue.status(), { active: 2, pending: 20 });
    queue.cancel('guild-0');
    assert.equal(queue.status().pending, 15);
    await Promise.all([queue.stop(), queue.stop()]);
    const results = await done;
    assert.equal(results.filter(r => r.reason?.message === 'busy').length, 10);
    assert.ok(results.every(r => r.status === 'rejected'));
    assert.deepEqual(queue.status(), { active: 0, pending: 0 });
});

test('J.1 隔離副本拒絕過期退出、額度、定位、未結、壞檔及封鎖標記', async t => {
    const { checkAiRestore } = require('../scripts/checkAiRestore');
    const store = fixture(t).store.aiChat;
    const old = fixture(t).store.aiChat;
    const verify = () => checkAiRestore(old.directory, store.directory);
    for (const db of [store, old]) {
        await db.write('ledger', { paused: [], entries: {}, archivedTrial: 20 });
        await db.write('guild-1', { modes: { 2: 'out' } });
    }
    assert.equal(await verify(), 2);
    await assert.rejects(checkAiRestore(store.directory, store.directory), /same/);
    await old.write('guild-1', { modes: {}, memories: [{ vector: [1] }] });
    await assert.rejects(verify(), /different/);
    await old.write('guild-1', { learning: { 3: { items: [{}] } } });
    await assert.rejects(verify(), /learning/);
    await old.write('guild-1', await store.read('guild-1'));
    await old.write('ledger', { paused: [], entries: {} });
    await assert.rejects(verify(), /different/);
    await old.write('ledger', { paused: [], entries: { a: { pending: true } } });
    await assert.rejects(verify(), /pending/);
    fs.writeFileSync(path.join(old.directory, 'ledger.json'), '{');
    await assert.rejects(verify(), SyntaxError);
    await assert.rejects(old.read('ledger'));
    await assert.rejects(verify(), /unsafe/);
});

test('J.1 自訂帳務期限仍保留當月、未結、去識別總額和試用累計', async t => {
    const db = fixture(t).store.aiChat;
    const time = Date.UTC(2026, 11, 20);
    const item = { account: '1-2', time: time - 30 * 86400000, month: '2026-11', amount: 12, trial: true };
    await db.write('ledger', { paused: [], reports: { '2026-10': 3 }, entries: {
        old: item, open: { ...item, pending: true }, current: { ...item, month: '2026-12' }
    } });
    const ledger = createLedger(db, 8, () => time);
    await ledger.compact({ detailDays: 15, reportMonths: 2 });
    const state = await db.read('ledger');
    assert.deepEqual(state.reports, { '2026-11': 12 });
    assert.equal(state.archivedTrial, 12);
    assert.deepEqual(Object.keys(state.entries), ['open','current']);
});

test('正式授權限伺服器、頻道及成員，重啟定位另行同意，空清單撤銷', async t => {
    const { setAiGrant } = require('../scripts/setAiGrant');
    const { runtimeOptions } = require('../util/aiChat/models');
    const db = fixture(t).store.aiChat;
    const guild = '111111111111111111', channelId = '222222222222222222', author = '333333333333333333';
    const input = { guild, channels: [channelId], users: [author], restoreUsers: [] };
    const load = async () => runtimeOptions({ primaryModel: { provider: 'deepseek', model: 'deepseek-flash' } },
        new Map([[guild, await db.read('grant-' + guild)]]));
    await assert.rejects(setAiGrant({ ...input, restoreUsers: [guild] }, db));
    await assert.rejects(setAiGrant({ ...input, toneUsers: [guild] }, db));
    await setAiGrant({ ...input, toneUsers: [author] },db);
    await db.write('guild-' + guild,{ channels: [channelId], modes: {}, tones: {
        [channelId]: { revision: 1, rows: [{ sources: [{ author }] }] }
    }, learning: { [channelId]: { items: [{ author, tone: true }] } } });
    await setAiGrant(input, db);
    const removed = await db.read('guild-' + guild);
    assert.deepEqual(removed.tones[channelId].rows,[]);
    assert.equal(removed.learning[channelId].items[0].tone,undefined);
    const live = await load();
    assert.ok(live.authorize({ guild, channelId, author }));
    assert.equal(live.consent(guild,channelId,author), false);
    await setAiGrant({ ...input, restoreUsers: [author] }, db);
    assert.ok((await load()).consent(guild,channelId,author));
    await setAiGrant({ ...input, users: [] }, db);
    assert.equal((await load()).authorize({ guild, channelId, author }), false);
});

test('J.1.13 舊頻道明確升級保留退出，受管範圍限定單服、頻道與供應商', async t => {
    const { setAiGrant } = require('../scripts/setAiGrant');
    const { runtimeOptions } = require('../util/aiChat/models');
    const db = fixture(t).store.aiChat;
    const guild = '111111111111111111', channelId = '222222222222222222', author = '333333333333333333';
    const key = 'guild-' + guild;
    await db.write(key,{ channels:[channelId],modes:{ [author]:'out' } });
    await assert.rejects(setAiGrant({ guild,managedChannels:[author] },db));
    await setAiGrant({ guild,managedChannels:[channelId] },db);
    const state = await db.read(key);
    assert.ok(state.enabledAt[channelId]);
    assert.equal(state.modes[author],'out');
    await assert.rejects(setAiGrant({ guild,users:[],restoreUsers:[],channels:[] },db),/managed/);
    const live = runtimeOptions({ primaryModel:{ provider:'deepseek',model:'deepseek-flash' } });
    live.setManaged(guild,channelId,true);
    const query = { guild,channelId,author:'4' };
    assert.equal(live.authorize(query),true);
    assert.equal(live.consent(guild,channelId,'4'),true);
    for (const patch of [{ guild:'4' },{ channelId:'4' },{ provider:'openai' }]) assert.equal(live.authorize({ ...query,...patch }),false);
    live.setManaged(guild,channelId,false);
    assert.equal(live.authorize(query),false);
});
