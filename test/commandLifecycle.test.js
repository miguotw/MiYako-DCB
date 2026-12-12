'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ButtonStyle, ChannelType, Collection, ComponentType, MessageFlags } = require('discord.js');
const { loadConfig } = require('../core/config');
const { createHttpClient, setDefaultHttpClient } = require('../core/http');
const { createStoreRegistry } = require('../core/storeRegistry');

const config = loadConfig();

function createOptions(values = {}) {
    return {
        getSubcommand: () => values.subcommand,
        getBoolean: name => values[name] ?? null,
        getInteger: name => values[name] ?? null,
        getString: name => values[name] ?? null,
        getChannel: name => values[name] ?? null,
        getRole: name => values[name] ?? null,
        getUser: name => values[name] ?? null,
        getMember: name => values[`${name}Member`] ?? null
    };
}

function createInteraction(values = {}) {
    const replies = [];
    const sourceMessage = {
        id: '34567890123456789',
        channelId: '23456789012345678',
        content: '來源訊息',
        attachments: { first: () => ({ url: 'https://example.test/image.png', contentType: 'image/png' }) }
    };
    const guilds = new Collection([
        ['111111111111111111', { id: '111111111111111111', name: '測試站', memberCount: 12 }]
    ]);
    const client = {
        isReady: () => false,
        user: { id: '999999999999999999', username: 'MiYako', displayAvatarURL: () => 'https://example.test/bot.png' },
        guilds: { cache: guilds },
        channels: { cache: new Collection(), fetch: async () => null },
        users: { fetch: async id => ({
            id, username: 'target_user', globalName: '目標用戶', bot: false,
            createdTimestamp: 1_600_000_000_000,
            displayAvatarURL: () => 'https://example.test/avatar.png',
            bannerURL: () => 'https://example.test/banner.png'
        }) }
    };
    const channel = values.currentChannel || {
        id: '23456789012345678',
        type: ChannelType.GuildText,
        messages: { fetch: async () => sourceMessage },
        bulkDelete: async () => {},
        send: async payload => ({ id: '45678901234567890', channelId: '23456789012345678', ...payload }),
        toString: () => '<#23456789012345678>'
    };
    const guildChannels = values.guildChannels || new Collection();
    const interaction = {
        client,
        options: createOptions(values),
        user: {
            id: values.userID || '123456789012345678', tag: 'tester#0001', username: 'tester', bot: false,
            send: async () => ({ id: 'dm' })
        },
        guildId: '111111111111111111',
        channelId: channel.id,
        channel,
        guild: {
            id: '111111111111111111',
            members: {
                me: { id: client.user.id },
                fetch: async () => null,
                cache: new Collection()
            },
            roles: { cache: new Collection() },
            channels: { cache: guildChannels, fetch: async () => channel }
        },
        memberPermissions: { has: () => true },
        createdTimestamp: Date.now() - 25,
        deferred: false,
        replied: false,
        replies,
        inGuild: () => true,
        async deferReply() { this.deferred = true; },
        async reply(payload) { this.replied = true; replies.push(['reply', payload]); return payload; },
        async editReply(payload) { this.replied = true; replies.push(['editReply', payload]); return { id: 'progress', ...payload }; },
        async update(payload) { this.replied = true; replies.push(['update', payload]); return payload; },
        async followUp(payload) { replies.push(['followUp', payload]); return payload; },
        async showModal(payload) { replies.push(['modal', payload]); return payload; }
    };
    return interaction;
}

test.before(() => {
    test.mock.method(console, 'log', () => {});
    test.mock.method(console, 'error', () => {});
});

test.after(() => {
    setDefaultHttpClient(createHttpClient({ transport: async () => { throw new Error('測試結束後禁止 HTTP'); } }));
    test.mock.restoreAll();
});

