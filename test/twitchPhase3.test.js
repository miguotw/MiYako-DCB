'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { MessageFlags, MessageFlagsBitField } = require('discord.js');
const { loadConfig } = require('../core/config');
const { createTwitchStreamFeature } = require('../src/modules/event/twitch_stream');

function twitchConfig() {
    const config = structuredClone(loadConfig());
    config.commands.stream.twitchClientId = 'client-id';
    config.commands.stream.twitchClientSecret = 'client-secret';
    return config;
}

test('205 個 Helix 參數固定拆成 100/100/5', async () => {
    const requests = [];
    const feature = createTwitchStreamFeature(twitchConfig(), {
        logTools: { sendLog() {} },
        httpClient: {
            post: async () => ({ data: { access_token: 'token', expires_in: 3600 } }),
            get: async url => { requests.push(url); return { data: { data: [] } }; }
        }
    });
    const values = Array.from({ length: 205 }, (_, index) => `login_${index}`);
    await feature._test.helixBatch({ twitchClientId: 'client-id', twitchClientSecret: 'secret' },
        'streams', 'user_login', values, new AbortController().signal);
    assert.equal(requests.length, 3);
    assert.deepEqual(requests.map(url => new URL(url).searchParams.getAll('user_login').length), [100, 100, 5]);
});

test('Helix 401 只重新取得 token 並重試一次', async () => {
    let tokenRequests = 0;
    let helixRequests = 0;
    const feature = createTwitchStreamFeature(twitchConfig(), {
        logTools: { sendLog() {} },
        httpClient: {
            post: async () => ({ data: { access_token: `token-${++tokenRequests}`, expires_in: 3600 } }),
            get: async () => {
                helixRequests += 1;
                if (helixRequests === 1) throw Object.assign(new Error('unauthorized'), { response: { status: 401 } });
                return { data: { data: [{ id: 'ok' }] } };
            }
        }
    });
    const result = await feature._test.helixBatch({ twitchClientId: 'client-id', twitchClientSecret: 'secret' },
        'users', 'login', ['target'], new AbortController().signal);
    assert.equal(tokenRequests, 2);
    assert.equal(helixRequests, 2);
    assert.equal(result[0].id, 'ok');
});

test('並行 Helix 工作共用同一個 OAuth token request', async () => {
    let tokenRequests = 0;
    let releaseToken;
    const tokenGate = new Promise(resolve => { releaseToken = resolve; });
    const feature = createTwitchStreamFeature(twitchConfig(), {
        logTools: { sendLog() {} },
        httpClient: {
            post: async () => {
                tokenRequests += 1;
                await tokenGate;
                return { data: { access_token: 'shared-token', expires_in: 3600 } };
            },
            get: async () => ({ data: { data: [] } })
        }
    });
    const streamConfig = { twitchClientId: 'client-id', twitchClientSecret: 'secret' };
    const first = feature._test.helixBatch(streamConfig, 'streams', 'user_login', ['one'], new AbortController().signal);
    const second = feature._test.helixBatch(streamConfig, 'users', 'login', ['two'], new AbortController().signal);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(tokenRequests, 1);
    releaseToken();
    await Promise.all([first, second]);
});

test('Twitch 身分組未設定或遺失時不提及 everyone', () => {
    const feature = createTwitchStreamFeature(twitchConfig(), { logTools: { sendLog() {} } });
    const guild = { id: 'guild', roles: { cache: new Map() } };
    for (const roleID of ['', 'missing-role', 'guild']) {
        const mention = feature._test.getMentionForTarget(guild, { roleID });
        assert.equal(mention.content, '');
        assert.deepEqual(mention.allowedMentions.parse, []);
        assert.deepEqual(mention.allowedMentions.roles, []);
    }
});

test('移除 Twitch 訂閱會立即更新舊通知且不產生 mention', async () => {
    const edits = [];
    const message = { edit: async payload => edits.push(payload) };
    const channel = { messages: { fetch: async () => message } };
    const guild = { channels: { cache: new Map([['channel', channel]]), fetch: async () => channel } };
    const client = { guilds: { cache: new Map([['guild', guild]]) } };
    const feature = createTwitchStreamFeature(twitchConfig(), { logTools: { sendLog() {} } });
    await feature.reconcileRemovedSubscription(client, 'guild', 'streamer', [{
        channelID: 'channel', messageID: 'message',
        stream: { user_login: 'streamer', title: 'title', viewer_count: 1 }
    }]);
    assert.equal(edits.length, 1);
    assert.deepEqual(edits[0].allowedMentions, { parse: [], roles: [], users: [] });
    assert.match(edits[0].content, /停止追蹤/);
    assert.equal(edits[0].embeds.length, 1);
});

