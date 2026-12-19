'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { muteConsole } = require('./helpers/muteConsole');
const { createInteractionReplies } = require('./helpers/interactionReplies');
const { Collection, MessageFlags, MessageFlagsBitField, PermissionFlagsBits } = require('discord.js');
const { loadConfig } = require('../core/config');
const { createStoreRegistry } = require('../core/storeRegistry');
const { createDataCollectionRepository } = require('../util/dataCollectionRepository');
const { createRaffleRepository } = require('../util/raffleRepository');
const { createCommand: createDataCollectionCommand } = require('../src/commands/admin/dataCollection');
const { createCommand: createRaffleCommand } = require('../src/commands/admin/raffle');

function createChannel(id, sourceMessage) {
    const messages = new Collection();
    let sequence = 0;
    const channel = {
        id,
        isTextBased: () => true,
        toString: () => `<#${id}>`,
        messages: {
            fetch: async messageID => messageID === sourceMessage.id ? sourceMessage : messages.get(messageID) || null
        },
        async send(payload) {
            const message = {
                id: `${id}-message-${++sequence}`, channelId: id, payload,
                flags: new MessageFlagsBitField(payload.flags ?? 0),
                edit: async next => { message.payload = next; return message; },
                delete: async () => { messages.delete(message.id); }
            };
            messages.set(message.id, message);
            return message;
        }
    };
    return channel;
}

function createInteraction({ values = {}, channel, publicChannel, sourceMessage, userID = '12345678901234567' }) {
    const calls = [];
    const fields = {};
    const user = {
        id: userID, tag: 'Admin#0001', username: 'Admin', bot: false,
        send: async payload => { calls.push(['dm', payload]); return payload; },
        createDM: async () => channel
    };
    const member = { id: userID, user };
    const guild = {
        id: 'guild-admin',
        members: {
            cache: new Collection([[userID, member]]),
            fetch: async id => id ? member : new Collection([[userID, member]])
        },
        roles: { cache: new Collection() },
        channels: { fetch: async id => id === publicChannel.id ? publicChannel : channel }
    };
    const client = {
        isReady: () => false,
        channels: { fetch: async id => id === publicChannel.id ? publicChannel : channel }
    };
    return {
        client, guild, guildId: guild.id, channelId: channel.id, channel, user,
        memberPermissions: { has: permission => permission === PermissionFlagsBits.Administrator },
        message: { edit: async payload => { calls.push(['message.edit', payload]); return payload; } },
        customId: '', ...createInteractionReplies(calls),
        options: {
            getString: name => values[name] ?? null,
            getChannel: name => name === '選擇頻道' ? publicChannel : values[name] ?? null,
            getInteger: name => values[name] ?? null,
            getBoolean: name => values[name] ?? null,
            getRole: name => values[name] ?? null
        },
        fields: { getTextInputValue: id => fields[id] ?? '' },
        setFields(next) { Object.assign(fields, next); },
        inGuild: () => true,
        sourceMessage
    };
}

muteConsole();

async function confirmPreview(command, interaction, context, expected) {
    const [method, payload] = interaction.calls.at(-1);
    assert.equal(method, 'editReply');
    assert.deepEqual(interaction.calls[0], ['deferReply', { ephemeral: true }]);
    assert.deepEqual(payload.allowedMentions, { parse: [] });
    const [card, row] = payload.components.map(item => item.toJSON());
    assert.match(card.components.map(item => item.content).join('\n'), expected);
    assert.equal(card.components.find(item => item.items).items.length, 10);
    const [disabled, confirm, cancel] = row.components;
    assert.equal(disabled.disabled, true);
    assert.equal(confirm.label, '確認發布');
    assert.equal(cancel.label, '取消');
    const button = {
        ...interaction, ...createInteractionReplies([]), customId: confirm.custom_id,
        async update() { this.replied = true; }
    };
    await command.buttonHandlers[button.customId.split(':')[0]](button, context);
    return button.calls.at(-1)[1].components[0].toJSON().components[0].content;
}

