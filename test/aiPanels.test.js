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

async function fixture(t, memory = false, settings = {}) {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'panels-'));
    t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
    const config = structuredClone(loadConfig());
    config.startup.aiChat.enabled = true;
    config.startup.aiChat.memoryEnabled = memory;
    config.startup.aiChat.ownerChannelId = '90';
    Object.assign(config.startup.aiChat,settings);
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
        scheduler: { scheduleDeadline(job) { jobs.push(job); return { stop() {}, reschedule() {} }; },
            register(job) { jobs.push(job); return { stop: async () => { job.stopped = true; } }; } } };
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
    assert.deepEqual(catalog.interactions.filter(r => r.id === 'ai_owner').map(r => r.kind).sort(),['button','select']);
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
    assert.deepEqual(message.payload.allowedMentions, { parse: [] });
    assert.match(message.payload.components[0].components[1].content, /^讓 <@99> /);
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
    assert.doesNotMatch(JSON.stringify(replacement.payload), /問題回報|移除面板/);
    for (const old of ['delete','reports']) {
        await dispatch({ message: replacement, customId: action(replacement.payload,'refresh').replace('refresh',old) });
    }
    await tick();
    assert.equal(await panel(), replacement);
    assert.deepEqual((await store.read('guild-1')).channels, ['11']);
});

test('D 個人面板綁定本人、模式持久化與刪除不放寬退出', async t => {
    const { dispatch, store } = await fixture(t);
    await store.write('guild-1',{ channels:['11'],modes:{} });
    const self = async () => (await dispatch({ commandName: 'ai' })).payload;
    const initial = await self();
    assert.deepEqual(buttons(initial).slice(1).map(b => b.label), ['完全參與','即時對話','完全退出','刪除本頻道資料','刪除本伺服器資料']);
    assert.deepEqual(buttons(initial).slice(1,4).map(b => b.style),[3,2,2]);
    const token = action(initial, 'out');
    await dispatch({ customId: token, guildId: '4' });
    await dispatch({ customId: token, user: { id: '3' } });
    assert.equal((await store.read('guild-1')).channelModes,undefined);
    await dispatch({ customId: token });
    await store.write('ledger', { paused: [], entries: { a: { account: '1-2', amount: 20 }, b: { account: '1-3' } } });
    const stale = action(await self(), 'erase').replace(':erase',':leave');
    const rejected = await dispatch({ customId: stale });
    assert.doesNotMatch(JSON.stringify(rejected.payload),/確認刪除/);
    const confirm = await dispatch({ customId: action(await self(), 'erase') });
    assert.doesNotMatch(JSON.stringify(confirm.payload),/帳務|刪除後的模式|退出學習/);
    assert.equal((await store.read('ledger')).entries.a.account, '1-2');
    await dispatch({ customId: action(confirm.payload, 'confirm') });
    assert.equal((await store.read('guild-1')).channelModes[11]['2'], 'out');
    assert.deepEqual((await store.read('ledger')).entries, { a: { account: '1-removed', amount: 20 }, b: { account: '1-3' } });
});

test('D 擁有者私人頻道、緊急停用、伺服器選單、類別及通知去重', async t => {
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
    assert.ok(buttons(message.payload).some(b => b.label === '暫停 DeepSeek'));
    await click('pause-provider-deepseek');
    assert.ok(buttons(message.payload).some(b => b.label === '恢復 DeepSeek'));
    const work = await click('work');
    assert.equal(buttons(work.payload).length,7);
    const other = await click('work');
    const changed = await dispatch({ ...owner, customId: action(work.payload,'work-learn') });
    const refreshed = await dispatch({ ...owner, customId: action(other.payload,'work-learn') });
    assert.equal(buttons(refreshed.payload)[1].style,2);
    assert.equal(buttons(changed.payload)[1].style,2);
    assert.match(JSON.stringify((await click('cost')).payload),/本月尚無費用紀錄/);
    const server = await click('guild');
    await dispatch({ ...owner, customId: action(server.payload,'switch') });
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
    assert.doesNotMatch(JSON.stringify(details(stats)), /1-2/);
});

