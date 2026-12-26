'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSdkRequest, createProvider } = require('../util/aiChat/provider');
const { createService } = require('../util/aiChat/service');
const { summarize, details, ownerView } = require('../util/aiChat/panelViews');

const { tools } = require('../util/aiChat/tools');
const signal = new AbortController().signal;
const response = () => ({
    usage: { prompt_tokens: 10, total_tokens: 13, prompt_cache_hit_tokens: 4, prompt_cache_miss_tokens: 6, completion_tokens: 3 },
    choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [
        { id: 'call1', type: 'function', function: { name: 'staySilent', arguments: '{}' } }
    ] } }]
});
const price = { input: 2, cached: 1, output: 4, maximum: 100 };
const job = { signal, kind: 'chat', guild: '1', channelId: '2', maximum: 800, input: '合成測試', persona: '測試',
    authorize: () => true, recheck: () => true, allowed: () => true, handlers: { staySilent: () => true } };

function fixture(t, primary = 'deepseek', fail = 429, respond = response) {
    const fallback = primary === 'deepseek' ? 'openai' : 'deepseek';
    const settings = { apiKey: 'open-key', deepseekApiKey: 'deep-key', monthlyUsd: 8,
        primaryModel: { provider: primary, model: 'same' }, fallbackModel: { provider: fallback, model: 'same' } };
    const calls = [];
    let ledger = null;
    const context = { config: { startup: { aiChat: settings }, log: {} }, signal,
        store: { aiChat: { read: async () => ledger, update: async (_, mutate) => (ledger = mutate(structuredClone(ledger))) } },
        http: { post: async (url, body, opts) => {
            calls.push({ url, body, opts });
            if (calls.length === 1 && fail) throw { response: { status: fail } };
            return { data: respond(calls.length) };
        } } };
    const service = createService(context, { now: () => 0, prices: {
        openai: { same: price }, deepseek: { same: { ...price, input: 3 } }
    } });
    t.after(() => service.stop());
    return { calls, service, stats: () => summarize(ledger, settings, service.health, 0, service.verified) };
}

test('E.1 雙向切換，同名模型的金鑰、費率、故障與帳目互相隔離', async t => {
    for (const primary of ['openai', 'deepseek']) {
        const { calls, service, stats } = fixture(t, primary);
        assert.deepEqual(await service.run(job), ['staySilent']);
        assert.equal(calls.length, 2);
        const [open, deep] = primary === 'openai' ? calls : [...calls].reverse();
        assert.equal(deep.url, 'https://api.deepseek.com/chat/completions');
        assert.equal(open.url, 'https://api.openai.com/v1/chat/completions');
        assert.equal(deep.opts.headers.Authorization, 'Bearer deep-key');
        assert.equal(open.opts.headers.Authorization, 'Bearer open-key');
        assert.equal(deep.opts.maxRedirects, 0);
        assert.equal(deep.body.thinking.type, 'disabled');
        assert.equal(deep.body.max_tokens, 512);
        assert.ok(!('store' in deep.body));
        assert.equal(open.body.store, false);
        const summary = stats();
        assert.equal(summary.amount, primary === 'deepseek' ? 28 : 34);
        assert.equal(summary.fallback, 1);
        assert.equal(summary.failures, 1);
        assert.match(summary.models[0], /故障/);
        assert.match(summary.models[1], /正常/);
        assert.match(details(summary).join(), /OpenAI/);
        assert.match(details(summary).join(), /DeepSeek/);
        const view = JSON.stringify(ownerView(0xf8b840, summary, 1, 1, { active: 0, pending: 0 }, 'token'));
        assert.match(view, /pause-provider-deepseek/);
        assert.match(view, /pause-provider-openai/);
        assert.doesNotMatch(view, /open-key|deep-key/);
    }
});

