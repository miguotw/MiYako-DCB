const assert = require('node:assert/strict');
const test = require('node:test');
const { ComponentType, MessageFlags, MessageFlagsBitField } = require('discord.js');
const { loadConfig } = require('../core/config');
const config = loadConfig();
const command = require('../src/commands/admin/dataCollection').createCommand(config);
const {
    createMentionBatches, createPublicPanelPayload, paginateLines, sanitizeCell, syncAdminPanels
} = require('../util/dataCollectionViews').createDataCollectionViews(config);

test('身分組提及在小字底欄開頭，只有白名單身分組可收到通知', () => {
    const id = '23456789012345678';
    const record = {
        id: 'collection', deadline: 123, createdAt: 100000, description: '@everyone <@12345678901234567>',
        whitelistMentionTargets: [{ type: 'role', id }]
    };
    const payload = createPublicPanelPayload(record);
    const parts = payload.components[0].toJSON().components;
    const footer = parts.at(-1).content;
    assert.ok(footer.startsWith(`-# <@&${id}>`));
    assert.match(footer, /collection.*<t:100:f>$/);
    assert.deepEqual(footer.match(/<@[^>]+>|@everyone|@here/g), [`<@&${id}>`]);
    assert.match(parts[0].content, /資料收集/);
    assert.deepEqual(payload.allowedMentions, { parse: [], users: [], roles: [id] });
    const message = { flags: new MessageFlagsBitField(MessageFlags.IsComponentsV2) };
    const edited = createPublicPanelPayload(record, { message, disabled: true });
    assert.deepEqual(edited.allowedMentions, payload.allowedMentions);
    assert.deepEqual(edited.components[0].toJSON().components.at(-1), parts.at(-1));
});

test('舊資料收集紀錄重建時沿用單張圖片', () => {
    const imageURL = 'https://example.test/old.png';
    const payload = createPublicPanelPayload({ id: 'old', deadline: 123, description: '介紹', imageURL });
    const gallery = payload.components[0].toJSON().components.find(item => item.type === ComponentType.MediaGallery);
    assert.deepEqual(gallery.items.map(item => item.media.url), [imageURL]);
});

test('長篇介紹完整放入附件，V2 停用時替換附件，舊面板只更新按鈕', () => {
    const record = { id: 'collection', deadline: 123, description: '長'.repeat(4096) };
    const payload = createPublicPanelPayload(record);
    const file = payload.components[0].toJSON().components.find(item => item.type === ComponentType.File);
    assert.equal(file.file.url, `attachment://${payload.files[0].name}`);
    assert.equal(payload.files[0].attachment.toString(), record.description);
    assert.deepEqual(payload.allowedMentions, { parse: [] });

    const message = { flags: new MessageFlagsBitField(MessageFlags.IsComponentsV2) };
    const disabled = createPublicPanelPayload(record, { message, disabled: true });
    assert.deepEqual(disabled.attachments, []);
    assert.equal(disabled.components[1].toJSON().components[0].disabled, true);

    const legacy = createPublicPanelPayload(record, { message: {}, disabled: true });
    assert.equal(legacy.flags, undefined);
    assert.equal(legacy.components.length, 1);
    assert.equal(legacy.components[0].toJSON().components[0].disabled, true);
});

test('新管理面板寫入失敗時撤回新頁，已存在的頁面不受影響', async () => {
    let deleted = 0;
    const channel = {
        async send() { return { id: 'new', async delete() { deleted++; } }; }
    };
    const record = { id: 'c', guildID: 'g', adminChannelID: 'a', submissions: {} };
    await assert.rejects(syncAdminPanels({ channels: { fetch: async () => channel } }, record, {
        async update() { throw new Error('disk'); }
    }), /disk/);
    assert.equal(deleted, 1);
});

