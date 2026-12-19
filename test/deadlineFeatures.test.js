'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { MessageFlags, MessageFlagsBitField } = require('discord.js');
const { createJsonRepository } = require('../core/jsonRepository');
const { createScheduler } = require('../core/scheduler');
const { loadConfig } = require('../core/config');
const { createRaffleDeadlineCoordinator } = require('../src/modules/event/raffle');
const { createDataCollectionDeadlineCoordinator } = require('../src/modules/event/data_collection');
const { createRaffleRepository } = require('../util/raffleRepository');
const { createDataCollectionRepository } = require('../util/dataCollectionRepository');

function schedulerStub() {
    const descriptors = [];
    return {
        descriptors,
        scheduleDeadline(descriptor) {
            descriptors.push(descriptor);
            return { reschedule() {}, async stop() {}, trigger: () => descriptor.run({ signal: new AbortController().signal }) };
        }
    };
}

test('抽選與資料收集的終態工作會釋放 scheduler 與 coordinator 兩層登記', async t => {
    const scheduler = createScheduler();
    t.after(() => scheduler.stop());
    const json = { listKeys: async () => [], read: async () => null };
    const record = { id: 'removed', guildID: 'guild', deadline: 4102444800, entryDeadline: 4102444800 };
    for (const create of [createRaffleDeadlineCoordinator, createDataCollectionDeadlineCoordinator]) {
        const coordinator = create(loadConfig());
        await coordinator.start({ client: {}, scheduler, store: { raffle: json, dataCollection: json } });
        const first = coordinator.schedule(record);
        assert.equal((await first.trigger()).status, 'success');
        const next = coordinator.schedule(record);
        assert.notEqual(next, first);
        assert.equal((await next.trigger()).status, 'success');
        await coordinator.stop();
    }
});

test('抽選先持久化 winners，Discord 失敗重試與重啟不會重新抽選', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-raffle-deadline-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const json = createJsonRepository({ directory: path.join(root, 'raffle') });
    const repository = createRaffleRepository(json);
    const raffle = await repository.create('guild', {
        entryDeadline: Math.floor(Date.now() / 1000) - 1,
        autoDraw: true, participants: ['1', '2', '3'], winnerCount: 2,
        roleID: 'guild',
        imageURLs: ['https://example.org/a.png', 'https://example.org/b.png'],
        channelID: 'channel', messageID: 'message', description: 'raffle'
    });
    let edits = 0;
    const message = {
        flags: new MessageFlagsBitField(MessageFlags.IsComponentsV2),
        async edit(payload) {
            edits += 1;
            assert.deepEqual(payload.allowedMentions, { parse: ['everyone'] });
            assert.equal(payload.components.at(-1).toJSON().components[0].disabled, true);
            assert.match(JSON.stringify(payload.components), /恭喜中選/);
            if (edits === 1) throw new Error('temporary Discord failure');
            const names = winners.map(id => `<@${id}>`).join('、');
            const items = payload.components[0].toJSON().components;
            assert.ok(items.at(-1).content.startsWith(`-# @everyone ・ ${raffle.id} ・ `));
            const gallery = items.find(item => item.items);
            assert.deepEqual(gallery.items.map(item => item.media.url), raffle.imageURLs);
            assert.match(items.at(-4).content, /^\*\*已登記\*\*：/);
            assert.equal(items.at(-3).divider, true);
            assert.equal(items.at(-2).content, `**恭喜中選**：${names}`);
        }
    };
    const channel = { messages: { fetch: async () => message } };
    const client = { channels: { fetch: async () => channel } };
    const scheduler = schedulerStub();
    const coordinator = createRaffleDeadlineCoordinator(loadConfig());
    await coordinator.start({ client, scheduler, store: { raffle: json } });
    const descriptor = scheduler.descriptors[0];
    await assert.rejects(descriptor.run(), /temporary Discord failure/);
    const pending = await repository.get('guild', raffle.id);
    assert.equal(pending.status, 'drawnPendingSync');
    const winners = [...pending.winners];
    await descriptor.run();
    assert.equal(await repository.get('guild', raffle.id), null);
    assert.equal(edits, 2);
    assert.equal(winners.length, 2);
    await coordinator.stop();
});

