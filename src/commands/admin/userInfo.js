const {
    SlashCommandBuilder, ContainerBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder, MessageFlags,
    SectionBuilder, SeparatorBuilder, TextDisplayBuilder, ThumbnailBuilder, escapeMarkdown, inlineCode
} = require('discord.js');
const { createCommandPolicy } = require('../../../core/commandPolicy');
const { createLogTools } = require('../../../core/sendLog');
const { createReplyTools } = require('../../../core/Reply');

function createCommand(config) {
const { getAdminCommandPath } = createCommandPolicy(config);
const { sendLog } = createLogTools(config);
const { errorReply } = createReplyTools(config);
const configCommands = config.commands;
const EMBED_COLOR = config.embed.color.default;
const EMBED_EMOJI = configCommands.userInfo.emoji;

function displayValue(value) {
    return escapeMarkdown(String(value));
}

const command = {
    data: new SlashCommandBuilder()
        .setName('擷取用戶資料')
        .setDescription('透過 Discord 用戶選項查詢用戶基本資料')
        .addUserOption(option =>
            option.setName('用戶')
                .setDescription('請選擇或提及要查詢的用戶')
                .setRequired(true)),

    async execute(interaction, _context) {
        await interaction.deferReply();

        const selectedUser = interaction.options.getUser('用戶', true);
        sendLog(interaction.client, `💾 ${interaction.user.tag} 執行了指令：${getAdminCommandPath('擷取用戶資料')} 用戶(${selectedUser.id})`, 'INFO');

        try {
            // 重新取得完整 User，以便 Discord 有提供時一併取得 Banner 資料。
            const user = await interaction.client.users.fetch(selectedUser.id, { force: true });
            const member = interaction.options.getMember('用戶')
                || await interaction.guild.members.fetch(selectedUser.id).catch(() => null);
            const avatarURL = user.displayAvatarURL({ extension: 'png', size: 1024, forceStatic: false });
            const bannerURL = user.bannerURL({ extension: 'png', size: 1024, forceStatic: false });
            const displayName = member?.displayName || user.globalName || user.username;
            const createdTimestamp = Math.floor(user.createdTimestamp / 1000);

            const header = new SectionBuilder()
                .addTextDisplayComponents(
                    new TextDisplayBuilder().setContent(`### ${EMBED_EMOJI} ┃ ${displayValue(displayName)} 的用戶資料`),
                    new TextDisplayBuilder().setContent(`**暱稱**：${displayValue(displayName)}`),
                    new TextDisplayBuilder().setContent(`**名稱**：${inlineCode(user.username)}`)
                )
                .setThumbnailAccessory(new ThumbnailBuilder().setURL(avatarURL).setDescription(`${displayName} 的頭貼`));
            const details = [
                `**用戶 ID**：||${user.id}||`,
                `**是機器人**：${user.bot ? '是' : '否'}`,
                `**建立時間**：<t:${createdTimestamp}:S> (<t:${createdTimestamp}:R>)`,
                `**大頭貼**：[開啟原圖](${avatarURL})`,
                `**背景圖**：${bannerURL ? `[開啟原圖](${bannerURL})` : '未設定'}`
            ];
            const card = new ContainerBuilder()
                .setAccentColor(EMBED_COLOR)
                .addSectionComponents(header)
                .addSeparatorComponents(new SeparatorBuilder())
                .addTextDisplayComponents(...details.map(detail => new TextDisplayBuilder().setContent(detail)));

            if (bannerURL) {
                card.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(
                    new MediaGalleryItemBuilder().setURL(bannerURL).setDescription(`${displayName} 的背景圖`)
                ));
            }
            await interaction.editReply({
                flags: MessageFlags.IsComponentsV2,
                components: [card],
                allowedMentions: { parse: [] }
            });
        } catch (error) {
            await errorReply(interaction, error, { context: '取得 Discord 用戶資料' });
        }
    }
};
return command;
}

module.exports = { createCommand };
