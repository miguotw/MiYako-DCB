const assert = require('node:assert/strict');
const test = require('node:test');
const { ComponentType, MessageFlags, MessageFlagsBitField } = require('discord.js');
const { loadConfig } = require('../core/config');
const config = loadConfig();
const command = require('../src/commands/admin/raffle').createCommand(config);
const { _test } = command;
const { createRaffleEmbed, participationRow, createRafflePayload } = require('../util/raffleViews').createRaffleViews(config);

test('明確選擇所有人時底欄顯示單一 @everyone，編輯時保留提及白名單', () => {
    const raffle = {
        id: 'id', guildID: '123', roleID: '123', status: 'open', description: '介紹 @here @everyone',
        winnerCount: 1, entryDeadline: 1785587400, participants: []
    };
    const initial = createRafflePayload(raffle);
    assert.deepEqual(initial.allowedMentions, { parse: ['everyone'] });
    const edit = createRafflePayload(raffle, { flags: new MessageFlagsBitField(MessageFlags.IsComponentsV2) });
    assert.deepEqual(edit.allowedMentions, initial.allowedMentions);
    for (const payload of [initial, edit]) {
        const parts = payload.components[0].toJSON().components;
        assert.match(parts.at(-1).content, /^-# @everyone ・ id ・ <t:\d+:f>$/);
        assert.doesNotMatch(JSON.stringify(parts.slice(0, -1)), /@here|@everyone/);
    }
    const silent = createRafflePayload({ ...raffle, roleID: null });
    assert.equal(silent.components[0].toJSON().type, ComponentType.Container);
    assert.match(silent.components[0].toJSON().components.at(-1).content, /^-# id ・ <t:\d+:f>$/);
    assert.deepEqual(silent.allowedMentions, { parse: [] });
});

test('手動截止保留圖片並停用按鈕，舊面板沿用 Embed', () => {
    const raffle = {
        id: 'id', description: '介紹', imageURL: 'https://example.org/image.png',
        status: 'closedPendingSync', autoDraw: false, winnerCount: 1,
        entryDeadline: 1785587400, participants: []
    };
    const payload = createRafflePayload(raffle);
    const card = JSON.stringify(payload.components[0]);
    assert.ok(card.includes(raffle.imageURL));
    assert.match(card, /已截止/);
    assert.doesNotMatch(card, /恭喜中選|已啟用自動抽選/);
    assert.equal(payload.components[0].toJSON().components.at(-2).content, '**已登記**：無');
    assert.equal(payload.components[1].toJSON().components[0].disabled, true);
    const legacy = createRafflePayload(raffle, {});
    assert.equal(legacy.embeds[0].toJSON().description, '介紹');
    assert.equal(legacy.components[0].toJSON().components[0].disabled, true);
    assert.equal(legacy.flags, undefined);
});

test('長介紹和大量登記者保留完整附件及所有中選者', () => {
    const participants = Array.from({ length: 300 }, (_, index) => `1234567890123456${100 + index}`);
    const payload = createRafflePayload({
        id: 'id', description: '文'.repeat(4096), participants, winnerCount: 100,
        status: 'drawnPendingSync', winners: participants.slice(0, 100), entryDeadline: 1785587400
    });
    assert.equal(payload.files[0].attachment.toString(), '文'.repeat(4096));
    assert.equal(payload.files[1].attachment.toString(), participants.join('\n'));
    const items = payload.components[0].toJSON().components;
    const winnerIndex = items.findIndex(item => item.content?.includes('恭喜中選'));
    assert.match(items[winnerIndex - 4].content, /^\*\*已截止\*\*：/);
    assert.match(items[winnerIndex - 3].content, /^\*\*已登記\*\*：300 位/);
    assert.equal(items[winnerIndex - 2].type, ComponentType.File);
    assert.equal(items[winnerIndex - 1].type, ComponentType.Separator);
    assert.equal(items[winnerIndex - 1].divider, true);
    assert.match(items[winnerIndex].content, /^\*\*恭喜中選\*\*：<@/);
    const text = items.map(item => item.content).join('');
    assert.ok(text.length <= 4000);
    assert.ok(text.includes(participants[99]));
});

test('抽選系統本身沒有建立抽選子指令', () => {
    const json = command.data.toJSON();
    assert.equal(json.name, '抽選系統');
    assert.equal(json.options.some(option => option.type === 1 || option.type === 2), false);
    assert.equal(json.options.some(option => option.name === '截止時間'), true);
    assert.equal(json.options.find(option => option.name === '提及身分組').required, false);
});

test('timezone 0 保留主機本機時間的原始解析結果', () => {
    const timestamp = _test.parseDeadline('2026-08-01 20:30', 0);
    assert.equal(timestamp, new Date(2026, 7, 1, 20, 30).getTime() / 1000);
});

test('正校正量會從主機解析結果扣除指定小時', () => {
    const base = _test.parseDeadline('2026-08-01 20:30', 0);
    assert.equal(_test.parseDeadline('2026-08-01 20:30', 1) - base, -3600);
    assert.equal(_test.parseDeadline('2026-08-01 20:30', -2) - base, 7200);
});

test('截止日期拒絕不存在的日期與錯誤格式', () => {
    assert.equal(_test.parseDeadline('2026-02-30 20:30', 0), null);
    assert.equal(_test.parseDeadline('2026/08/01 20:30', 0), null);
    assert.equal(_test.parseDeadline('2026-08-01 24:00', 0), null);
});

test('白黑名單只接受用戶或身分組提及並移除重複項目', () => {
    assert.deepEqual(
        _test.parseMentionTargets('<@12345678901234567>, <@12345678901234567> <@&23456789012345678>', '白名單'),
        [{ type: 'user', id: '12345678901234567' }, { type: 'role', id: '23456789012345678' }]
    );
    assert.throws(() => _test.parseMentionTargets('12345678901234567', '黑名單'), /僅接受 @用戶 或 @身分組/);
});

test('公開公告以 footer 顯示唯一 ID 與時間，並顯示登記名單', () => {
    const raffle = {
        id: 'secret-id', description: '介紹', winnerCount: 2, autoDraw: true,
        entryDeadline: 1785587400, participants: ['12345678901234567'],
        qualifiedUserIDs: ['23456789012345678'], winners: [], createdAt: new Date().toISOString()
    };
    const json = createRaffleEmbed(raffle).toJSON();
    assert.equal(json.fields.some(field => ['抽選 ID', '狀態'].includes(field.name)), false);
    assert.equal(json.footer.text, 'secret-id');
    assert.ok(json.timestamp);
    assert.equal(json.fields.some(field => field.name === '自動抽選'), false);
    assert.equal(json.fields.find(field => field.name === '抽選人數').value, '2 位 `已啟用自動抽選`');
    assert.equal(json.fields.find(field => field.name === '截止倒數').value, '<t:1785587400:R>');
    assert.match(json.fields.find(field => field.name === '已登記').value, /12345678901234567/);
    assert.equal(json.fields.some(field => field.name === '已具資格'), false);
    assert.equal(participationRow(raffle)[0].components[0].data.label, '參加/取消抽選');
});

test('公開公告一律不顯示已具資格欄位', () => {
    const json = createRaffleEmbed({
        id: 'id', description: '介紹', winnerCount: 1, autoDraw: false,
        entryDeadline: 1785587400, participants: [], qualifiedUserIDs: [], winners: [], createdAt: new Date().toISOString()
    }).toJSON();
    assert.equal(json.fields.some(field => field.name === '已具資格'), false);
});