test('資料收集建立、白名單提交、管理面板同步與人工刪除', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-data-command-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = createStoreRegistry({ dataRoot: root });
    const context = { store };
    const images = Array.from({ length: 11 }, (_, index) => `https://example.test/form-${index}.png`);
    const sourceMessage = {
        id: '34567890123456789', channelId: 'admin-channel', content: '請填寫以下資料 @everyone',
        attachments: new Collection([
            ['text', { contentType: 'text/plain', url: 'https://example.test/form.txt' }],
            ...images.map(url => [url, { url }])
        ])
    };
    const adminChannel = createChannel('admin-channel', sourceMessage);
    const publicChannel = createChannel('public-channel', sourceMessage);
    const values = {
        '訊息id或連結': sourceMessage.id,
        '截止時間': '2099-12-31 23:59',
        '白名單': '<@12345678901234567>',
        '管理面板': 'channel',
        '資料1': '姓名',
        '資料2': '聯絡方式'
    };
    let scheduled = null;
    const command = createDataCollectionCommand(loadConfig(), { scheduleCollection: record => { scheduled = record; } });
    const create = createInteraction({ values, channel: adminChannel, publicChannel, sourceMessage });
    await command.execute(create, context);
    assert.equal(scheduled, null);
    assert.deepEqual(await createDataCollectionRepository(store.dataCollection).list(), []);
    assert.equal(await publicChannel.messages.fetch('public-channel-message-1'), null);
    assert.match(await confirmPreview(command, create, context, /姓名、聯絡方式.*白名單.*通知對象.*12345678901234567/s), /操作成功/);
    assert.ok(scheduled?.id);

    const repository = createDataCollectionRepository(store.dataCollection);
    let record = (await repository.list())[0];
    assert.equal(record.status, 'open');
    assert.equal(record.adminSyncPending, false);
    const panel = await publicChannel.messages.fetch(record.publicMessageID);
    assert.deepEqual(record.publicMentionMessageIDs, []);
    assert.equal(panel.payload.flags, MessageFlags.IsComponentsV2);
    assert.equal(panel.payload.content, undefined);
    assert.equal(panel.payload.embeds, undefined);
    assert.deepEqual(panel.payload.allowedMentions, { parse: [], users: [create.user.id], roles: [] });
    const panelParts = panel.payload.components[0].toJSON().components;
    assert.ok(panelParts.at(-1).content.startsWith(`-# ${values['白名單']} ・ ${record.id} ・ `));
    assert.equal(panelParts[1].content, sourceMessage.content);
    assert.deepEqual(record.imageURLs, images.slice(0, 10));
    assert.equal(record.imageURL, images[0]);
    assert.deepEqual(panelParts[2].items.map(item => item.media.url), record.imageURLs);
    const adminID = record.adminPageMessageIDs[0];
    const adminPage = await adminChannel.messages.fetch(adminID);
    assert.equal(adminPage.payload.flags, MessageFlags.IsComponentsV2);
    assert.match(JSON.stringify(adminPage.payload.components), /尚未收到資料/);

    const submit = createInteraction({ values, channel: adminChannel, publicChannel, sourceMessage });
    submit.customId = `data_collection_submit:${record.id}`;
    assert.equal(panel.payload.components[1].toJSON().components[0].custom_id, submit.customId);
    await command.publicButtonHandlers.data_collection_submit(submit, context);
    assert.equal(submit.calls.at(-1)[0], 'showModal');

    const modal = createInteraction({ values, channel: adminChannel, publicChannel, sourceMessage });
    modal.customId = `data_collection_modal:${record.id}`;
    modal.setFields({ data_1: '王小明', data_2: 'test@example.test' });
    await command.publicModalSubmitHandlers.data_collection_modal(modal, context);
    record = await repository.get(create.guildId, record.id);
    assert.deepEqual(record.submissions[create.user.id].values, ['王小明', 'test@example.test']);
    assert.deepEqual(record.adminPageMessageIDs, [adminID]);
    assert.match(JSON.stringify(adminPage.payload.components), /王小明/);
    assert.deepEqual(adminPage.payload.allowedMentions, { parse: [] });
    const [, copy] = modal.calls.find(([name]) => name === 'dm');
    assert.equal(copy.flags, MessageFlags.IsComponentsV2);
    assert.deepEqual(copy.allowedMentions, { parse: [] });
    assert.match(copy.components[0].toJSON().components[1].content, /姓名.*\n王小明/);

    const deleteButton = createInteraction({ values, channel: adminChannel, publicChannel, sourceMessage });
    deleteButton.customId = `data_collection_delete:${record.id}`;
    await command.publicButtonHandlers.data_collection_delete(deleteButton, context);
    assert.equal(deleteButton.calls.at(-1)[0], 'showModal');

    const deletion = createInteraction({ values, channel: adminChannel, publicChannel, sourceMessage });
    deletion.customId = `data_collection_delete_modal:${record.id}`;
    deletion.setFields({ confirmation: 'y' });
    const fetchPublic = publicChannel.messages.fetch;
    publicChannel.messages.fetch = async () => { throw Object.assign(new Error('forbidden'), { code: 50013 }); };
    await assert.rejects(command.publicModalSubmitHandlers.data_collection_delete_modal(deletion, context), /forbidden/);
    assert.ok(await repository.get(create.guildId, record.id));
    publicChannel.messages.fetch = fetchPublic;
    await command.publicModalSubmitHandlers.data_collection_delete_modal(deletion, context);
    assert.equal(await repository.get(create.guildId, record.id), null);
    assert.equal(await adminChannel.messages.fetch(adminID), null);
    assert.equal(panel.payload.flags, MessageFlags.IsComponentsV2);
    assert.deepEqual(panel.payload.components[0].toJSON().components, panelParts);
    assert.deepEqual(panel.payload.allowedMentions, { parse: [], users: [create.user.id], roles: [] });
    assert.equal(panel.payload.components[1].toJSON().components[0].disabled, true);
});

