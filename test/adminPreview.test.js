'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { MessageFlags } = require('discord.js');
const { loadConfig } = require('../core/config');
const { createAdminPreview, userSummary } = require('../util/adminPreview');
const { createInteractionReplies } = require('./helpers/interactionReplies');

async function setup(options = {}) {
    let time = 100000;
    const published = [];
    const preview = createAdminPreview(loadConfig(), 'test_preview', '測試', async (_button, _context, channel, draft) => {
        published.push([channel.id, draft.description]);
        return '完成';
    }, () => time);
    const owner = { user: { id: 'owner' }, guildId: 'guild' };
    const slash = { ...owner, ...createInteractionReplies([]) };
    await preview.show(slash, {
        channel: { id: 'channel' }, draft: { description: '原文', imageURLs: [] }, details: [], ...options
    });
    const payload = slash.calls[0][1];
    const buttons = payload.components[1].toJSON().components;
    async function click(action, changes = {}) {
        const replies = createInteractionReplies([]);
        const button = {
            ...owner, ...replies, customId: buttons.find(item => item.custom_id.includes(`:${action}:`)).custom_id,
            async update(data) { this.replied = true; this.calls.push(['update', data]); },
            ...changes
        };
        await preview.buttonHandlers.test_preview(button, {});
        return button.calls.at(-1)[1];
    }
    return { published, payload, click, advance(ms) { time += ms; } };
}

test('只有原伺服器的操作者可確認，同時確認兩次只發布一次', async () => {
    const { click, published } = await setup();
    for (const changes of [{ user: { id: 'other' } }, { guildId: 'other' }]) {
        assert.ok((await click('confirm', changes)).flags & MessageFlags.Ephemeral);
    }
    assert.deepEqual(published, []);
    const [first, duplicate] = await Promise.all([click('confirm'), click('confirm')]);
    assert.match(JSON.stringify(first), /操作成功/);
    assert.ok(duplicate.flags & MessageFlags.Ephemeral);
    assert.deepEqual(published, [['channel', '原文']]);
});

test('取消、十分鐘逾時、確認期間到達截止時間均不發布，且不可重放', async () => {
    const cancelled = await setup();
    assert.match(JSON.stringify(await cancelled.click('cancel')), /已取消/);
    const expired = await setup();
    expired.advance(600000);
    assert.match(JSON.stringify(await expired.click('confirm')), /逾時/);
    const closed = await setup({ deadline: 101 });
    const result = await closed.click('confirm', {
        async update() { this.replied = true; closed.advance(1000); }
    });
    assert.match(JSON.stringify(result), /重新設定截止時間/);
    for (const flow of [cancelled, expired, closed]) {
        assert.ok((await flow.click('confirm')).flags & MessageFlags.Ephemeral);
        assert.deepEqual(flow.published, []);
    }
});

test('長預覽以私密附件保留完整介紹與通知名單，按鈕仍可確認', async () => {
    const description = '長'.repeat(4096);
    const targets = '<@12345678901234567> '.repeat(210);
    const { payload, click, published } = await setup({ draft: { description, imageURLs: [] }, targets });
    assert.deepEqual(payload.allowedMentions, { parse: [] });
    assert.equal(payload.files[0].attachment.toString(), description);
    assert.ok(payload.files[1].attachment.toString().endsWith(targets));
    assert.match(userSummary(Array.from({ length: 11 }, (_, i) => String(i))), /共 11 人/);
    await click('confirm');
    assert.deepEqual(published, [['channel', description]]);
});
