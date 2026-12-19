/**
 * Track.TW 物流功能的 Discord 互動層。
 *
 * 新增流程可能跨越 Modal、物流商選單與額外欄位表單，因此 session manager 保存
 * 本次程序的暫態選擇；正式包裹資料由 owner-scoped repository 非同步寫入 runtime。
 * 暫態資料不跨重啟，遺失時使用者只需重新執行新增或選取流程。
 */
const { isV2Panel } = require('../../util/discordPanel');
const {
    SlashCommandBuilder,
    MessageFlags,
    escapeMarkdown
} = require('discord.js');
const {
    createPackageTrackingViews, MAX_SELECT_OPTIONS, MAX_CARRIER_SELECT_OPTIONS, MAX_NOTE_LENGTH
} = require('../../util/packageTrackingViews');
const { createLogTools } = require('../../core/sendLog');
const { createReplyTools } = require('../../core/Reply');
const { createPackageTrackingTools } = require('../../util/getPackageTracking');
const { createPackageTrackingRepository } = require('../../util/packageTrackingRepository');
const { createPackageSessionManager } = require('../../util/packageSessionManager');

function createCommand(config) {
const { sendLog } = createLogTools(config);
const { errorReply, infoReply, validationReply } = createReplyTools(config);
const tools = createPackageTrackingTools(config);
const {
    getAvailableCarriers,
    detectCarrier,
    importPackage,
    trackingPackage,
    changePackageState,
    findCarrier,
    createPackagePayload,
    createPackageDetailsPayload,
    createPackageNotificationActionsRows,
    withAddPackageRow,
    createPackageRecord,
    createHistorySignature
} = tools;

const configCommands = config.commands;
const EMBED_EMOJI = configCommands.packageTracking?.emoji || '📦';
const {
    createPanelRows,
    createPackageAddModal,
    createNoteModal,
    createCarrierChoiceView,
    createCarrierChoiceRows,
    createPackageSelectRow,
    createArchivedDeletePayload,
    createDeleteConfirmationModal,
    createArchivedActionsRows,
    createExtraFieldsRows,
    createExtraFieldsModal
} = createPackageTrackingViews(EMBED_EMOJI, tools);
const repositoryCache = new WeakMap();
const sessions = createPackageSessionManager();
const DEFERRED_UPDATE = Symbol('packageDeferredUpdate');

function getRepository(context) {
    const json = context?.store?.packageTracking;
    if (!json) throw new Error('物流功能缺少 packageTracking repository context。');
    if (!repositoryCache.has(json)) {
        repositoryCache.set(json, createPackageTrackingRepository(json, {
            maxActivePackages: configCommands.packageTracking.maxActivePackages
        }));
    }
    return repositoryCache.get(json);
}

function sessionBinding(interaction) {
    return {
        userID: interaction.user.id,
        guildID: interaction.guildId,
        messageID: interaction.message?.id || null
    };
}

// 面板元件與跨互動狀態 ------------------------------------------------------

async function deferMessageUpdate(interaction) {
    await interaction.deferUpdate();
    interaction[DEFERRED_UPDATE] = true;
}

async function deferPrivatePackageReply(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    interaction[DEFERRED_UPDATE] = false;
}

function isLegacyPackageMessage(interaction) {
    return !isV2Panel(interaction.message);
}

function editsLegacyPackageMessage(interaction) {
    return interaction[DEFERRED_UPDATE] === true && isLegacyPackageMessage(interaction);
}

function editPackageReply(interaction, view, rows) {
    return interaction.editReply(createPackagePayload(view, rows, { legacy: editsLegacyPackageMessage(interaction) }));
}

function editPackageDetails(interaction, record, rows, packageData) {
    return interaction.editReply(createPackageDetailsPayload(record, rows, {
        legacy: editsLegacyPackageMessage(interaction),
        packageData
    }));
}

/** deferUpdate 後的驗證錯誤必須另送私密 follow-up，不可覆寫原公開訊息。 */
function replyPackageValidation(interaction, message) {
    if (interaction[DEFERRED_UPDATE] || interaction.replied) {
        return validationReply(interaction, message, { method: 'followUp', ephemeral: true });
    }
    if (interaction.deferred) return validationReply(interaction, message);
    return validationReply(interaction, message, { method: 'reply', ephemeral: true });
}

/** 未知錯誤遵循相同可見性規則，並由 errorReply 產生事件 ID。 */
function replyPackageError(interaction, error, context) {
    if (interaction[DEFERRED_UPDATE] || interaction.replied) {
        return errorReply(interaction, error, { method: 'followUp', ephemeral: true, context });
    }
    return errorReply(interaction, error, { context });
}

async function getUserRecords(context, userID, status = 'all') {
    return (await getRepository(context).listPackages({ ownerID: userID, status }))
        .filter(record => record.status !== 'deleted')
        .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0));
}