test('J.1.5 移除匿名回報，舊操作不再寫入或顯示統計', async t => {
    const { dispatch, store, panel } = await fixture(t);
    await dispatch();
    const self = await dispatch({ commandName: 'ai' });
    const report = { customId: action(self.payload, 'erase').replace(':erase', ':report'), values: ['privacy'] };
    assert.doesNotMatch(JSON.stringify(self.payload), /匿名回報|:report/);
    await store.write('reports-1', { privacy: 1 });
    await dispatch(report);
    assert.deepEqual(await store.read('reports-1'), { privacy: 1 });
    const message = await panel();
    const customId = action(message.payload, 'refresh');
    const reply = await dispatch({ message, customId });
    assert.doesNotMatch(JSON.stringify(reply.payload), /隱私疑慮\s+1/);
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

test('D 私密確認過期及模式變更後失效，刪除不改變模式', async t => {
    const { ctx, interaction, store } = await fixture(t);
    await store.write('guild-1',{ channels:['11'],modes:{} });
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
    assert.equal((await store.read('guild-1')).channelModes,undefined);
    const pending = action(await open(action(await open(), 'erase')), 'confirm');
    await open(action(await open(), 'out'));
    await open(action(await open(), 'normal'));
    await open(pending);
    assert.equal((await store.read('guild-1')).channelModes[11]['2'], 'normal');
    await open(action(await open(action(await open(), 'erase')), 'confirm'));
    assert.equal((await store.read('guild-1')).channelModes[11]['2'], 'normal');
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
        assert.match(items.at(-1).content, /^-# .*更新於/);
        assert.ok(items.slice(0, -1).every(item => !item.content?.includes('-# ')));
    }
});

test('G 私密面板綁定使用者，管理保護及本人撤銷', async t => {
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
    assert.match(JSON.stringify(pinned.payload), /已保護/);
    assert.ok((await store.read('guild-1')).memories[0].pinned);
    const me = await dispatch({ commandName: 'ai' });
    const own = await dispatch({ customId: action(me.payload, 'memories') });
    const empty = await dispatch({ customId: action(own.payload, 'mRevoke') });
    assert.match(JSON.stringify(empty.payload), /已撤銷.*目前沒有.*返回隱私設定/);
    assert.deepEqual((await store.read('guild-1')).memories, []);
});

test('G 兩個記憶選單每頁 25 筆，選取後核對版本及操作目標', async t => {
    const { dispatch, panel, store } = await fixture(t, true);
    await dispatch();
    await store.update('guild-1', () => ({ modes: {}, channels: ['11'], memories: Array.from({ length: 27 }, (_, n) => ({
        key: 'k' + n, version: 1, summary: n === 0 ? '範例```文字' : '內容' + n, sources: [{ author: '2', channel: '11', time: 1 }]
    })) }));
    const message = await panel();
    const select = i => buttons(i.payload).find(c => c.custom_id.endsWith(':mPick'));
    for (const mine of [false, true]) {
        const home = mine ? await dispatch({ commandName: 'ai' }) : message;
        const first = await dispatch({ message, customId: action(home.payload, 'memories') });
        assert.equal(select(first).options.length, 25);
        if (!mine) assert.equal(first.payload.components[0].components[12].content.split('```').length,3);
        assert.equal(select(first).options[2].label,'03. 內容2');
        const last = await dispatch({ customId: action(first.payload, 'mNext') });
        assert.equal(select(last).options.length, 2);
        const view = await dispatch({ customId: select(last).custom_id, values: ['k26'] });
        assert.ok(select(view).options.find(o => o.value === 'k26').default);
        if (mine) {
            assert.match(JSON.stringify(view.payload),/- 來源：<#11> [|] `未保護`/);
            await store.update('guild-1', state => { state.memories[26].version++; return state; });
            const stale = await dispatch({ customId: select(view).custom_id, values: ['k26'] });
            assert.ok(!select(stale));
        } else {
            const parts = view.payload.components[0].components;
            assert.deepEqual(parts.map(c => c.type),[10,10,14,10,14,10,1,14,10,1,1,14,10,1,14,1,14,10]);
            assert.equal(parts[0].content,'### 🤖 ┃ MiYako 群體記憶設定');
            assert.equal(parts[1].content,'查看及管理 <@99> 在指定頻道收錄的群體記憶。');
            assert.match(parts[3].content,/功能說明.*保護：.*編輯：.*刪除：.*清空本頻道記憶：/s);
            assert.equal(parts[13].components[0].label,'保護');
            assert.equal(parts[8].content,'**記憶清單 (第 2/2 頁)**');
            assert.equal(parts[12].content,'**記憶內容**\n```\n內容26\n```\n- 狀態：`成員教導` | `未保護`');
            assert.match(parts.at(-1).content,/^-# 更新於 <t:\d+:R>$/);
            assert.deepEqual(view.payload.allowedMentions,{ parse: [] });
            const pinned = await dispatch({ customId: action(view.payload, 'mPin') });
            assert.equal(pinned.payload.components[0].components[5].content,'**目前頻道**\n- 狀態：`已收錄 27 筆` | `已保護 1 筆`');
            assert.equal(pinned.payload.components[0].components[12].content,'**記憶內容**\n```\n內容26\n```\n- 狀態：`成員教導` | `已保護`');
            assert.equal((await store.read('guild-1')).memories[26].pinned, true);
            const unpinned = await dispatch({ customId: action(pinned.payload, 'mPin') });
            assert.equal(unpinned.payload.components[0].components[5].content,'**目前頻道**\n- 狀態：`已收錄 27 筆` | `已保護 0 筆`');
        }
    }
});

test('J.1.9 首次開啟教導、取消刪除及即時對話刪除後保留模式', async t => {
    const { dispatch, store, ctx } = await fixture(t,true);
    await store.write('guild-1',{ channels:['11'],modes:{} });
    ctx.client.user.username = '宮子';
    let view = (await dispatch({ commandName: 'ai' })).payload;
    const click = async name => { view = (await dispatch({ customId: action(view,name) })).payload; };
    assert.equal(view.components[0].components[0].content,'### 🤖 ┃ 宮子 我的 AI 隱私');
    assert.doesNotMatch(JSON.stringify(view),/本頻道接話模式|教導上限|每日 5 次/);
    assert.match(JSON.stringify(view),/撤銷你對個別記憶的貢獻.*刪除後相關資料將無法復原/);
    assert.deepEqual(view.allowedMentions,{ parse: [] });
    await click('memories');
    assert.match(JSON.stringify(view),/目前沒有你參與建立/);
    assert.deepEqual(buttons(view).map(b => b.label),['返回隱私設定']);
    await click('home');
    await click('live');
    await click('erase');
    await click('home');
    assert.equal((await store.read('guild-1')).channelModes[11]['2'],'live');
    await click('erase');
    await click('confirm');
    assert.equal((await store.read('guild-1')).channelModes[11]['2'],'live');
    assert.deepEqual(buttons(view).slice(1,4).map(b => b.style),[2,3,2]);
});

test('J.1.9 單次教導取消與逾時不送審', async t => {
    const { ctx, interaction } = await fixture(t,true);
    let time = 0, calls = 0;
    const item = {};
    const panels = require('../util/aiChat/panels').createPanels(ctx, {
        teaching: { prepare: async () => ({ once: true, item, channel: '10', expires: 60000 }),
            review: async () => { calls++; } }
    }, () => time);
    for (const key of ['cancel','agree']) {
        const start = interaction();
        await panels.execute(start,'teach');
        assert.match(JSON.stringify(start.payload),/確認期限至 <t:60:R>/);
        if (key === 'agree') time = 60000;
        const i = interaction({ customId: action(start.payload,key) });
        await panels.execute(i,'self');
        if (key === 'cancel') assert.match(JSON.stringify(i.payload),/已取消/);
    }
    assert.equal(calls,0);
});

test('G 右鍵單次確認沿用私密面板，直接查閱教導並返回設定', async t => {
    const { ctx, interaction, store } = await fixture(t, true);
    await store.write('guild-1', { modes: { 2: 'live' }, channels: ['10'], memories: [] });
    const item = {};
    const panels = require('../util/aiChat/panels').createPanels(ctx, {
        memory: { read: () => store.read('guild-1') },
        teaching: { prepare: async () => ({ once: true, item, channel: '10', expires: Date.now() + 60000 }), review: async () => '已收錄群體知識。' }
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
    const usage = details(stats).items.find(g => g.model === 'p');
    assert.deepEqual([usage.input,usage.output,usage.cached],[6,2,4]);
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

test('管理員分頻道切換學習與三類來源，清除舊定位並拒絕其他操作者', async t => {
    const { ctx, dispatch, store, panel } = await fixture(t, true);
    ctx.config.startup.aiChat.learningEnabled = true;
    await dispatch();
    const message = await panel();
    for (const id of ['11','12']) await dispatch({ message, customId: action(message.payload,'add'), values: [id] });
    assert.deepEqual(buttons(message.payload).filter(c => c.type === 2).map(c => c.label),
        ['接話模式設定','學習設定','群體記憶設定','群體語氣設定','暫停本伺服器','重新整理']);
    const state = () => store.read('guild-1');
    const initial = { text: true, tagged: true, untagged: false };
    assert.deepEqual((await state()).learningOptions[11],initial);
    await store.update('guild-1', s => ({ ...s, learning: { 11: { items: [{}], since: 1 } } }));
    ctx.client.user.username = '宮子';
    Object.assign(ctx.config.startup.aiChat, { learningIntervalMinutes: 10, learningMinMessages: 2, learningMessageCount: 3 });
    let view = await dispatch({ message, customId: action(message.payload,'learning') });
    const parts = view.payload.components[0].components;
    assert.deepEqual(parts.map(c => c.type),[10,10,14,10,14,10,14,10,1,1,14,10]);
    assert.equal(parts[0].content,'### 🤖 ┃ 宮子 學習設定');
    assert.match(parts[3].content,/學習來源說明.*提及 宮子 的附件：標記 <@99>/s);
    assert.match(parts[5].content,/學習進度 \(累積中\).*待學習訊息：`1 則`.*數量門檻：`3 則`.*時間門檻：`10 分鐘 \(且至少需 2 則\)`/s);
    assert.deepEqual(parts[9].components.map(b => b.label),['文字與預覽','提及 宮子 的附件','未提及 宮子 的附件']);
    assert.match(parts.at(-1).content,/^-# 更新於 <t:\d+:R>$/);
    assert.deepEqual(view.payload.allowedMentions,{ parse: [] });
    for (const value of ['12','11']) {
        view = await dispatch({ customId: action(view.payload,'learn-pick'), values: [value],
            message: { flags: { has: () => true } }, async deferUpdate() { this.flags = MessageFlags.Ephemeral; } });
        assert.ok(JSON.stringify(view.payload).includes('待學習訊息：`' + (value === '11' ? 1 : 0) + ' 則`'));
    }
    await dispatch({ customId: action(view.payload,'learn-text'), user: { id: '3' } });
    assert.equal((await state()).learningOptions[11].text,true);
    for (const field of ['text','tagged','untagged']) {
        view = await dispatch({ customId: action(view.payload,'learn-' + field), message: { flags: { has: () => true } },
            async deferUpdate() { this.flags = MessageFlags.Ephemeral; } });
    }
    assert.equal(buttons(view.payload).filter(c => c.type === 2).length,3);
    assert.doesNotMatch(JSON.stringify(view.payload),/learn-enabled| · 開| · 關/);
    const after = await state();
    assert.deepEqual(after.learningOptions[11],{ text: false, tagged: false, untagged: true });
    assert.deepEqual(after.learningOptions[12],initial);
    assert.equal(after.learning[11], undefined);
});

test('J.1.5 候選頻道分頁、清理失權頻道與數量上限', async t => {
    const { dispatch, rooms, panel } = await fixture(t);
    await dispatch();
    const message = await panel();
    const menu = key => buttons(message.payload).find(c => c.custom_id.endsWith(':' + key));
    const click = (key, value) => dispatch({ message, customId: menu(key).custom_id, values: value && [value] });
    rooms.get('11').name = 'restricted';
    rooms.get('12').name = 'public';
    rooms.get('12').guild.roles = { everyone: {} };
    await click('refresh');
    assert.deepEqual(menu('add').options.map(o => o.label), ['#restricted','#public','#13']);
    assert.deepEqual(menu('add').options.map(o => o.value), ['11','12','13']);
    assert.ok(menu('remove').disabled);
    for (let n = 200; n < 225; n++) rooms.set(String(n), { ...rooms.get('11'), id: String(n) });
    await click('refresh');
    assert.equal(menu('add').options.length,25);
    await click('page-1');
    assert.equal(menu('add').options.length,3);
    await click('page-0');
    await click('add','11');
    assert.ok(!menu('add').options.some(o => o.value === '11'));
    assert.equal(menu('remove').options[0].label,'#restricted');
    rooms.delete('11');
    await click('add','12');
    await click('add','13');
    assert.ok(menu('add').disabled);
    assert.deepEqual(menu('remove').options.map(o => o.value), ['11','12','13']);
    const confirm = await click('remove','11');
    await dispatch({ customId: action(confirm.payload,'confirm') });
    assert.equal(menu('add').disabled,false);
});

test('J.1.7 頻道模式、舊操作與重啟隔離', async t => {
    const { dispatch, panel, store, ctx, feature } = await fixture(t);
    await dispatch();
    const message = await panel();
    for (const id of ['11','12']) await dispatch({ message, customId: action(message.payload,'add'), values: [id] });
    ctx.client.user.username = '宮子';
    const open = () => dispatch({ message, customId: action(message.payload,'trigger') });
    const choose = (view, field, extra = {}) => dispatch({ customId: action(view.payload,'trigger-' + field),
        message: { flags: { has: () => true } },
        async deferUpdate() { this.deferred = true; this.updated = true; this.flags = MessageFlags.Ephemeral; }, ...extra });
    let view = await open();
    const items = view.payload.components[0].components;
    assert.deepEqual(items.map(c => c.type),[10,10,14,10,14,10,1,1,14,10]);
    assert.equal(items[0].content,'### 🤖 ┃ 宮子 接話模式設定');
    assert.equal(items[1].content,'選擇 <@99> 在指定頻道參與對話的方式。');
    assert.equal(items[3].content,'**模式介紹**\n- 僅限提及：只回應直接標記 <@99> 的對話\n- 對話延續：也回應對 宮子 的回覆及延續話題\n- 自主接話：也可主動加入一般對話');
    assert.equal(items[5].content,'**目前頻道**\n> 切換模式會清空本頻道的短期上下文。\n> 選擇「僅限提及」也會暫停學習與上下文恢復，並清除待學習訊息定位。');
    assert.match(items.at(-1).content,/^-# 更新於 <t:\d+:R>$/);
    assert.deepEqual(view.payload.allowedMentions,{ parse: [] });
    const current = () => buttons(view.payload).filter(c => c.style === 3 && !c.disabled).map(c => c.label);
    const states = () => buttons(view.payload).filter(c => c.type === 2).map(c => [c.style,c.disabled]);
    assert.deepEqual(states(),[[3,true],[3,true],[3,false]]);
    await choose(await open(),'mention');
    assert.deepEqual(current(),['自主接話']);
    const old = await open();
    await choose(view,'mention',{ memberPermissions: { has: () => false } });
    await choose(view,'mention',{ user: { id: '3' } });
    await choose(view,'auto',{ customId: action(view.payload,'trigger-auto').replace('-auto','-invalid') });
    view = await open();
    assert.deepEqual(current(),['自主接話']);
    view = await choose(view,'auto');
    assert.deepEqual(states(),[[3,true],[3,false],[2,false]]);
    assert.ok(view.updated);
    assert.match(JSON.stringify(message.payload), /對話延續 0\/0 則/);
    assert.match(JSON.stringify((await choose(old,'auto')).payload), /已載入最新設定/);
    await store.update('guild-1', state => ({ ...state, learning: { 11: { items: [] }, 12: { items: [] } } }));
    view = await choose(view,'pick',{ values: ['12'] });
    assert.deepEqual(current(),['自主接話']);
    view = await choose(view,'auto');
    view = await choose(view,'conversation');
    assert.deepEqual(states(),[[3,false],[2,false],[2,false]]);
    assert.deepEqual(current(),['僅限提及']);
    const saved = await store.read('guild-1');
    assert.deepEqual(saved.learning,{ 11: { items: [] } });
    assert.deepEqual(saved.chatTriggers,{ 11: 'conversation', 12: 'mention' });
    await feature.stop(ctx);
    await feature.start(ctx);
    view = await open();
    assert.deepEqual(current(),['對話延續']);
    view = await choose(view,'pick',{ values: ['12'] });
    assert.deepEqual(current(),['僅限提及']);
    view = await choose(view,'auto');
    assert.deepEqual(current(),['自主接話']);
});

test('J.1.7 群體記憶切換、刪除及清空僅作用於目前頻道', async t => {
    const { dispatch, panel, store } = await fixture(t,true);
    await dispatch();
    const message = await panel();
    const memories = ['11','12','12'].map((channel,index) => ({ key: 'k' + index, version: 1,
        summary: '條目' + index, shared: true, sources: [{ channel, author: '2', time: 1 }] }));
    await store.write('guild-1',{ channels: ['11','12'], modes: {}, memories });
    let view = await dispatch({ message, customId: action(message.payload,'memories') });
    const click = (name,values) => dispatch({ customId: action(view.payload,name), values });
    assert.doesNotMatch(JSON.stringify(view.payload),/條目1|清空全服/);
    const clear = () => buttons(view.payload).find(c => c.custom_id.endsWith(':mAll'));
    assert.equal(clear().label,'清除搜尋');
    assert.equal(clear().style,2);
    assert.equal(clear().disabled,true);
    const { modal } = await click('mSearch');
    view = await dispatch({ customId: modal.custom_id, fields: { getTextInputValue: () => '無匹配' } });
    assert.match(JSON.stringify(view.payload),/搜尋結果：`0 筆`.*沒有符合的記憶/);
    assert.equal(clear().disabled,false);
    view = await click('mAll');
    assert.equal(clear().disabled,true);
    assert.match(JSON.stringify(view.payload),/條目0/);
    assert.doesNotMatch(JSON.stringify(view.payload),/搜尋結果/);
    const old = action(view.payload,'mPin');
    view = await click('mChannel',['12']);
    await dispatch({ customId: old });
    assert.doesNotMatch(JSON.stringify(view.payload),/條目0/);
    const edit = await click('mEdit');
    assert.equal(edit.modal.title,'編輯群體記憶');
    view = await dispatch({ customId:edit.modal.custom_id, fields:{ getTextInputValue: () => '已更新的群體知識' } });
    assert.match(JSON.stringify(view.payload),/已更新記憶內容/);
    view = await click('mDelete');
    assert.match(JSON.stringify(view.payload),/確認刪除記憶.*已更新的群體知識.*無法復原.*更新於/s);
    view = await click('mBack');
    view = await click('mDelete');
    assert.equal((await store.read('guild-1')).memories.length,3);
    view = await click('mConfirm');
    assert.equal((await store.read('guild-1')).memories.length,2);
    view = await click('mRoom');
    assert.match(JSON.stringify(view.payload),/確認清空記憶.*群體語氣.*更新於/s);
    view = await click('mConfirm');
    assert.match(JSON.stringify(view.payload),/本頻道尚未收錄記憶/);
    assert.deepEqual((await store.read('guild-1')).memories,[memories[0]]);
});

test('J.1.7 常駐面板按頻道列出今日與本月用量，分開設定與維護操作', () => {
    const { guildView } = require('../util/aiChat/panelViews');
    const entry = (channel,kind,day) => ({ channel,kind,day,count: true,account: '1-2' });
    const stats = { now: 1000, day: 'today', paused: [], chatProviders: [], alarms: [], retryNotice: '', reset: 72000000, monthly: 2664000000,
        entries: [entry('11','chat','today'),entry('11','chat','past'),entry('12','learn','today')] };
    const state = { channels: ['11','12'], chatTriggers: { 12: 'mention' },
        learning: { 11: { mode: 'active', items: [{},{}], since: 0 } } };
    const render = () => guildView(1,'1',state,stats,'token',[],true,{ learningEnabled: true },new Map(),[{ label: '#測試', value: '13' }],0,{ username: '宮子', id: '99' }).components[0].components;
    const items = render();
    assert.equal(items[0].content,'### 🤖 ┃ 宮子 AI 群友管理');
    assert.match(items[1].content,/讓 <@99> 在指定頻道參與對話。\n你可以/);
    assert.equal(items[10].components[0].placeholder,'選擇啟用文字頻道');
    assert.equal(items[3].content, '**已啟用頻道 (今日/本月)**\n> 目前最多可以啟用 3 個頻道。\n- <#11>：`自主接話 1/2 則` | `已學習 0/0 則`\n- <#12>：`僅限提及 0/0 則` | `已學習 1/1 則`');
    assert.equal(items[5].content,'**已使用額度 (今日/本月)**\n- 對話：`1/50` | `2/1,000`\n- 學習：`1/3` | `1/75`');
    assert.deepEqual(items[6], { type: 14, divider: true });
    assert.equal(items[7].content,'**距額度重置**\n- 今日：將於 <t:72000:R> 後重置\n- 本月：將於 <t:2664000:R> 後重置');
    assert.match(items[9].content,/頻道設定.*\n> 本功能與「關鍵字回應」不相容，啟用後將停用該頻道的「關鍵字回應」功能。/);
    assert.equal(items[11].components[0].placeholder,'移除已啟用的頻道');
    assert.deepEqual(items.at(-5).components.map(b => b.label),['接話模式設定','學習設定','群體記憶設定','群體語氣設定']);
    assert.deepEqual(items.at(-3).components.map(b => b.label),['暫停本伺服器','重新整理']);
    assert.match(items.at(-1).content,/^-# 更新於/);
    stats.paused.push('guild-1');
    state.learning[11].items.push({});
    assert.equal(render()[3].content, items[3].content);
    state.learning[11].retry = 2000;
    assert.match(render()[1].content,/本服暫停/);
    assert.match(render()[3].content,/學習退避中/);
});

test('額度重置時間在台灣時間元旦四點跨日及跨月', () => {
    const boundary = Date.parse('2027-01-01T04:00:00+08:00');
    const read = now => summarize({}, { monthlyUsd: 8 }, new Map(), now);
    assert.equal(read(boundary - 1).reset, boundary);
    assert.equal(read(boundary - 1).monthly, boundary);
    assert.equal(read(boundary).reset, boundary + 86400000);
    assert.equal(read(boundary).monthly, Date.parse('2027-02-01T04:00:00+08:00'));
});

test('J.1.10 費用交叉篩選、雙向翻頁、前期未結及伺服器隔離', async t => {
    const { ctx, dispatch, store, tick, panel } = await fixture(t);
    const { month, day } = require('../util/aiChat/ledger').period(Date.now());
    const entries = {};
    for (let n = 1; n <= 26; n++) {
        ctx.client.guilds.cache.set(String(n),{ name:'測試' });
        entries[n] = { day,month,account:String(n),channel:'11',kind:'chat',provider:'deepseek',amount:1000 };
    }
    entries.old = { ...entries[1],month:'2020-02',pending:true };
    await store.write('ledger',{ paused:[],entries });
    await tick();
    const message = await panel('owner');
    const owner = { message,channelId:'90',user:{ id:'9' } };
    const open = async name => (await dispatch({ ...owner,customId:action(message.payload,name) })).payload;
    let view = await open('cost');
    const click = async (key,value) => {
        const i = await dispatch({ ...owner,customId:action(view,key),values:value ? [value] : undefined,
            message:{ flags:{ has:() => true } }, async deferUpdate() { this.deferred = true; this.flags = MessageFlags.Ephemeral; } });
        view = i.payload;
    };
    const content = () => JSON.stringify(view);
    assert.equal(buttons(view)[0].options.length,25);
    assert.ok(buttons(view).find(b => b.label === '清除篩選').disabled);
    await click('next');
    assert.match(content(),/第 2\/6 頁/);
    await click('prev');
    await click('choose','1');
    await click('filter','chat');
    assert.match(content(),/0\.026000.*0\.001000.*前期未結/);
    await click('filter','learn');
    assert.match(content(),/沒有符合/);
    await click('clear');
    await click('more');
    assert.equal(buttons(view)[0].options.length,3);
    await click('back');
    view = await open('guild');
    await click('more');
    await click('back');
    await click('choose','2');
    assert.deepEqual((await store.read('ledger')).paused,[]);
    const stale = view;
    await click('switch');
    assert.deepEqual((await store.read('ledger')).paused,['ownerGuild-2']);
    assert.match(content(),/恢復此伺服器/);
    await dispatch({ ...owner,customId:action(stale,'switch') });
    assert.deepEqual((await store.read('ledger')).paused,['ownerGuild-2']);
    await click('switch');
    assert.deepEqual((await store.read('ledger')).paused,[]);
    ctx.client.guilds.cache.delete('2');
    await click('switch');
    assert.deepEqual((await store.read('ledger')).paused,[]);
});

test('J.1.11 群體語氣私密面板分頻道、開關、確認重置及舊面板競態', async t => {
    const { ctx, dispatch, store, panel } = await fixture(t,true);
    ctx.config.startup.aiChat.learningEnabled = true;
    await dispatch();
    const message = await panel();
    for (const id of ['11','12']) await dispatch({ message, customId: action(message.payload,'add'), values: [id] });
    await store.update('guild-1', state => ({ ...state, tones: { 11: { revision: 1, enabled: true,
        rows: [{ word: '確實',sense: '認同',sources: [1,2,3].map(time => ({ time: Date.now()-time,author: '4' })) }] } } }));
    await store.update('grant-1', () => ({ users: ['4'],toneUsers: ['4'],channels: ['11'] }));
    const open = () => dispatch({ message, customId: action(message.payload,'tone') });
    const click = (v,key,extra) => dispatch({ customId: action(v.payload,'tone-' + key),...extra });
    const view = await open();
    assert.match(JSON.stringify(view.payload),/已套用.*確實/);
    assert.equal(buttons(view.payload)[1].style,3);
    const other = await click(view,'pick',{ values: ['12'] });
    assert.doesNotMatch(JSON.stringify(other.payload),/確實/);
    const off = await click(other,'toggle');
    assert.equal(buttons(off.payload)[1].style,2);
    const next = await click(off,'pick',{ values: ['11'] });
    const reset = await click(next,'reset');
    assert.match(JSON.stringify(reset.payload),/確認重置/);
    const cancelled = await click(reset,'cancel');
    assert.match(JSON.stringify(cancelled.payload),/確實/);
    const stale = await click(cancelled,'reset');
    await click(await open(),'toggle');
    await click(stale,'confirm');
    assert.equal((await store.read('guild-1')).tones[11].rows.length,1);
    await click(await click(await open(),'reset'),'confirm');
    assert.deepEqual((await store.read('guild-1')).tones[11].rows,[]);
});

test('J.1.12 確認移除可取消，舊按鈕不能移除重新啟用的頻道', async t => {
    const { dispatch,panel,store } = await fixture(t,true);
    await dispatch();
    const message = await panel();
    const select = name => dispatch({ message,customId: action(message.payload,name),values: ['11'] });
    await select('add');
    const view = await select('remove');
    assert.match(JSON.stringify(view.payload),/確認移除頻道.*群體語氣.*更新於/s);
    await dispatch({ customId: action(view.payload,'cancel') });
    await dispatch({ customId: action(view.payload,'confirm') });
    assert.deepEqual((await store.read('guild-1')).channels,['11']);
    const obsolete = await select('remove');
    await dispatch({ customId: action((await select('remove')).payload,'confirm') });
    await select('add');
    await dispatch({ customId: action(obsolete.payload,'confirm') });
    assert.deepEqual((await store.read('guild-1')).channels,['11']);
});

test('J.1.13 新服無名單從現有面板直接啟用，尊重個人隱私，重啟與移除即時生效', async t => {
    const model = { provider: 'deepseek',model: 'deepseek-flash' };
    const { ctx,dispatch,panel,store,rooms,jobs,feature,messages } = await fixture(t,true,{
        primaryModel:model, fallbackModel:model, learningEnabled:true, allowedProviders:['deepseek'], rates: undefined
    });
    const setMode = async (id,mode) => {
        const user = { id };
        const v = await dispatch({ commandName:'ai',user });
        await dispatch({ customId:action(v.payload,mode),user });
    };
    await store.write('guild-1',{ channels:[],modes:{ 5:'live',6:'out' } });
    await dispatch();
    const message = await panel();
    const select = name => dispatch({ message,customId:action(message.payload,name),values:['11'] });
    let serial = 0;
    const post = (id,channel = '11',createdTimestamp = Date.now()) => ctx.client.listeners('messageCreate')[0]({
        guildId:'1',channelId:channel,channel:rooms.get(channel),author:{ id },content:'新訊息' + ++serial,
        id:String(serial),createdTimestamp
    });
    const state = () => store.read('guild-1');
    assert.ok(jobs.some(j => j.name === 'aiChat.learning'));
    await select('add');
    assert.equal(messages.size,1);
    assert.ok((await state()).enabledAt[11]);
    await post('3','12');
    await post('3','11',1);
    await post('6');
    assert.ok(!jobs.some(j => j.name.startsWith('aiChat.live.')));
    await post('5');
    assert.ok(jobs.some(j => j.name.startsWith('aiChat.live.')));
    await post('3');
    assert.deepEqual((await state()).learning[11].items.map(i => [i.author,i.tone]),[['3',true]]);
    await feature.stop(ctx);
    await feature.start(ctx);
    await post('7');
    await post('6');
    assert.deepEqual((await state()).learning[11].items.map(i => i.author),['3','7']);
    await setMode('3','out');
    assert.deepEqual((await state()).learning[11].items.map(i => i.author),['7']);
    await dispatch({ customId:action((await select('remove')).payload,'confirm') });
    await post('7');
    assert.equal((await state()).learning[11],undefined);
    assert.equal((await state()).enabledAt[11],undefined);
});

test('J.1.15 頻道隱私沿用舊選擇、分別刪除及無可用頻道全服清除', async t => {
    const { dispatch,store } = await fixture(t,true);
    const read = () => store.read('guild-1');
    const channels = ['11','12'];
    await store.write('guild-1',{ channels,modes:{2:'out'},memories:channels.map(channel => ({
        key:'k'+channel,version:1,summary:'群體記憶',sources:[{channel,author:'2',time:1}]
    })) });
    let v = await dispatch({ commandName:'ai',channelId:'12' });
    const click = async (name,values) => { v = await dispatch({customId:action(v.payload,name),values}); };
    assert.ok(buttons(v.payload)[0].options[1].default);
    await click('live');
    await click('pick',['11']);
    assert.equal(buttons(v.payload)[3].style,3);
    await click('eraseHere');
    assert.match(JSON.stringify(v.payload),/<#11>/);
    await click('confirm');
    assert.deepEqual((await read()).memories.map(r=>r.key),['k12']);
    await store.update('guild-1',s=>({...s,channels:[]}));
    v = await dispatch({commandName:'ai'});
    assert.ok(buttons(v.payload)[0].disabled);
    await click('erase');
    await click('confirm');
    assert.deepEqual((await read()).memories,[]);
    assert.equal((await read()).channelModes[12]['2'],'live');
    assert.equal((await read()).modes['2'],'out');
});

test('J.1.15 直接教導經私密表單送審，禁止重播及退出者提交', async t => {
    const model = { provider:'deepseek',model:'deepseek-flash' };
    const {dispatch,panel,rooms,store} = await fixture(t,true,{primaryModel:model,fallbackModel:model,
        allowedProviders:['deepseek'],rates:undefined,deepseekApiKey:'fake'});
    await dispatch();
    const message = await panel();
    await dispatch({message,customId:action(message.payload,'add'),values:['11']});
    rooms.get('11').name = '測試';

    const start = await dispatch({commandName:'ai-teach'});
    await dispatch({customId:action(start.payload,'directOpen')});
    const open = await dispatch({customId:action(start.payload,'directOpen')});
    assert.match(open.modal.title,/測試/);
    const submit = {customId:open.modal.custom_id,id:'101',fields:{getTextInputValue:()=> '密碼'}};
    const invalid = await dispatch(submit);
    assert.match(JSON.stringify(invalid.payload),/個資/);
    await dispatch(submit);
    await store.update('guild-1',s=>({...s,modes:{2:'out'}}));
    const blocked = await dispatch({commandName:'ai-teach'});
    assert.ok(buttons(blocked.payload)[1].disabled);
    assert.equal((await store.read('guild-1')).memories?.length ?? 0,0);
});
