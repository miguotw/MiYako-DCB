'use strict';

const { Events } = require('discord.js');
const { createLogTools } = require('../../../core/sendLog');

function createInitializer(config) {
const { sendLog } = createLogTools(config);
const settings = config.modules.keywords;
const cooldowns = new Map();
const pending = new Set();
let expiryTimer = null;

// 同一份設定的冷卻時間固定，更新的鍵移至末端，只為最早到期的鍵排一次清理。
function expireCooldowns() {
    expiryTimer = null;
    const now = Date.now();
    for (const [key, deadline] of cooldowns) {
        if (deadline > now) {
            expiryTimer = setTimeout(expireCooldowns, deadline - now);
            expiryTimer.unref?.();
            break;
        }
        cooldowns.delete(key);
    }
}

function cooldownKey(message, groupName) {
    return `${message.guildId || 'dm'}:${message.channel.id}:${groupName}`;
}

function shouldRespondInChannel(channelID) {
    const listed = settings.channels.includes(channelID);
    return settings.whitelist ? listed : !listed;
}

async function respond(message, groupName, group, foundKeyword) {
    const key = cooldownKey(message, groupName);
    const now = Date.now();
    if (pending.has(key) || now < (cooldowns.get(key) || 0)) return false;

    // 在第一個 await 前取得 slot；同一批 MessageCreate 不會同時進入同一回應組。
    pending.add(key);
    if (settings.cooldown > 0) {
        cooldowns.delete(key);
        cooldowns.set(key, now + settings.cooldown);
        if (!expiryTimer) expireCooldowns();
    }
    let response = null;
    try {
        for (const emoji of group.reaction || []) await message.react(emoji).catch(() => {});
        if (group.message?.length) {
            response = group.message[Math.floor(Math.random() * group.message.length)];
            await message.channel.send({ content: response, allowedMentions: { parse: [] } });
        }
        if (settings.enable) {
            sendLog(message.client, `🔍 ${message.author.tag} 在「#${message.channel.name}」觸發「${groupName}」關鍵字組：${foundKeyword}(${response})`, 'INFO');
        }
        return true;
    } finally {
        pending.delete(key);
    }
}

const initializer = (client, context) => {
    const listener = async message => {
        try {
            if (message.author.bot || !shouldRespondInChannel(message.channel.id)) return;
            if (config.startup?.aiChat?.enabled && message.guildId) {
                const guild = await context.store.aiChat.read('guild-' + message.guildId);
                if (guild?.channels.includes(String(message.channel.id)) || context.signal?.aborted) return;
            }
            const content = message.content.toLowerCase();
            for (const [groupName, group] of Object.entries(settings.triggers)) {
                const found = group.keywords.find(keyword => content.includes(keyword.toLowerCase()));
                if (!found) continue;
                await respond(message, groupName, group, found);
                break;
            }
        } catch (error) {
            sendLog(client, `❌ 關鍵字回應失敗 (頻道: ${message.channel.name})`, 'ERROR', error);
        }
    };
    client.on(Events.MessageCreate, listener);
    return () => {
        client.off(Events.MessageCreate, listener);
        clearTimeout(expiryTimer);
        expiryTimer = null;
        cooldowns.clear();
        pending.clear();
    };
};
initializer._test = { cooldownKey, respond, cooldownCount: () => cooldowns.size };
return initializer;
}

module.exports = { createInitializer };