test('E.1 暫停主供應商時備用仍可用，兩者暫停拒絕預留', async t => {
    const { calls, service } = fixture(t, 'deepseek', 0);
    await service.pause('provider-deepseek', true);
    await service.run(job);
    assert.match(calls[0].url, /openai/);
    await service.pause('provider-openai', true);
    await assert.rejects(service.run(job), /paused/);
    assert.equal(calls.length, 1);
});

test('E.1 備援前重查接收方授權，拒絕及未知支出不改送另一家', async t => {
    for (const status of [429, 403, 500]) {
        const { calls, service } = fixture(t, 'deepseek', status);
        await assert.rejects(service.run({ ...job, recheck: name => name === 'deepseek' }),
            status === 429 ? /denied/ : status === 403 ? /refused/ : /unknown/);
        assert.equal(calls.length, 1);
    }
});

test('E.1 DeepSeek 拒絕向量請求、不一致快取用量及自由文字', async () => {
    const data = response();
    const params = { signal, provider: 'deepseek', model: 'mock', tools,
        messages: [{ role: 'user', content: 'test' }] };
    const ask = createSdkRequest({ post: async () => ({ data }) }, { deepseekApiKey: 'fake' });
    await assert.rejects(ask({ ...params, input: 'a' }), /configuration/);
    data.usage.prompt_cache_miss_tokens = 1;
    await assert.rejects(ask(params), /usage/);
    data.usage.prompt_cache_miss_tokens = 6;
    delete data.choices[0].message.tool_calls[0].id;
    assert.equal((await ask(params)).error, 'format');
    data.choices[0].message.tool_calls[0].id = 'call1';
    data.choices[0].finish_reason = 'stop';
    assert.equal((await ask(params)).error, 'format');
});

test('E.1 背景工作只用指定備用供應商，舊字串維持 OpenAI', async () => {
    const router = createProvider({ primaryModel: 'legacy', fallbackModel: { provider: 'deepseek', model: 'flash' } },
        ({ provider }) => provider);
    const run = kind => router.run({ kind, signal }, (_, request) => request());
    assert.equal(await run('chat'), 'openai');
    assert.equal(await run('learn'), 'deepseek');
});

test('E.2 經 SDK 回傳觀察結果，格式修正僅一次，不自動執行工具', async t => {
    for (const primary of ['openai', 'deepseek']) {
        const { calls, service } = fixture(t, primary, 0, n => {
            const data = response();
            const choice = data.choices[0];
            if (n === 1) choice.message.tool_calls[0] = { id: 'read', type: 'function',
                function: { name: 'readContext', arguments: '{"target":"m1"}' } };
            if (n === 2) choice.finish_reason = 'stop';
            return data;
        });
        let actions = 0;
        assert.deepEqual(await service.run({ ...job, handlers: {
            readContext: () => '觀察內容', staySilent: () => ++actions
        } }), ['staySilent']);
        assert.equal(actions, 1);
        assert.equal(calls.length, 3);
        const second = calls[1].body.messages;
        assert.equal(second.at(-2).tool_calls[0].id, 'read');
        assert.equal(second.at(-1).tool_call_id, 'read');
        assert.match(second.at(-1).content, /觀察內容/);
        assert.match(calls[2].body.messages[0].content, /僅回傳合法工具呼叫/);
        assert.equal(calls[2].body.messages[1].role, 'user');
        assert.ok(calls.every(c => c.body.tool_choice === 'required'));
    }
});

test('E.2 SDK 保留 Retry-After、取消與金鑰隔離，不重送 POST', async () => {
    const controller = new AbortController();
    const params = { signal: controller.signal, provider: 'deepseek', model: 'mock', tools,
        messages: [{ role: 'user', content: 'test' }] };
    let count = 0;
    const ask = createSdkRequest({ post: async (_, _body, opts) => {
        if (++count === 1) throw { response: { status: 402, headers: { 'retry-after': '7' } } };
        controller.abort();
        opts.signal.throwIfAborted();
    } }, { deepseekApiKey: 'fake' });
    await assert.rejects(ask({ ...params, provider: 'openai' }), /configuration/);
    await assert.rejects(ask(params), { code: 'unavailable', retryAfter: 7000 });
    await assert.rejects(ask(params), /cancelled/);
    await assert.rejects(ask(params), /cancelled/);
    assert.equal(count, 2);
});

