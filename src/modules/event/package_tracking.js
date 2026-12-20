'use strict';

/** 物流輪詢與 persisted outbox worker；Discord 傳送永遠不在 repository mutex 內執行。 */
const { createLogTools } = require('../../../core/sendLog');
const { createPackageTrackingTools } = require('../../../util/getPackageTracking');
const { createPackageTrackingRepository } = require('../../../util/packageTrackingRepository');
const { missingDiscordResource } = require('../../../util/discordResource');

function createInitializer(config, {
    packageTools = createPackageTrackingTools(config),
    logTools = createLogTools(config),
    repositoryFactory = createPackageTrackingRepository
} = {}) {
const { sendLog } = logTools;
const {
    getPackageTrackingConfig,
    hasTrackTwToken,
    trackingPackage,
    changePackageState,
    createHistorySignature,
    createPackageDetailsPayload,
    createPackageNotificationActionsRows
} = packageTools;

function createLegacyRepository() {
    return {
        listPackages: async filter => packageTools.getPackageRecords(filter),
        updatePackage: async (ownerID, packageID, changes) => packageTools.updatePackageRecord?.(ownerID, packageID, changes),
        stageNotification: async () => {},
        listDueOutbox: async () => [],
        markOutboxFailed: async () => {},
        markOutboxDelivered: async () => null,
        getPackage: async () => null
    };
}

/** 新通知成功前不得刪除舊訊息；函式只負責傳送並回傳新 locator。 */
async function sendPackageUpdate(client, record, packageData) {
    const payload = createPackageDetailsPayload(record, createPackageNotificationActionsRows(record), { packageData });

    const channel = record.channelID ? await client.channels.fetch(record.channelID).catch(missingDiscordResource) : null;
    if (channel && typeof channel.send === 'function') {
        const message = await channel.send(payload);
        return { channelID: message.channelId, messageID: message.id };
    }

    const user = await client.users.fetch(record.userID);
    if (user) {
        const message = await user.send(payload);
        return { channelID: message.channelId, messageID: message.id };
    }

    const error = new Error('找不到可通知物流更新的頻道或使用者。');
    error.code = 'PACKAGE_NOTIFICATION_TARGET_MISSING';
    throw error;
}

async function deleteOldNotification(client, locator) {
    if (!locator?.channelID || !locator?.messageID) return;
    const channel = await client.channels.fetch(locator.channelID).catch(() => null);
    const message = await channel?.messages?.fetch(locator.messageID).catch(() => null);
    await message?.delete().catch(() => {});
}

// Discord 已送達但本機提交失敗時，同一程序只重試 locator，不重送通知。
const pendingReceipts = new Map();

async function commitReceipt(client, repository, id) {
    const { ownerID, locator, signature } = pendingReceipts.get(id);
    const previous = await repository.markOutboxDelivered(ownerID, id, locator, signature);
    pendingReceipts.delete(id);
    await deleteOldNotification(client, previous === false ? locator : previous);
}

async function processOutbox(client, repository, signal) {
    const errors = [];
    for (const id of pendingReceipts.keys()) {
        if (signal?.aborted) return;
        try { await commitReceipt(client, repository, id); }
        catch (error) { errors.push(error); }
    }
    for (const item of await repository.listDueOutbox(Date.now(), signal)) {
        if (signal?.aborted) return;
        if (pendingReceipts.has(item.id)) continue;
        try {
            const record = await repository.getPackage(item.ownerID, item.packageID);
            if (!record) {
                await repository.markOutboxDelivered(item.ownerID, item.id, {
                    channelID: null,
                    messageID: null
                }, item.signature);
                continue;
            }
            const locator = await sendPackageUpdate(client, record, item.packageData);
            pendingReceipts.set(item.id, { ownerID: item.ownerID, locator, signature: item.signature });
            await commitReceipt(client, repository, item.id);
        } catch (error) {
            errors.push(error);
            if (pendingReceipts.has(item.id)) {
                sendLog(client, '❌ 物流通知已送出，待重新保存通知位置。', 'ERROR', error);
                continue;
            }
            await repository.markOutboxFailed(item.ownerID, item.id).catch(() => {});
            sendLog(client, '❌ 發送物流 outbox 通知時發生錯誤：', 'ERROR', error);
        }
    }
    if (errors.length) throw new AggregateError(errors, '物流通知 outbox 有工作失敗。');
}

async function archiveStalePackage(client, repository, record, http) {
    await changePackageState(record.userPackageID, 'archive', http);
    await repository.updatePackage(record.userID, record.userPackageID, { status: 'archived' });
    sendLog(client, `📦 已自動封存長時間無更新的包裹：${record.trackingNumber}`, 'INFO', null, {
        sensitiveValues: [record.trackingNumber]
    });
}

async function checkPackages(client, signal, repository, http) {
    const packageConfig = getPackageTrackingConfig();
    const activeRecords = await repository.listPackages({ status: 'active', signal });
    const now = Date.now();
    const errors = [];

    for (const record of activeRecords) {
        if (signal?.aborted) return;
        try {
            const packageData = await trackingPackage(record.userPackageID, { signal, http });
            const signature = createHistorySignature(packageData);
            const observed = record.observedHistorySignature || record.lastHistorySignature;

            if (signature !== observed) {
                await repository.stageNotification(record.userID, record.userPackageID, { signature, packageData });
                sendLog(client, `📦 ${record.username || '使用者'} 的物流追蹤有更新：${record.trackingNumber}`, 'INFO', null, {
                    sensitiveValues: [record.trackingNumber]
                });
                continue;
            }

            const lastHistoryChangedAt = Date.parse(record.lastHistoryChangedAt || record.createdAt || 0);
            if (lastHistoryChangedAt && now - lastHistoryChangedAt >= packageConfig.archiveAfter) {
                await archiveStalePackage(client, repository, record, http);
            }
        } catch (error) {
            errors.push(error);
            sendLog(client, `❌ 檢查包裹貨態時發生錯誤：${record.trackingNumber}`, 'ERROR', error, {
                sensitiveValues: [record.trackingNumber]
            });
        }
    }
    if (errors.length) throw new AggregateError(errors, '物流追蹤排程有工作失敗。');
}

const initializer = (client, context = {}) => {
    const packageConfig = getPackageTrackingConfig();
    if (!hasTrackTwToken()) {
        sendLog(client, '⚠️ 物流追蹤未設定 Track.TW API Token，監聽未啟動。', 'WARN');
        return;
    }
    if (!context.scheduler) throw new Error('物流追蹤 feature 缺少 scheduler context。');

    const repository = context.store?.packageTracking
        ? repositoryFactory(context.store.packageTracking, {
            maxActivePackages: config.commands.packageTracking.maxActivePackages
        })
        : createLegacyRepository();
    const outboxHandle = context.scheduler.register({
        name: 'packageTracking.outbox',
        intervalMs: 60_000,
        timeoutMs: 55_000,
        immediate: true,
        run: ({ signal }) => processOutbox(client, repository, signal)
    });
    const pollHandle = context.scheduler.register({
        name: 'packageTracking.check',
        intervalMs: packageConfig.checkInterval,
        timeoutMs: Math.min(packageConfig.checkInterval, 10 * 60 * 1000),
        immediate: false,
        run: ({ signal }) => checkPackages(client, signal, repository, context.http)
    });
    sendLog(client, `✅ 物流追蹤監聽已啟動，每 ${Math.round(packageConfig.checkInterval / 60000)} 分鐘檢查一次。`);
    return async () => {
        await Promise.all([pollHandle.stop(), outboxHandle.stop()]);
        pendingReceipts.clear();
    };
};

initializer._test = { checkPackages, processOutbox, sendPackageUpdate };
return initializer;
}

module.exports = { createInitializer };
