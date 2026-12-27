'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MessageFlags, PermissionFlagsBits: P, ChannelType } = require('discord.js');
const { createStoreRegistry } = require('../core/storeRegistry');
const { loadConfig } = require('../core/config');
const { createInteractionRouter } = require('../core/router');
const { buildCommandCatalog, registerCatalog } = require('../core/commandCatalog');
const { createManifest } = require('../src/features/aiChat');
const { summarize, details } = require('../util/aiChat/panelViews');

const signal = new AbortController().signal;
const buttons = payload => payload.components[0].components.filter(c => c.type === 1).flatMap(r => r.components);
const action = (payload, key) => buttons(payload).find(c => c.custom_id.endsWith(':' + key)).custom_id;

async function fixture(t, memory = false) {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'panels-'));
    t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
    const config = structuredClone(loadConfig());
    config.startup.aiChat.enabled = true;
    config.startup.aiChat.memoryEnabled = memory;
    config.startup.aiChat.ownerChannelId = '90';
    config.commands.about.provider = '9';
    config.log.channel = '91';
    const client = new EventEmitter();
    client.user = { id: '99' };
    client.guilds = { cache: new Map([['1', {}]]) };
    const rooms = new Map(), messages = new Map(), jobs = [], warnings = [];
    let next = 100;
    function room(id, guildId = '1') {
        const channel = {
            id, guildId, type: ChannelType.GuildText, guild: { members: { me: {} } },
            permissionsFor: () => ({ has: () => true }),
            permissionOverwrites: { cache: new Map([[guildId, { id: guildId, deny: new Set([P.ViewChannel]), allow: new Set() }]]) },
            messages: { fetch: async ({ message: key }) => {
                if (!messages.has(key)) throw Object.assign(new Error('deleted'), { code: 10008 });
                return messages.get(key);
            } },
            async send(payload) {
                const msg = { id: String(next++), payload, author: client.user, channelId: id, edits: 0,
                    async edit(data) { this.edits++; this.payload = data; },
                    async delete() { messages.delete(this.id); } };
                messages.set(msg.id, msg);
                return msg;
            }
        };
        rooms.set(id, channel);
        return channel;
    }
    for (const id of ['10','11','12','13','90','91']) room(id);
    room('40','4');
    client.channels = { cache: rooms, fetch: async id => rooms.get(id) };
    const store = createStoreRegistry({ dataRoot }).aiChat;
    const ctx = { signal, client, config, store: { aiChat: store }, logger: { warn: message => warnings.push(message) },
        scheduler: { register(job) { jobs.push(job); return { stop: async () => { job.stopped = true; } }; } } };
    const feature = createManifest(config);
    const catalog = buildCommandCatalog([feature], { adminCommandName: '管理' });
    const router = createInteractionRouter({ config });
    registerCatalog(router, catalog);
    await feature.start(ctx);
    t.after(() => feature.stop(ctx));
    function interaction(overrides = {}) {
        return { client, guildId: '1', channelId: '10', user: { id: '2' }, memberPermissions: { has: () => true },
            inGuild: () => true, isChatInputCommand() { return !this.customId; }, isButton() { return !this.values && !this.fields; },
            isAnySelectMenu() { return !!this.values; }, isModalSubmit() { return !!this.fields; },
            commandName: '管理', options: { getSubcommandGroup: () => 'ai-chat', getChannel: () => rooms.get('10') },
            async reply(payload) { this.payload = payload; this.flags = payload.flags; },
            async deferReply({ flags }) { this.deferred = true; this.flags = flags; },
            async editReply(payload) { this.payload = payload; },
            async showModal(modal) { this.modal = modal.toJSON(); }, ...overrides };
    }
    async function dispatch(overrides) {
        const i = interaction(overrides);
        await router.dispatch(i, ctx);
        if (!i.modal) assert.ok(i.flags & MessageFlags.Ephemeral);
        return i;
    }
    const tick = () => jobs.at(-1).run({ signal });
    const panel = async (key = '1') => messages.get((await store.read('panel-' + key)).message);
    return { ctx, dispatch, interaction, feature, catalog, router, jobs, rooms, messages, store, tick, panel, warnings };
}

