'use strict';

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

const MAX_EMBED_TITLE_LENGTH = 256;

function createPackageTrackingCards({ color, emoji, getHistoryStatusMaxLength, getArchiveAfterDays, getSortedHistories }) {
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
        const prefix = `${emoji} ┃ 物流追蹤 - `;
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
            const embed = new EmbedBuilder().setColor(color).setTitle(title).addFields(fields);
            if (description) embed.setDescription(description);
            if (footer) embed.setFooter({ text: footer });
            if (timestamp) embed.setTimestamp(timestamp);
            return { embeds: [embed], components: rows, allowedMentions };
        }

        const card = new ContainerBuilder()
            .setAccentColor(color)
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

    return {
        createPackagePayload,
        createPackageDetailsPayload,
        createAddPackageButton,
        createAddPackageRow,
        createPackageNotificationActionsRows,
        withAddPackageRow
    };
}

module.exports = { createPackageTrackingCards };
