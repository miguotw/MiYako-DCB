'use strict';

const path = require('node:path');
const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, EmbedBuilder,
    MediaGalleryBuilder, MediaGalleryItemBuilder, MessageFlags, SeparatorBuilder, TextDisplayBuilder
} = require('discord.js');
const { PROJECT_ROOT } = require('../core/config');

const PANEL_BANNER_NAME = 'game-check-in-banner.png';
const PANEL_BANNER_PATH = path.join(PROJECT_ROOT, 'assets', 'gameCheckIn', 'banner.png');

function createGameCheckInPanelBanner() {
    return { attachment: PANEL_BANNER_PATH, name: PANEL_BANNER_NAME };
}

function createCheckInPayload({ title, description, color, sections = [], fields = [], banner = false }, rows = [], {
    legacy = false, ephemeral = false
} = {}) {
    const allowedMentions = { parse: [] };
    const url = `attachment://${PANEL_BANNER_NAME}`;
    if (legacy) {
        const embed = new EmbedBuilder().setColor(color).setTitle(title).setDescription(description);
        if (fields.length) embed.addFields(fields);
        if (banner) embed.setImage(url);
        return { embeds: [embed], components: rows, allowedMentions };
    }

    const card = new ContainerBuilder();
    if (color != null) card.setAccentColor(color);
    card.addTextDisplayComponents(new TextDisplayBuilder().setContent(`### ${title}`));
    if (description) card.addTextDisplayComponents(new TextDisplayBuilder().setContent(description));
    for (const [index, section] of sections.entries()) {
        if (index > 0) card.addSeparatorComponents(new SeparatorBuilder().setDivider(true));
        card.addTextDisplayComponents(new TextDisplayBuilder().setContent(section));
    }
    if (fields.length) card.addSeparatorComponents(new SeparatorBuilder().setDivider(true));
    for (const { name, value } of fields) {
        card.addTextDisplayComponents(new TextDisplayBuilder().setContent(`**${name}**\n${value}`));
    }
    if (banner) {
        card.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(
            new MediaGalleryItemBuilder().setURL(url).setDescription('遊戲自動簽到')
        ));
    }
    const flags = MessageFlags.IsComponentsV2 | (ephemeral ? MessageFlags.Ephemeral : 0);
    return { flags, components: [card, ...rows], allowedMentions };
}

function isV2Panel(message) {
    return message?.flags?.has(MessageFlags.IsComponentsV2) === true;
}

function disabledPanelPayload(message) {
    const row = createGameCheckInPanelRow(true);
    if (!isV2Panel(message)) return { components: [row] };
    return { components: [message.components[0], row], allowedMentions: { parse: [] } };
}

function createPanelPayload(config, nextTriggerAt, message = null) {
    const view = {
        color: config.embed.color.default,
        title: `${config.commands.gameCheckIn.emoji} ┃ 遊戲自動簽到`,
        banner: true,
        description: [
            '還在每天往返不同網站，只為完成繁瑣的遊戲簽到嗎？',
            `只需設定一次憑證，<@${config.startup.clientId}> 便會每日自動完成所有已綁定遊戲的簽到，省時又省心！`,
            '> 1. 提交的憑證將使用 AES 安全加密，憑證只會在私密互動中處理，請勿將憑證張貼到頻道或交給他人。',
            '> 2. 通知會透過私訊傳送，請確認 Discord 允許共同伺服器成員傳送私人訊息。'
        ].join('\n'),
        fields: [
            {name: '支援遊戲',value: `HoYoLAB | \`原神\`、\`崩壞：星穹鐵道\`、\`崩壞3rd\`、\`未定事件簿\`、\`絕區零\`\nSKPORT | \`明日方舟（繁中服）\`、\`明日方舟：終末地\``},
            {name: '下次排程',value: `<t:${Math.floor(nextTriggerAt / 1000)}:R>`}
        ]
    };
    const payload = createCheckInPayload(view, [createGameCheckInPanelRow()], {
        legacy: Boolean(message) && !isV2Panel(message)
    });
    if (message) payload.attachments = [];
    return { ...payload, files: [createGameCheckInPanelBanner()] };
}

function createGameCheckInPanelRow(disabled = false) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('game_checkin_credentials')
            .setLabel('輸入／更新憑證')
            .setStyle(ButtonStyle.Primary)
            .setDisabled(disabled),
        new ButtonBuilder()
            .setCustomId('game_checkin_games')
            .setLabel('啟用／停用簽到')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(disabled),
        new ButtonBuilder()
            .setCustomId('game_checkin_notifications')
            .setLabel('啟用／停用通知')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(disabled)
    );
}

module.exports = {
    createCheckInPayload,
    createPanelPayload,
    disabledPanelPayload,
    isV2Panel,
    createGameCheckInPanelRow
};