test('E.4 模式隔離、授權接收方、動態預扣與尖離峰邊界', () => {
    const { runtimeOptions, rateAt, candidates } = require('../util/aiChat/models');
    const model = { provider: 'deepseek', model: 'deepseek-flash' };
    const settings = { trialGuildId: '1', primaryModel: model, fallbackModel: model };
    assert.equal(runtimeOptions({ ...settings, mode: 'panel' }, '9'), undefined);
    assert.equal(candidates(settings, job).length, 1);
    const trial = runtimeOptions(settings, '9');
    assert.equal(trial.authorize({ guild: '1', author: '9', provider: 'openai' }), false);
    const live = runtimeOptions({ ...settings, mode: 'live', liveGuildId: '2', liveUserIds: ['3'] }, '9');
    assert.equal(live.trial, undefined);
    assert.equal(live.authorize({ guild: '1', author: '3' }), false);
    assert.equal(live.authorize({ guild: '2', author: '9' }), false);
    assert.equal(live.authorize({ guild: '2', author: '3', provider: 'deepseek' }), true);
    assert.ok(live.estimate('短').maximum < live.estimate('長'.repeat(500)).maximum);
    const price = live.prices.deepseek[model.model];
    for (const [date, input] of [['21T01', .3], ['21T04', .15], ['21T06', .3], ['21T10', .15], ['26T01', .15]]) {
        assert.equal(rateAt(price, Date.parse('2026-12-' + date + ':00Z')).input, input);
    }
    assert.equal(rateAt({ ...price, offPeakDates: ['2026-12-21'] }, Date.parse('2026-12-21T02:00Z')).output, .6);
});

test('E.4 跨月重啟保留驗收預扣，核對後只結算一次', async () => {
    const { createLedger } = require('../util/aiChat/ledger');
    let value;
    const store = { update: async (_, fn) => (value = fn(structuredClone(value))) };
    const trial = { ...job, trial: '1', maximum: 600, trialBudget: 1000 };
    const { key } = await createLedger(store, 8, () => 0).reserve(trial);
    const now = 40 * 86400000;
    const restarted = createLedger(store, 8, () => now);
    await assert.rejects(restarted.reserve(trial), /budget/);
    const stats = summarize(value, { monthlyUsd: 8 }, new Map(), now);
    assert.equal(stats.pendingAmount, 600);
    assert.match(details(stats).join(), /前期未結/);
    await restarted.settle(key, { amount: 20, counted: true });
    await restarted.settle(key, { amount: 0, counted: false });
    await restarted.reserve(trial);
    assert.equal(value.entries[key].amount, 20);
});

test('E.4.1 三個 SDK 模組使用各自的端點、金鑰、工具及用量', async () => {
    const { cost } = require('../util/aiChat/ledger');
    const data = {
        compatible: response(),
        anthropic: { id: 'msg', type: 'message', role: 'assistant', model: 'claude-test', stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'abc', name: 'staySilent', input: {} }],
            usage: { input_tokens: 6, cache_read_input_tokens: 4, cache_creation_input_tokens: 2, output_tokens: 3 } },
        google: { candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model',
            parts: [{ functionCall: { name: 'staySilent', args: {} } }] } }],
        usageMetadata: { promptTokenCount: 10, cachedContentTokenCount: 4, candidatesTokenCount: 2, thoughtsTokenCount: 1, totalTokenCount: 13 } }
    };
    const keys = { anthropic: 'claude-key', google: 'gemini-key', compatible: 'other-key' };
    for (const provider of Object.keys(keys)) {
        const sent = [];
        const request = createSdkRequest({ post: async (url, body, opts) => {
            sent.push({ url, body, opts });
            return { data: data[provider] };
        } }, { keys, compatibleBaseUrl: 'https://example.org/v1' });
        const result = await request({ provider, model: 'test', tools, signal, messages: [{ role: 'user', content: '測試' }] });
        assert.equal(sent.length, 1);
        const { url, opts } = sent[0];
        assert.equal(opts.maxRedirects, 0);
        assert.equal(result.calls?.[0]?.name, 'staySilent', provider + JSON.stringify(result));
        if (provider === 'anthropic') {
            assert.equal(url, 'https://api.anthropic.com/v1/messages');
            assert.equal(opts.headers['x-api-key'], keys.anthropic);
            assert.ok(opts.headers['anthropic-version']);
            assert.equal(cost(result.usage, { ...price, cacheWrite: 3 }), 34);
        } else if (provider === 'google') {
            assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/test:generateContent');
            assert.equal(opts.headers['x-goog-api-key'], keys.google);
            assert.equal(result.usage.reasoning, 1);
        } else {
            assert.equal(url, 'https://example.org/v1/chat/completions');
            assert.equal(opts.headers.Authorization, 'Bearer other-key');
        }
        assert.equal(result.usage.cached, 4);
        assert.equal(result.usage.output, 3);
    }
});