function getUserRecordByID(context, userID, userPackageID) {
    return getRepository(context).getPackage(userID, userPackageID);
}

function isDetachedAddFlow(interaction) {
    // detached 流程不可覆蓋原包裹面板。
    return interaction.customId.endsWith(':detached');
}

// Track.TW 新增流程 ---------------------------------------------------------

/** 相容 Track.TW 不同回應形狀，找出新增後的 user_package_id。 */
function getImportResultID(importResult, trackingNumber) {
    return importResult[trackingNumber] || Object.values(importResult)[0];
}

async function resolveCarrier(trackingNumber, http) {
    const carriers = await getAvailableCarriers(http);
    const carrierIDs = await detectCarrier([trackingNumber], http);

    if (!carrierIDs.length) {
        const error = new Error('無法自動識別物流商，請重新檢查物流單號或稍後再次嘗試。');
        error.isCarrierDetectionError = true;
        throw error;
    }

    if (carrierIDs.length > 1) {
        return { carrier: null, carrierIDs, carriers };
    }

    const carrier = findCarrier(carriers, carrierIDs[0]);
    if (!carrier) throw new Error('無法取得物流商資料。');

    return { carrier, carrierIDs, carriers };
}

/** 遠端匯入成功並取得首份貨態後才寫入本機；這是新增流程的 commit 點。 */
async function importAndStorePackage(interaction, pending, extraFields, context) {
    const repository = getRepository(context);
    const duplicate = await repository.findDuplicate(interaction.user.id, pending.carrier.id, pending.trackingNumber);
    if (duplicate) {
        return replyPackageValidation(interaction, `這筆物流單已存在。\n狀態：${duplicate.status === 'active' ? '追蹤中' : '已封存'}`);
    }

    const reservation = await repository.reserveImport(interaction.user.id, {
        carrierID: pending.carrier.id,
        trackingNumber: pending.trackingNumber
    });
    let userPackageID = null;
    let committed = false;
    try {
        const importResult = await importPackage(pending.carrier.id, pending.trackingNumber, pending.note, extraFields, context.http);
        userPackageID = getImportResultID(importResult, pending.trackingNumber);
        if (!userPackageID) throw new Error('Track.TW 未回傳 user_package_id。');

        const packageData = await trackingPackage(userPackageID, context);
        const record = createPackageRecord({
            interaction,
            carrier: pending.carrier,
            trackingNumber: pending.trackingNumber,
            note: pending.note,
            userPackageID,
            packageData
        });
        await repository.commitImport(interaction.user.id, reservation.id, record);
        committed = true;
        const rows = createPackageNotificationActionsRows(record);
        if (pending.detached) {
            // 先完成私密 defer，避免第一則 follow-up 繼承臨時訊息旗標。
            await infoReply(interaction, '已加入追蹤。');
            await interaction.followUp(createPackageDetailsPayload(record, rows, { packageData }));
        } else {
            await editPackageDetails(interaction, record, rows, packageData);
        }
        sendLog(
            interaction.client,
            `📦 ${interaction.user.tag} 新增了物流追蹤：${pending.trackingNumber}`,
            'INFO',
            null,
            { sensitiveValues: [pending.trackingNumber] }
        );
    } catch (error) {
        if (!committed) {
            await repository.releaseReservation(interaction.user.id, reservation.id).catch(() => {});
            // 遠端匯入已成功但本機 commit 失敗時，盡力移除 Track.TW 的孤兒資料。
            if (userPackageID) await changePackageState(userPackageID, 'delete', context.http).catch(() => {});
        }
        throw error;
    }
}