test('D 啟用目錄、改名、命名空間與權限', async t => {
    const { catalog, router, dispatch, store, jobs } = await fixture(t);
    assert.deepEqual(catalog.commandJson.map(c => c.name), ['ai','管理']);
    assert.equal(catalog.commandJson[1].options[0].options[0].name, 'setup');
    assert.equal(jobs[0].immediate, true);
    for (const route of catalog.interactions) {
        assert.equal(route.access, { ai_admin: 'admin', ai_owner: 'provider', ai_self: 'public' }[route.id]);
        assert.throws(() => router.registerInteraction({ ...route, match: 'exact', id: route.id + ':abc' }));
    }
    await dispatch({ memberPermissions: { has: () => false } });
    assert.equal(await store.read('panel-1'), null);
    await dispatch({ commandName: 'ai', inGuild: () => false });
    assert.equal(await store.read('guild-1'), null);
});

test('D 頻道權限、同服兩位管理員、重啟、確認移除與舊面板', async t => {
    const { ctx, feature, dispatch, panel, rooms, store, jobs, tick } = await fixture(t);
    await dispatch();
    const message = await panel();
    assert.ok(message.payload.flags & MessageFlags.IsComponentsV2);
    assert.doesNotMatch(JSON.stringify(message.payload), /US\$/);
    const add = action(message.payload, 'add');
    const select = (id, user = '2') => dispatch({ message, customId: add, values: [id], user: { id: user } });
    rooms.get('13').permissionsFor = () => ({ has: () => false });
    for (const id of ['10','90','91','40','13']) await select(id);
    assert.equal(await store.read('guild-1'), null);
    await Promise.all([select('11'), select('12','3')]);
    assert.deepEqual((await store.read('guild-1')).channels.sort(), ['11','12']);
    await feature.stop(ctx);
    assert.ok(jobs[0].stopped);
    await feature.start(ctx);
    await dispatch({ message, customId: action(message.payload, 'pause') });
    assert.deepEqual((await store.read('ledger')).paused, ['guild-1']);
    await dispatch({ message, customId: action(message.payload, 'resume') });
    const confirm = await dispatch({ message, customId: action(message.payload,'remove'), values: ['12'] });
    const customId = action(confirm.payload,'confirm');
    await dispatch({ customId, user: { id: '4' } });
    assert.equal((await store.read('guild-1')).channels.length, 2);
    await dispatch({ customId });
    assert.deepEqual((await store.read('guild-1')).channels, ['11']);
    await dispatch();
    await select('12');
    assert.deepEqual((await store.read('guild-1')).channels, ['11']);
    const replacement = await panel();
    assert.notEqual(replacement.id, message.id);
    const result = await dispatch({ message: replacement, customId: action(replacement.payload, 'delete') });
    await dispatch({ customId: action(result.payload, 'confirm') });
    await tick();
    assert.deepEqual(await store.read('panel-1'), {});
    assert.deepEqual((await store.read('guild-1')).channels, ['11']);
});

test('D 個人面板綁定本人、模式持久化與刪除不放寬退出', async t => {
    const { dispatch, store } = await fixture(t);
    const self = async () => (await dispatch({ commandName: 'ai' })).payload;
    const token = action(await self(), 'out');
    await dispatch({ customId: token, guildId: '4' });
    await dispatch({ customId: token, user: { id: '3' } });
    assert.equal(await store.read('guild-1'), null);
    await dispatch({ customId: token });
    await store.write('ledger', { paused: [], entries: { a: { account: '1-2', amount: 20 }, b: { account: '1-3' } } });
    const confirm = await dispatch({ customId: action(await self(), 'leave') });
    assert.equal((await store.read('ledger')).entries.a.account, '1-2');
    await dispatch({ customId: action(confirm.payload, 'confirm') });
    assert.equal((await store.read('guild-1')).modes['2'], 'out');
    assert.deepEqual((await store.read('ledger')).entries, { a: { account: '1-removed', amount: 20 }, b: { account: '1-3' } });
});

