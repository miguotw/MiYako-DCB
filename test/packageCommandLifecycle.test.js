'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { muteConsole } = require('./helpers/muteConsole');
const { createPanelReplies } = require('./helpers/interactionReplies');
const { ComponentType, MessageFlags, MessageFlagsBitField } = require('discord.js');
const { loadConfig } = require('../core/config');
const { createHttpClient, setDefaultHttpClient } = require('../core/http');
const { createStoreRegistry } = require('../core/storeRegistry');
const { createPackageTrackingRepository } = require('../util/packageTrackingRepository');
const { createPackageTrackingTools } = require('../util/getPackageTracking');
const { createCommand } = require('../src/commands/packageTracking');

function createInteraction(flags = MessageFlags.IsComponentsV2) {
    const calls = [];
    const fields = { trackingNumber: 'TRACK123', note: '測試備註' };
    return {
        client: { isReady: () => false },
        user: { id: 'package-owner', tag: 'owner#0001' },
        guildId: 'package-guild', channelId: 'package-channel',
        message: { id: 'package-panel', flags: new MessageFlagsBitField(flags) },
        customId: '', values: [], ...createPanelReplies(calls),
        fields: { getTextInputValue: id => fields[id] ?? '' },
        setFields(values) { Object.assign(fields, values); },
        async deferUpdate() { this.deferred = true; calls.push(['deferUpdate']); }
    };
}

function readPackageCard(payload, flags = MessageFlags.IsComponentsV2) {
    assert.equal(payload.flags, flags);
    assert.equal(payload.content, undefined);
    assert.equal(payload.embeds, undefined);
    assert.deepEqual(payload.allowedMentions, { parse: [] });
    const [card, ...rows] = payload.components.map(component => component.toJSON());
    assert.equal(card.type, ComponentType.Container);
    assert.ok(rows.every(row => row.type === ComponentType.ActionRow));
    const text = card.components.filter(component => component.type === ComponentType.TextDisplay)
        .map(component => component.content);
    assert.ok(text.join('').length <= 4000);
    return { text, rows };
}

function packageData(status = '運送中') {
    return {
        tracking_number: 'TRACK123', carrier: { name: '測試物流' }, short_url: { identifier: 'short' },
        package_history: [
            { status, delivery_stage: 'shipping', checkpoint_status: 'moving', time: 1_820_000_000 },
            { status: '[已收件](https://unsafe.example)', created_at: '2026-07-13T00:00:00.000Z' }
        ]
    };
}

muteConsole();

test.after(() => {
    setDefaultHttpClient(createHttpClient({ transport: async () => { throw new Error('測試結束後禁止 HTTP'); } }));
});