test('一般查詢指令完整執行成功與驗證路徑', async () => {
    const context = {
        router: { commandNames: ['延遲', '一言'] },
        signal: new AbortController().signal
    };

    await require('../src/commands/about').createCommand(config)
        .execute(createInteraction({ '顯示伺服器唯一編號': true }), context);
    const invalidIP = createInteraction({ '位址': 'example.com', userID: 'ip-invalid' });
    await require('../src/commands/ipQuery').createCommand(config).execute(invalidIP, context);
    assert.equal(invalidIP.replies.at(-1)[0], 'reply');

    setDefaultHttpClient(createHttpClient({ transport: async () => ({
        data: { status: 'success', country: 'TW', city: 'Taipei', isp: 'ISP', as: 'AS1', mobile: false, proxy: true, hosting: false }
    }) }));
    const validIP = createInteraction({ '位址': '203.0.113.10', userID: 'ip-valid' });
    await require('../src/commands/ipQuery').createCommand(config).execute(validIP, context);
    assert.equal(validIP.replies.at(-1)[0], 'editReply');
});

function getTextCard(interaction) {
    assert.equal(interaction.replies.length, 1);
    const [method, payload] = interaction.replies[0];
    assert.equal(method, 'editReply');
    assert.equal(payload.flags, MessageFlags.IsComponentsV2);
    assert.equal(payload.embeds, undefined);
    assert.equal(payload.content, undefined);
    assert.deepEqual(payload.allowedMentions, { parse: [] });
    assert.equal(payload.components.length, 1);
    const card = payload.components[0].toJSON();
    assert.equal(card.type, ComponentType.Container);
    assert.equal(card.accent_color, config.embed.color.default);
    return card.components.map(component => {
        assert.equal(component.type, ComponentType.TextDisplay);
        return component.content;
    });
}

