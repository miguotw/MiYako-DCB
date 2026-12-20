const { createListenerGroup } = require('../listenerGroup');
const {
    ContainerBuilder, Events, MessageFlags, SectionBuilder, TextDisplayBuilder,
    ThumbnailBuilder, escapeMarkdown
} = require('discord.js');
const { createLogTools } = require('../../../core/sendLog');

function createInitializer(config) {
const { sendLog } = createLogTools(config);
const configModules = config.modules;

const NOTICE_COLOR = config.embed.color.default;

/**
 * 發送成員加入或離開的系統頻道通知。
 * type 決定讀取 join／leave 設定，其他流程共用以確保兩種通知格式一致。
 */
async function sendMemberNotice(member, type) {
    const systemChannel = member.guild.systemChannel;
    if (!systemChannel) return;

    const messages = configModules.member.message[type];
    const randomMessage = messages[Math.floor(Math.random() * messages.length)];
    const isJoin = type === 'join';
    const title = `${configModules.member.emoji[type]} ┃ ${isJoin ? '歡迎新成員！' : "成員離開 (；′⌒')"}`;
    const username = escapeMarkdown(member.user.username);
    const guildName = escapeMarkdown(member.guild.name);
    const header = new SectionBuilder()
        .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(`### ${title}`),
            new TextDisplayBuilder().setContent(`**${username}** 已${isJoin ? '加入' : '離開'} **${guildName}**！`),
            new TextDisplayBuilder().setContent(`-# ${randomMessage}`)
        )
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(member.user.displayAvatarURL()));
    const card = new ContainerBuilder()
        .setAccentColor(NOTICE_COLOR)
        .addSectionComponents(header);

    await systemChannel.send({
        components: [card],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { parse: [] }
    });
}

/** 為加入與離開事件套用相同的錯誤紀錄策略。 */
function registerMemberEvent(client, on, event, type, actionName) {
    on(event, async member => {
        try {
            await sendMemberNotice(member, type);
        } catch (error) {
            sendLog(client, `❌ 無法發送${actionName}訊息至「${member.guild.name}」`, 'ERROR', error);
        }
    });
}

const initializer = client => {
    const { on, stop } = createListenerGroup(client);
    registerMemberEvent(client, on, Events.GuildMemberAdd, 'join', '歡迎');
    registerMemberEvent(client, on, Events.GuildMemberRemove, 'leave', '離開');
    return stop;
};
return initializer;
}

module.exports = { createInitializer };