test('D 擁有者私人頻道、緊急停用、Modal、類別及通知去重', async t => {
    const { dispatch, store, rooms, tick, panel, warnings, messages } = await fixture(t);
    const deny = rooms.get('90').permissionOverwrites.cache.get('1').deny;
    deny.clear();
    await tick();
    assert.equal(warnings.length, 1);
    assert.equal(messages.size, 0);
    deny.add(P.ViewChannel);
    await tick();
    const message = await panel('owner');
    assert.match(JSON.stringify(message.payload), /未設定/);
    const owner = { message, channelId: '90', user: { id: '9' } };
    const click = (name, extra) => dispatch({ ...owner, customId: action(message.payload, name), ...extra });
    const pauseId = action(message.payload, 'pause-global');
    await click('pause-global', { user: { id: '2' } });
    assert.equal(await store.read('ledger'), null);
    await dispatch({ ...owner, customId: pauseId });
    await dispatch({ ...owner, customId: pauseId });
    await click('pause-provider-deepseek');
    await click('kind', { values: ['pause-kind-learn'] });
    const { modal } = await click('guild');
    await dispatch({ ...owner, customId: modal.custom_id, fields: { getTextInputValue: k => k === 'guild' ? '1' : '暫停' } });
    assert.deepEqual((await store.read('ledger')).paused, ['global','provider-deepseek','kind-learn','ownerGuild-1']);
    await dispatch();
    const local = await panel();
    await dispatch({ message: local, customId: action(local.payload, 'pause') });
    await dispatch({ message: local, customId: action(local.payload, 'resume') });
    assert.ok((await store.read('ledger')).paused.includes('ownerGuild-1'));
    const { month, day } = require('../util/aiChat/ledger').period(Date.now());
    await store.update('ledger', state => {
        state.entries.a = { day, month, account: '1', channel: '11', provider: 'openai', kind: 'chat', amount: 8000000 };
        return state;
    });
    await tick();
    await tick();
    assert.equal(messages.size, 3);
    assert.match(JSON.stringify((await click('cost')).payload), /8\.000000/);
    await store.update('ledger', state => ({ ...state, entries: {} }));
    await tick();
    assert.equal(messages.size, 4);
    await message.delete();
    await tick();
    assert.notEqual((await panel('owner')).id, message.id);
});

test('D 面板保存失敗補償，保留原定位及原訊息', async t => {
    const { feature, ctx, interaction, dispatch, store, messages, panel } = await fixture(t);
    await dispatch();
    const original = await panel();
    await feature.stop(ctx);
    ctx.store.aiChat = { ...store, write: async () => { throw new Error('disk'); } };
    await feature.start(ctx);
    await assert.rejects(feature.commands[0].execute(interaction()), /disk/);
    assert.equal(messages.size, 1);
    assert.equal((await panel()).id, original.id);
});

test('D 主備故障、未結及估算明細分開顯示', () => {
    const health = new Map([['p',{ until: 10000 }],['b',{ until: 20000 }]]);
    const entries = { a: { month: '1970-01', account: '1-2', channel: '3', provider: 'openai', kind: 'teach', amount: 200,
        attempts: [{ model: 'b', fallback: true, success: false, amount: 200 }] } };
    const stats = summarize({ entries }, { primaryModel: 'p', fallbackModel: 'b', monthlyUsd: 8 }, health, 0);
    assert.ok(stats.alarms.includes('主備模型皆故障'));
    assert.equal(stats.failures, 1);
    assert.equal(stats.fallback, 1);
    assert.doesNotMatch(details(stats)[0], /1-2/);
});

test('D 匿名問題僅儲存類別，本服管理員私密查閱', async t => {
    const { dispatch, store, panel } = await fixture(t);
    await dispatch();
    const self = await dispatch({ commandName: 'ai' });
    const report = { customId: action(self.payload, 'report'), values: ['privacy'] };
    await dispatch(report);
    await dispatch(report);
    assert.deepEqual(await store.read('reports-1'), { privacy: 1 });
    const message = await panel();
    const customId = action(message.payload, 'reports');
    const reply = await dispatch({ message, customId });
    assert.match(JSON.stringify(reply.payload), /隱私疑慮\s+1/);
    assert.doesNotMatch(JSON.stringify(message.payload), /隱私疑慮/);
});