async function continuePackageImport(interaction, pending, context, sessionID = null) {
    const requirements = Array.isArray(pending.carrier.requirements) ? pending.carrier.requirements : [];
    pending.requirements = requirements;

    if (requirements.length > 5) {
        return replyPackageValidation(interaction, '此物流商需要超過 5 個額外欄位，目前無法透過 Discord 表單新增。');
    }

    if (requirements.length > 0) {
        let id = sessionID;
        if (id) sessions.update(id, sessionBinding(interaction), () => ({ stage: 'extra', pending }));
        else {
            const binding = sessionBinding(interaction);
            if (pending.detached) binding.messageID = null;
            id = sessions.create({ ...binding, data: { stage: 'extra', pending } }).id;
        }

        const carrierName = escapeMarkdown(pending.carrier.name || '未知物流').slice(0, 250);
        await editPackageReply(interaction, {
            title: `${EMBED_EMOJI} ┃ 需要補填物流資訊`,
            description: `物流商 **${carrierName}** 需要額外資料才能查詢。\n請點擊下方按鈕填寫。`
        }, createExtraFieldsRows(id));
        return;
    }

    await importAndStorePackage(interaction, pending, null, context);
    if (sessionID) sessions.remove(sessionID);
}

// 面板導覽與包裹操作 --------------------------------------------------------

async function handlePanel(interaction) {
    await interaction.reply(createPackagePayload({
        title: `${EMBED_EMOJI} ┃ 物流追蹤 - 包裹管理面板`,
        description: '使用下方按鈕新增包裹，或進入追蹤中、已封存與刪除管理。',
        timestamp: new Date()
    }, createPanelRows()));
}

async function handleAddModalSubmit(interaction, context) {
    const note = interaction.fields.getTextInputValue('note')?.trim() || '';
    if (note.length > MAX_NOTE_LENGTH) return replyPackageValidation(interaction, `備註不可超過 ${MAX_NOTE_LENGTH} 字。`);
    const detached = isDetachedAddFlow(interaction);
    if (detached) {
        // 選商與補填資料仍只提供給操作人。
        await deferPrivatePackageReply(interaction);
    } else {
        await deferMessageUpdate(interaction);
    }

    const trackingNumber = interaction.fields.getTextInputValue('trackingNumber').trim();

    try {
        const { carrier, carrierIDs, carriers } = await resolveCarrier(trackingNumber, context.http);
        const pending = { trackingNumber, note, carrier, detached };

        if (!carrier && carrierIDs?.length > 1) {
            const binding = sessionBinding(interaction);
            if (detached) binding.messageID = null;
            const session = sessions.create({
                ...binding,
                data: { stage: 'carrier', pending: { trackingNumber, note, detached }, carrierIDs, carriers }
            });
            await editPackageReply(interaction, createCarrierChoiceView(carrierIDs),
                withAddPackageRow(createCarrierChoiceRows(carrierIDs, carriers, session.id)));
            return;
        }

        await continuePackageImport(interaction, pending, context);
    } catch (error) {
        if (error.isCarrierDetectionError || error.isValidationError) return replyPackageValidation(interaction, error.message);
        return replyPackageError(interaction, error, '新增物流追蹤');
    }
}

async function handleManagePackages(interaction, context) {
    await deferMessageUpdate(interaction);

    const records = await getUserRecords(context, interaction.user.id, 'active');
    if (!records.length) {
        return replyPackageValidation(interaction, '目前沒有追蹤中的包裹。');
    }

    await editPackageReply(interaction, {
        title: `${EMBED_EMOJI} ┃ 選擇包裹`,
        description: records.length > MAX_SELECT_OPTIONS
            ? `請選擇要管理的包裹。僅顯示最近 ${MAX_SELECT_OPTIONS} 筆追蹤中包裹。`
            : '請選擇要管理的包裹。'
    }, withAddPackageRow([createPackageSelectRow(records, 'package_panel_select_active_package', '選擇追蹤中的包裹')]));
}

