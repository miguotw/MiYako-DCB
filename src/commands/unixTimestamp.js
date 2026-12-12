const {
    SlashCommandBuilder, ContainerBuilder, MessageFlags, SeparatorBuilder, TextDisplayBuilder,
    ModalBuilder, TextInputBuilder, ActionRowBuilder, TextInputStyle
} = require('discord.js');
const { createLogTools } = require('../../core/sendLog');
const { createReplyTools } = require('../../core/Reply');

const TIMESTAMP_FORMATS = [
    ['t', '時間 (不含秒數)'],
    ['T', '時間 (包含秒數)'],
    ['d', '短日期'],
    ['D', '長日期'],
    ['f', '長日期與時間'],
    ['F', '長日期、星期與時間'],
    ['s', '短日期與時間 (不含秒數)'],
    ['S', '短日期與時間 (包含秒數)'],
    ['R', '相對時間']
];

// 導入設定檔內容
function createCommand(config) {
const { sendLog } = createLogTools(config);
const { errorReply, validationReply } = createReplyTools(config);
const configCommands = config.commands;
const EMBED_COLOR = config.embed.color.default;
const EMBED_EMOJI = configCommands.unixTimestamp.emoji;
const TIMEZONE = config.log.timezone;

function createTimestampReply(label, timestampSeconds) {
    const card = new ContainerBuilder()
        .setAccentColor(EMBED_COLOR)
        .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(`### ${EMBED_EMOJI} ┃ 時間戳 - ${label}`)
        );
    for (const [index, [style, name]] of TIMESTAMP_FORMATS.entries()) {
        if (index > 0) card.addSeparatorComponents(new SeparatorBuilder());
        const formatted = `<t:${timestampSeconds}:${style}>`;
        card.addTextDisplayComponents(
            new TextDisplayBuilder().setContent(`**${name}** ${formatted}\n\`\`\`\n${formatted}\n\`\`\``)
        );
    }
    return {
        flags: MessageFlags.IsComponentsV2,
        components: [card],
        allowedMentions: { parse: [] }
    };
}

const command = {
    data: new SlashCommandBuilder()
        .setName('時間戳')
        .setDescription('時間戳相關的輔助功能')
        .addSubcommand(subcommand =>
            subcommand
                .setName('現在時間')
                .setDescription('取得目前的 UNIX 時間戳'))
        .addSubcommand(subcommand =>
            subcommand
                .setName('指定時間')
                .setDescription('取得指定的 UNIX 時間戳')),

    async execute(interaction, _context) {
    try {
        const subcommand = interaction.options.getSubcommand();
        if (subcommand === '現在時間') {
            // 停用延遲回覆
            await interaction.deferReply({ ephemeral: false });

            const now = new Date();
            const timestampSeconds = Math.floor(now.getTime() / 1000);

            sendLog(interaction.client, `🕒 ${interaction.user.tag} 執行了指令：/時間戳 現在時間`, "INFO");
            await interaction.editReply(createTimestampReply('現在時間', timestampSeconds));
        }

        else if (subcommand === '指定時間') {
            const modal = new ModalBuilder()
                .setCustomId('unixTimestamp_modal')
                .setTitle('輸入指定時間');

            const dateInput = new TextInputBuilder()
                .setCustomId('dateInput')
                .setLabel('日期 (YYYY-MM-DD)')
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('例如：2020-03-24')
                .setRequired(true)
                .setMaxLength(10);

            const timeInput = new TextInputBuilder()
                .setCustomId('timeInput')
                .setLabel('時間 (HH:MM:SS)')
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('例如：23:59:59')
                .setRequired(true)
                .setMaxLength(8);

            const timezoneInput = new TextInputBuilder()
                .setCustomId('timezoneInput')
                .setLabel(`您的時區 (UTC±X，不填則預設為 ${TIMEZONE})`)
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('例如：+8')
                .setRequired(false)
                .setMaxLength(3);

            const firstRow = new ActionRowBuilder().addComponents(dateInput);
            const secondRow = new ActionRowBuilder().addComponents(timeInput);
            const thirdRow = new ActionRowBuilder().addComponents(timezoneInput);

            modal.addComponents(firstRow, secondRow, thirdRow);

            sendLog(interaction.client, `🕒 ${interaction.user.tag} 執行了指令：/時間戳 指定時間`, "INFO");
            await interaction.showModal(modal);
        }

        } catch (error) {
            return errorReply(interaction, error, { context: '執行時間戳指令' });
        }
    }
};

// 處理 Modal 提交的函式
command.modalSubmitHandlers = {
    unixTimestamp_modal: async (interaction) => {
        try {
            const date = interaction.fields.getTextInputValue('dateInput');
            const time = interaction.fields.getTextInputValue('timeInput');
            const timezoneInput = interaction.fields.getTextInputValue('timezoneInput') || TIMEZONE;
            
            // 驗證日期格式 YYYY-MM-DD
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
                return validationReply(interaction, '**日期格式錯誤，請使用 YYYY-MM-DD，例如：2020-03-24**');
            }
            // 驗證時間格式 HH:MM:SS
            if (!/^\d{2}:\d{2}:\d{2}$/.test(time)) {
                return validationReply(interaction, '**時間格式錯誤，請使用 HH:MM:SS，例如：23:59:59**');
            }
            // 驗證時區格式（允許 +8、-5、8、-08、+08）
            if (timezoneInput && !/^([+-]?\d{1,2})$/.test(timezoneInput)) {
                return validationReply(interaction, '**時區格式錯誤，請輸入類似 +8、-5**');
            }

            // 檢查時區範圍（-12 ~ +14）
            const timezoneNum = parseInt(timezoneInput, 10);
            if (timezoneNum < -12 || timezoneNum > 14) {
                return validationReply(interaction, '**時區超出範圍，請輸入 -12 ~ +14 之間的數字**');
            }
            
            // 組合日期和時間
            const combined = `${date}T${time}`;

            // 處理時區字串，允許 "+8"、"-5"、"8" 這些格式
            let timezoneOffset = parseInt(timezoneInput, 10);
            if (isNaN(timezoneOffset)) timezoneOffset = parseInt(TIMEZONE, 10) || 0;

            // 將輸入時間視為該時區的本地時間，轉為 UTC timestamp
            const inputDate = new Date(combined);
            const utcTimestamp = inputDate.getTime() - (timezoneOffset * 60 * 60 * 1000);
            const timestampSeconds = Math.floor(utcTimestamp / 1000);

            await interaction.reply(createTimestampReply('指定時間', timestampSeconds));

        } catch (error) {
            return errorReply(interaction, error, { context: '解析時間戳表單' });
        }
    }
};

return command;
}

module.exports = { createCommand };