test('D 失權不提供頻道背景，移除後不再讀取名稱主題', async t => {
    const { store } = await fixture(t);
    const access = require('../util/aiChat/access').createAccess(store, { cancel() {} });
    await access.channel(1, 11, true);
    const channel = { id: '11', guildId: '1', name: '遊戲', topic: '合成', readable: true };
    const read = authorized => access.background(1, 11, () => channel, authorized);
    assert.equal(await read(false), null);
    assert.deepEqual(await read(true), { name: '遊戲', topic: '合成' });
    channel.readable = false;
    assert.equal(await read(true), null);
    await access.channel(1, 11, false);
    channel.readable = true;
    assert.equal(await read(true), null);
});

test('D 私密確認過期及模式變更後失效，刪除並退出只收緊模式', async t => {
    const { ctx, interaction, store } = await fixture(t);
    let time = 0;
    const service = require('../util/aiChat/service').createService(ctx);
    const panels = require('../util/aiChat/panels').createPanels(ctx, service, () => time);
    const open = async customId => {
        const i = interaction({ customId });
        await panels.execute(i, 'self');
        return i.payload;
    };
    const expired = action(await open(), 'out');
    time += 300001;
    await open(expired);
    assert.equal(await store.read('guild-1'), null);
    const pending = action(await open(action(await open(), 'leave')), 'confirm');
    await open(action(await open(), 'out'));
    await open(action(await open(), 'normal'));
    await open(pending);
    assert.equal((await store.read('guild-1')).modes['2'], 'normal');
    await open(action(await open(action(await open(), 'leave')), 'confirm'));
    assert.equal((await store.read('guild-1')).modes['2'], 'live');
    await panels.stop();
    await service.stop();
});

test('D 合併刷新、失權與恢復、已刪面板不自動重建', async t => {
    const { dispatch, rooms, panel, tick, store, warnings } = await fixture(t);
    await dispatch();
    const message = await panel();
    await dispatch({ message, customId: action(message.payload,'add'), values: ['11'] });
    const before = message.edits;
    await tick();
    assert.equal(message.edits, before);
    const original = rooms.get('11').permissionsFor;
    rooms.get('11').permissionsFor = () => ({ has: () => false });
    await tick();
    assert.match(JSON.stringify(message.payload), /無法存取/);
    rooms.get('11').permissionsFor = original;
    await tick();
    assert.doesNotMatch(JSON.stringify(message.payload), /無法存取/);
    await message.delete();
    await store.write('ledger', { entries: {}, paused: ['global'] });
    await tick();
    assert.equal(warnings.length, 1);
    assert.equal(await panel(), undefined);
    assert.deepEqual((await store.read('guild-1')).channels, ['11']);
});