async function handleArchivedPackages(interaction, context) {
    await deferMessageUpdate(interaction);

    const records = await getUserRecords(context, interaction.user.id, 'archived');
    if (!records.length) {
        return replyPackageValidation(interaction, '目前沒有已封存的包裹。');
    }

    await editPackageReply(interaction, {
        title: `${EMBED_EMOJI} ┃ 物流追蹤 - 選擇已封存包裹`,
        description: records.length > MAX_SELECT_OPTIONS
            ? `請選擇要查看的已封存包裹。僅顯示最近 ${MAX_SELECT_OPTIONS} 筆。`
            : '請選擇要查看的已封存包裹。'
    }, withAddPackageRow([createPackageSelectRow(records, 'package_panel_select_archived_package', '選擇已封存的包裹')]));
}

async function handleArchivedDeleteMenu(interaction, context) {
    const records = await getUserRecords(context, interaction.user.id, 'archived');
    if (!records.length) return replyPackageValidation(interaction, '目前沒有可刪除的已封存包裹。');
    const payload = createArchivedDeletePayload(records);
    await interaction.reply({ ...payload, flags: payload.flags | MessageFlags.Ephemeral });
}

async function handleArchivedDeletePage(interaction, context) {
    const records = await getUserRecords(context, interaction.user.id, 'archived');
    if (!records.length) return replyPackageValidation(interaction, '目前沒有可刪除的已封存包裹。');
    const page = Number(interaction.customId.split(':')[1] || 0);
    await interaction.update(createArchivedDeletePayload(records, page, { legacy: isLegacyPackageMessage(interaction) }));
}

async function showDeleteConfirmation(interaction, context, customId = null) {
    const userPackageID = customId
        ? getScopedUserPackageID(interaction, customId)
        : interaction.values?.[0];
    const record = userPackageID
        ? await getUserRecordByID(context, interaction.user.id, userPackageID)
        : null;
    if (!record || String(record.userID) !== interaction.user.id || record.status !== 'archived') {
        return replyPackageValidation(interaction, '這個包裹操作已過期，或你不是包裹擁有者。');
    }
    await interaction.showModal(createDeleteConfirmationModal(record));
}

async function updateActiveRecord(context, record) {
    const packageData = await trackingPackage(record.userPackageID, context);
    const signature = createHistorySignature(packageData);
    const updates = {
        lastHistorySignature: signature,
        lastPackageData: packageData
    };
    if (signature !== record.lastHistorySignature) {
        updates.lastHistoryChangedAt = new Date().toISOString();
    }

    return {
        packageData,
        record: await getRepository(context).updatePackage(record.userID, record.userPackageID, updates) || record,
        hasUpdate: signature !== record.lastHistorySignature
    };
}

async function handleActivePackageSelected(interaction, context) {
    await deferMessageUpdate(interaction);

    const record = await getUserRecordByID(context, interaction.user.id, interaction.values[0]);
    if (!record || record.status !== 'active') {
        return replyPackageValidation(interaction, '找不到可管理的追蹤中包裹。');
    }

    try {
        const updated = await updateActiveRecord(context, record);
        await editPackageDetails(interaction, updated.record, createPackageNotificationActionsRows(updated.record), updated.packageData);
        if (updated.hasUpdate) {
            sendLog(interaction.client, `📦 ${interaction.user.tag} 的物流追蹤有更新：${record.trackingNumber}`, 'INFO', null, {
                sensitiveValues: [record.trackingNumber]
            });
        }
    } catch (error) {
        return replyPackageError(interaction, error, '更新選取的物流包裹');
    }
}

async function handleArchivedPackageSelected(interaction, context) {
    await deferMessageUpdate(interaction);

    const record = await getUserRecordByID(context, interaction.user.id, interaction.values[0]);
    if (!record || record.status !== 'archived') {
        return replyPackageValidation(interaction, '找不到可查看的已封存包裹。');
    }

    await editPackageDetails(interaction, record, createArchivedActionsRows(record));
}