test('Twitch 新通知、重啟後混合格式更新、離線與停止追蹤', async () => {
    const config = twitchConfig();
    config.commands.stream.notifyOnStartupLive = true;
    config.commands.stream.message = ['直播現在開始！別錯過，一起觀看吧！'];
    const stream = {
        user_login: 'demo', title: '[遊戲] 測試', game_name: 'Minecraft', tags: ['中文', '聊天'],
        started_at: '2026-01-01T00:00:00Z', viewer_count: 12
    };
    const user = {
        id: '1', login: 'demo', display_name: '主播', profile_image_url: 'https://example.org/avatar.jpg',
        offline_image_url: 'https://example.org/offline.jpg'
    };
    let live = true;
    const jobs = new Map();
    const messages = new Map();
    let sentCount = 0;
    const guild = { id: 'guild', roles: { cache: new Map([['123', { id: '123' }]]) } };
    const channel = {
        messages: { fetch: async id => messages.get(id) },
        async send(payload) {
            sentCount++;
            const message = {
                id: 'new', guild, channelId: 'channel', flags: new MessageFlagsBitField(payload.flags),
                async edit(next) {
                    this.payload = next;
                    this.components = next.components.map(component => component.toJSON());
                }
            };
            await message.edit(payload);
            messages.set(message.id, message);
            return message;
        }
    };
    guild.channels = { cache: new Map([['channel', channel]]) };
    const client = { guilds: { cache: new Map([['guild', guild]]) } };
    const store = {
        subscriptions: [{ twitchUserLogin: 'demo', channelID: 'channel', roleID: '123' }],
        notifications: []
    };
    const context = {
        store: { twitchStream: {
            read: async () => structuredClone(store),
            update: async (_, update) => Object.assign(store, update(structuredClone(store)))
        } },
        scheduler: { register(job) { jobs.set(job.name, job.run); return { stop() {} }; } }
    };
    const create = () => createTwitchStreamFeature(config, {
        logTools: { sendLog() {} },
        httpClient: {
            post: async () => ({ data: { access_token: 'token', expires_in: 3600 } }),
            get: async url => {
                const responses = { streams: live ? [stream] : [], users: [user], color: [{ user_id: '1', color: '#123456' }] };
                return { data: { data: responses[new URL(url).pathname.split('/').at(-1)] } };
            }
        }
    });
    const stop = await create().initializer(client, context);
    const update = context.store.twitchStream.update;
    context.store.twitchStream.update = async () => { throw new Error('disk'); };
    await jobs.get('twitchStream.check')({});
    assert.equal(store.notifications.length, 0);
    context.store.twitchStream.update = update;
    await jobs.get('twitchStream.check')({});
    await jobs.get('twitchStream.edit')();
    assert.equal(sentCount, 1);
    assert.equal(store.notifications.length, 1);
    const message = messages.get('new');
    const parts = () => message.components[0].components;
    const checkFooter = () => {
        assert.equal(message.payload.flags, MessageFlags.IsComponentsV2);
        assert.equal(message.payload.content, undefined);
        assert.equal(message.payload.embeds, undefined);
        assert.deepEqual(message.payload.allowedMentions, { parse: [], roles: ['123'], users: [] });
        assert.match(parts().at(-1).content, /^-# <@&123> ・ <t:\d+:f>$/);
    };
    checkFooter();
    assert.equal(message.components[0].accent_color, 0x123456);
    const heading = '### 🍘 ┃ 主播 直播現在開始！別錯過，一起觀看吧！';
    assert.equal(parts()[0].components[0].content, heading);
    assert.equal(parts()[0].accessory.media.url, user.profile_image_url);
    const titleLink = '**[［遊戲］ 測試](https://www.twitch.tv/demo)**';
    const initialSummary = '**直播分類** `Minecraft` | **觀看人數** `12` | **開播時間** <t:1767225600:R>';
    assert.deepEqual(parts()[0].components.map(item => item.content), [heading, titleLink, initialSummary]);
    assert.equal(parts()[2].content, '`中文`  `聊天`');
    assert.equal(parts().length, 5);
    assert.equal(parts()[1].divider, true);
    assert.match(parts().at(-2).items[0].media.url, /1280x720/);
    assert.equal(message.components[1].components[0].url, 'https://www.twitch.tv/demo');
    await stop();

    const legacy = { guild, channelId: 'channel', id: 'old', async edit(payload) { this.payload = payload; } };
    messages.set('old', legacy);
    store.notifications.push({ ...store.notifications[0], messageID: 'old' });
    config.commands.stream.message = ['另一則文案'];
    const feature = create();
    const shutdown = await feature.initializer(client, context);
    stream.viewer_count = 55;
    stream.title = ' 【✿米米陪伴台✿】zzz|||!簽到 !開賭 !help 掛台拜託拜託🥺🙏🏻 ';
    const updatedLink = '**[【✿米米陪伴台✿】zzz｜｜｜!簽到 !開賭 !help 掛台拜託拜託🥺🙏🏻](https://www.twitch.tv/demo)**';
    stream.tags = [];
    await jobs.get('twitchStream.check')({});
    await jobs.get('twitchStream.edit')();
    checkFooter();
    assert.equal(parts()[0].components[0].content, heading);
    assert.equal(parts().length, 4);
    assert.equal(parts()[1].divider, true);
    const summary = '**直播分類** `Minecraft` | **觀看人數** `55` | **開播時間** <t:1767225600:R>';
    assert.equal(parts()[0].components[2].content, summary);
    assert.equal(parts()[0].components[1].content, updatedLink);
    assert.equal(legacy.payload.embeds[0].toJSON().title, stream.title);
    assert.equal(legacy.payload.embeds[0].toJSON().fields[1].value, '55');
    const saved = store.notifications[0];
    live = false;
    await jobs.get('twitchStream.check')({});
    checkFooter();
    assert.match(parts().at(-2).items[0].media.url, /offline.jpg/);
    assert.equal(parts()[0].components[0].content, '### 🍘 ┃ 主播 已離線');
    assert.equal(parts()[0].components[1].content, updatedLink);
    assert.match(legacy.payload.embeds[0].toJSON().fields[2].value, /已離線/);
    assert.equal(store.notifications.length, 0);
    await feature.reconcileRemovedSubscription(client, 'guild', 'demo', [saved]);
    assert.match(parts()[0].content, /停止追蹤/);
    assert.equal(parts()[2].content, summary + ' (已離線)');
    assert.equal(parts()[3].divider, true);
    assert.match(parts().at(-1).content, /^-# <t:\d+:f>$/);
    assert.deepEqual(message.payload.allowedMentions, { parse: [], roles: [], users: [] });
    await shutdown();
});

test('Twitch 跨主播限制更新，限流不漏其他通知，取消及離線等候在途編輯', async () => {
    const feature = createTwitchStreamFeature(twitchConfig(), { checkStreamStatusImpl: async () => {} });
    const stop = await feature.initializer({}, {
        scheduler: { register: () => ({ stop: async () => {} }) }
    });
    const { streamStates, editLiveNotifications, markOffline } = feature._test;
    let calls = 0;
    let peak = 0;
    let active = 0;
    let fail = true;
    async function edit() {
        const index = calls++;
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        if (index === 0 && fail) throw new Error('429');
    }
    for (const login of ['demo', 'other']) {
        streamStates.set(login, {
            isLive: true, twitchUserLogin: login,
            lastStream: { user_login: login, title: 'test', started_at: '2026-01-01T00:00:00Z' },
            notificationMessages: Array.from({ length: 15 }, () => ({ edit }))
        });
    }
    await assert.rejects(editLiveNotifications(), AggregateError);
    assert.equal(calls, 30);
    assert.equal(peak, 8);
    fail = false;
    calls = 0;
    const controller = new AbortController();
    const updating = editLiveNotifications(controller.signal);
    controller.abort();
    await assert.rejects(updating, /abort/i);
    assert.equal(active, 0);
    assert.equal(calls, 8);
    streamStates.delete('other');
    const state = streamStates.get('demo');
    const live = editLiveNotifications();
    const offline = markOffline(state);
    assert.equal(state.closing, true);
    await Promise.all([live, offline]);
    assert.equal(calls, 8 + 8 + 15);
    assert.equal(active, 0);
    await stop();
});