test('物流多步互動從新增到刪除皆以 owner ID 與 package ID 直接定位', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-package-command-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = createStoreRegistry({ dataRoot: root });
    const context = { store };
    const localConfig = structuredClone(loadConfig());
    localConfig.commands.packageTracking.trackTwToken = 'test-track-token';
    let latestStatus = '運送中';
    const stateChanges = [];
    setDefaultHttpClient(createHttpClient({ transport: async request => {
        if (request.url.endsWith('/carrier/available')) {
            return { data: [{ id: 'carrier-1', name: '測試物流', requirements: [] }] };
        }
        if (request.url.endsWith('/carrier/detect')) return { data: { carriers: ['carrier-1'] } };
        if (request.url.endsWith('/package/import')) {
            assert.equal(request.data.notify_state, 'inactive');
            return { data: { TRACK123: 'package-1' } };
        }
        if (request.url.includes('/package/tracking/')) return { data: packageData(latestStatus) };
        if (request.url.includes('/package/state/')) {
            stateChanges.push(request.url.split('/').at(-1));
            return { data: { ok: true } };
        }
        throw new Error(`未預期的 Track.TW 請求：${request.method} ${request.url}`);
    } }));

    const command = createCommand(localConfig);
    const interaction = createInteraction();
    await command.execute(interaction, context);
    assert.equal(interaction.calls.at(-1)[0], 'reply');
    const panel = readPackageCard(interaction.calls.at(-1)[1]);
    assert.match(panel.text[0], /包裹管理面板/);
    const panelButtons = panel.rows[0].components;
    assert.deepEqual(panelButtons.slice(1).map(button => button.label), ['追蹤中包裹', '已封存包裹', '刪除包裹']);
    assert.equal(panelButtons.at(-1).style, 4, '刪除包裹按鈕使用紅色 Danger');

    interaction.customId = 'package_panel_add';
    await command.buttonHandlers.package_panel_add(interaction, context);
    const noteField = target => target.calls.at(-1)[1].toJSON().components
        .map(row => row.components[0]).find(input => input.custom_id === 'note');
    assert.equal(noteField(interaction).max_length, 100);
    const limit = '字'.repeat(98) + '📦';
    const submitNote = async (customId, note) => {
        const target = createInteraction();
        target.customId = customId;
        target.setFields({ note });
        await command.modalSubmitHandlers[customId.split(':')[0]](target, context);
        return target;
    };
    const invalidAdd = await submitNote('package_panel_add_modal', limit + '超');
    assert.equal(invalidAdd.calls[0][0], 'reply');
    assert.ok(invalidAdd.calls[0][1].flags & MessageFlags.Ephemeral);
    interaction.setFields({ note: limit });
    interaction.customId = 'package_panel_add_modal';
    interaction.deferred = false;
    await command.modalSubmitHandlers.package_panel_add_modal(interaction, context);
    const imported = readPackageCard(interaction.calls.at(-1)[1]);
    assert.match(imported.text.join('\n'), /\|\|`TRACK123`\|\|/);

    const repository = createPackageTrackingRepository(store.packageTracking, { maxActivePackages: 20 });
    let record = await repository.getPackage(interaction.user.id, 'package-1');
    assert.equal(record.status, 'active');
    assert.equal(record.userID, interaction.user.id);
    assert.equal(record.note, limit);
    const openNote = async () => {
        const target = createInteraction();
        target.customId = 'package_panel_note:package-1';
        await command.buttonHandlers.package_panel_note(target, context);
        return noteField(target);
    };
    const field = await openNote();
    assert.equal(field.max_length, 100);
    assert.equal(field.value, limit);
    const edit = note => submitNote('package_panel_note_modal:package-1', note);
    const savedNote = async () => (await repository.getPackage(interaction.user.id, 'package-1')).note;
    const invalidEdit = await edit(limit + '超');
    assert.ok(invalidEdit.calls[0][1].flags & MessageFlags.Ephemeral);
    assert.equal(await savedNote(), limit);
    const legacy = '舊'.repeat(200);
    await repository.updatePackage(interaction.user.id, 'package-1', { note: legacy });
    const legacyField = await openNote();
    assert.equal(legacyField.value, undefined);
    assert.equal(legacyField.required, true);
    assert.equal(await savedNote(), legacy);
    await edit('  ');
    assert.equal(await savedNote(), legacy);
    await edit(limit);
    assert.equal(await savedNote(), limit);
    await edit('');
    assert.equal(await savedNote(), '');
    const backendLogs = [];
    interaction.client = {
        isReady: () => true,
        channels: {
            cache: new Map([[localConfig.log.channel, {
                send(payload) {
                    backendLogs.push(payload);
                    return Promise.resolve();
                }
            }]])
        }
    };

    interaction.customId = 'package_panel_active';
    await command.buttonHandlers.package_panel_active(interaction, context);
    assert.equal(readPackageCard(interaction.calls.at(-1)[1]).rows[0].components[0].custom_id,
        'package_panel_select_active_package');
    interaction.customId = 'package_panel_select_active_package';
    interaction.values = ['package-1'];
    latestStatus = '抵達配送站';
    await command.componentHandlers.package_panel_select_active_package(interaction, context);
    assert.match(readPackageCard(interaction.calls.at(-1)[1]).text.join('\n'), /抵達配送站/);

    interaction.customId = 'package_panel_note:package-1';
    await command.buttonHandlers.package_panel_note(interaction, context);
    interaction.customId = 'package_panel_note_modal:package-1';
    interaction.setFields({ note: '更新後備註' });
    await command.modalSubmitHandlers.package_panel_note_modal(interaction, context);
    assert.equal((await repository.getPackage(interaction.user.id, 'package-1')).note, '更新後備註');
    const notedPayload = interaction.calls.filter(([name]) => name === 'editReply').at(-1)[1];
    assert.equal(readPackageCard(notedPayload).text[0],
        `### ${localConfig.commands.packageTracking.emoji} ┃ 物流追蹤 - 更新後備註`);

    const legacyNotification = createInteraction(0);
    legacyNotification.customId = 'package_panel_refresh:package-1';
    await command.buttonHandlers.package_panel_refresh(legacyNotification, context);
    assert.deepEqual(legacyNotification.calls.map(([method]) => method), ['deferUpdate', 'editReply']);
    const legacyPayload = legacyNotification.calls.at(-1)[1];
    assert.equal(legacyPayload.flags, undefined);
    assert.match(legacyPayload.embeds[0].toJSON().title, /更新後備註/);
    assert.equal(legacyPayload.components[0].toJSON().components[0].custom_id, 'package_panel_refresh:package-1');

    interaction.customId = 'package_panel_refresh:package-1';
    await command.buttonHandlers.package_panel_refresh(interaction, context);
    interaction.customId = 'package_panel_archive:package-1';
    await command.buttonHandlers.package_panel_archive(interaction, context);
    assert.equal((await repository.getPackage(interaction.user.id, 'package-1')).status, 'archived');
    const archivedPayload = interaction.calls.filter(([name]) => name === 'editReply').at(-1)[1];
    assert.equal(readPackageCard(archivedPayload).text[0],
        `### ${localConfig.commands.packageTracking.emoji} ┃ 物流追蹤 - 更新後備註（已封存）`);
    const archivedDeleteButton = command._test.createArchivedActionsRows(record).at(0).components.at(1).data;
    assert.equal(archivedDeleteButton.label, '刪除包裹');
    assert.equal(archivedDeleteButton.style, 4);

    interaction.customId = 'package_panel_archived';
    await command.buttonHandlers.package_panel_archived(interaction, context);
    assert.equal(readPackageCard(interaction.calls.at(-1)[1]).rows[0].components[0].custom_id,
        'package_panel_select_archived_package');
    interaction.customId = 'package_panel_select_archived_package';
    interaction.values = ['package-1'];
    await command.componentHandlers.package_panel_select_archived_package(interaction, context);
    assert.match(readPackageCard(interaction.calls.at(-1)[1]).text[0], /已封存/);

    interaction.customId = 'package_panel_wake:package-1';
    await command.buttonHandlers.package_panel_wake(interaction, context);
    assert.equal((await repository.getPackage(interaction.user.id, 'package-1')).status, 'active');
    assert.equal(readPackageCard(interaction.calls.at(-1)[1]).rows[0].components[0].custom_id,
        'package_panel_refresh:package-1');

    interaction.customId = 'package_panel_archive:package-1';
    await command.buttonHandlers.package_panel_archive(interaction, context);
    assert.equal((await repository.getPackage(interaction.user.id, 'package-1')).status, 'archived');

    interaction.customId = 'package_panel_delete_archived';
    interaction.deferred = false;
    interaction.replied = false;
    await command.buttonHandlers.package_panel_delete_archived(interaction, context);
    const deleteMenu = interaction.calls.at(-1)[1];
    assert.equal(readPackageCard(deleteMenu, MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral)
        .rows[0].components[0].custom_id, 'package_panel_delete_archived_select');
    interaction.customId = 'package_panel_delete_archived_select';
    interaction.values = ['package-1'];
    await command.componentHandlers.package_panel_delete_archived_select(interaction, context);
    const deleteModal = interaction.calls.filter(([name]) => name === 'showModal').at(-1)[1];
    interaction.customId = deleteModal.data.custom_id;
    interaction.setFields({ confirmation: 'y' });
    interaction.deferred = false;
    await command.modalSubmitHandlers.package_panel_delete_confirm(interaction, context);
    assert.equal(await repository.getPackage(interaction.user.id, 'package-1'), null);
    assert.deepEqual(interaction.calls.at(-2), ['deferReply', { flags: MessageFlags.Ephemeral }]);
    const deleted = readPackageCard(interaction.calls.at(-1)[1]);
    assert.match(deleted.text.join('\n'), /已刪除/);
    assert.deepEqual(deleted.rows, []);
    assert.deepEqual(stateChanges, ['archive', 'inbox', 'archive', 'delete']);
    for (const message of ['物流追蹤有更新', '修改了物流追蹤備註', '封存了物流追蹤', '刪除了物流追蹤']) {
        assert.ok(backendLogs.some(payload => payload.content.includes(message)), `後台應提示：${message}`);
    }
    assert.ok(backendLogs.every(payload => !payload.content.includes('TRACK123')), '後台日誌不得洩漏物流單號');

    interaction.deferred = false;
    interaction.replied = false;
    await command.modalSubmitHandlers.package_panel_delete_confirm(interaction, context);
    assert.deepEqual(stateChanges, ['archive', 'inbox', 'archive', 'delete'], '重放不得再次呼叫遠端刪除');
});