/** 從 `action:packageID` 取出完整 ID；舊按鈕缺少 ID 時回傳 null。 */
function getScopedUserPackageID(interaction, customId) {
    const prefix = `${customId}:`;
    const packageID = interaction.customId.startsWith(prefix) ? interaction.customId.slice(prefix.length) : '';
    return packageID || null;
}

/** 在 acknowledgement 前直接從點擊者的檔案取回包裹並核對 owner 與允許狀態。 */
async function getTargetRecord(interaction, context, customId, allowedStatuses, findRecord = getUserRecordByID) {
    const userPackageID = getScopedUserPackageID(interaction, customId);
    if (!userPackageID) return null;
    if (!context && findRecord === getUserRecordByID) return null;
    const record = await findRecord(context, interaction.user.id, userPackageID);
    if (!record || String(record.userID) !== interaction.user.id || !allowedStatuses.includes(record.status)) return null;
    return record;
}

async function handleRefreshSelected(interaction, context) {
    const record = await getTargetRecord(interaction, context, 'package_panel_refresh', ['active']);
    if (!record) return replyPackageValidation(interaction, '這個包裹操作已過期，或你不是包裹擁有者。');
    await deferMessageUpdate(interaction);

    try {
        const updated = await updateActiveRecord(context, record);
        await editPackageDetails(interaction, updated.record, createPackageNotificationActionsRows(updated.record), updated.packageData);
        if (updated.hasUpdate) {
            sendLog(interaction.client, `📦 ${interaction.user.tag} 的物流追蹤有更新：${record.trackingNumber}`, 'INFO', null, {
                sensitiveValues: [record.trackingNumber]
            });
        }
    } catch (error) {
        return replyPackageError(interaction, error, '立即更新物流包裹');
    }
}

async function handleArchiveSelected(interaction, context) {
    const record = await getTargetRecord(interaction, context, 'package_panel_archive', ['active']);
    if (!record) return replyPackageValidation(interaction, '這個包裹操作已過期，或你不是包裹擁有者。');
    await deferMessageUpdate(interaction);

    try {
        await changePackageState(record.userPackageID, 'archive', context.http);
        const updatedRecord = await getRepository(context).updatePackage(record.userID, record.userPackageID, { status: 'archived' }) || record;
        await editPackageDetails(interaction, updatedRecord, createArchivedActionsRows(updatedRecord));
        sendLog(interaction.client, `📦 ${interaction.user.tag} 封存了物流追蹤：${record.trackingNumber}`, 'INFO', null, {
            sensitiveValues: [record.trackingNumber]
        });
    } catch (error) {
        return replyPackageError(interaction, error, '封存物流包裹');
    }
}

async function handleDeleteSelected(interaction, context) {
    const record = await getTargetRecord(interaction, context, 'package_panel_delete_confirm', ['archived']);
    if (!record) return replyPackageValidation(interaction, '這個包裹操作已過期，或你不是包裹擁有者。');
    if (interaction.fields.getTextInputValue('confirmation').trim() !== 'y') {
        return replyPackageValidation(interaction, '確認文字不正確，未刪除包裹。');
    }
    await deferPrivatePackageReply(interaction);

    try {
        await changePackageState(record.userPackageID, 'delete', context.http);
        await getRepository(context).deletePackage(record.userID, record.userPackageID);
        const updatedRecord = { ...record, status: 'deleted' };
        await editPackageDetails(interaction, updatedRecord, [], null);
        sendLog(interaction.client, `📦 ${interaction.user.tag} 刪除了物流追蹤：${record.trackingNumber}`, 'INFO', null, {
            sensitiveValues: [record.trackingNumber]
        });
    } catch (error) {
        return replyPackageError(interaction, error, '刪除物流包裹');
    }
}