test('抽選建立後參與按鈕可加入及取消，結果更新同一則 Discord 訊息', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-raffle-command-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = createStoreRegistry({ dataRoot: root });
    const context = { store };
    const images = Array.from({ length: 11 }, (_, index) => `https://example.org/${index}.png`);
    const sourceMessage = {
        id: '34567890123456789', channelId: 'admin-channel', content: '抽選介紹',
        attachments: new Collection([
            ['text', { contentType: 'text/plain', url: 'https://example.org/file.txt' }],
            ...images.map(url => [url, { contentType: 'image/png', url }])
        ])
    };
    const adminChannel = createChannel('admin-channel', sourceMessage);
    const publicChannel = createChannel('raffle-channel', sourceMessage);
    const values = {
        '訊息id或連結': sourceMessage.id,
        '截止時間': '2099-12-31 23:59',
        '抽選數量': 2,
        '提及身分組': { id: '23456789012345678' },
        '自動抽選': true,
        '白名單': '',
        '黑名單': ''
    };
    let scheduled = null;
    const command = createRaffleCommand(loadConfig(), { scheduleRaffle: record => { scheduled = record; } });
    const failing = createInteraction({ values, channel: adminChannel, publicChannel, sourceMessage });
    let writes = 0;
    const failingContext = { store: { raffle: {
        async update(...args) {
            if (++writes === 2) throw new Error('disk');
            return store.raffle.update(...args);
        }
    } } };
    await command.execute(failing, failingContext);
    assert.equal(writes, 0);
    assert.match(await confirmPreview(command, failing, failingContext, /白名單.*黑名單/s), /系統錯誤/);
    assert.equal(writes, 3);
    assert.equal(scheduled, null);
    assert.equal(await publicChannel.messages.fetch('raffle-channel-message-1'), null);
    assert.deepEqual(await createRaffleRepository(store.raffle).list(), []);
    const create = createInteraction({ values, channel: adminChannel, publicChannel, sourceMessage });
    await command.execute(create, context);
    assert.equal(scheduled, null);
    assert.deepEqual(await createRaffleRepository(store.raffle).list(), []);
    assert.match(await confirmPreview(command, create, context, /抽選人數.*2 位.*自動抽選.*開啟/s), /操作成功/);
    assert.ok(scheduled?.id);

    const repository = createRaffleRepository(store.raffle);
    const raffle = (await repository.list())[0];
    const panel = await publicChannel.messages.fetch(raffle.messageID);
    function assertGallery() {
        const [card] = panel.payload.components;
        assert.ok(card.toJSON().components.at(-1).content.startsWith(`-# <@&${raffle.roleID}> ・ ${raffle.id} ・ `));
        const gallery = card.toJSON().components.find(item => item.items);
        assert.deepEqual(gallery.items.map(item => item.media.url), images.slice(0, 10));
    }
    assertGallery();
    assert.equal(panel.payload.flags, MessageFlags.IsComponentsV2);
    assert.deepEqual(panel.payload.allowedMentions, { parse: [], roles: [raffle.roleID] });
    assert.equal(panel.payload.embeds, undefined);
    panel.flags = new MessageFlagsBitField(panel.payload.flags);
    const join = createInteraction({ values, channel: adminChannel, publicChannel, sourceMessage });
    join.message = panel;
    join.customId = `raffle_join:${raffle.id}`;
    await command.publicButtonHandlers.raffle_join(join, context);
    assertGallery();
    assert.deepEqual((await repository.get(create.guildId, raffle.id)).participants, [join.user.id]);
    assert.deepEqual(panel.payload.allowedMentions, { parse: [], roles: [raffle.roleID] });
    const items = panel.payload.components[0].toJSON().components;
    assert.match(items.at(-4).content, /^\*\*抽選人數\*\*：/);
    assert.match(items.at(-3).content, /^\*\*截止倒數\*\*：/);
    assert.equal(items.at(-2).content, `**已登記**：<@${join.user.id}>`);
    assert.ok(JSON.stringify(panel.payload.components).includes(`<@${join.user.id}>`));

    const cancel = createInteraction({ values, channel: adminChannel, publicChannel, sourceMessage });
    cancel.customId = `raffle_join:${raffle.id}`;
    cancel.message = panel;
    await command.publicButtonHandlers.raffle_join(cancel, context);
    assert.deepEqual(panel.payload.allowedMentions, { parse: [], roles: [raffle.roleID] });
    assertGallery();
    assert.deepEqual((await repository.get(create.guildId, raffle.id)).participants, []);
    assert.equal(panel.payload.components.at(-1).toJSON().components[0].custom_id, join.customId);
    assert.ok(!JSON.stringify(panel.payload.components).includes(`<@${join.user.id}>`));
});
