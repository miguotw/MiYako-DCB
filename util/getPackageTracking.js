/**
 * Track.TW API adapter 與共用物流卡片；JSON 存取由 packageTrackingRepository 負責。
 */
const { http } = require('../core/http');
const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ContainerBuilder,
    EmbedBuilder,
    MessageFlags,
    SeparatorBuilder,
    TextDisplayBuilder,
    escapeMarkdown,
    time
} = require('discord.js');
function createPackageTrackingTools(config) {
const configCommands = config.commands;

const PACKAGE_CONFIG = configCommands.packageTracking || {};
const API_BASE_URL = 'https://track.tw/api/v1';
const EMBED_COLOR = config.embed.color.default;
const EMBED_EMOJI = PACKAGE_CONFIG.emoji || '📦';
const DEFAULT_HISTORY_STATUS_MAX_LENGTH = 25;
const DEFAULT_ARCHIVE_AFTER_DAYS = 14;
const DEFAULT_CHECK_INTERVAL_MINUTES = 30;
const MS_PER_DAY = 86400000;
const MS_PER_MINUTE = 60000;
const MAX_EMBED_TITLE_LENGTH = 256;

// 共用 Discord 元件 ---------------------------------------------------------

function createAddPackageButton(customId = 'package_panel_add') {
    return new ButtonBuilder()
        .setCustomId(customId)
        .setLabel('新增包裹')
        .setStyle(ButtonStyle.Success);
}

function createAddPackageRow(customId) {
    return new ActionRowBuilder().addComponents(createAddPackageButton(customId));
}

function createPackageActionButton(customId, label, style) {
    return new ButtonBuilder()
        .setCustomId(customId)
        .setLabel(label)
        .setStyle(style);
}

/** 將包裹 ID 放入通知按鈕，使操作不依賴管理面板內的記憶體選取狀態。 */
function createScopedPackageCustomId(customId, record) {
    // 狀態訊息上的操作按鈕需要帶上包裹 ID，避免依賴管理面板的暫存選取狀態。
    return record?.userPackageID ? `${customId}:${record.userPackageID}` : customId;
}

function createPackageNotificationActionsRows(record) {
    // 物流狀態訊息上的新增按鈕使用 detached 模式，避免新增流程覆蓋原本的物流狀態訊息。
    return withAddPackageRow([
        new ActionRowBuilder().addComponents(
            createPackageActionButton(
                createScopedPackageCustomId('package_panel_refresh', record),
                '立即更新',
                ButtonStyle.Primary
            ),
            createPackageActionButton(
                createScopedPackageCustomId('package_panel_note', record),
                '修改備註',
                ButtonStyle.Secondary
            ),
            createPackageActionButton(
                createScopedPackageCustomId('package_panel_archive', record),
                '封存包裹',
                ButtonStyle.Secondary
            )
        )
    ], 'package_panel_add:detached');
}

function withAddPackageRow(rows = [], addPackageCustomId = 'package_panel_add') {
    const outputRows = [...rows];
    const lastRow = outputRows[outputRows.length - 1];
    const lastRowComponents = lastRow?.components || [];
    const canAppendToLastRow = lastRowComponents.length > 0 &&
        lastRowComponents.length < 5 &&
        lastRowComponents.every(component => component.data?.type === 2);

    if (canAppendToLastRow) {
        // Discord 一列最多 5 個按鈕；能塞進既有按鈕列時就直接補在最後。
        lastRow.addComponents(createAddPackageButton(addPackageCustomId));
        return outputRows;
    }

    return [...outputRows, createAddPackageRow(addPackageCustomId)];
}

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

async function getAvailableCarriers() {
    const response = await http.get(`${API_BASE_URL}/carrier/available`, createTrackTwRequestConfig());
    return response.data || [];
}

async function detectCarrier(trackingNumbers) {
    const response = await http.post(`${API_BASE_URL}/carrier/detect`, {
        tracking_numbers: trackingNumbers
    }, createTrackTwRequestConfig());
    return response.data.carriers || [];
}

async function importPackage(carrierID, trackingNumber, note = '', extraFields = null) {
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

    const response = await http.post(`${API_BASE_URL}/package/import`, body, createTrackTwRequestConfig());
    return response.data;
}

async function trackingPackage(userPackageID, { signal } = {}) {
    const response = await http.get(`${API_BASE_URL}/package/tracking/${encodeURIComponent(userPackageID)}`, {
        ...createTrackTwRequestConfig(),
        signal
    });
    return response.data;
}

async function changePackageState(userPackageID, state) {
    const response = await http.patch(
        `${API_BASE_URL}/package/state/${encodeURIComponent(userPackageID)}/${encodeURIComponent(state)}`,
        undefined,
        createTrackTwRequestConfig()
    );
    return response.data;
}

function findCarrier(carriers, carrierID) {
    return carriers.find(carrier => carrier.id === carrierID);
}

function getLatestHistory(packageData) {
    const histories = Array.isArray(packageData?.package_history) ? packageData.package_history : [];
    if (!histories.length) return null;

    return histories
        .slice()
        .sort((a, b) => {
            const timeA = Number(a.time) || Date.parse(a.created_at || 0) / 1000 || 0;
            const timeB = Number(b.time) || Date.parse(b.created_at || 0) / 1000 || 0;
            return timeB - timeA;
        })[0];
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

function formatHistoryTime(history) {
    const seconds = Number(history.time);
    if (Number.isSafeInteger(seconds) && seconds > 0) return time(seconds, 'F');
    const createdAt = Date.parse(history.created_at);
    return Number.isFinite(createdAt) ? time(Math.floor(createdAt / 1000), 'F') : '未知';
}

function sanitizeHistoryText(text) {
    return String(text || '尚無貨態資料')
        .replace(/\[([^\]]+)]\(([^)]+)\)/g, '$1')
        .replace(/https?:\/\/\S+/g, '')
        .replace(/[|｜]/g, ' / ')
        .replace(/\s+/g, ' ')
        .trim() || '尚無貨態資料';
}