async function handleWakeSelected(interaction, context) {
    const record = await getTargetRecord(interaction, context, 'package_panel_wake', ['archived']);
    if (!record) return replyPackageValidation(interaction, '這個包裹操作已過期，或你不是包裹擁有者。');
    await deferMessageUpdate(interaction);

    let reservation;
    let committed = false;
    let remoteWoke = false;
    try {
        reservation = await getRepository(context).reserveWake(record.userID, record.userPackageID);
        await changePackageState(record.userPackageID, 'inbox', context.http);
        remoteWoke = true;
        const updatedRecord = await getRepository(context).commitWake(
            record.userID, record.userPackageID, reservation.id
        ) || record;
        committed = true;
        await editPackageDetails(interaction, updatedRecord, createPackageNotificationActionsRows(updatedRecord));
    } catch (error) {
        if (reservation && !committed) {
            await getRepository(context).releaseReservation(record.userID, reservation.id).catch(() => {});
            if (remoteWoke) await changePackageState(record.userPackageID, 'archive', context.http).catch(() => {});
        }
        if (error.isValidationError) return replyPackageValidation(interaction, error.message);
        return replyPackageError(interaction, error, '喚醒物流包裹');
    }
}

async function handleNoteModalSubmit(interaction, context) {
    const record = await getTargetRecord(interaction, context, 'package_panel_note_modal', ['active']);
    if (!record) return replyPackageValidation(interaction, '這個包裹操作已過期，或你不是包裹擁有者。');
    const note = interaction.fields.getTextInputValue('note')?.trim() || '';
    if (note.length > MAX_NOTE_LENGTH) return replyPackageValidation(interaction, `備註不可超過 ${MAX_NOTE_LENGTH} 字。`);
    if (!note && record.note?.length > MAX_NOTE_LENGTH) {
        return replyPackageValidation(interaction, '未輸入新備註，已保留原文。');
    }
    await deferMessageUpdate(interaction);
    const updatedRecord = await getRepository(context).updatePackage(record.userID, record.userPackageID, { note }) || record;
    await editPackageDetails(interaction, updatedRecord, createPackageNotificationActionsRows(updatedRecord));
    sendLog(interaction.client, `📦 ${interaction.user.tag} 修改了物流追蹤備註：${record.trackingNumber}`, 'INFO', null, {
        sensitiveValues: [record.trackingNumber]
    });
}

async function handleCarrierSelected(interaction, context) {
    await deferMessageUpdate(interaction);

    const sessionID = interaction.customId.split(':')[1];
    const session = sessions.get(sessionID, sessionBinding(interaction));
    if (!session || session.data.stage !== 'carrier') {
        return replyPackageValidation(interaction, '找不到待選擇的物流商資料，請重新執行新增流程。');
    }
    const pendingChoice = session.data;

    const carrierIndex = Number(interaction.values[0]);
    const carrierID = pendingChoice.carrierIDs.slice(0, MAX_CARRIER_SELECT_OPTIONS)[carrierIndex];
    if (!carrierID) {
        return replyPackageValidation(interaction, '選擇的物流商不在候選清單中，請重新執行新增流程。');
    }

    const carrier = findCarrier(pendingChoice.carriers, carrierID);
    if (!carrier) {
        return replyPackageValidation(interaction, '無法取得物流商資料，請稍後再次嘗試。');
    }

    try {
        // 在任何外部 I/O 前先原子占用 session；重複點擊只能看到 processing 階段並被拒絕。
        sessions.update(sessionID, sessionBinding(interaction), data => ({ ...data, stage: 'processing' }));
        await continuePackageImport(interaction, {
            ...pendingChoice.pending,
            carrier
        }, context, sessionID);
    } catch (error) {
        if (error.isValidationError) return replyPackageValidation(interaction, error.message);
        return replyPackageError(interaction, error, '選擇物流商並新增物流追蹤');
    }
}