test('E.4.1 Gemini 向量缺少用量時標為估算，未設定的相容端點不送出', async () => {
    const calls = [];
    const ask = createSdkRequest({ post: async (url, body) => {
        calls.push({ url, body });
        return { data: { embedding: { values: [0.1, 0.2] } } };
    } }, { keys: { google: 'fake', compatible: 'other' } });
    const result = await ask({ provider: 'google', signal, model: 'test', input: '字' });
    assert.deepEqual(result.vector, [0.1, 0.2]);
    assert.equal(result.usage.input, 3);
    assert.equal(result.usage.estimated, true);
    await assert.rejects(ask({ provider: 'compatible', model: 'test', signal }), /configuration/);
    assert.equal(calls.length, 1);
});

test('E.4.1 新供應商可獨立暫停，拒絕或用量不明不改送備援', async () => {
    const { createLedger } = require('../util/aiChat/ledger');
    let state;
    const ledger = createLedger({ update: async (_, fn) => (state = fn(structuredClone(state))) }, 8);
    for (const name of ['anthropic', 'google', 'compatible']) {
        await ledger.pause('provider-' + name, true);
        await assert.rejects(ledger.reserve({ ...job, providers: [name] }), /paused/);
        await ledger.pause('provider-' + name, false);
    }
    const keys = { google: 'fake', anthropic: 'fake' };
    let hits = 0;
    const ask = createSdkRequest({ post: async () => {
        hits++;
        return { data: { candidates: [{ finishReason: 'SAFETY' }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0 } } };
    } }, { keys });
    const params = { provider: 'google', signal, model: 'test', tools, messages: [{ role: 'user', content: '測試' }] };
    assert.equal((await ask(params)).error, 'refused');
    await assert.rejects(ask({ ...params, provider: 'anthropic' }), /usage/);
    assert.equal(hits, 2);
});

test('F DeepSeek SDK 傳送內嵌 PNG，純文字備援移除圖像', async () => {
    const image = Buffer.from('89504e470d0a1a0a', 'hex');
    const messages = [{ role: 'user', content: [{ type: 'image', image, mediaType: 'image/png' }] }];
    let body;
    const sdk = createSdkRequest({ post: async (_, data) => {
        body = data;
        return { data: response() };
    } }, { deepseekApiKey: 'fake' });
    await sdk({ provider: 'deepseek', model: 'deepseek-flash', messages, tools, signal });
    assert.match(JSON.stringify(body), /data:image\/png;base64,/);
    const provider = createProvider({ primaryModel: 'a', fallbackModel: 'b' }, async job => {
        if (job.model === 'a') throw { code: 'unavailable' };
        assert.match(job.messages[0].content, /不支援圖片/);
        return true;
    });
    assert.ok(await provider.run({ messages, signal, vision: r => r.model === 'a' }, (_, run) => run()));
});
