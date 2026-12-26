'use strict';

const { randomBytes } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { createReader } = require('./media');
const { Routes, PermissionFlagsBits: P } = require('discord.js');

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

function createLiveTools({ channel, items, fresh, valid, settings, now, room, http, sleep = (ms, signal) => wait(ms, undefined, { signal }) }) {
    const recent = time => now() >= time && now() - time < 300000;
    const triggers = items.filter(m => fresh.has(m.id));
    const media = new Set(triggers.filter(m => m.tagged).flatMap(m => [m.id, m.reply]));
    media.delete(undefined);
    const reader = createReader({ http, settings, clean, guard });
    const eligible = item => item?.self && recent(item.time) && room.items.includes(item);
    const requests = triggers.filter(m => /撤回|收回|刪掉/.test(m.text) && !/表情|反應/.test(m.text));
    const mandatory = new Set();
    for (const m of requests) {
        const target = m.reply ? items.find(i => i.id === m.reply) : items.findLast(i => i.self && i.time <= m.time);
        if (eligible(target) && target.recipient === m.author && (m.reply || m.tagged)
            && /^(?:<@!?\d+>\s*)?(?:請|麻煩)?(?:你)?(?:把)?(?:剛剛|上一則|這則|那句)?(?:撤回|收回|刪掉)(?:這則|上一則|那句|剛剛那句)?[吧啦。！!\s]*$/.test(m.text.trim())) mandatory.add(target);
    }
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
        if (!item.self && !speakers.has(item.author)) speakers.set(item.author, 'u' + speakers.size);
        const text = clean(item.text);
        const available = media.has(item.id) && item.files.length > 0;
        if (!item.self) for (const url of links(item.text)) {
            if (clean(url) === url && URL.canParse(url)) urls.add(url);
        }
        return { target, speaker: item.self ? 'MiYako' : speakers.get(item.author), nickname: clean(item.nickname),
            previews: item.previews?.length ? item.previews.map(clean) : undefined,
            attachments: available ? item.files.map(f => f.image ? 'analyzeImage' : 'readAttachment') : undefined,
            reactions: item.reactions?.size ? [...item.reactions.keys()] : undefined,
            recallable: item.self ? eligible(item) : undefined,
            recipient: item.recipient ? speakers.get(item.recipient) : undefined,
            text, time: new Date(item.time).toISOString(), replyTo: keys.get(item.reply), trigger: fresh.has(item.id), direct: !!item.direct };
    }
    const records = append(items);
    const input = JSON.stringify({ timezone: 'Asia/Taipei', channel: clean(channel.name ?? ''),
        topic: clean(channel.topic ?? ''), messages: records.filter(r => r.trigger) });
    function canReact(item, emoji, count = item?.reactions?.size) {
        if (!item || item.self || count >= 2 || item.reactions.has(emoji)) return false;
        if (!channel.permissionsFor(channel.guild.members.me)?.has(P.AddReactions)) return false;
        return emojiPattern.test(emoji) || (/^[a-zA-Z0-9_]{2,32}$/.test(emoji)
            && channel.guild.emojis.cache.some(e => e.name === emoji && e.available));
    }
    async function allowed({ name, args }, prior = []) {
        if (!await valid()) return false;
        if (name === 'readContext') return targets.has(args.target);
        const item = targets.get(args.target);
        if (name === 'recallMessage') return eligible(item);
        if (name === 'readAttachment' || name === 'analyzeImage') return media.has(item?.id) && room.items.includes(item)
            && item.files.some(f => f.image === (name === 'analyzeImage'));
        if (name === 'setReaction') {
            if (args.remove) return !args.replace && recent(item?.reactions?.get(args.emoji)?.time)
                && ![...targets.values()].some(m => fresh.has(m.id) && /換一個|換個|換成|換掉|更換|改成|換表情/.test(m.text));
            if (args.replace) return recent(item?.reactions?.get(args.replace)?.time)
                && canReact(item, args.emoji, item.reactions.size - 1);
            const count = prior.filter(c => c.name === name && c.args.target === args.target)
                .reduce((n, c) => n + (c.args.remove ? -1 : 1), item?.reactions?.size);
            return canReact(item, args.emoji, count);
        }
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
        async recallMessage({ target }, signal) {
            const item = targets.get(target);
            await guard(signal);
            if (!eligible(item)) return false;
            // 自己的刪除事件不應取消同批剩餘的更正。
            room.inFlight.delete(item.id);
            try { await channel.messages.delete(item.id); }
            catch (error) { if (error.code !== 10008) throw error; }
            room.items = room.items.filter(m => m !== item);
            targets.delete(target);
        },
        async setReaction({ target, emoji, remove, replace }, signal) {
            const item = targets.get(target);
            await guard(signal);
            const old = remove ? emoji : replace;
            const entry = item.reactions.get(old);
            if (old && !recent(entry?.time)) return false;
            async function drop() {
                await channel.client.rest.delete(Routes.channelMessageOwnReaction(channel.id, item.id, entry.code));
                item.reactions.delete(old);
            }
            if (remove) return drop();
            if (!canReact(item, emoji, item.reactions.size - (replace ? 1 : 0))) return false;
            const local = emojiPattern.test(emoji) ? emoji : channel.guild.emojis.cache.find(e => e.name === emoji && e.available);
            // 尚有空位先加再移。已滿兩個時，新增失敗須盡力補回，保留原期限。
            const full = item.reactions.size === 2;
            if (full) await drop();
            try {
                if (full) await guard(signal);
                await channel.messages.react(item.id, local);
            } catch (error) {
                if (full) {
                    await guard(signal);
                    await channel.messages.react(item.id, entry.local);
                    item.reactions.set(old, entry);
                }
                throw error;
            }
            item.reactions.set(emoji, { time: now(), local, code: typeof local === 'string' ? encodeURIComponent(local) : local.identifier });
            if (replace && !full) {
                await guard(signal);
                if (!recent(entry.time)) return false;
                await drop();
            }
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
                const notice = reader.truncated() && index === 0 && !content.includes('只看了前面') ? '我只看了前面一段。' : '';
                const sent = await channel.send({ content: notice + content.slice(0, 2000 - notice.length), allowedMentions: { parse: [], repliedUser: false },
                    ...(index === 0 && replyTo && { reply: { messageReference: targets.get(replyTo).id, failIfNotExists: true } }) });
                mark(sent, targets.get(replyTo)?.author);
            }
        }
    };
    for (const [name, image] of [['readAttachment', false], ['analyzeImage', true]]) {
        if (items.some(m => media.has(m.id) && m.files.some(f => f.image === image))) {
            handlers[name] = ({ target }, signal) => reader.readFiles(targets.get(target), image, signal);
        }
    }
    return { resolve: target => targets.get(target), input, handlers, allowed, prepare, append, recallRequest: requests.some(m => m.reply ? eligible(items.find(i => i.id === m.reply)) : m.direct && items.some(eligible)),
        mandatory: [...mandatory].map(m => keys.get(m.id)) };
}

module.exports = { createLiveTools };
