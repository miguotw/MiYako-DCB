'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { muteConsole } = require('./helpers/muteConsole');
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

muteConsole();

test.after(() => {
    setDefaultHttpClient(createHttpClient({ transport: async () => { throw new Error('測試結束後禁止 HTTP'); } }));
});

function queryContext() {
    return {
        router: { commandNames: ['延遲', '一言'] },
        signal: new AbortController().signal
    };
}

function assertAboutDetails(version, startup) {
    const startedAt = Math.floor(require('node:perf_hooks').performance.timeOrigin / 1000);
    assert.equal(version.content, `**目前版本**\n\`v${require('../package.json').version}\``);
    assert.equal(startup.content, `**啟動時間**\n<t:${startedAt}:R>`);
}

test('關於顯示版本、啟動時間、指令與成員統計，依選項顯示伺服器 ID', async () => {
    const context = queryContext();
    const about = require('../src/commands/about').createCommand(config);
    for (const showID of [true, false]) {
        const interaction = createInteraction({ '顯示伺服器唯一編號': showID });
        await about.execute(interaction, context);
        const [header, separator, provider, repository, version, startup, commands, guildList] = getV2Card(interaction);
        assert.equal(header.accessory.media.url, 'https://example.test/bot.png');
        const [title, introduction] = header.components.map(component => component.content);
        assert.match(title, /^### .*關於MiYako/);
        assert.equal(introduction, config.commands.about.introduce);
        assert.equal(separator.type, ComponentType.Separator);
        assert.equal(provider.content, `**服務提供者**\n<@${config.commands.about.provider}>`);
        assert.equal(repository.content, `**儲存庫**\n[前往 GitHub 儲存庫](${config.commands.about.repository})`);
        assertAboutDetails(version, startup);
        const [count, ...names] = commands.content.split('\n');
        assert.deepEqual(count.match(/\d+/g), ['2']);
        assert.deepEqual(names.join(' ').replaceAll('`', '').split(/\s*\|\s*/), context.router.commandNames);
        const [stats, ...guilds] = guildList.content.split('\n');
        assert.deepEqual(stats.match(/\d+/g), ['1', '12']);
        assert.deepEqual(guilds, [showID ? '- 測試站 `111111111111111111`' : '- 測試站']);
    }
});

test('關於的超長介紹以附件保留全文與伺服器資訊', async () => {
    const context = queryContext();
    const longAbout = createInteraction({ '顯示伺服器唯一編號': true });
    const intro = `${'介'.repeat(3999)}🌟${'紹'.repeat(95)}`;
    await require('../src/commands/about').createCommand({
        ...config, commands: { ...config.commands, about: { ...config.commands.about, introduce: intro } }
    }).execute(longAbout, context);
    const longCard = getV2Card(longAbout);
    assertAboutDetails(longCard[4], longCard[5]);
    const [longFile] = longAbout.replies[0][1].files;
    assert.equal(longCard.at(-1).file.url, `attachment://${longFile.name}`);
    const fullText = longFile.attachment.toString('utf8');
    assert.ok(fullText.startsWith(intro));
    assert.ok(fullText.endsWith('- 測試站 `111111111111111111`'));
});

test('IP 查詢拒絕無效位址並顯示有效查詢結果', async () => {
    const context = { signal: new AbortController().signal };
    const invalidIP = createInteraction({ '位址': 'example.com', userID: 'ip-invalid' });
    await require('../src/commands/ipQuery').createCommand(config).execute(invalidIP, context);
    assert.equal(invalidIP.replies.at(-1)[0], 'reply');

    setDefaultHttpClient(createHttpClient({ transport: async () => ({
        data: { status: 'success', country: 'TW', city: 'Taipei', isp: 'ISP', as: 'AS1', mobile: false, proxy: true, hosting: false }
    }) }));
    const validIP = createInteraction({ '位址': '203.0.113.10', userID: 'ip-valid' });
    await require('../src/commands/ipQuery').createCommand(config).execute(validIP, context);
    const [title, ...details] = getTextCard(validIP);
    assert.equal(details.pop(), '-# 使用 ip-api.com API');
    assert.match(title, /203\.0\.113\.10/);
    assert.deepEqual(details, [
        '**是行動網路**：否',
        '**是託管服務**：否',
        '**是代理服務**：是',
        '**服務供應商**：ISP',
        '**地理位置**：TW, Taipei',
        '**自治系統**：AS1'
    ]);
});

function getV2Card(interaction, expectedMethod = 'editReply') {
    assert.equal(interaction.replies.length, 1);
    const [method, payload] = interaction.replies[0];
    assert.equal(method, expectedMethod);
    assert.equal(payload.flags, MessageFlags.IsComponentsV2);
    assert.equal(payload.embeds, undefined);
    assert.equal(payload.content, undefined);
    assert.deepEqual(payload.allowedMentions, { parse: [] });
    assert.equal(payload.components.length, 1);
    const card = payload.components[0].toJSON();
    assert.equal(card.type, ComponentType.Container);
    assert.equal(card.accent_color, config.embed.color.default);
    return card.components;
}

function getTextCard(interaction, expectedMethod) {
    return getV2Card(interaction, expectedMethod).map(component => {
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
            `-# ${expectedSource} ・ 使用 Hitokoto 語句 API`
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
    assert.match(payload.components[0].toJSON().components[1].content, /一言 API 無法連線.*\n> .*\n> ```\n> [0-9a-f-]{36}\n> ```$/);
});

const heroPng = fs.readFileSync(path.join(__dirname, '../assets/minecraft/default_icon.png'));

const minecraftID = '0123456789abcdef0123456789abcdef';
const minecraftUUID = '01234567-89ab-cdef-0123-456789abcdef';

function playerHttp(name, hero, textures = { SKIN: {} }) {
    return createHttpClient({ transport: async request => {
        if (request.url === `https://api.mojang.com/users/profiles/minecraft/${name}`) {
            return { data: { id: minecraftID } };
        }
        if (request.url === `https://sessionserver.mojang.com/session/minecraft/profile/${minecraftID}`) {
            const value = Buffer.from(JSON.stringify({ textures })).toString('base64');
            return { data: { id: minecraftID, name, properties: [{ name: 'textures', value }] } };
        }
        return hero(request);
    } });
}

test('Minecraft 玩家資訊卡顯示右側頭像、UUID、模型與全身圖', async () => {
    const command = require('../src/commands/minecraft').createCommand(config);
    const player = createInteraction({ subcommand: '玩家外觀資訊', '玩家名稱': 'Steve' });
    const http = playerHttp('Steve', async request => {
        assert.equal(request.url, 'https://mc-heads.net/body/Steve');
        assert.equal(request.responseType, 'arraybuffer');
        assert.equal(request.maxContentLength, 2 * 1024 * 1024);
        assert.equal(request.maxRedirects, 0);
        assert.ok(request.signal);
        return { data: heroPng };
    }, { SKIN: { metadata: { model: 'slim' } }, CAPE: { url: 'http://textures.minecraft.net/texture/abcd' } });
    await command.execute(player, { http });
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
    assert.deepEqual(header.components.map(item => item.content), [
        `### ${config.commands.minecraft.emoji} ┃ 玩家資訊 - Steve`,
        `**UUID**：||${minecraftUUID}||`,
        '**模型**：纖細型 (Alex)'
    ]);
    assert.equal(header.accessory.type, ComponentType.Thumbnail);
    assert.equal(header.accessory.media.url, 'https://mc-heads.net/avatar/Steve/64');
    assert.equal(gallery.items.length, 1);
    assert.equal(gallery.items[0].media.url, 'attachment://minecraft-hero.png');
    assert.deepEqual(payload.files, [{ attachment: heroPng, name: 'minecraft-hero.png' }]);
    assert.match(source.content, /使用 Mojang 與 MCHeads API/);
    assert.deepEqual(row.components.map(button => button.label), ['下載外觀', '查看 NameMC']);
    assert.equal(row.components[1].url, `https://namemc.com/profile/${minecraftUUID}`);
    const [download] = row.components;
    assert.equal(download.style, ButtonStyle.Link);
    assert.equal(download.label, '下載外觀');
    assert.equal(download.url, 'https://mc-heads.net/download/Steve');
});

test('Minecraft MCHeads 無法提供全身圖時保留玩家資訊和下載按鈕', async () => {
    const command = require('../src/commands/minecraft').createCommand(config);
    const missing = Object.assign(new Error('404'), { isAxiosError: true, response: { status: 404 } });
    const oversized = Buffer.concat([heroPng, Buffer.alloc(2097152), heroPng]);
    for (const data of [missing, Buffer.from('<html>error</html>'), oversized]) {
        const player = createInteraction({ subcommand: '玩家外觀資訊', '玩家名稱': 'MiGuo' });
        const urls = [];
        const http = playerHttp('MiGuo', async ({ url }) => {
            urls.push(url);
            if (data instanceof Error) throw data;
            return { data };
        });
        await command.execute(player, { http });
        assert.deepEqual(urls, ['https://mc-heads.net/body/MiGuo']);
        const [, payload] = player.replies[0];
        assert.deepEqual(payload.files, []);
        const [card, row] = payload.components.map(item => item.toJSON());
        const [header, fallback, source] = card.components;
        assert.equal(header.components[2].content, '**模型**：經典型 (Steve)');
        assert.equal(header.accessory.media.url, 'https://mc-heads.net/avatar/MiGuo/64');
        assert.deepEqual(row.components.map(button => button.label), ['下載外觀', '查看 NameMC']);
        assert.match(fallback.content, /暫時無法載入/);
        assert.equal(source.content, '-# 使用 Mojang 與 MCHeads API');
        assert.equal(row.components[0].url, 'https://mc-heads.net/download/MiGuo');
    }
});

test('Minecraft 查無玩家時停止取圖，UUID 查詢忽略披風資料', async () => {
    const command = require('../src/commands/minecraft').createCommand(config);
    const missing = createInteraction({ subcommand: '玩家外觀資訊', '玩家名稱': 'Steve' });
    await command.execute(missing, { http: { get: async () => ({ status: 204 }) } });
    assert.match(JSON.stringify(missing.replies), /找不到這位/);
    const player = createInteraction({ subcommand: '玩家外觀資訊', '玩家名稱': minecraftUUID });
    await command.execute(player, { http: playerHttp('Steve', async () => ({ data: heroPng }), { CAPE: { url: 'https://example.org' } }) });
    const [card, row] = player.replies[0][1].components.map(item => item.toJSON());
    assert.equal(card.components[0].components[2].content, '**模型**：預設外觀');
    assert.deepEqual(row.components.map(button => button.label), ['下載外觀', '查看 NameMC']);
});

test('Minecraft 玩家名稱含路徑時直接驗證，取消時停止取圖', async () => {
    const command = require('../src/commands/minecraft').createCommand(config);
    const controller = new AbortController();
    let calls = 0;
    const http = createHttpClient({ transport: async () => {
        calls++;
        controller.abort(new Error('停止查詢'));
    } });
    const invalid = createInteraction({ subcommand: '玩家外觀資訊', '玩家名稱': '../Steve' });
    await command.execute(invalid, { http });
    assert.equal(calls, 0);
    assert.match(JSON.stringify(invalid.replies), /有效的 Minecraft 玩家名稱/);
    const player = createInteraction({ subcommand: '玩家外觀資訊', '玩家名稱': 'MiGuo' });
    await command.execute(player, { http, signal: controller.signal });
    assert.equal(calls, 1);
    assert.match(JSON.stringify(player.replies), /停止查詢/);
});

test('Minecraft 玩家外觀回覆失敗時使用共用錯誤回覆', async () => {
    const command = require('../src/commands/minecraft').createCommand(config);
    const player = createInteraction({ subcommand: '玩家外觀資訊', '玩家名稱': 'Steve' });
    const editReply = player.editReply.bind(player);
    player.editReply = async payload => {
        if (!payload.embeds) throw new Error('Discord 回覆失敗');
        return editReply(payload);
    };
    await command.execute(player, { http: playerHttp('Steve', async () => ({ data: heroPng })) });
    const [method, payload] = player.replies[0];
    assert.equal(method, 'editReply');
    assert.match(payload.components[0].toJSON().components[1].content, /Discord 回覆失敗/);
});

test('Minecraft 伺服器指令使用 fake transport，且預設圖示不依賴 CWD', async () => {
    const command = require('../src/commands/minecraft').createCommand(config);
    let serverMOTD = 'Hello';
    setDefaultHttpClient(createHttpClient({ transport: async request => {
        assert.equal(request.url, 'https://api.mcsrvstat.us/2/mc.example.test');
        return { data: {
            online: true, hostname: 'mc.example.test', ip: '203.0.113.20', port: 25565,
            version: '1.21', protocol: 767, motd: { clean: [serverMOTD] },
            players: { online: 1, max: 20, list: ['Test_Player'] }
        } };
    } }));
    const server = createInteraction({ subcommand: '伺服器狀態資訊', '輸入伺服器位址': 'mc.example.test' });
    const originalCwd = process.cwd();
    process.chdir(os.tmpdir());
    try { await command.execute(server, {}); }
    finally { process.chdir(originalCwd); }
    const [header, separator, ...body] = getV2Card(server);
    const source = body.pop();
    const players = body.pop();
    const [icon] = server.replies[0][1].files;
    assert.equal(icon.name, 'default_icon.png');
    assert.ok(path.isAbsolute(icon.attachment));
    assert.equal(header.accessory.media.url, `attachment://${icon.name}`);
    assert.equal(separator.type, ComponentType.Separator);
    assert.equal(header.components.length, 2);
    const [title, motd] = header.components.map(component => component.content);
    assert.match(title, /伺服器狀態 - mc\.example\.test/);
    assert.equal(motd, 'Hello');
    assert.equal(players.type, ComponentType.TextDisplay);
    assert.equal(players.content, '**線上玩家**：Test\\_Player\n-# 一次僅顯示最多 12 位玩家');
    assert.equal(source.type, ComponentType.TextDisplay);
    assert.equal(source.content, '-# 使用 mcsrvstat.us API');
    assert.deepEqual(body.map(detail => {
        assert.equal(detail.type, ComponentType.TextDisplay);
        return detail.content;
    }), [
        '**遊戲版本**：1.21',
        '**協定版本**：767',
        '**線上模式**：是',
        '**主機名稱**：mc.example.test',
        '**真實位址**：||203.0.113.20:25565||',
        '**玩家在線**：1 / 20'
    ]);

    serverMOTD = '服'.repeat(4096);
    const longStatus = createInteraction({ subcommand: '伺服器狀態資訊', '輸入伺服器位址': 'mc.example.test' });
    await command.execute(longStatus, {});
    const longStatusCard = getV2Card(longStatus);
    const [longStatusIcon, statusFile] = longStatus.replies[0][1].files;
    assert.equal(longStatusCard[0].accessory.media.url, `attachment://${longStatusIcon.name}`);
    assert.equal(longStatusCard[0].components.length, 1);
    assert.equal(longStatusCard.at(-2).file.url, `attachment://${statusFile.name}`);
    assert.deepEqual(longStatusCard.at(-1), source);
    assert.ok(statusFile.attachment.toString('utf8').startsWith(serverMOTD));

    const missing = createInteraction({ subcommand: '伺服器狀態資訊' });
    await command.execute(missing, {});
    assert.equal(missing.replies.at(-1)[0], 'editReply');
    assert.match(missing.replies.at(-1)[1].components[0].toJSON().components[1].content, /請選擇預設伺服器/);
});

test('Minecraft 位址與遠端診斷不進入終端或頻道日誌', async t => {
    const command = require('../src/commands/minecraft').createCommand(config);
    const terminal = [];
    const channel = [];
    t.mock.method(console, 'log', line => terminal.push(line));
    const address = 'mc.example.test:25565';
    const diagnostic = `${address} ${encodeURIComponent(address)} 203.0.113.20`;
    for (const mode of ['online', 'offline', 'error']) {
        setDefaultHttpClient(createHttpClient({ transport: async () => ({
            data: { online: mode === 'online', debug: { error: { ping: diagnostic } } }
        }) }));
        const interaction = createInteraction({ subcommand: '伺服器狀態資訊', '輸入伺服器位址': address });
        interaction.client.isReady = () => true;
        interaction.client.channels.cache.set(config.log.channel, {
            async send(payload) { channel.push(payload.content); }
        });
        if (mode === 'error') {
            const edit = interaction.editReply.bind(interaction);
            let first = true;
            interaction.editReply = async payload => {
                if (!first) return edit(payload);
                first = false;
                throw new Error(diagnostic);
            };
        }
        await command.execute(interaction, {});
    }
    for (const logs of [terminal, channel]) {
        assert.ok(logs.some(line => line.includes('未回應')));
        assert.equal(logs.filter(line => line.includes('事件 ID')).length, 1);
        assert.doesNotMatch(logs.join('\n'), /mc\.example|203\.0\.113|25565/);
    }
});

test('時間戳指令涵蓋立即回覆、Modal 與輸入驗證', async () => {
    const command = require('../src/commands/unixTimestamp').createCommand(config);
    const now = createInteraction({ subcommand: '現在時間' });
    await command.execute(now, {});
    const nowCard = getV2Card(now);

    const specified = createInteraction({ subcommand: '指定時間' });
    await command.execute(specified, {});
    assert.equal(specified.replies.at(-1)[0], 'modal');

    const values = { dateInput: '2026-07-14', timeInput: '12:34:56', timezoneInput: '+8' };
    const modal = createInteraction();
    modal.fields = { getTextInputValue: id => values[id] };
    await command.modalSubmitHandlers.unixTimestamp_modal(modal);
    const specifiedCard = getV2Card(modal, 'reply');
    const expectedSeconds = Date.parse('2026-07-14T12:34:56') / 1000 - 8 * 60 * 60;
    const nowSeconds = nowCard[1].content.match(/<t:(\d+):t>/)?.[1];
    assert.ok(nowSeconds);
    const expectedFormats = [
        ['t', '時間 (不含秒數)'], ['T', '時間 (包含秒數)'], ['d', '短日期'], ['D', '長日期'],
        ['f', '長日期與時間'], ['F', '長日期、星期與時間'],
        ['s', '短日期與時間 (不含秒數)'], ['S', '短日期與時間 (包含秒數)'], ['R', '相對時間']
    ];
    for (const [label, card, seconds] of [['現在時間', nowCard, nowSeconds], ['指定時間', specifiedCard, expectedSeconds]]) {
        const [title, ...body] = card;
        assert.equal(title.type, ComponentType.TextDisplay);
        assert.ok(title.content.endsWith(`時間戳 - ${label}`));
        assert.equal(body.length, 17);
        for (const [index, [style, name]] of expectedFormats.entries()) {
            const format = body[index * 2];
            if (index > 0) assert.equal(body[index * 2 - 1].type, ComponentType.Separator);
            assert.equal(format.type, ComponentType.TextDisplay);
            const formatted = `<t:${seconds}:${style}>`;
            assert.deepEqual(format.content.split('\n'), [`**${name}** ${formatted}`, '```', formatted, '```']);
        }
    }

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

test('管理查詢與近期訊息刪除皆完成 Discord 生命週期', async () => {
    const selectedUser = { id: '222222222222222222' };
    const userInfo = createInteraction({ '用戶': selectedUser, '用戶Member': { displayName: 'Guild Name' } });
    await require('../src/commands/admin/userInfo').createCommand(config).execute(userInfo, {});
    const card = getV2Card(userInfo);
    assert.equal(card.length, 8);
    const [header, separator, id, bot, created, avatar, banner, gallery] = card;
    assert.equal(header.components.length, 3);
    const [title, nickname, name] = header.components;
    assert.match(title.content, /Guild Name/);
    assert.equal(nickname.content, '**暱稱**：Guild Name');
    assert.equal(name.content, '**名稱**：`target_user`');
    assert.equal(id.content, '**用戶 ID**：||222222222222222222||');
    assert.equal(header.accessory.media.url, 'https://example.test/avatar.png');
    assert.equal(separator.type, ComponentType.Separator);
    assert.equal(bot.content, '**是機器人**：否');
    assert.equal(created.content, '**建立時間**：<t:1600000000:S> (<t:1600000000:R>)');
    assert.equal(avatar.content, '**大頭貼**：[開啟原圖](https://example.test/avatar.png)');
    assert.equal(banner.content, '**背景圖**：[開啟原圖](https://example.test/banner.png)');
    assert.equal(gallery.items[0].media.url, 'https://example.test/banner.png');

    const noBanner = createInteraction({ '用戶': selectedUser });
    const fetchUser = noBanner.client.users.fetch;
    noBanner.client.users.fetch = async id => ({ ...await fetchUser(id), bannerURL: () => null });
    await require('../src/commands/admin/userInfo').createCommand(config).execute(noBanner, {});
    const noBannerCard = getV2Card(noBanner);
    assert.equal(noBannerCard.length, 7);
    assert.equal(noBannerCard.at(-1).content, '**背景圖**：未設定');

    const messages = new Collection([
        ['a', { id: 'a', createdTimestamp: Date.now(), delete: async () => {} }],
        ['b', { id: 'b', createdTimestamp: Date.now(), delete: async () => {} }]
    ]);
    const currentChannel = {
        id: '23456789012345678',
        messages: { fetch: async () => messages },
        bulkDelete: async items => {
            assert.equal(items.length, 2);
            return new Collection([['a', items[0]]]);
        }
    };
    const deletion = createInteraction({ '數量': 2, currentChannel });
    await require('../src/commands/admin/messageDelete').createCommand(config).execute(deletion, {});
    assert.equal(deletion.replies.at(-1)[0], 'editReply');
    assert.match(JSON.stringify(deletion.replies.at(-1)), /已成功刪除 1 條/);
});

test('刪除舊訊息在取消或部分失敗時停止，回報已完成數量', async () => {
    const command = require('../src/commands/admin/messageDelete').createCommand(config);
    for (const cancel of [true, false]) {
        const controller = new AbortController();
        const deleted = [];
        const messages = new Collection(['a', 'b'].map(id => [id, {
            id, createdTimestamp: Date.now() - 14 * 86400000,
            async delete() {
                deleted.push(id);
                if (cancel) setImmediate(() => controller.abort());
                else throw new Error('Discord failure');
            }
        }]));
        const interaction = createInteraction({ '數量': 2, currentChannel: { messages: { fetch: async () => messages } } });
        await command.execute(interaction, { signal: controller.signal });
        assert.deepEqual(deleted, ['a']);
        const reply = JSON.stringify(interaction.replies.at(-1));
        assert.match(reply, cancel ? /已停止刪除，已刪除 1 條/ : /刪除中斷，已刪除 0 條/);
    }
});

test('管理公告依序發送來源圖片，僅明確選擇所有人時允許群體通知', async () => {
    const command = require('../src/commands/admin/announcement').createCommand(config);
    const roleId = '333333333333333333';
    const guildId = '111111111111111111';
    const selectedRole = { id: roleId, toString: () => `<@&${roleId}>` };
    const everyoneRole = { id: guildId, toString: () => '@everyone' };
    const body = `來源內容 @everyone @here <@222222222222222222> <@&444444444444444444> <@&${guildId}>`;
    const images = ['https://example.test/image.png', 'https://example.test/image.webp'];
    const pdf = ['pdf', { url: 'https://example.test/notice.pdf', contentType: 'application/pdf' }];
    const target = createInteraction().channel;
    const sent = [];
    target.send = async payload => sent.push(payload);

    for (const [role, expectedMentions] of [
        [selectedRole, { parse: [], roles: [roleId] }],
        [null, { parse: [] }],
        [everyoneRole, { parse: ['everyone'] }]
    ]) {
        const interaction = createInteraction({
            '訊息id或連結': '34567890123456789', '選擇頻道': target, '選擇身分組': role
        });
        const attachments = new Collection([pdf]);
        if (role !== everyoneRole) {
            for (const url of images) attachments.set(url, { url });
        }
        interaction.channel.messages.fetch = async () => ({ content: body, attachments });
        interaction.deferReply = async options => {
            assert.deepEqual(options, { ephemeral: true });
            interaction.deferred = true;
        };
        const before = sent.length;
        await command.execute(interaction, {});
        assert.equal(sent.length, before);
        const preview = interaction.replies.at(-1)[1];
        assert.deepEqual(preview.allowedMentions, { parse: [] });
        const [previewCard, buttons] = preview.components.map(item => item.toJSON());
        assert.match(previewCard.components.at(-1).content, /發布頻道/);
        assert.equal(previewCard.components.find(item => item.items)?.items.length ?? 0, role === everyoneRole ? 0 : 2);
        interaction.customId = buttons.components[0].custom_id;
        await command.buttonHandlers.announcement_preview(interaction, {});
        assert.equal(sent.length, before + 1);
        const payload = sent.at(-1);
        assert.equal(payload.flags, MessageFlags.IsComponentsV2);
        assert.equal(payload.content, undefined);
        assert.equal(payload.embeds, undefined);
        assert.deepEqual(payload.allowedMentions, expectedMentions);
        const components = payload.components.map(component => component.toJSON());
        assert.equal(components.length, 1);
        const card = components.at(-1);
        assert.equal(card.type, ComponentType.Container);
        assert.equal(card.accent_color, config.embed.color.default);
        assert.equal(card.components[0].content, `### ${config.commands.announcement.emoji} ┃ 公告`);
        const expectedBody = role === everyoneRole ? body.replace('@everyone @here', '@\u200beveryone @\u200bhere') : body;
        assert.equal(card.components[1].content, expectedBody);
        const footer = card.components.at(-1).content;
        assert.equal(footer.replace(/<t:\d+:f>$/, ''), role ? `-# ${role} ・ ` : '-# ');
        const gallery = card.components.find(item => item.type === ComponentType.MediaGallery);
        if (role === everyoneRole) {
            assert.equal(gallery, undefined);
        } else {
            assert.equal(gallery.type, ComponentType.MediaGallery);
            assert.deepEqual(gallery.items.map(item => item.media.url), images);
        }
        const [method, status] = interaction.replies.at(-1);
        assert.equal(method, 'editReply');
        assert.match(status.components[0].toJSON().components[1].content, /公告已發送/);
    }

    const invalidTarget = createInteraction({
        '選擇頻道': { ...target, type: ChannelType.GuildVoice }
    });
    await command.execute(invalidTarget, {});
    assert.match(invalidTarget.replies.at(-1)[1].components[0].toJSON().components[1].content, /一般文字頻道/);
    assert.equal(sent.length, 3);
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
    const result = remove.replies.at(-1)[1];
    assert.deepEqual(result.embeds, []);
    assert.equal(result.components.length, 1);
    assert.match(result.components[0].toJSON().components[1].content, /已移除入口/);

    await temporaryVoice.componentHandlers.temporary_voice_remove_select(remove, context);
    assert.match(remove.replies.at(-1)[1].components[0].toJSON().components[1].content, /已不存在/);

    const empty = createInteraction({ subcommand: '移除', guildChannels });
    await temporaryVoice.execute(empty, context);
    assert.match(empty.replies.at(-1)[1].components[0].toJSON().components[1].content, /目前沒有已設定/);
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

test('並行 Minecraft 查詢使用獨立 Buffer，過大圖示回退到預設附件', async () => {
    const command = require('../src/commands/minecraft').createCommand(config);
    await Promise.all([16, 32, 262144, 262145, 300000].map(async size => {
        const bytes = Buffer.alloc(size, size % 255);
        const icon = 'data:image/png;base64,' + bytes.toString('base64');
        const server = createInteraction({ subcommand: '伺服器狀態資訊', '輸入伺服器位址': 'mc.example.test' });
        await command.execute(server, { http: { get: async () => ({ data: { online: true, icon } }) } });
        const [file] = server.replies[0][1].files;
        if (size <= 262144) assert.deepEqual(file.attachment, bytes);
        else assert.equal(path.basename(file.attachment), 'default_icon.png');
    }));
});
