'use strict';

const { randomBytes } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { PermissionFlagsBits: P } = require('discord.js');

const links = text => text.match(/https?:\/\/[^\s<>]+/gi) ?? [];
const emojiPattern = new RegExp('^\\p{RGI_Emoji}$', 'v');

function clean(text) {
    return text.replace(/(?:sk-[a-z0-9_-]{16,}|[\w-]{20,30}\.[\w-]{6}\.[\w-]{20,})/gi, '[已隱藏]')
        .replace(/<[^>]*\d{15,}[^>]*>|\d{15,}|@everyone|@here/gi, '[已隱藏]');
}

function safeText(text, urls) {
    if (clean(text) !== text || /<[@#]|<a?:|@(everyone|here)|[\u200b\u202e]/i.test(text)) return false;
    if (links(text).some(url => !urls.has(url))) return false;
    return !/(?:[a-z]+:|\/\/|[\w-]+\.[a-z]{2,}\b)/i.test(text.replace(/https?:\/\/[^\s<>]+/gi, ''));
}

function createLiveTools({ channel, items, fresh, valid, sleep = (ms, signal) => wait(ms, undefined, { signal }) }) {
    const prefix = 'm' + randomBytes(6).toString('hex') + '_';
    const targets = new Map();
    const keys = new Map();
    const speakers = new Map();
    const urls = new Set();
    function append(batch) {
        for (const item of batch) {
            const key = prefix + targets.size;
            targets.set(key, item);
            keys.set(item.id, key);
        }
        return batch.map(item => record(keys.get(item.id), item));
    }
    function record(target, item) {
        if (!speakers.has(item.author)) speakers.set(item.author, 'u' + speakers.size);
        const text = clean(item.text);
        if (!item.self) for (const url of links(item.text)) {
            if (clean(url) === url && URL.canParse(url)) urls.add(url);
        }
        return { target, speaker: item.self ? 'MiYako' : speakers.get(item.author), nickname: clean(item.nickname),
            text, time: new Date(item.time).toISOString(), replyTo: keys.get(item.reply), trigger: fresh.has(item.id), direct: !!item.direct };
    }
    const records = append(items);
    const input = JSON.stringify({ timezone: 'Asia/Taipei', channel: clean(channel.name ?? ''),
        topic: clean(channel.topic ?? ''), messages: records.filter(r => r.trigger) });
    function canReact(item, emoji) {
        if (!item || item.self || item.reactions.size >= 2 || item.reactions.has(emoji)) return false;
        if (!channel.permissionsFor(channel.guild.members.me)?.has(P.AddReactions)) return false;
        return emojiPattern.test(emoji) || (/^[a-zA-Z0-9_]{2,32}$/.test(emoji)
            && channel.guild.emojis.cache.some(e => e.name === emoji && e.available));
    }
    async function allowed({ name, args }) {
        if (!await valid()) return false;
        if (name === 'readContext') return targets.has(args.target);
        if (name === 'setReaction') return !args.remove && canReact(targets.get(args.target), args.emoji);
        if (name === 'sendMessage') return (!args.replyTo || targets.has(args.replyTo))
            && args.segments.every(text => safeText(text, urls));
        return name === 'staySilent';
    }
    async function guard(signal) {
        if (!await valid()) throw new Error('denied');
        signal.throwIfAborted();
    }
    let prepared;
    async function prepare(args, signal) {
        await guard(signal);
        await channel.sendTyping();
        await sleep(Math.min(6500, 350 + [...args.segments[0]].length * 45), signal);
        prepared = args;
    }
    const handlers = {
        readContext: () => records,
        staySilent: () => true,
        async setReaction({ target, emoji }, signal) {
            const item = targets.get(target);
            await guard(signal);
            if (!canReact(item, emoji)) return false;
            const local = emojiPattern.test(emoji) ? emoji : channel.guild.emojis.cache.find(e => e.name === emoji && e.available);
            await channel.messages.react(item.id, local);
            item.reactions.add(emoji);
        },
        async sendMessage(args, signal, mark) {
            const { segments, replyTo } = args;
            for (const [index, content] of segments.entries()) {
                await guard(signal);
                if (index || prepared !== args) {
                    await channel.sendTyping();
                    await sleep(Math.min(6500, 350 + [...content].length * 45), signal);
                }
                await guard(signal);
                const sent = await channel.send({ content, allowedMentions: { parse: [], repliedUser: false },
                    ...(index === 0 && replyTo && { reply: { messageReference: targets.get(replyTo).id, failIfNotExists: true } }) });
                mark(sent);
            }
        }
    };
    return { input, handlers, allowed, prepare, append };
}

module.exports = { createLiveTools };
