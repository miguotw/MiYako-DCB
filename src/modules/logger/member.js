const { createListenerGroup } = require('../listenerGroup');
const { Events } = require('discord.js');
const { createLogTools } = require('../../../core/sendLog');

function createInitializer(config) {
const { sendLog } = createLogTools(config);
const configModules = config.modules;

// 成員加入與離開
const initializer = (client) => {
    const { on, stop } = createListenerGroup(client);

    if (configModules.member.enable) {
        //成員加入
        on(Events.GuildMemberAdd, async (member) => {
            try {
                if (!member?.user?.username || !member.guild?.name) return;
                sendLog(client, `🚧 ${member.user.username} 已加入「${member.guild.name}」`);
            } catch (error) {
                sendLog(client, `❌ 在 GuildMemberAdd 事件中發生錯誤`, "ERROR", error);
            }
        });

        //成員離開
        on(Events.GuildMemberRemove, async (member) => {
            try {
                if (!member?.user?.username || !member.guild?.name) return;
                sendLog(client, `🚧 ${member.user.username} 已離開「${member.guild.name}」`);
            } catch (error) {
                sendLog(client, `❌ 在 GuildMemberRemove 事件中發生錯誤`, "ERROR", error);
            }
        });

    }
    return stop;
};
return initializer;
}

module.exports = { createInitializer };