test('D 擁有者指定暫停不得由管理員覆蓋，排程取消不建立面板', async t => {
    const { store, jobs, messages } = await fixture(t);
    await assert.rejects(jobs[0].run({ signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.equal(messages.size, 0);
    const ledger = require('../util/aiChat/ledger').createLedger(store, 8);
    await ledger.pause('ownerGuild-1', true);
    await ledger.pause('guild-1', false);
    const job = { guild: '1', kind: 'chat', channelId: '11', maximum: 1 };
    await assert.rejects(ledger.reserve(job), /paused/);
    await ledger.reserve({ ...job, guild: '2' });
});

test('D 三類面板及私密子卡沿用設定側色、獨立標題及卡內操作列', async t => {
    const { ctx, dispatch, panel, tick } = await fixture(t);
    await dispatch();
    await tick();
    const self = await dispatch({ commandName: 'ai' });
    const confirm = await dispatch({ customId: action(self.payload, 'erase') });
    for (const payload of [(await panel()).payload, (await panel('owner')).payload, self.payload, confirm.payload]) {
        assert.equal(payload.components.length, 1);
        const [card] = payload.components;
        const rows = card.components.filter(c => c.type === 1);
        assert.equal(card.accent_color, ctx.config.embed.color.default);
        assert.match(card.components[0].content, /^### .+ ┃ [^\n]+$/);
        assert.ok(card.components[1].content);
        assert.ok(rows.length && rows.every(r => r.type === 1));
    }
});

test('D 三類主面板的附註位於操作列與分隔線之後', async t => {
    const { dispatch, panel, tick } = await fixture(t);
    await dispatch();
    await tick();
    const self = await dispatch({ commandName: 'ai' });
    for (const payload of [(await panel()).payload, (await panel('owner')).payload, self.payload]) {
        const items = payload.components[0].components;
        assert.equal(items.at(-3).type, 1);
        assert.deepEqual(items.at(-2), { type: 14, divider: true });
        assert.match(items.at(-1).content, payload === self.payload ? /^-# 授權成員/ : /^-# .*更新於/);
        assert.ok(items.slice(0, -1).every(item => !item.content?.includes('-# ')));
    }
});

test('G 私密面板綁定使用者，管理釘選及本人撤銷', async t => {
    const { dispatch, panel, store } = await fixture(t, true);
    await dispatch();
    await store.update('guild-1', () => ({ modes: {}, channels: ['11'], memories: [
        { key: 'k1', version: 1, summary: '雨傘日', sources: [{ author: '2', channel: '11', time: 1 }] }
    ] }));
    const message = await panel();
    const list = await dispatch({ message, customId: action(message.payload, 'memories') });
    const pin = action(list.payload, 'mPin');
    await dispatch({ customId: pin, user: { id: '3' } });
    assert.ok(!(await store.read('guild-1')).memories[0].pinned);
    const pinned = await dispatch({ customId: pin });
    assert.match(JSON.stringify(pinned.payload), /已釘選.*解除釘選/);
    assert.ok((await store.read('guild-1')).memories[0].pinned);
    const me = await dispatch({ commandName: 'ai' });
    const own = await dispatch({ customId: action(me.payload, 'memories') });
    const empty = await dispatch({ customId: action(own.payload, 'mRevoke') });
    assert.match(JSON.stringify(empty.payload), /已撤銷.*沒有符合.*返回隱私設定/);
    assert.deepEqual((await store.read('guild-1')).memories, []);
});

test('G 兩個記憶選單每頁 25 筆，選取後核對版本及操作目標', async t => {
    const { dispatch, panel, store } = await fixture(t, true);
    await dispatch();
    await store.update('guild-1', () => ({ modes: {}, channels: ['11'], memories: Array.from({ length: 27 }, (_, n) => ({
        key: 'k' + n, version: 1, summary: '內容' + n, sources: [{ author: '2', channel: '11', time: 1 }]
    })) }));
    const message = await panel();
    const select = i => buttons(i.payload).find(c => c.custom_id.endsWith(':mPick'));
    for (const mine of [false, true]) {
        const home = mine ? await dispatch({ commandName: 'ai' }) : message;
        const first = await dispatch({ message, customId: action(home.payload, 'memories') });
        assert.equal(select(first).options.length, 25);
        const last = await dispatch({ customId: action(first.payload, 'mNext') });
        assert.equal(select(last).options.length, 2);
        const view = await dispatch({ customId: select(last).custom_id, values: ['k26'] });
        assert.ok(select(view).options.find(o => o.value === 'k26').default);
        if (mine) {
            await store.update('guild-1', state => { state.memories[26].version++; return state; });
            const stale = await dispatch({ customId: select(view).custom_id, values: ['k26'] });
            assert.ok(!select(stale));
        } else {
            await dispatch({ customId: action(view.payload, 'mPin') });
            assert.equal((await store.read('guild-1')).memories[26].pinned, true);
        }
    }
});

test('G 右鍵單次確認沿用私密面板，直接查閱教導並返回設定', async t => {
    const { ctx, interaction, store } = await fixture(t, true);
    await store.write('guild-1', { modes: { 2: 'live' }, channels: ['11'], memories: [] });
    const item = {};
    const panels = require('../util/aiChat/panels').createPanels(ctx, {
        memory: { read: () => store.read('guild-1') },
        teaching: { prepare: async () => ({ once: true, item, channel: '10' }), review: async () => '已收錄群體知識。' }
    });
    const start = interaction({});
    await panels.execute(start, 'teach');
    assert.ok(start.flags & MessageFlags.Ephemeral);
    let payload = start.payload;
    for (const key of ['agree', 'memories', 'home']) {
        const i = interaction({ customId: action(payload, key), message: { flags: { has: flag => flag === MessageFlags.Ephemeral } },
            async deferUpdate() { this.updated = true; this.deferred = true; } });
        await panels.execute(i, 'self');
        assert.equal(i.updated, true);
        assert.equal(i.flags, undefined);
        payload = i.payload;
        if (key === 'agree') assert.match(JSON.stringify(payload), /教導結果.*已收錄群體知識/);
    }
    assert.match(JSON.stringify(payload), /我的 AI 隱私/);
});

test('J.1 向量故障與恢復、未結延遲告警、快取不重複計入輸入', () => {
    const now = Date.UTC(2026, 11, 16);
    const settings = { monthlyUsd: 8, embeddingModel: 'v' };
    const a = { month: '2026-12', time: now, amount: 10, account: '1-4', kind: 'teach', channel: '2' };
    const attempts = [{ input: 3, output: 1, cached: 2, amount: 5, model: 'p', success: true }];
    const entries = { a: { ...a, pending: true }, b: { ...a, attempts: attempts.concat(attempts) } };
    const stats = summarize({ entries }, settings, new Map([['v',{ until: now + 60000 }]]), now);
    assert.deepEqual(stats.alarms, ['向量模型故障']);
    assert.match(details(stats).join(' '), /6／2／4/);
    const overdue = summarize({ entries }, settings, new Map(), now + 180000, new Set(['v']));
    assert.deepEqual(overdue.alarms, ['有未結預留']);
    assert.match(overdue.models[2], /正常/);
    assert.equal(overdue.models[0], '未設定');
});

test('J.1 主備同一模型只計一次故障，日額用完顯示重置時間，跨日恢復', () => {
    const now = Date.parse('2026-12-02T03:59:59+08:00');
    const settings = { monthlyUsd: 8, primaryModel: 'p', fallbackModel: 'p' };
    const entries = { a: { month: '2026-12', day: '2026-12-01', amount: 400000 } };
    const stats = summarize({ entries }, settings, new Map([['p', { until: now + 60000 }]]), now);
    assert.deepEqual(stats.alarms, ['主備模型皆故障','日額用完']);
    assert.match(stats.retry, /日額重置/);
    assert.deepEqual(summarize({ entries }, settings, new Map(), now + 1000).alarms, []);
});

test('管理員分頻道切換自動學習與三類來源，清除舊定位並拒絕其他操作者', async t => {
    const { ctx, dispatch, store, panel } = await fixture(t, true);
    ctx.config.startup.aiChat.learningEnabled = true;
    await dispatch();
    const message = await panel();
    for (const id of ['11','12']) await dispatch({ message, customId: action(message.payload,'add'), values: [id] });
    const state = () => store.read('guild-1');
    const initial = { enabled: true, text: true, tagged: true, untagged: false };
    assert.deepEqual((await state()).learningOptions[11],initial);
    await store.update('guild-1', s => ({ ...s, learning: { 11: { items: [{}], since: 1 } } }));
    let view = await dispatch({ message, customId: action(message.payload,'learning'), values: ['11'] });
    await dispatch({ customId: action(view.payload,'learn-text'), user: { id: '3' } });
    assert.equal((await state()).learningOptions[11].text,true);
    for (const field of ['text','tagged','untagged','enabled']) {
        view = await dispatch({ customId: action(view.payload,'learn-' + field), message: { flags: { has: () => true } },
            async deferUpdate() { this.flags = MessageFlags.Ephemeral; } });
    }
    const after = await state();
    assert.deepEqual(after.learningOptions[11],{ enabled: false, text: false, tagged: false, untagged: true });
    assert.deepEqual(after.learningOptions[12],initial);
    assert.equal(after.learning[11], undefined);
});