test('封存包裹刪除選單完整分頁，遠端失敗時保留本機資料', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-package-delete-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = createStoreRegistry({ dataRoot: root });
    const context = { store };
    const localConfig = structuredClone(loadConfig());
    localConfig.commands.packageTracking.trackTwToken = 'test-track-token';
    const command = createCommand(localConfig);
    const records = Array.from({ length: 51 }, (_, index) => ({
        userID: 'package-owner', userPackageID: `archived-${index}`,
        carrierName: '測試物流', trackingNumber: `TRACK-${index}`,
        note: '', status: 'archived', updatedAt: new Date(51 - index).toISOString()
    }));
    await store.packageTracking.write('package-owner', { packages: records, reservations: [], outbox: [] });

    const pageInteraction = createInteraction(MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
    pageInteraction.customId = 'package_panel_delete_archived_page:2';
    await command.buttonHandlers.package_panel_delete_archived_page(pageInteraction, context);
    assert.equal(pageInteraction.calls.at(-1)[0], 'update');
    const lastPage = readPackageCard(pageInteraction.calls.at(-1)[1]);
    assert.match(lastPage.text[1], /3 \/ 3/);
    const [select] = lastPage.rows[0].components;
    assert.equal(select.options.length, 1);
    assert.equal(select.min_values, 1);
    assert.equal(select.max_values, 1);
    assert.equal(lastPage.rows[1].components[1].disabled, true);

    pageInteraction.message.flags = new MessageFlagsBitField(MessageFlags.Ephemeral);
    await command.buttonHandlers.package_panel_delete_archived_page(pageInteraction, context);
    const legacyPage = pageInteraction.calls.at(-1)[1];
    assert.equal(legacyPage.flags, undefined);
    assert.match(legacyPage.embeds[0].toJSON().description, /3 \/ 3/);

    setDefaultHttpClient(createHttpClient({ transport: async request => {
        if (request.url.includes('/package/state/')) throw new Error('Track.TW 暫時失敗');
        throw new Error(`未預期請求 ${request.url}`);
    } }));
    const interaction = createInteraction();
    interaction.customId = 'package_panel_delete:archived-0';
    await command.buttonHandlers.package_panel_delete(interaction, context);
    const modal = interaction.calls.filter(([name]) => name === 'showModal').at(-1)[1];
    interaction.customId = modal.data.custom_id;
    interaction.setFields({ confirmation: 'Y' });
    await command.modalSubmitHandlers.package_panel_delete_confirm(interaction, context);

    const repository = createPackageTrackingRepository(store.packageTracking);
    assert.equal((await repository.getPackage(interaction.user.id, 'archived-0')).status, 'archived');

    interaction.setFields({ confirmation: 'y' });
    interaction.deferred = false;
    interaction.replied = false;
    await command.modalSubmitHandlers.package_panel_delete_confirm(interaction, context);

    assert.equal((await repository.getPackage(interaction.user.id, 'archived-0')).status, 'archived');
});