test('延遲以私密 Components V2 回覆顯示延遲與時間戳', async t => {
    const interaction = createInteraction();
    const deferReply = t.mock.method(interaction, 'deferReply');
    await require('../src/commands/ping').createCommand(config).execute(interaction, {});

    assert.deepEqual(deferReply.mock.calls.map(call => call.arguments), [[{ flags: MessageFlags.Ephemeral }]]);
    const [title, latency, timestamp] = getTextCard(interaction);
    assert.equal(title, `### ${config.commands.ping.emoji} ┃ 乓！`);
    assert.match(latency, /^機器人延遲：\d+ ms$/);
    assert.match(timestamp, /^-# <t:\d+:S>$/);
});

test('一言以公開 Components V2 回覆顯示繁體短句、來源與 API 說明', async t => {
    const command = require('../src/commands/hitokoto').createCommand(config);
    const signal = new AbortController().signal;

    for (const [from, expectedSource] of [['测试出处', '測試出處'], ['', '未知']]) {
        const interaction = createInteraction();
        const deferReply = t.mock.method(interaction, 'deferReply');
        await command.execute(interaction, {
            signal,
            http: { get: async (_url, options) => {
                assert.equal(options.signal, signal);
                return { data: { hitokoto: '**测试句子** @everyone', from } };
            } }
        });

        assert.deepEqual(deferReply.mock.calls.map(call => call.arguments), [[]]);
        assert.deepEqual(getTextCard(interaction), [
            `### ${config.commands.hitokoto.emoji} ┃ 一言`,
            '\\*\\*測試句子\\*\\* @everyone',
            `-# ${expectedSource} | 使用 Hitokoto 語句 API`
        ]);
    }
});

test('一言 API 失敗時使用共用錯誤回覆', async () => {
    const interaction = createInteraction();
    await require('../src/commands/hitokoto').createCommand(config).execute(interaction, {
        http: { get: async () => { throw new Error('一言 API 無法連線'); } }
    });

    assert.equal(interaction.replies.length, 1);
    const [method, payload] = interaction.replies[0];
    assert.equal(method, 'editReply');
    assert.match(payload.embeds[0].toJSON().description, /一言 API 無法連線.*\n.*\n事件 ID：/);
});

test('Minecraft 玩家外觀以 Components V2 顯示頭像、全身圖、來源和下載按鈕', async () => {
    const command = require('../src/commands/minecraft').createCommand(config);
    const player = createInteraction({ subcommand: '玩家外觀資訊', '玩家名稱': 'Steve' });
    await command.execute(player, {});
    assert.equal(player.replies.length, 1);
    const [method, payload] = player.replies[0];
    assert.equal(method, 'editReply');
    assert.equal(payload.flags, MessageFlags.IsComponentsV2);
    assert.equal(payload.embeds, undefined);
    assert.equal(payload.content, undefined);
    assert.deepEqual(payload.allowedMentions, { parse: [] });
    const components = payload.components.map(component => component.toJSON());
    assert.deepEqual(components.map(component => component.type), [ComponentType.Container, ComponentType.ActionRow]);
    const [card, row] = components;
    assert.equal(card.accent_color, config.embed.color.default);
    assert.deepEqual(card.components.map(component => component.type), [
        ComponentType.Section, ComponentType.MediaGallery, ComponentType.TextDisplay
    ]);
    const [header, gallery, source] = card.components;
    assert.match(header.components[0].content, /^### .*玩家外觀 - Steve$/);
    assert.equal(header.accessory.type, ComponentType.Thumbnail);
    assert.equal(header.accessory.media.url, 'https://minotar.net/avatar/Steve/64.png');
    assert.equal(gallery.items.length, 1);
    assert.equal(gallery.items[0].media.url, 'https://starlightskins.lunareclipse.studio/render/default/Steve/full');
    assert.match(source.content, /使用 Minotar 與 StarLight Skins API/);
    assert.equal(row.components.length, 1);
    const [download] = row.components;
    assert.equal(download.style, ButtonStyle.Link);
    assert.equal(download.label, '下載 Steve 的外觀');
    assert.equal(download.url, 'https://minotar.net/download/Steve');
});

test('Minecraft 玩家外觀回覆失敗時使用共用錯誤回覆', async () => {
    const command = require('../src/commands/minecraft').createCommand(config);
    const player = createInteraction({ subcommand: '玩家外觀資訊', '玩家名稱': 'Steve' });
    const editReply = player.editReply.bind(player);
    player.editReply = async payload => {
        if (payload.flags === MessageFlags.IsComponentsV2) throw new Error('Discord 回覆失敗');
        return editReply(payload);
    };
    await command.execute(player, {});
    const [method, payload] = player.replies[0];
    assert.equal(method, 'editReply');
    assert.match(payload.embeds[0].toJSON().description, /Discord 回覆失敗/);
});

test('Minecraft 伺服器指令使用 fake transport，且預設圖示不依賴 CWD', async () => {
    const command = require('../src/commands/minecraft').createCommand(config);
    setDefaultHttpClient(createHttpClient({ transport: async request => {
        assert.match(request.url, /mcsrvstat/);
        return { data: {
            online: true, hostname: 'mc.example.test', ip: '203.0.113.20', port: 25565,
            version: '1.21', protocol: 767, motd: { clean: ['Hello'] },
            players: { online: 1, max: 20, list: ['Test_Player'] }
        } };
    } }));
    const server = createInteraction({ subcommand: '伺服器狀態資訊', '輸入伺服器位址': 'mc.example.test' });
    const originalCwd = process.cwd();
    process.chdir(os.tmpdir());
    try { await command.execute(server, {}); }
    finally { process.chdir(originalCwd); }
    assert.equal(server.replies.at(-1)[0], 'editReply');

    const missing = createInteraction({ subcommand: '伺服器狀態資訊' });
    await command.execute(missing, {});
    assert.equal(missing.replies.at(-1)[0], 'editReply');
});

test('時間戳指令涵蓋立即回覆、Modal 與輸入驗證', async () => {
    const command = require('../src/commands/unixTimestamp').createCommand(config);
    const now = createInteraction({ subcommand: '現在時間' });
    await command.execute(now, {});
    assert.equal(now.replies.at(-1)[0], 'editReply');

    const specified = createInteraction({ subcommand: '指定時間' });
    await command.execute(specified, {});
    assert.equal(specified.replies.at(-1)[0], 'modal');

    const values = { dateInput: '2026-07-14', timeInput: '12:34:56', timezoneInput: '+8' };
    const modal = createInteraction();
    modal.fields = { getTextInputValue: id => values[id] };
    await command.modalSubmitHandlers.unixTimestamp_modal(modal);
    assert.equal(modal.replies.at(-1)[0], 'reply');

    for (const invalid of [
        { dateInput: '14/07/2026', timeInput: '12:34:56', timezoneInput: '+8' },
        { dateInput: '2026-07-14', timeInput: 'noon', timezoneInput: '+8' },
        { dateInput: '2026-07-14', timeInput: '12:34:56', timezoneInput: 'UTC+8' },
        { dateInput: '2026-07-14', timeInput: '12:34:56', timezoneInput: '+15' }
    ]) {
        const interaction = createInteraction();
        interaction.fields = { getTextInputValue: id => invalid[id] };
        await command.modalSubmitHandlers.unixTimestamp_modal(interaction);
        assert.equal(interaction.replies.at(-1)[0], 'reply');
    }
});

test('管理查詢、公告與近期訊息刪除皆完成 Discord 生命週期', async () => {
    const selectedUser = { id: '222222222222222222' };
    const userInfo = createInteraction({ '用戶': selectedUser, '用戶Member': { displayName: 'Guild Name' } });
    await require('../src/commands/admin/userInfo').createCommand(config).execute(userInfo, {});
    assert.equal(userInfo.replies.at(-1)[0], 'editReply');

    const target = createInteraction().channel;
    const announcement = createInteraction({
        '訊息id或連結': '34567890123456789', '選擇頻道': target, '選擇身分組': { id: '333333333333333333', toString: () => '<@&333333333333333333>' }
    });
    await require('../src/commands/admin/announcement').createCommand(config).execute(announcement, {});
    assert.equal(announcement.replies.at(-1)[0], 'editReply');

    const messages = new Collection([
        ['a', { id: 'a', createdTimestamp: Date.now(), delete: async () => {} }],
        ['b', { id: 'b', createdTimestamp: Date.now(), delete: async () => {} }]
    ]);
    const currentChannel = {
        id: '23456789012345678',
        messages: { fetch: async () => messages },
        bulkDelete: async items => assert.equal(items.length, 2)
    };
    const deletion = createInteraction({ '數量': 2, currentChannel });
    await require('../src/commands/admin/messageDelete').createCommand(config).execute(deletion, {});
    assert.equal(deletion.replies.at(-1)[0], 'editReply');
});

test('臨時語音移除使用已設定頻道下拉選單，並拒絕過期選項', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-command-lifecycle-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = createStoreRegistry({ dataRoot: root });
    const context = { store };

    const voiceChannel = {
        id: '444444444444444444', guildId: '111111111111111111', type: ChannelType.GuildVoice,
        name: '臨時語音入口', permissionsFor: () => ({ missing: () => [] }),
        toString: () => '<#444444444444444444>'
    };
    const guildChannels = new Collection([[voiceChannel.id, voiceChannel]]);
    const temporaryVoice = require('../src/commands/admin/temporaryVoice').createCommand(config);
    const removeCommand = temporaryVoice.data.toJSON().options.find(option => option.name === '移除');
    assert.equal(removeCommand.options?.length || 0, 0, '移除子指令不再要求手動輸入頻道');
    const add = createInteraction({
        subcommand: '新增', '語音頻道': voiceChannel, '前綴': '小房間', guildChannels
    });
    await temporaryVoice.execute(add, context);
    const remove = createInteraction({ subcommand: '移除', guildChannels });
    await temporaryVoice.execute(remove, context);
    assert.equal(remove.replies.at(-1)[0], 'editReply');
    const payload = remove.replies.at(-1)[1];
    assert.match(payload.embeds[0].data.title, /移除臨時語音頻道入口/);
    assert.equal(payload.components[0].components[0].data.custom_id, 'temporary_voice_remove_select');
    assert.equal(payload.components[0].components[0].options[0].data.label, voiceChannel.name);
    assert.equal(payload.components[0].components[0].options[0].data.value, voiceChannel.id);

    remove.customId = 'temporary_voice_remove_select';
    remove.values = [voiceChannel.id];
    await temporaryVoice.componentHandlers.temporary_voice_remove_select(remove, context);
    assert.equal(remove.replies.at(-1)[0], 'update');
    assert.deepEqual(remove.replies.at(-1)[1].components, []);

    await temporaryVoice.componentHandlers.temporary_voice_remove_select(remove, context);
    assert.match(remove.replies.at(-1)[1].embeds[0].data.description, /已不存在/);

    const empty = createInteraction({ subcommand: '移除', guildChannels });
    await temporaryVoice.execute(empty, context);
    assert.match(empty.replies.at(-1)[1].embeds[0].data.description, /目前沒有已設定/);
});

test('臨時語音移除選單每頁最多 25 筆並可切換頁面', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-temporary-voice-pages-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = createStoreRegistry({ dataRoot: root });
    const context = { store };
    const repository = require('../util/temporaryVoiceRepository')
        .createTemporaryVoiceRepository(store.temporaryVoice);
    const guildChannels = new Collection();
    for (let index = 0; index < 26; index++) {
        const channelID = String(500000000000000000n + BigInt(index));
        guildChannels.set(channelID, { id: channelID, name: `入口 ${String(index).padStart(2, '0')}` });
        await repository.setEntrance('111111111111111111', channelID, `前綴 ${index}`);
    }

    const temporaryVoice = require('../src/commands/admin/temporaryVoice').createCommand(config);
    const remove = createInteraction({ subcommand: '移除', guildChannels });
    await temporaryVoice.execute(remove, context);
    const firstPage = remove.replies.at(-1)[1];
    assert.equal(firstPage.components[0].components[0].options.length, 25);
    assert.equal(firstPage.components[1].components[1].data.custom_id, 'temporary_voice_remove_page:1');

    remove.customId = 'temporary_voice_remove_page:1';
    await temporaryVoice.buttonHandlers.temporary_voice_remove_page(remove, context);
    const secondPage = remove.replies.at(-1)[1];
    assert.equal(secondPage.components[0].components[0].options.length, 1);
    assert.match(secondPage.embeds[0].data.description, /2 \/ 2/);
});

test('Twitch 管理指令經 repository 保存、更新及移除', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-twitch-command-lifecycle-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = createStoreRegistry({ dataRoot: root });
    const context = { store };

    let checks = 0;
    let reconciled = 0;
    const twitch = require('../src/commands/admin/twitchStream').createCommand(config, {
        requestTwitchCheck: async () => { checks += 1; },
        reconcileRemovedSubscription: async () => { reconciled += 1; }
    });
    const notificationChannel = {
        id: '555555555555555555', isTextBased: () => true, send: async () => {},
        toString: () => '<#555555555555555555>'
    };
    const addTwitch = createInteraction({ subcommand: '新增', 'twitch頻道id': 'https://twitch.tv/Test_Channel', '通知頻道': notificationChannel });
    await twitch.execute(addTwitch, context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(checks, 1);

    const openRemove = createInteraction({ subcommand: '移除' });
    await twitch.execute(openRemove, context);
    assert.equal(openRemove.replies.at(-1)[0], 'reply');

    openRemove.customId = `twitch_stream_remove:${openRemove.user.id}`;
    openRemove.values = ['test_channel'];
    await twitch.componentHandlers.twitch_stream_remove(openRemove, context);
    assert.equal(reconciled, 1);
});
