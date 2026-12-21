'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { muteConsole } = require('./helpers/muteConsole');
const { EventEmitter } = require('node:events');
const { Collection, ComponentType, Events, MessageFlags } = require('discord.js');
const { loadConfig } = require('../core/config');
const { createLogger } = require('../core/logger');
const { createStoreRegistry } = require('../core/storeRegistry');
const { createFeature } = require('../src/features/factory');
const { createManifest: createDataCollectionManifest } = require('../src/features/dataCollection');
const { createManifest: createGameCheckInManifest } = require('../src/features/gameCheckIn');
const { createManifest: createPresenceManifest } = require('../src/features/presence');
const { createManifest: createRaffleManifest } = require('../src/features/raffle');
const { createInitializer: createMemberLifecycle } = require('../src/modules/event/member_lifecycle');
const { createInitializer: createKeywordInitializer } = require('../src/modules/event/keywords');
const { createInitializer: createMemberLogger } = require('../src/modules/logger/member');
const { createInitializer: createMessageLogger } = require('../src/modules/logger/message');
const { createInitializer: createRoleLogger } = require('../src/modules/logger/role');
const { createInitializer: createVoiceLogger } = require('../src/modules/logger/voice');

class FakeClient extends EventEmitter {
    constructor() {
        super();
        this.channels = { cache: new Collection() };
    }
    isReady() { return false; }
}

const config = loadConfig();

muteConsole();