test('物流商候選跨選單保留全域索引，只允許選取前 50 筆', async () => {
    const config = structuredClone(loadConfig());
    config.commands.packageTracking.trackTwToken = 'test-track-token';
    for (const [count, sizes] of [[25, [25]], [26, [25, 1]], [50, [25, 25]], [51, [25, 25]]]) {
        const carriers = Array.from({ length: count }, (_, index) => ({
            id: String(index), name: `物流商${index + 1}`, requirements: [{ key: 'identity' }]
        }));
        setDefaultHttpClient(createHttpClient({ transport: async request => {
            if (request.url.endsWith('/carrier/available')) return { data: carriers };
            if (request.url.endsWith('/carrier/detect')) return { data: { carriers: carriers.map(item => item.id) } };
            throw new Error('選擇物流商不應送出匯入請求');
        } }));
        const command = createCommand(config);
        const interaction = createInteraction();
        interaction.customId = 'package_panel_add_modal';
        await command.modalSubmitHandlers.package_panel_add_modal(interaction, {});
        const card = readPackageCard(interaction.calls.at(-1)[1]);
        const menus = card.rows.map(row => row.components[0]).filter(component => component.options);
        assert.deepEqual(menus.map(menu => menu.options.length), sizes);
        const menu = menus.at(-1);
        const last = menu.options.at(-1);
        assert.equal(last.value, String(Math.min(count, 50) - 1));
        interaction.customId = menu.custom_id;
        const route = menu.custom_id.split(':')[0];
        assert.equal(route, count > 25 ? 'package_panel_select_carrier_2' : 'package_panel_select_carrier');
        if (count > 50) {
            interaction.values = ['50'];
            await command.componentHandlers[route](interaction, {});
            assert.equal(interaction.calls.at(-1)[0], 'followUp');
            assert.ok(interaction.calls.at(-1)[1].flags & MessageFlags.Ephemeral);
        }
        interaction.values = [last.value];
        await command.componentHandlers[route](interaction, {});
        const next = readPackageCard(interaction.calls.at(-1)[1]);
        assert.ok(next.text.join('\n').includes(`**${last.label}**`));
    }
});

