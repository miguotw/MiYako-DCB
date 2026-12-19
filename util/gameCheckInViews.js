'use strict';

const path = require('node:path');
const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, EmbedBuilder,
    ModalBuilder, TextInputBuilder, TextInputStyle,
    MediaGalleryBuilder, MediaGalleryItemBuilder, MessageFlags, SeparatorBuilder, TextDisplayBuilder
} = require('discord.js');
const { PROJECT_ROOT } = require('../core/config');

const { gamesForPlatform } = require('./gameCheckInCatalog');
const PLATFORM_NAMES = Object.freeze({ hoyolab: 'HoYoLAB', skport: 'SKPORT' });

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

function createGameCheckInSettingsViews(config) {
    const color = config.embed.color.default;
    const emoji = config.commands.gameCheckIn.emoji;
    const toggleEmojis = config.commands.gameCheckIn.toggleEmojis;

    function createCredentialGuide(record) {
        const status = platform => record.credentials[platform] ? '已設定' : '未設定（不自動簽到）';
        return {
            color,
            title: `${emoji} ┃ 遊戲自動簽到 - 輸入/更新憑證`,
            sections: [
                [
                    '### 目前設定狀態',
                    `- HoYoLAB：${status('hoyolab')}`,
                    `- SKPORT：${status('skport')}`,
                ].join('\n'),
                [
                    '### 憑證取得方式',
                    '> 1. 請先閱讀下方教學，再選擇對應平台輸入。',
                    '> 2. 若曾經填寫過憑證，輸入時會覆蓋對應平台舊有憑證，留空時會清除舊有憑證，既有憑證不會重新顯示。',
                ].join('\n'),
                [
                    '### HoYoLAB Cookie 取得方式',
                    '1. 使用瀏覽器登入 [HoYoLAB](https://www.hoyolab.com/) ，按 F12 開啟開發者工具。',
                    '2. 到 Application／儲存空間 → Cookies → `https://www.hoyolab.com`。',
                    '3. 分別找到 `ltoken_v2` 與 `ltuid_v2`，將瀏覽器複製出的完整內容貼到對應欄位。請勿刪除名稱、冒號或雙引號，格式如下：',
                    '`ltoken_v2`：',
                    '```',
                    'ltoken_v2:"v2_xxxxxxxxxx"',
                    '```',
                    '`ltuid_v2`：',
                    '```',
                    'ltuid_v2:"123456789"',
                    '```',
                ].join('\n'),
                [
                    '### SKPORT 帳號 Token 取得方式',
                    '1. 使用瀏覽器登入 [Gryphline](https://user.gryphline.com/) 。',
                    '2. 使用瀏覽器開啟 https://web-api.gryphline.com/cookie_store/account_token 。',
                    '3. 全選並複製頁面顯示的所有內容，直接貼到 SKPORT 憑證欄位，不需要自行分離任何欄位。',
                    '```json',
                    '{"code":0,"data":{"content":"YourAccountTokenHere"},"msg":""}',
                    '```'
                ].join('\n')
            ]
        };
    }

    function createCredentialPlatformRow() {
        return new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('game_checkin_credentials_hoyolab')
                .setLabel('輸入／更新 HoYLAB 憑證')
                .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
                .setCustomId('game_checkin_credentials_skport')
                .setLabel('輸入／更新 SKPORT 憑證')
                .setStyle(ButtonStyle.Primary)
        );
    }

    function createGameSettingsView() {
        return {
            color,
            title: `${emoji} ┃ 遊戲自動簽到 - 啟用/停用簽到`,
            description: [
                    '點選下方按鈕可分別啟用或停用自動簽到。',
                    '> 已開始或等待重試的遊戲將沿用當日設定，其餘變更可立即生效。',
                    `> \`${toggleEmojis.enabled} 啟用\` \`${toggleEmojis.disabled} 停用\``
            ].join('\n')
        };
    }

    function createGameSettingsRows(record) {
        const disabled = new Set(record.disabledGames);
        return ['hoyolab', 'skport'].map(platform => new ActionRowBuilder().addComponents(
            gamesForPlatform(platform).map(game => {
                const enabled = !disabled.has(game.id);
                return new ButtonBuilder()
                    .setCustomId(`game_checkin_game_toggle:${game.id}`)
                    .setLabel(game.name)
                    .setStyle(enabled ? ButtonStyle.Success : ButtonStyle.Danger);
            })
        ));
    }

    function createCredentialModal(platform) {
        const isHoyolab = platform === 'hoyolab';
        const modal = new ModalBuilder()
            .setCustomId(`game_checkin_credentials_modal:${platform}`)
            .setTitle(`${PLATFORM_NAMES[platform]} 憑證`);
        if (isHoyolab) {
            return modal.addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('ltoken_v2')
                        .setLabel('ltoken_v2 完整內容（兩欄皆留空可停用）')
                        .setPlaceholder('ltoken_v2:"v2_xxxxxxxxxx"')
                        .setStyle(TextInputStyle.Short)
                        .setRequired(false)
                        .setMaxLength(2064)
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('ltuid_v2')
                        .setLabel('ltuid_v2 完整內容（兩欄皆留空可停用）')
                        .setPlaceholder('ltuid_v2:"123456789"')
                        .setStyle(TextInputStyle.Short)
                        .setRequired(false)
                        .setMaxLength(64)
                )
            );
        }
        return modal.addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('credential')
                .setLabel('網頁完整內容（留空停用）')
                .setPlaceholder('{"code":0,"data":{"content":"..."},"msg":""}')
                .setStyle(TextInputStyle.Paragraph)
                .setRequired(false)
                .setMaxLength(4000)
        ));
    }

    function createSuccessPayload(title, description) {
        return createCheckInPayload({
            color: config.embed.showStatusAccentColor ? config.embed.color.success : undefined,
            title: `${config.emoji.success} ┃ ${title}`,
            description
        });
    }

    return {
        createCredentialGuide, createCredentialPlatformRow, createCredentialModal,
        createGameSettingsView, createGameSettingsRows, createSuccessPayload
    };
}

module.exports = {
    PLATFORM_NAMES,
    createGameCheckInSettingsViews,
    createCheckInPayload,
    createPanelPayload,
    disabledPanelPayload,
    isV2Panel,
    createGameCheckInPanelRow
};
