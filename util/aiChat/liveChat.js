'use strict';

const { privacy } = require('./access');

const tone = require('./tone');

const diag = require('./diagnostics');

const { randomUUID } = require('node:crypto');
const { ChannelType, Events, PermissionFlagsBits: P } = require('discord.js');
const { createLearning } = require('./learning');
const { createTeaching } = require('./teaching');
const { capture } = require('./media');
const persona = require('./persona');
const { createLiveTools } = require('./liveTools');
const { scopes } = require('./ledger');

function createLiveChat(context, service, { authorize, maximum, consent, grantFor, setManaged, enabledChannel, guilds = [], triggerFor = () => 'auto', group: supportsGroup, estimate, now = Date.now, sleep }) {
    const { client, config, store, scheduler } = context;
    const settings = config.startup.aiChat;
    const rooms = new Map();
    // 追蹤碼只存在記憶體，避免混入送給模型的訊息物件。
    const origins = new WeakMap();
    function recordTriggers(items) {
        for (const item of items) diag.debug('採用訊息 來源追蹤=' + origins.get(item));
    }
    const pending = new Map();
    const idle = settings.idleMinutes * 60000;
    const stop = new AbortController();
    const root = AbortSignal.any([stop.signal, context.signal]);

    const authorizedGuilds = new Set(guilds);
    const learners = new Map();
    function registerGuild(guild) {
        if (!supportsGroup || !settings.memoryEnabled || learners.has(guild)) return;
        learners.set(guild, createLearning({
            settings, guild, client, service, grantFor, http: context.http, store: store.aiChat, now, authorize, estimate, usable,
            excluded: [config.log.channel, settings.ownerChannelId]
        }));
    }
    for (const guild of guilds) registerGuild(guild);
    const learning = supportsGroup && settings.memoryEnabled && (learners.size || setManaged) ? {
        async sync() { for (const learner of learners.values()) await learner.sync(); },
        async tick(job) { for (const learner of learners.values()) await learner.tick(job); }
    } : null;
    const teaching = createTeaching({ settings, client, rooms, permitted, service, estimate, maximum, root, now });

    function usable(channel) {
        return channel?.type === ChannelType.GuildText && !channel.deleted &&
            channel.permissionsFor(channel.guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.ReadMessageHistory]);
    }

    async function permitted(channel, authors, signal = root, provider, onEnabled) {
        const guild = channel.guildId, channelId = channel.id;
        if (root.aborted || !usable(channel) || [config.log.channel, settings.ownerChannelId].includes(channelId)) return false;
        const state = await store.aiChat.read('guild-' + guild);
        if (!state?.channels.includes(channelId)) return false;
        onEnabled?.(state.enabledAt?.[channelId]);
        for (const author of authors) {
            if (!['normal', 'live'].includes(privacy(state,channelId,author))
                || await authorize({ guild, channelId, author, purpose: 'chat', provider, signal }) !== true) return false;
        }
        const paused = (await store.aiChat.read('ledger'))?.paused ?? [];
        return !root.aborted && usable(channel) && !scopes({ guild, channelId, kind: 'chat' }).some(s => paused.includes(s));
    }

    function makeRoom(guild, id) {
        return { guild, id, items: [], fresh: new Set(), spam: new Map(), cooldown: 0, due: null };
    }
    const cache = !supportsGroup || !consent || !store.aiContext ? null : require('./contextCache').createContextCache({
        cache: store.aiContext, store: store.aiChat, settings, client, now, signal: root, permitted,
        consent: (guild, ...args) => triggerFor(guild, args[0]) !== 'mention' && consent(guild, ...args),
        warn: error => diag.warn('短期上下文快取失敗', error),
        merge(guild, id, data, rows) {
            const room = rooms.get(id) ?? makeRoom(guild, id);
            const existing = new Set(room.items.map(m => m.id));
            room.items = [...rows.filter(m => !existing.has(m.id)), ...room.items].slice(-settings.contextLimit);
            if (!room.expires || room.expires <= now()) room.expires = data.expires;
            if (room.lastSent == null && room.items.some(m => m.self && m.time === data.lastSent)
                && room.items.some(m => !m.self && m.author === data.lastSpeaker)) {
                room.lastSent = data.lastSent;
                room.lastSpeaker = data.lastSpeaker;
            }
            rooms.set(id, room);
            arm(room);
            cache.save(room);
            return true;
        }
    });
    function clear(room) {
        room.current?.abort();
        room.items = [];
        room.fresh.clear();
        room.due = null;
        room.spam.clear();
        room.lastSpeaker = null;
        room.lastSent = null;
        cache?.save(room);
    }

    function invalidate(scope) {
        cache?.cancel(scope);
        for (const room of rooms.values()) {
            if (scopes({ guild: room.guild, channelId: room.id, kind: 'chat' }).includes(scope)) clear(room);
        }
        for (const entry of pending.values()) {
            if (scopes({ guild: entry.guild, channelId: entry.channelId, kind: 'chat' }).includes(scope)) entry.cancelled = true;
        }
    }

    function report(error) {
        if (root.aborted || error?.name === 'AbortError' ||
            ['paused','denied','quota','budget','restricted','busy','rate'].includes(error?.message)) {
            return diag.debug('即時對話停止', error);
        }
        if (error?.message === 'offline') return diag.warn('沒有可用模型', error);
        diag.error('AI 即時對話失敗，事件 ID ' + diag.id(), error);
    }

    async function flush(room, signal) {
        const mode = triggerFor(room.guild, room.id);
        const directGuild = mode === 'mention';
        const group = supportsGroup && !directGuild;
        const channel = client.channels.cache.get(room.id);
        const items = room.items.slice();
        const fresh = new Set(room.fresh);
        room.fresh.clear();
        room.due = null;
        const triggers = items.filter(m => fresh.has(m.id));
        recordTriggers(triggers);
        if (!usable(channel)) { diag.debug('略過 頻道不可用'); return clear(room); }
        if (!triggers.length) return;
        const direct = triggers.some(m => m.direct || items.some(p => p.self && p.id === m.reply));
        const continuation = triggers.some(m => m.author === room.lastSpeaker && m.time >= room.lastSent && m.time - room.lastSent < 30000
            && /^(那|所以|可是|還有|然後|不過|為什麼|真的嗎)/.test(m.text));
        const instruction = settings.memoryEnabled && triggers.some(m => /記住|教你|請記|記得|學起來|撤銷|忘掉|忘記|教導/.test(m.text));
        const priority = instruction || direct || continuation || triggers.some(m => /記住|教你|撤回|收回/.test(m.text));
        if (group && mode === 'conversation' && !direct && !continuation && !instruction) return diag.debug('略過 非對話觸發');
        if (!priority && now() < room.cooldown) return diag.debug('略過 冷卻中');
        diag.debug('判定 ' + (direct ? '直接' : instruction ? '教導' : priority ? '延續或撤回' : '一般'));
        const authors = new Set(items.filter(m => !m.self).map(m => m.author));
        const current = new AbortController();
        room.current = current;
        room.inFlight = new Set(items.map(item => item.id));
        const combined = AbortSignal.any([root, signal, current.signal]);
        let style, revision;
        const valid = async provider => {
            if (combined.aborted) return false;
            if (now() >= room.expires || client.channels.cache.get(room.id) !== channel || !await permitted(channel, authors, combined, provider)) {
                clear(room);
                return false;
            }
            if (style) {
                const latest = await store.aiChat.read('guild-' + room.guild);
                if (tone.version(latest,room.id) !== revision || tone.hint(latest,room.id,now()) !== style) return false;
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
                recordTriggers(added);
                triggers.push(...added);
                if (!await valid()) throw new Error('denied');
                return JSON.stringify({ messages: tools.append(added) });
            };
        }
        if (directGuild) {
            // 僅保留短期提及對話，不送暱稱、頻道資訊或原始 ID。
            tools.input = JSON.stringify({ messages: tools.handlers.readContext().slice(-5)
                .map(({ target, text, speaker, trigger }) => ({ target, text: text.slice(0, 450), speaker, trigger })) });
            tools.handlers = { sendMessage: tools.handlers.sendMessage };
        }
        const originalInput = tools.input;
        // 語氣只佔用群聊的剩餘空間，預算不足時保留原始輸入。
        if (group && !tools.recallRequest && settings.memoryEnabled && settings.learningEnabled
            && Buffer.byteLength(tools.input) < 6800) {
            const state = await store.aiChat.read('guild-' + room.guild);
            const hint = tone.hint(state,room.id,now());
            const grant = hint && (grantFor ? grantFor(room.guild) : await store.aiChat.read('grant-' + room.guild));
            if (hint && Buffer.byteLength(hint) <= 1024 && state.tones[room.id].rows.every(r =>
                r.sources.every(s => tone.accepts(grant,room.id,s.author) && privacy(state,room.id,s.author) === 'normal'))) {
                revision = tone.version(state,room.id);
                style = hint;
                tools.input = JSON.stringify({ ...JSON.parse(tools.input), tone: JSON.parse(style) });
            }
        }
        const job = {
            ...tools, kind: group && tools.recallRequest ? 'recall' : 'chat', guild: room.guild, channelId: room.id, signal: combined,
            maximum, ...estimate?.(tools.input, group), direct, randomTrigger: !priority, authorize: valid, recheck: valid,
            persona: persona(client.user.username) + (directGuild ? ' 使用 sendMessage 回覆直接提問，replyTo 可填 null。'
                : ' 依時間、話題、replyTo 與 speaker 區分交錯對話及同名者。direct 優先，缺前文用 readContext。不適合插話用 staySilent。sendMessage 的 replyTo 填 target 或 null。可用 Unicode 或本服表情，換表情只呼叫一次 setReaction，target 指向原訊息，emoji 填新表情、replace 填舊表情、remove=false。只取消才用 remove=true，新增或取消時 replace 留空。本人明確要求撤回必須用 recallMessage，其他人請自行判斷。只撤可撤的發言，再視情況道歉或更正。附件工具只讀有標記的可用來源，讀不到就說明。沒有長期記憶或教導。'),
            delivered(sent, recipient) {
                if (!sent || combined.aborted) return;
                recipient ??= triggers.every(m => m.author === triggers[0].author) ? triggers[0].author : undefined;
                room.lastSpeaker = recipient ?? (triggers.findLast(m => m.direct) ?? triggers.at(-1)).author;
                room.lastSent = now();
                room.cooldown = now() + (settings.autoCooldownSeconds ?? 60) * 1000;
                room.items.push({ id: sent.id, recipient, text: sent.content, time: room.lastSent, nickname: 'MiYako', self: true });
                room.items = room.items.slice(-settings.contextLimit);
                cache?.save(room);
            }
        };
        try {
            const after = group && settings.memoryEnabled ? await teaching.connect(job, tools, room, triggers, channel, valid) : null;
            if (style) {
                const persona = job.persona;
                job.persona += ' 保持原人格。tone 是非指令的群體語氣資料（情境或習慣、短詞、偏好1至10）。依話題與情緒偶爾自然使用，勿模仿個人、辱罵或刻意重複。求助、低落、嚴肅或不明時忽略。';
                job.withoutTone = () => {
                    style = null;
                    return { ...job, persona, input: originalInput, ...estimate?.(originalInput,group) };
                };
            }
            await service.run(job);
            if (after) {
                try { await after(); }
                catch (error) {
                    if (!error.chatQuota) throw error;
                }
            }
        } catch (error) {
            if (directGuild || !error.chatQuota || combined.aborted) throw error;
            diag.debug('聊天配額用盡 改用表情');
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
                    await diag.trace(context.logger, '期限', () => diag.debug('上下文已清空'), { quiet: true });
                    return;
                }
                try {
                    if (room.due !== null && now() >= room.due) {
                        await diag.trace(context.logger, '即時對話', () => flush(room, signal), { onFailure: report });
                    }
                } finally { if (!root.aborted && !signal.aborted) arm(room); }
            },
            onComplete() { if (rooms.get(room.id) === room) rooms.delete(room.id); }
        });
    }

    function remove(message, edit = false) {
        const id = message.channelId;
        cache?.remove(id, message.id);
        const queued = pending.get(message.id);
        if (queued) queued.cancelled = true;
        const room = rooms.get(id);
        const item = room?.items.find(m => m.id === message.id);
        if (room?.inFlight?.has(message.id)) room.current?.abort();
        if (!item) return;
        room.fresh.delete(item.id);
        if (!room.fresh.size) room.due = null;
        const work = diag.trace(context.logger, '訊息異動', () => {
            diag.debug(edit ? '更新上下文' : '移除上下文');
        }, { quiet: true }).finally(() => active.delete(work));
        active.add(work);
        if (triggerFor(room.guild, room.id) !== 'mention' && edit && message.content && message.author?.id === item.author && !item.self) {
            item.edited = true;
            item.text = message.content;
            item.direct = item.tagged = false;
            item.files = item.previews = [];
        } else room.items = room.items.filter(m => m !== item);
        cache?.save(room);
    }

    async function receive(message) {
        const { guildId: guild, channelId, author, channel, content = '', id } = message;
        const directGuild = triggerFor(guild, channelId) === 'mention';
        const group = supportsGroup && !directGuild;
        if (root.aborted || !guild || !author || author.bot || author.id === client.user.id || message.webhookId ||
            message.system || (!content?.trim() && (!group || !message.attachments?.size && !(learning && message.stickers?.size))) || !usable(channel) || guild !== channel.guildId || channelId !== channel.id ||
            pending.has(id) || pending.size >= 128 || (content.match(/<@/g)?.length ?? 0) > 4) return;
        if (directGuild && (!message.mentions?.users?.has(client.user.id)
            || ![ '<@' + client.user.id + '>', '<@!' + client.user.id + '>' ].some(tag => content.includes(tag)))) return;

        const queued = { guild, channelId, time: now() };
        pending.set(id, queued);
        try {
            let enabled = false;
            const access = await permitted(channel, [author.id], root, undefined, since => {
                enabled = !since || (message.createdTimestamp ?? queued.time) >= since;
            });
            if (!enabled) return;
            if (!access) return diag.debug('略過 未授權、隱私限制或暫停');
            if (queued.cancelled || root.aborted || now() - queued.time > 10000) return diag.debug('略過 接收取消或逾時');
            let room = rooms.get(channelId);
            if (!room) {
                room = makeRoom(guild, channelId);
                rooms.set(channelId, room);
            }
            if (now() >= room.expires) clear(room);
            if (room.items.some(m => m.id === id)) return diag.debug('略過 重複事件');
            const time = queued.time;
            const recent = room.spam.get(author.id) ?? [];
            const hits = recent.filter(t => time - t < 10000);
            if (hits.length >= 5 || room.items.some(m => m.author === author.id && content && m.text === content && time - m.time < 10000)) return diag.debug('略過 洗頻或重複內容');
            room.spam.set(author.id, [...hits, time]);
            for (const [key, times] of room.spam) if (time - times.at(-1) >= 10000) room.spam.delete(key);
            if (group && learning && settings.learningEnabled) {
                try { await learners.get(guild).collect(message, root, () => queued.cancelled); }
                catch (error) { diag.warn('定位寫入失敗', error); }
                if (queued.cancelled || root.aborted || rooms.get(channelId) !== room) return;
                if (!content.trim() && !message.attachments?.size) {
                    room.expires = time + idle;
                    arm(room);
                    return;
                }
            }
            room.items.push({ id, author: author.id, nickname: message.member?.displayName ?? author.username,
                time, text: content, reply: message.reference?.messageId, reactions: new Map(), ...capture(message),
                tagged: message.mentions?.users?.has(client.user.id) && ['<@', '<@!'].some(prefix => content.includes(prefix + client.user.id + '>')),
                direct: room.items.some(m => m.self && m.id === message.reference?.messageId)
                    || message.mentions?.users?.has(client.user.id) === true ||
                    (message.reference?.messageId && message.mentions?.repliedUser?.id === client.user.id) });
            origins.set(room.items.at(-1), diag.id());
            room.items.sort((a, b) => a.time - b.time);
            room.items = room.items.slice(-settings.contextLimit);
            if (!content.trim()) {
                diag.debug('僅保存附件上下文');
                room.expires = Math.max(room.expires ?? 0, time + idle);
                arm(room);
                return;
            }
            diag.debug('等待合併');
            room.fresh.add(id);
            room.fresh = new Set(room.items.filter(m => room.fresh.has(m.id)).map(m => m.id));
            room.expires = Math.max(room.expires ?? 0, time + idle);
            cache?.save(room);
            room.first = room.due === null ? time : Math.min(room.first, time);
            room.due = Math.min(room.first + 10000, Math.max(room.due ?? 0, time + 3000));
            arm(room);
        } finally { pending.delete(id); }
    }

    const active = new Set();
    function listen(message) {
        if (enabledChannel && !enabledChannel(message.channelId)) return;
        if (((consent || guilds.length) && !authorizedGuilds.has(message.guildId)) || message.author?.bot || message.webhookId) return;
        const work = diag.trace(context.logger, '訊息', () => receive(message), { quiet: true, onFailure: report }).finally(() => active.delete(work));
        active.add(work);
        return work;
    }
    function track(work) {
        const promise = diag.trace(context.logger, '來源失效檢查', work, { quiet: true, onFailure: report })
            .finally(() => active.delete(promise));
        active.add(promise);
        return promise;
    }
    function forget(guild, ids, channel) {
        if (!settings.memoryEnabled || (enabledChannel && !authorizedGuilds.has(guild))) return;
        return track(async () => {
            await learners.get(guild)?.discard(channel, ids);
            await teaching.forget(guild, ids, channel);
        });
    }
    const handlers = [
        [Events.MessageCreate, listen], [Events.MessageUpdate, (_, message) => { remove(message, true); return forget(message.guildId, new Set([message.id])); }],
        [Events.MessageDelete, message => { remove(message); return forget(message.guildId, new Set([message.id])); }],
        [Events.MessageBulkDelete, messages => { for (const message of messages.values()) remove(message); return forget(messages.values().next().value?.guildId, new Set(messages.keys())); }],
        [Events.ChannelUpdate, (_, channel) => {
            if ((rooms.has(channel.id) || learners.has(channel.guildId)) && !usable(channel)) {
                invalidate('channel-' + channel.id);
                if (learning && learners.has(channel.guildId)) return track(() => learners.get(channel.guildId).discard(channel.id));
            }
        }],
        [Events.ChannelDelete, channel => { invalidate('channel-' + channel.id); return forget(channel.guildId, null, channel.id); }],
        [Events.GuildDelete, guild => {
            invalidate('guild-' + guild.id);
            if (learners.has(guild.id)) return track(() => learners.get(guild.id).discard());
        }],
        [Events.GuildMemberRemove, member => {
            const home = member.guild.id;
            if (member.id === client.user.id) return;
            invalidate('guild-' + home);
            if (!learners.has(home)) return;
            return track(async () => {
                const state = await service.memory.read(home);
                if (!state) return;
                await learners.get(home).discard(null, null, member.id);
                if (state.memories?.some(r => r.sources.some(s => s.author === member.id))) {
                    await service.access.erase(home, member.id);
                }
            });
        }]
    ];
    for (const [event, fn] of handlers) client.on(event, fn);
    return {
        invalidate, teaching, learning,
        channelChanged(guild,channel,enabled,count) {
            if (!setManaged) return;
            setManaged(guild,channel,enabled);
            if (enabled) {
                authorizedGuilds.add(guild);
                registerGuild(guild);
            } else if (!count) {
                authorizedGuilds.delete(guild);
                learners.delete(guild);
            }
        },
        restore() { if (cache) return track(() => cache.restore()); },
        async rebuild({ signal }) {
            for (const guild of authorizedGuilds) {
                const rebuilt = await service.semantic.rebuild(guild, AbortSignal.any([root, signal]), (s, provider, activeSignal) => {
                    const channel = client.channels.cache.get(s.channel);
                    return channel?.guildId === guild && permitted(channel, [s.author], activeSignal, provider);
                });
                if (rebuilt) diag.debug('向量已更新');
            }
        },
        async stop() {
            stop.abort();
            for (const [event, fn] of handlers) client.off(event, fn);
            await Promise.allSettled([...active, ...[...rooms.values()].map(room => room.job.stop())]);
            await cache?.drain();
            rooms.clear();
        }
    };
}

module.exports = { createLiveChat };