test('多物流商 session 與額外欄位流程拒絕重放並完成匯入', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-package-session-command-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = createStoreRegistry({ dataRoot: root });
    const context = { store };
    const localConfig = structuredClone(loadConfig());
    localConfig.commands.packageTracking.trackTwToken = 'test-track-token';
    let detection = 'multiple';
    let sequence = 0;
    const carriers = [
        { id: 'carrier-1', name: '一般物流', requirements: [] },
        { id: 'carrier-extra', name: '海關物流', requirements: [{ key: 'identity', desc: '身分末四碼', regex: '^\\d{4}$', placeholder: '1234' }] }
    ];
    setDefaultHttpClient(createHttpClient({ transport: async request => {
        if (request.url.endsWith('/carrier/available')) return { data: carriers };
        if (request.url.endsWith('/carrier/detect')) {
            return { data: { carriers: detection === 'multiple' ? ['carrier-1', 'carrier-extra'] : [detection] } };
        }
        if (request.url.endsWith('/package/import')) {
            sequence += 1;
            const tracking = request.data.tracking_number[0].split(',')[0];
            return { data: { [tracking]: `session-package-${sequence}` } };
        }
        if (request.url.includes('/package/tracking/')) return { data: packageData('已匯入') };
        throw new Error(`未預期請求 ${request.url}`);
    } }));

    const command = createCommand(localConfig);
    const interaction = createInteraction();
    interaction.customId = 'package_panel_add_modal';
    await command.modalSubmitHandlers.package_panel_add_modal(interaction, context);
    const carrierPayload = interaction.calls.filter(([name]) => name === 'editReply').at(-1)[1];
    const selectID = readPackageCard(carrierPayload).rows[0].components[0].custom_id;
    interaction.customId = selectID;
    interaction.values = ['0'];
    await command.componentHandlers.package_panel_select_carrier(interaction, context);

    // 同一 session 第二次使用時 stage 已不是 carrier，因此必須以私密驗證拒絕。
    await command.componentHandlers.package_panel_select_carrier(interaction, context);
    assert.equal(interaction.calls.at(-1)[0], 'followUp');

    detection = 'carrier-extra';
    interaction.setFields({ trackingNumber: 'EXTRA123', note: '' });
    interaction.customId = 'package_panel_add_modal:detached';
    interaction.deferred = false;
    interaction.message.flags = new MessageFlagsBitField(0);
    await command.modalSubmitHandlers.package_panel_add_modal(interaction, context);
    const extraPayload = interaction.calls.filter(([name]) => name === 'editReply').at(-1)[1];
    assert.deepEqual(interaction.calls.at(-2), ['deferReply', { flags: MessageFlags.Ephemeral }]);
    const extraButtonID = readPackageCard(extraPayload).rows[0].components[0].custom_id;
    interaction.customId = extraButtonID;
    interaction.message.id = 'detached-message';
    interaction.message.flags = new MessageFlagsBitField(MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
    await command.buttonHandlers.package_panel_extra_fields(interaction, context);
    const modal = interaction.calls.filter(([name]) => name === 'showModal').at(-1)[1];
    interaction.customId = modal.data.custom_id;
    interaction.setFields({ identity: '1234' });
    await command.modalSubmitHandlers.package_panel_extra_fields_modal(interaction, context);
    assert.equal(interaction.calls.at(-1)[0], 'followUp');
    assert.match(readPackageCard(interaction.calls.at(-1)[1]).text.join('\n'), /已匯入/);

    for (const mode of ['carrier-1', 'multiple']) {
        detection = mode;
        const add = createInteraction();
        add.setFields({ trackingNumber: mode === 'multiple' ? 'MANUAL123' : 'AUTO123' });
        add.customId = 'package_panel_add_modal:detached';
        await command.modalSubmitHandlers.package_panel_add_modal(add, context);
        assert.deepEqual(add.calls[0], ['deferReply', { flags: MessageFlags.Ephemeral }]);
        if (mode === 'multiple') {
            add.customId = readPackageCard(add.calls.at(-1)[1]).rows[0].components[0].custom_id;
            add.message.id = 'private-choice';
            add.values = ['0'];
            await command.componentHandlers.package_panel_select_carrier(add, context);
        }
        const published = add.calls.filter(([method]) => method === 'followUp');
        assert.equal(published.length, 1);
        const panel = readPackageCard(published[0][1]);
        assert.match(JSON.stringify(panel.rows), new RegExp(`session-package-${sequence}`));
        const [method, success] = add.calls.at(-2);
        assert.equal(method, 'editReply');
        assert.equal(success.components.length, 1);
        assert.deepEqual(success.components[0].toJSON().components.map(item => item.content), [
            `### ${localConfig.emoji.success} ┃ 操作成功`, '已加入追蹤。'
        ]);
    }

    const repository = createPackageTrackingRepository(store.packageTracking);
    assert.equal((await repository.listPackages({ ownerID: interaction.user.id })).length, 4);
});