test('logger facade 與四種 Discord logger listener 都可啟動並處理事件', async () => {
    const client = new FakeClient();
    const logger = createLogger(config);
    logger.attachClient(client);
    logger.info('info');
    logger.warn('warn', { error: new Error('warning') });
    logger.error('error', new Error('failure'));

    createMemberLogger(config)(client);
    createMessageLogger(config)(client);
    createRoleLogger(config)(client);
    createVoiceLogger(config)(client);

    const member = { user: { username: 'Member', tag: 'Member#1' }, guild: { name: 'Guild' } };
    client.emit(Events.GuildMemberAdd, member);
    client.emit(Events.GuildMemberRemove, member);
    client.emit(Events.MessageCreate, { author: { bot: false, tag: 'User#1' }, channel: { name: 'general' }, content: 'hello' });
    client.emit(Events.MessageUpdate,
        { author: { bot: false, tag: 'User#1' }, channel: { name: 'general' }, content: 'old' },
        { content: 'new' });
    client.emit(Events.MessageDelete, { author: { bot: false, tag: 'User#1' }, channel: { name: 'general' }, content: '' });

    const role = (name, permissions = []) => ({ name, permissions: { toArray: () => permissions } });
    client.emit(Events.GuildMemberUpdate,
        { roles: { cache: new Collection([['old', role('Old', ['ViewChannel'])]]) } },
        { user: { tag: 'User#1' }, roles: { cache: new Collection([['new', role('New', ['SendMessages'])]]) } });
    client.emit(Events.VoiceStateUpdate,
        { channel: null },
        { member: { user: { tag: 'User#1' } }, channel: { id: 'a', name: 'Alpha' } });
    client.emit(Events.VoiceStateUpdate,
        { channel: { id: 'a', name: 'Alpha' } },
        { member: { user: { tag: 'User#1' } }, channel: null });
    client.emit(Events.VoiceStateUpdate,
        { channel: { id: 'a', name: 'Alpha' } },
        { member: { user: { tag: 'User#1' } }, channel: { id: 'b', name: 'Beta' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(client.eventNames().length >= 6);
});

for (const [event, factory, invalid, valid, expected] of loggerCases()) {
    test(`日誌 ${event} 略過不完整事件，正常事件只記錄一次並可停止`, async () => {
        const client = new FakeClient();
        const modules = { ...config.modules, message: { enable: { create: true, update: true, delete: true } } };
        const stop = factory({ ...config, modules })(client);
        const [listener] = client.listeners(event);
        console.log.mock.resetCalls();
        for (const args of invalid) await listener(...args);
        assert.equal(console.log.mock.callCount(), 0);
        await listener(...valid);
        assert.equal(console.log.mock.callCount(), 1);
        assert.match(console.log.mock.calls[0].arguments[0], expected);
        stop();
        assert.equal(client.listenerCount(event), 0);
    });
}

function loggerCases() {
    const user = { username: 'Alice', tag: 'Alice', bot: false };
    const channel = { name: 'room', id: '1' };
    const member = { user, guild: { name: 'Guild' }, roles: { cache: new Collection() } };
    const message = { author: user, channel, content: 'hello' };
    const bot = { ...message, author: { ...user, bot: true } };
    const partial = { ...message, author: null };
    const edited = { ...message, content: 'edited' };
    const left = { member: null, channel: null };
    return [
        [Events.VoiceStateUpdate, createVoiceLogger, [[{ channel }, left]],
            [{ member, channel }, left], /Alice 離開了語音頻道「room」/],
        [Events.MessageCreate, createMessageLogger, [[partial], [bot], [{ ...message, channel: null }]], [message], /Alice .*發送了訊息: hello/],
        [Events.MessageDelete, createMessageLogger, [[partial], [bot]], [message], /Alice .*刪除了訊息: hello/],
        [Events.MessageUpdate, createMessageLogger,
            [[partial, { ...edited, author: null }], [bot, edited], [partial, bot], [message, message], [{ ...message, content: null }, edited]],
            [partial, edited], /Alice .*編輯了訊息:.*hello.*edited/s],
        [Events.GuildMemberAdd, createMemberLogger, [[{ ...member, user: null }]], [member], /Alice 已加入/],
        [Events.GuildMemberRemove, createMemberLogger, [[{ ...member, guild: null }]], [member], /Alice 已離開/],
        [Events.GuildMemberUpdate, createRoleLogger,
            [[{}, member], [member, { ...member, roles: {} }], [member, { ...member, user: null }]],
            [member, member], /Alice 擁有的身分組/]
    ];
}

test('member lifecycle 在系統頻道發送加入與離開的 V2 卡片，缺少系統頻道時略過', async () => {
    const client = new FakeClient();
    const emoji = { join: '👋', leave: '🍀' };
    const messages = { join: ['歡迎！ @everyone <@123456789012345678>'], leave: ['下次見！'] };
    createMemberLifecycle({
        ...config,
        modules: { ...config.modules, member: { ...config.modules.member, emoji, message: messages } }
    })(client);
    const sent = [];
    const avatar = 'https://example.test/avatar.png';
    const member = {
        user: { username: 'New_User', displayAvatarURL: () => avatar },
        guild: { name: 'Guild *Name*', systemChannel: { send: async payload => sent.push(payload) } }
    };
    client.emit(Events.GuildMemberAdd, member);
    client.emit(Events.GuildMemberRemove, member);
    client.emit(Events.GuildMemberAdd, { ...member, guild: { ...member.guild, systemChannel: null } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent.length, 2);

    const notices = [
        { title: '### 👋 ┃ 歡迎新成員！', action: '加入', message: messages.join[0] },
        { title: "### 🍀 ┃ 成員離開 (；′⌒')", action: '離開', message: messages.leave[0] }
    ];
    for (const [index, { title, action, message }] of notices.entries()) {
        const payload = sent[index];
        assert.equal(payload.flags, MessageFlags.IsComponentsV2);
        assert.deepEqual(payload.allowedMentions, { parse: [] });
        assert.equal(payload.embeds, undefined);
        assert.equal(payload.content, undefined);
        assert.equal(payload.components.length, 1);
        const card = payload.components[0].toJSON();
        assert.equal(card.type, ComponentType.Container);
        assert.equal(card.accent_color, config.embed.color.default);
        assert.equal(card.components.length, 1);
        const [section] = card.components;
        assert.equal(section.type, ComponentType.Section);
        assert.equal(section.accessory.type, ComponentType.Thumbnail);
        assert.equal(section.accessory.media.url, avatar);
        assert.deepEqual(section.components.map(component => component.type), Array(3).fill(ComponentType.TextDisplay));
        assert.deepEqual(section.components.map(component => component.content), [
            title,
            `**New\\_User** 已${action} **Guild \\*Name\\***！`,
            `-# ${message}`
        ]);
    }
});

test('member lifecycle 記錄系統頻道發送失敗', async () => {
    const client = new FakeClient();
    createMemberLifecycle(config)(client);
    const member = {
        user: { username: 'NewUser', displayAvatarURL: () => 'https://example.test/avatar.png' },
        guild: { name: 'Guild', systemChannel: { send: async () => { throw new Error('channel unavailable'); } } }
    };
    const previousLogCount = console.log.mock.callCount();
    const [listener] = client.listeners(Events.GuildMemberAdd);
    await listener(member);
    const logs = console.log.mock.calls.slice(previousLogCount);
    assert.equal(logs.length, 1);
    assert.match(logs[0].arguments[0], /ERROR.*無法發送歡迎訊息至「Guild」/);
    assert.match(logs[0].arguments[0], /channel unavailable/);
});

test('manifest lifecycle 只啟動一次、追蹤新增 listener 並在停止時清除', async () => {
    const client = new FakeClient();
    let starts = 0;
    let stops = 0;
    const feature = createFeature({
        name: 'lifecycle-test',
        command: null,
        initializer: async value => {
            starts += 1;
            value.on('custom', () => {});
            return async () => { stops += 1; };
        }
    });
    const context = { client };
    await feature.start(context);
    await feature.start(context);
    assert.equal(starts, 1);
    assert.equal(client.listenerCount('custom'), 1);
    await feature.stop(context);
    await feature.stop(context);
    assert.equal(stops, 1);
    assert.equal(client.listenerCount('custom'), 0);
});

test('feature command 與 interaction descriptor 將 context 原樣傳給 handler', async () => {
    const calls = [];
    const command = {
        data: { toJSON: () => ({ name: 'descriptor-test' }) },
        execute: async (...args) => calls.push(['command', ...args]),
        buttonHandlers: { descriptor_button: async (...args) => calls.push(['button', ...args]) }
    };
    const feature = createFeature({ name: 'descriptor-test', command });
    const interaction = { id: 'interaction' };
    const context = { id: 'context' };
    await feature.commands[0].execute(interaction, context);
    await feature.interactions[0].execute(interaction, context);
    assert.deepEqual(calls.map(call => call[0]), ['command', 'button']);
    assert.equal(calls[0][2], context);
    assert.equal(calls[1][2], context);
});

test('presence 與 keyword initializer 只使用注入 transport，停止後移除 listener', async () => {
    const client = new FakeClient();
    const activities = [];
    client.user = {
        setActivity: (...args) => activities.push(['activity', ...args]),
        setStatus: value => activities.push(['status', value])
    };
    const presence = createPresenceManifest({
        ...config, startup: { ...config.startup, hitokotoRefresh: { enabled: false } }
    });
    await presence.start({
        client,
        signal: new AbortController().signal,
        http: { get: async () => ({ data: { hitokoto: '測試狀態', from: '來源' } }) }
    });
    await presence.stop({ client });
    assert.equal(activities.length, 2);

    const keyword = createKeywordInitializer(config);
    const stop = keyword(client);
    const message = {
        guildId: 'guild', author: { bot: false, tag: 'User#1' }, content: '早安',
        channel: { id: 'channel', name: 'general', send: async () => {} }, react: async () => {}, client
    };
    client.emit(Events.MessageCreate, message);
    await new Promise(resolve => setImmediate(resolve));
    stop();
    assert.equal(client.listenerCount(Events.MessageCreate), 0);
});

test('deadline feature manifest 可在空 repository 啟動並反向停止', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-empty-deadlines-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const context = {
        client: new FakeClient(),
        store: createStoreRegistry({ dataRoot: root }),
        scheduler: {
            scheduleDeadline() {
                return { reschedule() {}, async stop() {} };
            }
        }
    };
    for (const manifest of [createDataCollectionManifest(config), createRaffleManifest(config), createGameCheckInManifest(config)]) {
        await manifest.start(context);
        await manifest.stop(context);
    }
});

test('成員通知及四種 logger 可獨立清理並保留同事件的外部 listener', () => {
    const client = new FakeClient();
    const external = () => {};
    client.on(Events.GuildMemberAdd, external);
    for (const create of [createMemberLifecycle, createMemberLogger, createMessageLogger, createRoleLogger, createVoiceLogger]) {
        const stop = create(config)(client);
        stop();
        stop();
        assert.deepEqual(client.eventNames(), [Events.GuildMemberAdd]);
        assert.deepEqual(client.listeners(Events.GuildMemberAdd), [external]);
    }
});

test('部分註冊失敗回滾，非同步啟動期間加入的外部 listener 保留', async () => {
    const client = new FakeClient();
    const external = () => {};
    const feature = createFeature({
        name: 'partial',
        initializer: async value => {
            value.on('custom', () => {});
            await Promise.resolve();
            throw new Error('partial failure');
        }
    });
    const starting = feature.start({ client });
    client.on('custom', external);
    await assert.rejects(starting, /partial failure/);
    assert.deepEqual(client.listeners('custom'), [external]);

    client.on('newListener', event => {
        if (event === Events.GuildMemberRemove) throw new Error('registration failed');
    });
    assert.throws(() => createMemberLifecycle(config)(client), /registration failed/);
    assert.equal(client.listenerCount(Events.GuildMemberAdd), 0);
});

test('一言首次失敗仍排程，略過重複內容並取消停止中的更新', async () => {
    const client = new FakeClient();
    const activities = [];
    const statuses = [];
    client.user = {
        setActivity: (text, options) => activities.push([text, options.type]),
        setStatus: status => statuses.push(status)
    };
    const presence = createPresenceManifest({
        ...config, startup: { ...config.startup, hitokotoRefresh: { enabled: true, intervalMinutes: 1 } }
    });
    const controller = new AbortController();
    const quotes = [null, '第一句', null, '第一句', '第二句', '第三句'];
    let job;
    await presence.start({
        client,
        signal: new AbortController().signal,
        scheduler: {
            register(options) {
                job = options;
                return { stop: () => controller.abort() };
            }
        },
        http: {
            async get(_url, { signal }) {
                const hitokoto = quotes.shift();
                if (!hitokoto) throw new Error('API unavailable');
                if (!quotes.length) {
                    assert.equal(signal, controller.signal);
                    await presence.stop();
                }
                return { data: { hitokoto, from: '來源' } };
            }
        }
    });
    assert.equal(job.intervalMs, 60_000);
    assert.equal(activities.length, 0);
    for (let i = 0; i < 5; i++) await job.run({ signal: controller.signal });
    assert.deepEqual(activities, [['第一句', config.startup.activityType], ['第二句', config.startup.activityType]]);
    assert.deepEqual(statuses, [config.startup.statusType]);
    assert.equal(controller.signal.aborted, true);
});
