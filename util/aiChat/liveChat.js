'use strict';

const { randomUUID } = require('node:crypto');
const { ChannelType, Events, PermissionFlagsBits: P } = require('discord.js');
const { createTeaching } = require('./teaching');
const { capture } = require('./media');
const persona = require('./persona');
const { createLiveTools } = require('./liveTools');
const { scopes } = require('./ledger');

function createLiveChat(context, service, { authorize, maximum, trial, directGuild, group, estimate, now = Date.now, sleep }) {
    const { client, config, store, scheduler } = context;
    const settings = config.startup.aiChat;
    const rooms = new Map();
    const pending = new Map();
    const idle = settings.idleMinutes * 60000;
    const stop = new AbortController();
    const root = AbortSignal.any([stop.signal, context.signal]);

    const teaching = createTeaching({ settings, client, rooms, permitted, service, trial, estimate, maximum, root, now });

    function usable(channel) {
        return channel?.type === ChannelType.GuildText && !channel.deleted &&
            channel.permissionsFor(channel.guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.ReadMessageHistory]);
    }

    async function permitted(channel, authors, signal = root, provider) {
        const guild = channel.guildId, channelId = channel.id;
        if (root.aborted || !usable(channel) || [config.log.channel, settings.ownerChannelId].includes(channelId)) return false;
        const state = await store.aiChat.read('guild-' + guild);
        if (!state?.channels.includes(channelId)) return false;
        for (const author of authors) {
            if (!['normal', 'live'].includes(state.modes[author] ?? 'normal')
                || await authorize({ guild, channelId, author, purpose: 'chat', provider, signal }) !== true) return false;
        }
        const paused = (await store.aiChat.read('ledger'))?.paused ?? [];
        return !root.aborted && usable(channel) && !scopes({ guild, channelId, kind: 'chat' }).some(s => paused.includes(s));
    }

    function clear(room) {
        room.current?.abort();
        room.items = [];
        room.fresh.clear();
        room.due = null;
        room.spam.clear();
        room.lastSpeaker = null;
        room.lastSent = null;
    }

    function invalidate(scope) {
        for (const room of rooms.values()) {
            if (scopes({ guild: room.guild, channelId: room.id, kind: 'chat' }).includes(scope)) clear(room);
        }
        for (const entry of pending.values()) {
            if (scopes({ guild: entry.guild, channelId: entry.channelId, kind: 'chat' }).includes(scope)) entry.cancelled = true;
        }
    }

    async function report(error) {
        if (root.aborted || error.name === 'AbortError' ||
            ['paused','denied','quota','budget','restricted','busy','rate','offline'].includes(error.message)) return;
        try { await context.logger.error('AI 即時對話失敗，事件 ID ' + randomUUID()); }
        catch { /* 日誌失敗不可令 deadline 重播已完成的行動。 */ }
    }

    async function flush(room, signal) {
        const channel = client.channels.cache.get(room.id);
        const items = room.items.slice();
        const fresh = new Set(room.fresh);
        room.fresh.clear();
        room.due = null;
        const triggers = items.filter(m => fresh.has(m.id));
        if (!usable(channel)) return clear(room);
        if (!triggers.length) return;
        const direct = triggers.some(m => m.direct || items.some(p => p.self && p.id === m.reply));
        const continuation = triggers.some(m => m.author === room.lastSpeaker && m.time >= room.lastSent && m.time - room.lastSent < 30000
            && /^(那|所以|可是|還有|然後|不過|為什麼|真的嗎)/.test(m.text));
        const instruction = settings.memoryEnabled && triggers.some(m => /記住|教你|請記|記得|學起來|撤銷|忘掉|忘記|教導/.test(m.text));
        const priority = instruction || direct || continuation || triggers.some(m => /記住|教你|撤回|收回/.test(m.text));
        if (group && settings.chatTrigger === 'conversation' && !direct && !continuation && !instruction) return;
        if (!priority && now() < room.cooldown) return;
        const authors = new Set(items.filter(m => !m.self).map(m => m.author));
        const current = new AbortController();
        room.current = current;
        room.inFlight = new Set(items.map(item => item.id));
        const combined = AbortSignal.any([root, signal, current.signal]);
        const valid = async provider => {
            if (combined.aborted) return false;
            if (now() >= room.expires || client.channels.cache.get(room.id) !== channel || !await permitted(channel, authors, combined, provider)) {
                clear(room);
                return false;
            }
            return !combined.aborted;
        };
        const tools = createLiveTools({ channel, items, fresh, valid, sleep, settings, now, room, http: context.http });
        if (group) {
            // 群聊初始輸入包含直接引用的有效來源，不另抓歷史或退出者的訊息。
            const initial = JSON.parse(tools.input);
            const references = new Set(initial.messages.map(m => m.replyTo).filter(Boolean));
            const context = tools.handlers.readContext();
            initial.references = context.filter(m => !m.trigger && references.has(m.target));
            tools.input = JSON.stringify(initial);
            // 觀察只回送一次近期上下文，避免多個目標重複放大同一份資料。
            let observed = false;
            tools.handlers.readContext = () => {
                if (observed) return { alreadyRead: true };
                observed = true;
                const recent = [];
                let bytes = 0;
                for (const record of context.slice().reverse()) {
                    bytes += Buffer.byteLength(JSON.stringify(record));
                    if (bytes > 9500) break;
                    recent.unshift(record);
                }
                return recent;
            };
            tools.refresh = async () => {
                const added = room.items.filter(item => room.fresh.has(item.id));
                if (!added.length) return;
                for (const item of added) {
                    authors.add(item.author);
                    room.inFlight.add(item.id);
                    fresh.add(item.id);
                    room.fresh.delete(item.id);
                }
                if (!room.fresh.size) room.due = null;
                triggers.push(...added);
                if (!await valid()) throw new Error('denied');
                return JSON.stringify({ messages: tools.append(added) });
            };
        }
        if (directGuild) {
            // 僅保留短期驗收對話，不送暱稱、頻道資訊或原始 ID。
            tools.input = JSON.stringify({ messages: tools.handlers.readContext().slice(-5)
                .map(({ target, text, speaker, trigger }) => ({ target, text: text.slice(0, 450), speaker, trigger })) });
            tools.handlers = { sendMessage: tools.handlers.sendMessage };
        }
        const job = {
            ...tools, kind: group && tools.recallRequest ? 'recall' : 'chat', guild: room.guild, channelId: room.id, signal: combined,
            trial, maximum, ...estimate?.(tools.input), direct, randomTrigger: !priority, authorize: valid, recheck: valid,
            persona: persona(client.user.username) + (directGuild ? ' 使用 sendMessage 回覆直接提問，replyTo 可填 null。'
                : ' 依時間、話題、replyTo 與 speaker 區分交錯對話及同名者。direct 優先，缺前文用 readContext。不適合插話用 staySilent。sendMessage 的 replyTo 填 target 或 null。可用 Unicode 或本服表情，換表情只呼叫一次 setReaction，target 指向原訊息，emoji 填新表情、replace 填舊表情、remove=false。只取消才用 remove=true，新增或取消時 replace 留空。本人明確要求撤回必須用 recallMessage，其他人請自行判斷。只撤可撤的發言，再視情況道歉或更正。附件工具只讀有標記的可用來源，讀不到就說明。沒有長期記憶或教導。'),
            delivered(sent, recipient) {
                if (!sent || combined.aborted) return;
                recipient ??= triggers.every(m => m.author === triggers[0].author) ? triggers[0].author : undefined;
                room.lastSpeaker = recipient ?? (triggers.findLast(m => m.direct) ?? triggers.at(-1)).author;
                room.lastSent = now();
                room.cooldown = now() + (settings.autoCooldownSeconds ?? 60) * 1000;
                room.items.push({ id: sent.id, recipient, text: sent.content, time: now(), nickname: 'MiYako', self: true });
                room.items = room.items.slice(-settings.contextLimit);
            }
        };
        try {
            const after = group && settings.memoryEnabled ? await teaching.connect(job, tools, room, triggers, channel, valid) : null;
            await service.run(job);
            if (after) {
                try { await after(); }
                catch (error) {
                    if (!error.chatQuota) throw error;
                }
            }
        } catch (error) {
            if (directGuild || !error.chatQuota || combined.aborted) throw error;
            await service.run({ ...job, kind: 'reaction' });
        } finally {
            room.current = null;
            room.inFlight = null;
        }
    }

    function arm(room) {
        const deadlineAt = room.due ?? room.expires;
        if (room.job) return room.job.reschedule(deadlineAt);
        room.job = scheduler.scheduleDeadline({
            name: 'aiChat.live.' + randomUUID(), deadlineAt, timeoutMs: 65000,
            async run({ signal }) {
                if (root.aborted || signal.aborted) return;
                if (now() >= room.expires) {
                    clear(room);
                    // 即時上下文仍按原期限清空，較長的冷卻只保留截止時間。
                    if (room.cooldown > now()) room.job.reschedule(room.cooldown);
                    return;
                }
                try {
                    if (room.due !== null && now() >= room.due) await flush(room, signal);
                } catch (error) { await report(error); }
                finally { if (!root.aborted && !signal.aborted) arm(room); }
            },
            onComplete() { if (rooms.get(room.id) === room) rooms.delete(room.id); }
        });
    }

    function remove(message, edit = false) {
        const id = message.channelId;
        const queued = pending.get(message.id);
        if (queued) queued.cancelled = true;
        const room = rooms.get(id);
        const item = room?.items.find(m => m.id === message.id);
        if (room?.inFlight?.has(message.id)) room.current?.abort();
        if (!item) return;
        room.fresh.delete(item.id);
        if (!room.fresh.size) room.due = null;
        if (!directGuild && edit && message.content && message.author?.id === item.author && !item.self) {
            item.edited = true;
            item.text = message.content;
            item.direct = item.tagged = false;
            item.files = item.previews = [];
        } else room.items = room.items.filter(m => m !== item);
    }

    async function receive(message) {
        const { guildId: guild, channelId, author, channel, content = '', id } = message;
        if (root.aborted || !guild || !author || author.bot || author.id === client.user.id || message.webhookId ||
            message.system || (!content?.trim() && (!group || !message.attachments?.size)) || !usable(channel) || guild !== channel.guildId || channelId !== channel.id ||
            pending.has(id) || pending.size >= 128 || (content.match(/<@/g)?.length ?? 0) > 4) return;
        if (directGuild && (guild !== directGuild || !message.mentions?.users?.has(client.user.id)
            || ![ '<@' + client.user.id + '>', '<@!' + client.user.id + '>' ].some(tag => content.includes(tag)))) return;
        if (group && guild !== (trial || settings.liveGuildId)) return;
        const queued = { guild, channelId, time: now() };
        pending.set(id, queued);
        try {
            if (!await permitted(channel, [author.id]) || queued.cancelled || root.aborted || now() - queued.time > 10000) return;
            let room = rooms.get(channelId);
            if (!room) {
                room = { guild, id: channelId, items: [], fresh: new Set(), spam: new Map(), cooldown: 0, due: null };
                rooms.set(channelId, room);
            }
            if (now() >= room.expires) clear(room);
            if (room.items.some(m => m.id === id)) return;
            const time = queued.time;
            const recent = room.spam.get(author.id) ?? [];
            const hits = recent.filter(t => time - t < 10000);
            if (hits.length >= 5 || room.items.some(m => m.author === author.id && content && m.text === content && time - m.time < 10000)) return;
            room.spam.set(author.id, [...hits, time]);
            for (const [key, times] of room.spam) if (time - times.at(-1) >= 10000) room.spam.delete(key);
            room.items.push({ id, author: author.id, nickname: message.member?.displayName ?? author.username,
                time, text: content, reply: message.reference?.messageId, reactions: new Map(), ...capture(message),
                tagged: message.mentions?.users?.has(client.user.id) && ['<@', '<@!'].some(prefix => content.includes(prefix + client.user.id + '>')),
                direct: room.items.some(m => m.self && m.id === message.reference?.messageId)
                    || message.mentions?.users?.has(client.user.id) === true ||
                    (message.reference?.messageId && message.mentions?.repliedUser?.id === client.user.id) });
            room.items.sort((a, b) => a.time - b.time);
            room.items = room.items.slice(-settings.contextLimit);
            if (!content.trim()) {
                room.expires = Math.max(room.expires ?? 0, time + idle);
                arm(room);
                return;
            }
            room.fresh.add(id);
            room.fresh = new Set(room.items.filter(m => room.fresh.has(m.id)).map(m => m.id));
            room.expires = Math.max(room.expires ?? 0, time + idle);
            room.first = room.due === null ? time : Math.min(room.first, time);
            room.due = Math.min(room.first + 10000, Math.max(room.due ?? 0, time + 3000));
            arm(room);
        } finally { pending.delete(id); }
    }

    const active = new Set();
    function listen(message) {
        const work = receive(message).catch(report).finally(() => active.delete(work));
        active.add(work);
        return work;
    }
    function forget(guild, ids, channel) {
        if (!settings.memoryEnabled) return;
        const work = teaching.forget(guild, ids, channel).catch(report).finally(() => active.delete(work));
        active.add(work);
        return work;
    }
    const handlers = [
        [Events.MessageCreate, listen], [Events.MessageUpdate, (_, message) => { remove(message, true); return forget(message.guildId, new Set([message.id])); }],
        [Events.MessageDelete, message => { remove(message); return forget(message.guildId, new Set([message.id])); }],
        [Events.MessageBulkDelete, messages => { for (const message of messages.values()) remove(message); return forget(messages.values().next().value?.guildId, new Set(messages.keys())); }],
        [Events.ChannelUpdate, (_, channel) => {
            if (rooms.has(channel.id) && !usable(channel)) invalidate('channel-' + channel.id);
        }],
        [Events.ChannelDelete, channel => { invalidate('channel-' + channel.id); return forget(channel.guildId, null, channel.id); }],
        [Events.GuildDelete, guild => invalidate('guild-' + guild.id)]
    ];
    for (const [event, fn] of handlers) client.on(event, fn);
    return {
        invalidate, teaching,
        async stop() {
            stop.abort();
            for (const [event, fn] of handlers) client.off(event, fn);
            await Promise.allSettled([...active, ...[...rooms.values()].map(room => room.job.stop())]);
            rooms.clear();
        }
    };
}

module.exports = { createLiveChat };