test('資料收集啟動時不為 closed 且無 pending 的紀錄呼叫 Discord API', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-collection-deadline-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const json = createJsonRepository({ directory: path.join(root, 'collections') });
    const repository = createDataCollectionRepository(json);
    const record = await repository.create('guild', { deadline: 1, adminSyncPending: false });
    await repository.update('guild', record.id, current => { current.status = 'closed'; });
    let fetches = 0;
    const client = { channels: { fetch: async () => { fetches += 1; } } };
    const scheduler = schedulerStub();
    const coordinator = createDataCollectionDeadlineCoordinator(loadConfig());
    await coordinator.start({ client, scheduler, store: { dataCollection: json } });
    assert.equal(scheduler.descriptors.length, 0);
    assert.equal(fetches, 0);
    await coordinator.stop();
});

test('資料收集重啟時重建遺失的公開面板，截止時重試停用同一則 V2 訊息', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-collection-reconcile-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const json = createJsonRepository({ directory: path.join(root, 'collections') });
    const repository = createDataCollectionRepository(json);
    const record = await repository.create('guild', {
        description: '介紹 @everyone', publicChannelID: 'public', publicMessageID: 'missing',
        imageURLs: ['https://example.test/a.png', 'https://example.test/b.jpg'],
        adminChannelID: 'admin', adminPageMessageIDs: ['admin-page'],
        whitelistUserIDs: ['12345678901234567'], deadline: Math.floor(Date.now() / 1000) + 3600
    });
    const sent = new Map();
    let edits = 0;
    const publicChannel = {
        messages: { fetch: async id => sent.get(id) },
        async send(payload) {
            const message = {
                id: String(sent.size + 1), payload, flags: new MessageFlagsBitField(payload.flags ?? 0),
                async edit(next) {
                    edits += 1;
                    if (edits === 1) throw new Error('temporary Discord failure');
                    this.payload = next;
                }
            };
            sent.set(message.id, message);
            return message;
        }
    };
    const adminChannel = { messages: { fetch: async () => ({ id: 'admin-page' }) } };
    const client = { channels: { fetch: async id => id === 'public' ? publicChannel : adminChannel } };
    const scheduler = schedulerStub();
    const config = loadConfig();
    const coordinator = createDataCollectionDeadlineCoordinator(config);
    await coordinator.start({ client, scheduler, store: { dataCollection: json } });
    await scheduler.descriptors[0].run();
    await coordinator.stop();
    const restored = await repository.get('guild', record.id);
    const panel = sent.get(restored.publicMessageID);
    const galleryURLs = () => panel.payload.components[0].toJSON().components
        .find(part => part.items).items.map(item => item.media.url);
    assert.deepEqual(galleryURLs(), record.imageURLs);
    assert.equal(panel.payload.flags, MessageFlags.IsComponentsV2);
    assert.deepEqual(panel.payload.allowedMentions, { parse: [], users: record.whitelistUserIDs, roles: [] });
    assert.match(panel.payload.components[0].toJSON().components.at(-1).content, /^-# <@12345678901234567> ・ /);

    await repository.update('guild', record.id, current => { current.deadline = 1; });
    const restarted = createDataCollectionDeadlineCoordinator(config);
    await restarted.start({ client, scheduler, store: { dataCollection: json } });
    const close = scheduler.descriptors[1].run;
    await assert.rejects(close(), /temporary Discord failure/);
    assert.equal((await repository.get('guild', record.id)).status, 'closing');
    await close();
    assert.equal((await repository.get('guild', record.id)).status, 'closed');
    assert.deepEqual(panel.payload.allowedMentions, { parse: [], users: record.whitelistUserIDs, roles: [] });
    assert.equal(panel.payload.components[1].toJSON().components[0].disabled, true);
    assert.equal(sent.size, 1);
    assert.deepEqual(galleryURLs(), record.imageURLs);
    await restarted.stop();
});