test('管理面板同步保留舊分頁格式，新增分頁使用 V2 並禁止提及', async () => {
    const legacy = { id: 'legacy', async edit(payload) { this.payload = payload; return this; } };
    const sent = [];
    const channel = {
        messages: { fetch: async () => legacy },
        async send(payload) { sent.push(payload); return { id: 'new' }; }
    };
    const record = {
        id: 'collection', guildID: 'guild', adminChannelID: 'admin', adminPageMessageIDs: ['legacy'],
        submissions: {
            first: { values: ['a'.repeat(3500)] },
            second: { values: ['b'.repeat(3500)] }
        }
    };
    const repository = { update: async (_guild, _id, updater) => updater(record) };
    await syncAdminPanels({ channels: { fetch: async () => channel } }, record, repository);
    assert.deepEqual(record.adminPageMessageIDs, ['legacy', 'new']);
    assert.equal(legacy.payload.flags, undefined);
    assert.match(legacy.payload.embeds[0].toJSON().description, /<@first>/);
    assert.equal(legacy.payload.components[0].toJSON().components[0].custom_id, 'data_collection_delete:collection');
    assert.equal(sent[0].flags, MessageFlags.IsComponentsV2);
    assert.equal(sent[0].components.length, 1);
    const footer = sent[0].components[0].toJSON().components.find(part => part.content?.startsWith('-# '));
    assert.match(footer.content, /^-# collection.*第 2\/2 頁/);
    assert.deepEqual(sent[0].allowedMentions, { parse: [] });
    record.adminSyncPending = true;
    channel.messages.fetch = async id => {
        if (id === 'legacy') return legacy;
        throw Object.assign(new Error('temporary'), { status: 503 });
    };
    await assert.rejects(syncAdminPanels({ channels: { fetch: async () => channel } }, record, repository), /temporary/);
    assert.deepEqual(record.adminPageMessageIDs, ['legacy', 'new']);
    assert.equal(record.adminSyncPending, true);
    assert.equal(sent.length, 1);
});

test('/admin 資料收集參數結構正確', () => {
    const json = command.data.toJSON();
    const options = Object.fromEntries(json.options.map(option => [option.name, option]));
    assert.equal(json.name, '資料收集');
    assert.equal(options['訊息id或連結'].required, true);
    assert.equal(options['選擇頻道'].required, true);
    assert.equal(options['截止時間'].required, true);
    assert.equal(options['白名單'].required, true);
    assert.equal(options['資料1'].required, true);
    assert.equal(options['管理面板'].required, true);
    assert.deepEqual(options['管理面板'].choices.map(({ name, value }) => ({ name, value })), [
        { name: '目前頻道', value: 'channel' },
        { name: '私信我', value: 'dm' }
    ]);
    assert.equal(options['資料2'].required, false);
    assert.equal(options['資料5'].max_length, 10);
    assert.ok(json.options.findIndex(option => option.name === '管理面板') < json.options.findIndex(option => option.name === '資料1'));
});

test('資料標題與提交長度設定會套用安全範圍', () => {
    assert.deepEqual(command._test.getDataCollectionLimits({}), { titleMaxLength: 10, submissionMaxLength: 20 });
    assert.deepEqual(command._test.getDataCollectionLimits({ titleMaxLength: 20, submissionMaxLength: 500 }), {
        titleMaxLength: 20, submissionMaxLength: 500
    });
    assert.deepEqual(command._test.getDataCollectionLimits({ titleMaxLength: 99, submissionMaxLength: 9999 }), {
        titleMaxLength: 45, submissionMaxLength: 700
    });
});

test('截止時間先按主機本機時間解析，再扣除人工校正量', () => {
    const base = command._test.parseDeadline('2026-08-01 20:30', 0);
    assert.equal(base, new Date(2026, 7, 1, 20, 30).getTime() / 1000);
    assert.equal(command._test.parseDeadline('2026-08-01 20:30', 1) - base, -3600);
    assert.equal(command._test.parseDeadline('2026-08-01 20:30', -2) - base, 7200);
    assert.equal(command._test.parseDeadline('2026-02-30 20:30', 0), null);
});

test('白名單只接受提及並去重', () => {
    assert.deepEqual(command._test.parseMentionTargets('<@12345678901234567> <@&23456789012345678> <@12345678901234567>'), [
        { type: 'user', id: '12345678901234567' },
        { type: 'role', id: '23456789012345678' }
    ]);
    assert.throws(() => command._test.parseMentionTargets('12345678901234567'), /僅接受 @用戶 或 @身分組/);
});

test('建立流程同時保留原始提及目標與展開後用戶', async () => {
    const result = await command._test.buildWhitelist(null, '<@12345678901234567> <@&23456789012345678>', async (_interaction, targets) => {
        assert.equal(targets.length, 2);
        return ['12345678901234567', '34567890123456789'];
    });
    assert.deepEqual(result, {
        targets: [
            { type: 'user', id: '12345678901234567' },
            { type: 'role', id: '23456789012345678' }
        ],
        userIDs: ['12345678901234567', '34567890123456789']
    });
});

test('白名單提及會依一般訊息長度分批', () => {
    const batches = createMentionBatches(
        [{ type: 'user', id: '12345678901234567' }, { type: 'role', id: '23456789012345678' }], 25
    );
    assert.deepEqual(batches, [
        { content: '<@12345678901234567>', userIDs: ['12345678901234567'], roleIDs: [] },
        { content: '<@&23456789012345678>', userIDs: [], roleIDs: ['23456789012345678'] }
    ]);
});

test('管理面板內容會逸出並依長度分頁', () => {
    assert.equal(sanitizeCell('**粗體** | 下一欄'), '\\*\\*粗體\\*\\* ｜ 下一欄');
    const pages = paginateLines(['a'.repeat(30), 'b'.repeat(30), 'c'.repeat(30)], 65);
    assert.deepEqual(pages.map(page => page.length), [61, 30]);
    assert.deepEqual(paginateLines(['x'.repeat(80)], 30).map(page => page.length), [30, 30, 20]);
});
