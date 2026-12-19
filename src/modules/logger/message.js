const { createListenerGroup } = require('../listenerGroup');
const { createLogTools } = require('../../../core/sendLog');

function createInitializer(config) {
const { sendLog } = createLogTools(config);
const configModules = config.modules;

// 記錄訊息
const initializer = (client) => {
    const { on, stop } = createListenerGroup(client);
    // 記錄新訊息
    if (configModules.message.enable.create) {
        on('messageCreate', (message) => {
            if (message?.author?.tag && !message.author.bot && message.channel?.name) {
                sendLog(client, `✏️ ${message.author.tag} 在「#${message.channel.name}」發送了訊息: ${message.content}`);
            }
        });
    }
    
    // 記錄訊息變更
    if (configModules.message.enable.update) {
        on('messageUpdate', async (oldMessage, newMessage) => {
            const author = oldMessage?.author ?? newMessage?.author;
            if (!author?.tag || oldMessage?.author?.bot || newMessage?.author?.bot) return;
            const channel = oldMessage?.channel ?? newMessage?.channel;
            if (!channel?.name || oldMessage?.content == null || newMessage?.content == null) return;
            if (oldMessage.content !== newMessage.content) {
                sendLog(client, `✏️ ${author.tag} 在「#${channel.name}」編輯了訊息: \n 原內容: ${oldMessage.content} \n 新內容: ${newMessage.content}`, "WARN");
            }
        });
    }

    // 記錄訊息刪除
    if (configModules.message.enable.delete) {
        on('messageDelete', async (message) => {
            if (message?.author?.tag && !message.author.bot && message.channel?.name) {
                sendLog(client, `✏️ ${message.author.tag} 在「#${message.channel.name}」刪除了訊息: ${message.content || "無法獲取內容"}`, "WARN");
            }
        });
    }
    return stop;
};
return initializer;
}

module.exports = { createInitializer };