function formatHistoryStatusText(text) {
    const maxLength = getHistoryStatusMaxLength();
    return text.length > maxLength
        ? `${text.slice(0, maxLength)}...`
        : text;
}

function formatHistoryLine(history, legacy) {
    if (!history) return '尚無貨態資料';
    const status = formatHistoryStatusText(sanitizeHistoryText(history.status));
    const timestamp = ` | ${formatHistoryTime(history)}`;
    if (legacy) return `${status}${timestamp}`.slice(0, 1024);
    return `${escapeMarkdown(status).slice(0, 1024 - timestamp.length)}${timestamp}`;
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

function formatRecordStatus(status) {
    if (status === 'active') return '追蹤中';
    if (status === 'archived') return '已封存';
    if (status === 'deleted') return '已刪除';
    return status || '未知';
}

function formatArchiveAfterDays(days) {
    return Number.isInteger(days) ? String(days) : days.toFixed(1).replace(/\.0$/, '');
}

function getArchiveHintFooter() {
    return `${formatArchiveAfterDays(getArchiveAfterDays())} 天沒有更新將自動封存`;
}

// 顯示格式 ------------------------------------------------------------------

function createPackageTitle(record, legacy) {
    const prefix = `${EMBED_EMOJI} ┃ 物流追蹤 - `;
    const suffix = record.status === 'archived' ? '（已封存）' : '';
    const note = String(record.note || '').trim() || '無備註';
    const limitedNote = note.slice(0, MAX_EMBED_TITLE_LENGTH - prefix.length - suffix.length);
    return `${prefix}${legacy ? limitedNote : escapeMarkdown(limitedNote)}${suffix}`;
}

function formatTrackingNumber(trackingNumber, legacy) {
    const number = legacy ? trackingNumber : String(trackingNumber).replace(/[\r\n]+/g, ' ').slice(0, 1020);
    if (!legacy && /[\x60|]/.test(number)) {
        const escaped = escapeMarkdown(number, { spoiler: false }).replaceAll('|', '\\|');
        return `||${escaped.slice(0, 1020).replace(/\\+$/, '')}||`;
    }
    return `||\`${number}\`||`;
}

function createPackagePayload({ title, description, fields = [], footer, timestamp }, rows, { legacy = false } = {}) {
    const allowedMentions = { parse: [] };
    if (legacy) {
        const embed = new EmbedBuilder().setColor(EMBED_COLOR).setTitle(title).addFields(fields);
        if (description) embed.setDescription(description);
        if (footer) embed.setFooter({ text: footer });
        if (timestamp) embed.setTimestamp(timestamp);
        return { embeds: [embed], components: rows, allowedMentions };
    }

    const card = new ContainerBuilder()
        .setAccentColor(EMBED_COLOR)
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`### ${title}`));
    if (description) card.addTextDisplayComponents(new TextDisplayBuilder().setContent(description));
    const summary = fields.filter(field => field.inline).map(field => `**${field.name}**：${field.value}`);
    if (summary.length) card.addTextDisplayComponents(new TextDisplayBuilder().setContent(summary.join('\n')));
    const details = fields.filter(field => !field.inline);
    if (details.length) card.addSeparatorComponents(new SeparatorBuilder().setDivider(true));
    for (const { name, value } of details) {
        card.addTextDisplayComponents(new TextDisplayBuilder().setContent(`**${name}**\n${value}`));
    }
    if (timestamp) {
        const metadata = footer ? `${footer} ・ ${time(timestamp, 'S')}` : time(timestamp, 'S');
        card.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${metadata}`));
    }
    return { flags: MessageFlags.IsComponentsV2, components: [card, ...rows], allowedMentions };
}

function createPackageDetailsPayload(record, rows, { legacy = false, packageData = record.lastPackageData } = {}) {
    const deleted = record.status === 'deleted';
    const carrier = packageData?.carrier?.name || record.carrierName || (packageData ? '未知物流' : '未知');
    const trackingNumber = packageData?.tracking_number || record.trackingNumber;
    const fields = [
        { name: '物流商', value: legacy ? carrier : escapeMarkdown(String(carrier)).slice(0, 250), inline: true },
        { name: '物流單號', value: formatTrackingNumber(trackingNumber, legacy), inline: true },
        { name: '追蹤狀態', value: formatRecordStatus(record.status), inline: true }
    ];
    if (!deleted) {
        const histories = getSortedHistories(packageData);
        const historyLines = histories.slice(1, 11).map(history => `- ${formatHistoryLine(history, legacy)}`);
        const emptyHistory = packageData ? '尚無貨態資料' : '尚無本機貨態快照';
        fields.push(
            { name: '最新貨態', value: histories.length ? formatHistoryLine(histories[0], legacy) : emptyHistory, inline: false },
            { name: '歷史貨態', value: historyLines.join('\n').slice(0, 1024) || `- ${emptyHistory}`, inline: false }
        );
    }
    return createPackagePayload({
        title: createPackageTitle(record, legacy),
        description: !deleted && !packageData ? '尚無本機貨態快照。' : undefined,
        fields,
        footer: deleted ? undefined : getArchiveHintFooter(),
        timestamp: new Date()
    }, rows, { legacy });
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
    createPackagePayload,
    createPackageDetailsPayload,
    createAddPackageButton,
    createAddPackageRow,
    createPackageNotificationActionsRows,
    withAddPackageRow,
    createPackageRecord
};
}

module.exports = { createPackageTrackingTools };
