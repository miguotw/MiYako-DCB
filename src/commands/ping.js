const { SlashCommandBuilder, ContainerBuilder, MessageFlags, TextDisplayBuilder, time } = require('discord.js');
const { createLogTools } = require('../../core/sendLog');
const { createReplyTools } = require('../../core/Reply');

// 導入設定檔內容
function createCommand(config) {
const { sendLog } = createLogTools(config);
const { errorReply } = createReplyTools(config);
const configCommands = config.commands;
const EMBED_COLOR = config.embed.color.default;
const EMBED_EMOJI = configCommands.ping.emoji;

const command = {
    data: new SlashCommandBuilder()
        .setName('延遲')
        .setDescription('測試機器人延遲'),
    async execute(interaction, _context) {
        
        //啟用延遲回覆
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        try {
            
            // 發送執行指令的摘要到 sendLog
            sendLog(interaction.client, `💾 ${interaction.user.tag} 執行了指令：/延遲`, "INFO");

            const now = new Date();
            const latency = Math.abs(now.getTime() - interaction.createdTimestamp);
            const card = new ContainerBuilder()
                .setAccentColor(EMBED_COLOR)
                .addTextDisplayComponents(
                    new TextDisplayBuilder().setContent(`### ${EMBED_EMOJI} ┃ 乓！`),
                    new TextDisplayBuilder().setContent(`機器人延遲：${latency} ms`),
                    new TextDisplayBuilder().setContent(`-# ${time(now, 'S')}`)
                );

            await interaction.editReply({
                flags: MessageFlags.IsComponentsV2,
                components: [card],
                allowedMentions: { parse: [] }
            });
            
        } catch (error) {
            // 錯誤處理
            return errorReply(interaction, error, { context: '執行延遲指令' });
        }
    }
};
return command;
}

module.exports = { createCommand };
