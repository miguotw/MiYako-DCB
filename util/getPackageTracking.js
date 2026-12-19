/**
 * 組裝 Track.TW API、貨態資料與共用卡片，供指令和背景通知共用。
 */
const { http } = require('../core/http');
const { createPackageTrackingCards } = require('./packageTrackingCards');

function createPackageTrackingTools(config) {
const configCommands = config.commands;

const PACKAGE_CONFIG = configCommands.packageTracking || {};
const API_BASE_URL = 'https://track.tw/api/v1';
const EMBED_EMOJI = PACKAGE_CONFIG.emoji || '📦';
const DEFAULT_HISTORY_STATUS_MAX_LENGTH = 25;
const DEFAULT_ARCHIVE_AFTER_DAYS = 14;
const DEFAULT_CHECK_INTERVAL_MINUTES = 30;
const MS_PER_DAY = 86400000;
const MS_PER_MINUTE = 60000;

// 設定與 Track.TW HTTP adapter ---------------------------------------------

function getTrackTwToken() {
    const token = String(PACKAGE_CONFIG.trackTwToken || '').trim();
    if (!token) {
        throw new Error('Track.TW API Token 尚未設定。');
    }
    return token;
}

function hasTrackTwToken() {
    return String(PACKAGE_CONFIG.trackTwToken || '').trim() !== '';
}

function getHistoryStatusMaxLength() {
    return Math.max(Number(PACKAGE_CONFIG.historyStatusMaxLength) || DEFAULT_HISTORY_STATUS_MAX_LENGTH, 1);
}

function getArchiveAfterDays() {
    const days = Number(PACKAGE_CONFIG.archiveAfterDays);
    if (days > 0) return days;

    const archiveAfterMilliseconds = Number(PACKAGE_CONFIG.archiveAfter);
    if (archiveAfterMilliseconds > 0) return Math.max(archiveAfterMilliseconds / MS_PER_DAY, 1 / 1440);

    return DEFAULT_ARCHIVE_AFTER_DAYS;
}

function getPackageTrackingConfig() {
    const archiveAfterDays = getArchiveAfterDays();

    return {
        emoji: EMBED_EMOJI,
        checkInterval: Math.max((Number(PACKAGE_CONFIG.checkInterval) || DEFAULT_CHECK_INTERVAL_MINUTES) * MS_PER_MINUTE, MS_PER_MINUTE),
        historyStatusMaxLength: getHistoryStatusMaxLength(),
        archiveAfterDays,
        archiveAfter: Math.max(archiveAfterDays * MS_PER_DAY, 60000)
    };
}

function createTrackTwRequestConfig() {
    return { headers: { Authorization: `Bearer ${getTrackTwToken()}` } };
}

async function getAvailableCarriers(httpClient = http) {
    const response = await httpClient.get(`${API_BASE_URL}/carrier/available`, createTrackTwRequestConfig());
    return response.data || [];
}

async function detectCarrier(trackingNumbers, httpClient = http) {
    const response = await httpClient.post(`${API_BASE_URL}/carrier/detect`, {
        tracking_numbers: trackingNumbers
    }, createTrackTwRequestConfig());
    return response.data.carriers || [];
}

async function importPackage(carrierID, trackingNumber, note = '', extraFields = null, httpClient = http) {
    const trackingValue = note ? `${trackingNumber},${note.replace(/,/g, '，')}` : trackingNumber;
    const body = {
        carrier_id: carrierID,
        tracking_number: [trackingValue],
        notify_state: 'inactive'
    };

    if (extraFields) {
        body.extra_fields = {
            [trackingNumber]: extraFields
        };
    }

    const response = await httpClient.post(`${API_BASE_URL}/package/import`, body, createTrackTwRequestConfig());
    return response.data;
}

async function trackingPackage(userPackageID, { signal, http: httpClient = http } = {}) {
    const response = await httpClient.get(`${API_BASE_URL}/package/tracking/${encodeURIComponent(userPackageID)}`, {
        ...createTrackTwRequestConfig(),
        signal
    });
    return response.data;
}

async function changePackageState(userPackageID, state, httpClient = http) {
    const response = await httpClient.patch(
        `${API_BASE_URL}/package/state/${encodeURIComponent(userPackageID)}/${encodeURIComponent(state)}`,
        undefined,
        createTrackTwRequestConfig()
    );
    return response.data;
}

function findCarrier(carriers, carrierID) {
    return carriers.find(carrier => carrier.id === carrierID);
}

function getSortedHistories(packageData) {
    const histories = Array.isArray(packageData?.package_history) ? packageData.package_history : [];
    return histories
        .slice()
        .sort((a, b) => {
            const timeA = Number(a.time) || Date.parse(a.created_at || 0) / 1000 || 0;
            const timeB = Number(b.time) || Date.parse(b.created_at || 0) / 1000 || 0;
            return timeB - timeA;
        });
}

function getLatestHistory(packageData) {
    return getSortedHistories(packageData)[0] || null;
}

/**
 * 將排序後的貨態歷史轉成穩定簽章，排程用它判斷是否真的出現新進度；
 * 不直接比較 API 回應，避免觀看數或非貨態欄位造成假更新。
 */
function createHistorySignature(packageData) {
    const latestHistory = getLatestHistory(packageData);
    if (!latestHistory) return 'no-history';

    return [
        latestHistory.status || '',
        latestHistory.delivery_stage || '',
        latestHistory.checkpoint_status || '',
        latestHistory.time || '',
        latestHistory.created_at || ''
    ].join('|');
}

/** 將 Discord interaction、carrier 與首份 API 快照正規化成可落盤 record。 */
function createPackageRecord({ interaction, carrier, trackingNumber, note, userPackageID, packageData }) {
    const now = new Date().toISOString();
    return {
        userPackageID: String(userPackageID),
        userID: interaction.user.id,
        username: interaction.user.tag,
        guildID: interaction.guildId || null,
        channelID: interaction.channelId || null,
        carrierID: carrier.id,
        carrierName: carrier.name,
        trackingNumber,
        note: note || '',
        status: 'active',
        lastHistorySignature: createHistorySignature(packageData),
        lastHistoryChangedAt: now,
        lastPackageData: packageData,
        createdAt: now,
        updatedAt: now
    };
}

return {
    getPackageTrackingConfig,
    hasTrackTwToken,
    getAvailableCarriers,
    detectCarrier,
    importPackage,
    trackingPackage,
    changePackageState,
    findCarrier,
    getLatestHistory,
    createHistorySignature,
    ...createPackageTrackingCards({
        color: config.embed.color.default,
        emoji: EMBED_EMOJI,
        getHistoryStatusMaxLength,
        getArchiveAfterDays,
        getSortedHistories
    }),
    createPackageRecord
};
}

module.exports = { createPackageTrackingTools };
