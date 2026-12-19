const path = require('path');
const fs = require('fs');
const {
    SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
    ContainerBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder, MessageFlags,
    SectionBuilder, SeparatorBuilder, TextDisplayBuilder, ThumbnailBuilder, escapeMarkdown
} = require('discord.js');
const { createLogTools } = require('../../core/sendLog');
const { createReplyTools } = require('../../core/Reply');
const { PROJECT_ROOT } = require('../../core/config');
const { getServerStatus } = require('../../util/getServerStatus');
const { MAX_MESSAGE_TEXT_LENGTH, addTextDisplaysWithOverflow } = require('../../util/textDisplay');

// 導入設定檔內容
function createCommand(config) {
const { sendLog } = createLogTools(config);
const { errorReply, validationReply } = createReplyTools(config);
const configCommands = config.commands;
const EMBED_COLOR = config.embed.color.default;
const EMBED_EMOJI = configCommands.minecraft.emoji;
const DEFAULT_SERVERS = configCommands.minecraft.defaultServer;

const command = {
    data: new SlashCommandBuilder()
        .setName('麥塊')
        .setDescription('麥塊相關的輔助功能')
        .addSubcommand(subcommand => 
            subcommand
                .setName('玩家外觀資訊')
                .setDescription('查詢 Minecraft 玩家的外觀資訊')
                .addStringOption(option => 
                    option.setName('玩家名稱')
                            .setDescription('要查詢的玩家名稱')
                            .setRequired(true)))
        .addSubcommand(subcommand => 
            subcommand
                .setName('伺服器狀態資訊')
                .setDescription('查詢 Minecraft 伺服器狀態資訊')
                .addStringOption(option => 
                    option.setName('選擇預設伺服器')
                            .setDescription('從預設列表中選擇伺服器')
                            .setRequired(false)
                            .addChoices(
                              // 動態添加預設伺服器選項
                                ...Object.entries(DEFAULT_SERVERS).map(([name, ip]) => ({
                                    name: name,
                                    value: ip
                                }))
                            ))
                .addStringOption(option => 
                    option.setName('輸入伺服器位址')
                            .setDescription('手動輸入伺服器 IP 位址')
                            .setRequired(false))),

    async execute(interaction, context = {}) {
        const subcommand = interaction.options.getSubcommand();

        //啟用延遲回覆
        await interaction.deferReply();

        if (subcommand === '玩家外觀資訊') {
            try {
                const playerName = interaction.options.getString('玩家名稱');

                // 發送執行指令的摘要到 sendLog
                sendLog(interaction.client, `💾 ${interaction.user.tag} 執行了指令：/麥塊 外觀(${playerName})`, "INFO");

                const Starlight_Skin = `https://starlightskins.lunareclipse.studio/render/default/${playerName}/full`;
                const Minotar_Avatar = `https://minotar.net/avatar/${playerName}/64.png`;
                const Minotar_Download = `https://minotar.net/download/${playerName}`;
            
                const header = new SectionBuilder()
                    .addTextDisplayComponents(
                        new TextDisplayBuilder().setContent(`### ${EMBED_EMOJI} ┃ 玩家外觀 - ${escapeMarkdown(playerName)}`)
                    )
                    .setThumbnailAccessory(
                        new ThumbnailBuilder().setURL(Minotar_Avatar).setDescription(`${playerName} 的頭像`)
                    );
                const gallery = new MediaGalleryBuilder().addItems(
                    new MediaGalleryItemBuilder().setURL(Starlight_Skin).setDescription(`${playerName} 的全身外觀`)
                );
                const row = new ActionRowBuilder()
                    .addComponents(
                        new ButtonBuilder()
                            .setLabel(`下載 ${playerName} 的外觀`)
                            .setStyle(ButtonStyle.Link)
                            .setURL(Minotar_Download)
                    );

                const card = new ContainerBuilder()
                    .setAccentColor(EMBED_COLOR)
                    .addSectionComponents(header)
                    .addMediaGalleryComponents(gallery)
                    .addTextDisplayComponents(new TextDisplayBuilder().setContent('-# 使用 Minotar 與 StarLight Skins API'));

                await interaction.editReply({
                    flags: MessageFlags.IsComponentsV2,
                    components: [card, row],
                    allowedMentions: { parse: [] }
                });

            } catch (error) {
                // 錯誤處理
                return errorReply(interaction, error, { context: '查詢 Minecraft 玩家外觀' });
            };
            
        } else if (subcommand === '伺服器狀態資訊') {
            let ServerStatusIcon = null;
            try {
                // 優先使用「選擇預設伺服器」，若未選擇則使用「輸入伺服器位址」
                const serverIP = interaction.options.getString('選擇預設伺服器') || interaction.options.getString('輸入伺服器位址');
        
                // 沒有填入必要參數時的回應
                if (!serverIP) {
                    return validationReply(interaction, '請選擇預設伺服器或手動輸入伺服器 IP 位址！');
                }
        
                // 發送執行指令的摘要到 sendLog
                sendLog(interaction.client, `💾 ${interaction.user.tag} 執行了指令：/麥塊 伺服器狀態資訊`, 'INFO');
                
                const serverStatus = await getServerStatus(serverIP, context.http);
                const { ServerStatusMOTD, ServerStatusPlayersOnline, ServerStatusOnline, ServerStatusVersionName, ServerStatusVersionProtocol, ServerStatusHostname, ServerStatusIP, ServerStatusPlayersList, ServerStatusDiagnostic } = serverStatus;
                ServerStatusIcon = serverStatus.ServerStatusIcon;

                if (ServerStatusDiagnostic) {
                    sendLog(
                        interaction.client,
                        '⚠️ Minecraft 伺服器未回應，但已回傳可取得的資訊。',
                        'WARN'
                    );
                }
        
                // 檢查 ServerStatusIcon 是否存在
                let iconPath = ServerStatusIcon;
                if (!iconPath || !fs.existsSync(iconPath)) {
                    // 使用預設圖標
                    iconPath = path.join(PROJECT_ROOT, 'assets', 'minecraft', 'default_icon.png');
                    if (!fs.existsSync(iconPath)) {
                        throw new Error('預設圖標文件不存在！');
                    }
                }

                const iconFileName = path.basename(iconPath);
                const title = `### ${EMBED_EMOJI} ┃ 伺服器狀態 - ${escapeMarkdown(serverIP)}`;
                const details = [
                    `**遊戲版本**：${escapeMarkdown(ServerStatusVersionName)}`,
                    `**協定版本**：${ServerStatusVersionProtocol}`,
                    `**線上模式**：${ServerStatusOnline}`,
                    `**主機名稱**：${escapeMarkdown(ServerStatusHostname)}`,
                    `**真實位址**：||${escapeMarkdown(ServerStatusIP)}||`,
                    `**玩家在線**：${ServerStatusPlayersOnline}`
                ];
                const players = `**線上玩家**：${ServerStatusPlayersList}`;
                const source = '-# 使用 mcsrvstat.us API';
                const reservedLength = details.reduce((length, detail) => length + detail.length, title.length + source.length);
                const fitsInline = reservedLength + ServerStatusMOTD.length + players.length <= MAX_MESSAGE_TEXT_LENGTH;
                const header = new SectionBuilder()
                    .addTextDisplayComponents(new TextDisplayBuilder().setContent(title))
                    .setThumbnailAccessory(new ThumbnailBuilder().setURL(`attachment://${iconFileName}`).setDescription('Minecraft 伺服器圖示'));
                if (fitsInline) header.addTextDisplayComponents(new TextDisplayBuilder().setContent(ServerStatusMOTD));

                const card = new ContainerBuilder()
                    .setAccentColor(EMBED_COLOR)
                    .addSectionComponents(header)
                    .addSeparatorComponents(new SeparatorBuilder())
                    .addTextDisplayComponents(...details.map(detail => new TextDisplayBuilder().setContent(detail)));
                const extraFiles = fitsInline
                    ? addTextDisplaysWithOverflow(card, [players], reservedLength + ServerStatusMOTD.length, 'minecraft-status.txt')
                    : addTextDisplaysWithOverflow(card, [ServerStatusMOTD, players], reservedLength, 'minecraft-status.txt');
                card.addTextDisplayComponents(new TextDisplayBuilder().setContent(source));
                await interaction.editReply({
                    flags: MessageFlags.IsComponentsV2,
                    components: [card],
                    allowedMentions: { parse: [] },
                    files: [{ attachment: iconPath, name: iconFileName }, ...extraFiles]
                });
            } catch (error) {
                // 如果伺服器不是 Minecraft 伺服器或無法連接
                if (error.publicMessage) return validationReply(interaction, error.publicMessage);
                // 第三方診斷與 Discord 錯誤可能包含完整位址、編碼 URL 或回覆內容。
                const safeError = new Error('無法完成 Minecraft 伺服器狀態查詢。', { cause: error });
                return errorReply(interaction, safeError, { context: '查詢 Minecraft 伺服器狀態' });
            } finally {
                // 如果是臨時文件（ServerStatusIcon），則刪除
                if (ServerStatusIcon && fs.existsSync(ServerStatusIcon)) {
                    fs.unlinkSync(ServerStatusIcon);
                }
            }
        }
    }
};
return command;
}

module.exports = { createCommand };