test('Track.TW view helpers 正規化歷史、按鈕與本機 snapshot', () => {
    const localConfig = structuredClone(loadConfig());
    localConfig.commands.packageTracking.trackTwToken = 'test-track-token';
    const tools = createPackageTrackingTools(localConfig);
    assert.equal(tools.hasTrackTwToken(), true);
    assert.equal(tools.getPackageTrackingConfig().archiveAfterDays > 0, true);
    const data = packageData('非常非常非常非常非常非常非常非常長的貨態 | https://unsafe.example');
    assert.match(tools.createHistorySignature(data), /已收件|shipping/);
    const record = tools.createPackageRecord({
        interaction: createInteraction(), carrier: { id: 'c', name: 'Carrier' },
        trackingNumber: 'TRACK', note: 'note', userPackageID: 'p', packageData: data
    });
    const view = readPackageCard(tools.createPackageDetailsPayload(record, []));
    assert.equal(view.text[0], `### ${localConfig.commands.packageTracking.emoji} ┃ 物流追蹤 - note`);
    assert.match(view.text[1], /\|\|`TRACK123`\|\|/);
    assert.match(view.text[2], /最新貨態.*<t:1820000000:F>/s);
    assert.match(view.text[3], /歷史貨態.*已收件/s);
    assert.doesNotMatch(view.text.join('\n'), /unsafe\.example/);
    assert.match(view.text[4], /天沒有更新將自動封存/);
    const archived = readPackageCard(tools.createPackageDetailsPayload({ ...record, status: 'archived' }, []));
    assert.match(archived.text[0], /note（已封存）/);
    const noSnapshot = readPackageCard(tools.createPackageDetailsPayload({ ...record, note: '', lastPackageData: null }, []));
    assert.match(noSnapshot.text[0], /無備註/);
    assert.match(noSnapshot.text[1], /尚無本機貨態快照/);
    assert.match(noSnapshot.text[2], /\|\|`TRACK`\|\|/);
    const longTools = createPackageTrackingTools({
        ...localConfig,
        commands: {
            ...localConfig.commands,
            packageTracking: { ...localConfig.commands.packageTracking, historyStatusMaxLength: 1024 }
        }
    });
    const longData = {
        tracking_number: '|'.repeat(2000),
        carrier: { name: '物流'.repeat(500) },
        package_history: [{ status: '*'.repeat(2000), time: 1_820_000_001 }, ...data.package_history]
    };
    const longView = readPackageCard(longTools.createPackageDetailsPayload(
        { ...record, note: '*'.repeat(200) }, [], { packageData: longData }
    ));
    assert.match(longView.text[1], /物流單號\*\*：\|\|(?:\\\|)+\|\|\n/);
    assert.match(longView.text[2], /<t:1820000001:F>$/);
    assert.equal(tools.withAddPackageRow([]).length, 1);
});
