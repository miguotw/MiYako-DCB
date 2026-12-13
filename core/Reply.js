const crypto = require('crypto');
const { ContainerBuilder, MessageFlags, SeparatorBuilder, TextDisplayBuilder } = require('discord.js');
const { createLogTools } = require('./sendLog');
const { MAX_MESSAGE_TEXT_LENGTH, addTextDisplaysWithOverflow } = require('../util/textDisplay');

function createReplyTools(config) {
const { sanitizeLogText, sendLog } = createLogTools(config);

const STATUS_STYLE = {
    success: {
        title: `${config.emoji.success} ┃ 操作成功`,
        color: config.embed.color.success
    },
    validation: {
        title: `${config.emoji.error} ┃ 無法完成操作`,
        color: config.embed.color.error
    },
    error: {
        title: `${config.emoji.error} ┃ 系統錯誤`,
        color: config.embed.color.error
    }
};
const REPLY_METHODS = new Set(['auto', 'reply', 'editReply', 'update', 'followUp']);

/**
 * 建立統一的互動狀態卡片。成功與驗證回覆可傳入多個群組，以分隔線區隔，
 * 每組可包含多個獨立文字元件。
 * 系統錯誤只接收已遮罩、截斷的第一行；事件 ID
 * 是使用者回報與伺服器日誌的關聯鍵，stack 與 debug details 永不進入回覆。
 */
function createStatusPayload({ status, message, eventId }, { components = [] }) {
    const style = STATUS_STYLE[status];
    if (!style) throw new TypeError(`不支援的回覆狀態：${status}`);

    let sections;
    if (status === 'error') {
        if (!eventId) throw new TypeError('系統錯誤回覆必須包含事件 ID。');
        const safeMessage = String(message || '未知錯誤').trim();
        sections = [[`**${safeMessage}**\n> 請稍後再試；若問題持續發生，請提供以下事件 ID。\n> \`\`\`\n> ${eventId}\n> \`\`\``]];
    } else {
        sections = (Array.isArray(message) ? message : [message])
            .map(section => (Array.isArray(section) ? section : [section])
                .map(text => String(text || '').trim())
                .filter(Boolean))
            .filter(section => section.length);
        if (!sections.length) throw new TypeError('狀態回覆訊息不可為空。');
    }

    const title = `### ${style.title}`;
    const card = new ContainerBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(title));
    if (config.embed.showStatusAccentColor) card.setAccentColor(style.color);
    const texts = sections.flat();
    const textLength = texts.reduce((length, text) => length + text.length, title.length);
    let files = [];
    if (sections.length > 1 && textLength <= MAX_MESSAGE_TEXT_LENGTH) {
        sections.forEach((section, index) => {
            if (index) card.addSeparatorComponents(new SeparatorBuilder().setDivider(true));
            card.addTextDisplayComponents(...section.map(text => new TextDisplayBuilder().setContent(text)));
        });
    } else {
        files = addTextDisplaysWithOverflow(card, texts, title.length, 'status.txt');
    }
    const payload = {
        flags: MessageFlags.IsComponentsV2,
        components: [card, ...components],
        allowedMentions: { parse: [] }
    };
    if (files.length) payload.files = files;
    return payload;
}

/**
 * 依 Interaction 生命週期送出狀態回覆。`auto` 只負責相容一般 reply/deferReply；
 * 元件在 deferUpdate 後需要私密錯誤時，呼叫端必須明確指定 followUp。
 */
async function sendStatusReply(interaction, status, options = {}) {
    const {
        method = 'auto',
        ephemeral = false,
        context = '互動狀態回覆'
    } = options;

    if (!REPLY_METHODS.has(method)) throw new TypeError(`不支援的回覆方法：${method}`);
    const resolvedMethod = method === 'auto'
        ? (interaction.deferred || interaction.replied ? 'editReply' : 'reply')
        : method;
    if (ephemeral && !['reply', 'followUp'].includes(resolvedMethod)) {
        throw new TypeError(`${resolvedMethod} 無法在 acknowledgement 後改變回覆可見性。`);
    }
    if (typeof interaction?.[resolvedMethod] !== 'function') {
        throw new TypeError(`Interaction 不支援 ${resolvedMethod}。`);
    }

    const payload = createStatusPayload(status, options);
    if (ephemeral) payload.flags |= MessageFlags.Ephemeral;
    if (resolvedMethod === 'editReply' || resolvedMethod === 'update') {
        // 轉換既有回覆時，在同一次編輯移除舊格式欄位。
        payload.content = null;
        payload.embeds = [];
    }

    try {
        return await interaction[resolvedMethod](payload);
    } catch (replyError) {
        sendLog(interaction?.client, `❌ ${context}傳送失敗。`, 'ERROR', replyError);
        throw replyError;
    }
}

/** 回覆共用成功狀態。 */
function infoReply(interaction, message, options = {}) {
    return sendStatusReply(interaction, { status: 'success', message }, options);
}

/** 回覆可預期的驗證或業務失敗，不附上 Issue 連結或事件 ID。 */
function validationReply(interaction, message, options = {}) {
    return sendStatusReply(interaction, { status: 'validation', message }, options);
}

/**
 * 回覆未知系統錯誤。日誌保留遮罩後的完整診斷，Discord 只顯示安全第一行與事件 ID。
 */
function errorReply(interaction, error, options = {}) {
    const normalizedError = error instanceof Error ? error : new Error(String(error || '未知錯誤'));
    if (normalizedError.isValidationError) {
        return validationReply(interaction, `**${normalizedError.message}**`, options);
    }
    const eventId = crypto.randomUUID();
    const context = options.context || '處理 Discord 互動';
    const firstLine = String(normalizedError.message || '未知錯誤')
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(Boolean) || '未知錯誤';
    const publicMessage = sanitizeLogText(firstLine)
        .replace(/\b[A-Za-z]:\\(?:[^\\\s]+\\)*[^\s]*/g, '[路徑已遮罩]')
        .replace(/(^|[\s("'`])\/(?:[^/\s]+\/)+[^\s"'`)]+/g, '$1[路徑已遮罩]')
        .slice(0, 1000) || '未知錯誤';
    sendLog(interaction?.client, `❌ ${context}失敗（事件 ID：${eventId}）。`, 'ERROR', normalizedError);
    return sendStatusReply(
        interaction,
        { status: 'error', message: publicMessage, eventId },
        { ...options, context: `${context}的系統錯誤回覆` }
    );
}

return { errorReply, infoReply, validationReply };
}

module.exports = { createReplyTools };