// Handler key 必須與按鈕、選單及 Modal 的 customId 冒號前綴一致。
const command = {
    data: new SlashCommandBuilder()
        .setName('物流追蹤')
        .setDescription('開啟物流追蹤管理面板'),

    async execute(interaction, _context) {
        return handlePanel(interaction);
    },

    buttonHandlers: {
        package_panel_add: async (interaction) => {
            await interaction.showModal(createPackageAddModal(isDetachedAddFlow(interaction)));
        },

        package_panel_active: handleManagePackages,

        package_panel_archived: handleArchivedPackages,

        package_panel_delete_archived: handleArchivedDeleteMenu,

        package_panel_delete_archived_page: handleArchivedDeletePage,

        package_panel_extra_fields: async (interaction) => {
            const sessionID = interaction.customId.split(':')[1];
            const session = sessions.get(sessionID, sessionBinding(interaction));
            if (!session || session.data.stage !== 'extra') {
                return replyPackageValidation(interaction, '找不到待補填的包裹資料，請重新執行新增流程。');
            }
            const pending = session.data.pending;

            await interaction.showModal(createExtraFieldsModal(sessionID, pending.requirements));
        },

        package_panel_refresh: handleRefreshSelected,

        package_panel_note: async (interaction, context) => {
            const record = await getTargetRecord(interaction, context, 'package_panel_note', ['active']);
            if (!record) {
                return replyPackageValidation(interaction, '這個包裹操作已過期，或你不是包裹擁有者。');
            }
            await interaction.showModal(createNoteModal(record));
        },

        package_panel_archive: handleArchiveSelected,

        package_panel_delete: (interaction, context) => showDeleteConfirmation(interaction, context, 'package_panel_delete'),

        package_panel_wake: handleWakeSelected
    },

    componentHandlers: {
        package_panel_select_carrier: handleCarrierSelected,

        package_panel_select_carrier_2: handleCarrierSelected,

        package_panel_select_active_package: handleActivePackageSelected,

        package_panel_select_archived_package: handleArchivedPackageSelected,

        package_panel_delete_archived_select: (interaction, context) => showDeleteConfirmation(interaction, context)
    },

    modalSubmitHandlers: {
        package_panel_add_modal: handleAddModalSubmit,

        package_panel_extra_fields_modal: async (interaction, context) => {
            await deferMessageUpdate(interaction);

            const sessionID = interaction.customId.split(':')[1];
            const session = sessions.get(sessionID, sessionBinding(interaction));
            if (!session || session.data.stage !== 'extra') {
                return replyPackageValidation(interaction, '找不到待補填的包裹資料，請重新執行新增流程。');
            }
            const pending = session.data.pending;

            const extraFields = {};
            for (const requirement of pending.requirements) {
                const value = interaction.fields.getTextInputValue(requirement.key);
                if (requirement.regex && !new RegExp(requirement.regex).test(value)) {
                    return replyPackageValidation(interaction, `${requirement.desc || requirement.key} 格式不正確。`);
                }
                extraFields[requirement.key] = value;
            }

            try {
                sessions.update(sessionID, sessionBinding(interaction), data => ({ ...data, stage: 'processing' }));
                await importAndStorePackage(interaction, pending, extraFields, context);
                sessions.remove(sessionID);
                sendLog(
                    interaction.client,
                    `📦 ${interaction.user.tag} 補填資料並新增了物流追蹤：${pending.trackingNumber}`,
                    'INFO',
                    null,
                    { sensitiveValues: [pending.trackingNumber] }
                );
            } catch (error) {
                if (error.isValidationError) return replyPackageValidation(interaction, error.message);
                return replyPackageError(interaction, error, '補填資料並新增物流追蹤');
            }
        },

        package_panel_note_modal: handleNoteModalSubmit,

        package_panel_delete_confirm: handleDeleteSelected
    }
};

function getTargetRecordForTest(interaction, customId, allowedStatuses, findRecord) {
    const userPackageID = getScopedUserPackageID(interaction, customId);
    if (!userPackageID) return null;
    const record = findRecord(interaction.user.id, userPackageID);
    if (!record || String(record.userID) !== interaction.user.id || !allowedStatuses.includes(record.status)) return null;
    return record;
}

command._test = { createArchivedActionsRows, createDeleteConfirmationModal, getScopedUserPackageID, getTargetRecord: getTargetRecordForTest };
return command;
}

module.exports = { createCommand };
