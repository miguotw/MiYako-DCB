'use strict';

const { privacy } = require('./access');

const tone = require('./tone');

const diag = require('./diagnostics');

const { belongs, snapshot } = require('./memory');
const { optionsFor, defaults, triggerFor, active } = require('./learningOptions');

const { randomBytes } = require('node:crypto');
const { ComponentType, ChannelType, PermissionFlagsBits: P, MessageFlags, ButtonStyle, ModalBuilder,
    ActionRowBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { createReplyTools } = require('../../core/Reply');
const { toneView, triggerView, learningView, memoryView, triggers, contributionsView, eraseView, consentView, resultView, summarize, guildView, ownerView, serverView, workView, costView, entryGuild, personalView, details, modes, kinds, panel, removeView, memoryConfirmView, button, row } = require('./panelViews');

const nonce = () => randomBytes(9).toString('hex');
const stale = '操作已過期或資料已變更，請重新開啟面板。';
function check(ok, message = stale) {
    if (!ok) throw Object.assign(new Error(message), { isValidationError: true });
}

function usable(channel, guild) {
    return channel?.type === ChannelType.GuildText && channel.guildId === guild &&
        channel.permissionsFor(channel.guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.ReadMessageHistory]);
}

function privateRoom(channel, owner, bot) {
    const overwrites = channel.permissionOverwrites.cache;
    return overwrites.get(channel.guildId)?.deny.has(P.ViewChannel)
        && [...overwrites.values()].every(o => !o.allow.has(P.ViewChannel) || [owner, bot].includes(o.id));
}

function createPanels(context, service, now = Date.now) {
    const { config, client, store: { aiChat: store } } = context;
    const color = config.embed.color.default;
    const settings = config.startup.aiChat;
    const owner = config.commands.about.provider;
    const { infoReply, validationReply } = createReplyTools(config);
    const sessions = new Map();
    const locks = new Map();
    const pages = new Map();
    const rendered = new Map();
    function invalidatePersonal(i) {
        for (const [key, s] of sessions) {
            if (['self','teach','direct'].includes(s.type) && s.user === i.user.id && s.guild === i.guildId) sessions.delete(key);
        }
    }
    const excluded = [settings.ownerChannelId, config.log.channel];
    const readStats = async () => summarize(await store.read('ledger'), settings, service.health, now(), service.verified);
    const fetchChannel = id => client.channels.fetch(id, { force: true });
    const guildKeys = async () => (await store.listKeys()).filter(k => /^guild-\d+$/.test(k));
    const locator = key => store.read('panel-' + key);
    let revision = 0;

    // 只序列化同一面板操作，Discord I/O 始終在 repository updater 外。
    async function serial(key, work) {
        const previous = locks.get(key) ?? Promise.resolve();
        const pending = previous.catch(() => {}).then(() => {
            context.signal.throwIfAborted();
            return work();
        });
        locks.set(key, pending);
        try { return await pending; }
        finally { if (locks.get(key) === pending) locks.delete(key); }
    }

    function session(i, data) {
        for (const [key, value] of sessions) if (value.until <= now()) sessions.delete(key);
        if (sessions.size >= 2000) sessions.delete(sessions.keys().next().value);
        const token = nonce();
        sessions.set(token, { ...data, user: i.user.id, guild: i.guildId, until: now() + 300000 });
        return token;
    }

    function consume(i, token, type) {
        const s = sessions.get(token);
        check(s && s.user === i.user.id && s.guild === i.guildId && s.type === type && s.until > now());
        sessions.delete(token);
        return s;
    }

    async function messageAt(loc) {
        const channel = await fetchChannel(loc.channel);
        check(usable(channel, loc.guild), '無法讀寫面板頻道，請檢查權限。');
        const msg = await channel.messages.fetch({ message: loc.message, force: true });
        check(msg.author.id === client.user.id);
        return msg;
    }

    async function replace(key, channel, payload, token, old) {
        const msg = await channel.send(payload);
        const loc = { guild: channel.guildId, channel: channel.id, message: msg.id, token };
        try { await store.write('panel-' + key, loc); }
        catch (error) {
            await msg.delete().catch(cause => diag.warn('AI 新面板清理失敗。', cause));
            throw error;
        }
        if (old?.message) {
            try { await (await messageAt(old)).delete(); }
            catch (error) { diag.warn('AI 舊面板已失效，無法移除原訊息。', error); }
        }
        rendered.delete(key);
        return loc;
    }

    async function guildPayload(guild, token, stats, panelId) {
        const state = await store.read('guild-' + guild) ?? { channels: [] };
        const unavailable = [];
        const names = new Map();
        for (const id of state.channels) {
            const metadata = await service.access.background(guild, id, async target => {
                const channel = await client.channels.fetch(target).catch(() => null);
                if (!usable(channel, guild)) return null;
                return { id: channel.id, guildId: channel.guildId, readable: true, name: channel.name, topic: channel.topic };
            }, true);
            if (!metadata) unavailable.push(id);
            else names.set(id, metadata.name);
        }
        const candidates = [...client.channels.cache.values()]
            .filter(c => c.id !== panelId && !excluded.includes(c.id) && !state.channels.includes(c.id) && usable(c, guild))
            .map(c => ({ label: ('#' + (c.name || c.id)).slice(0,100), value: c.id }));
        const page = Math.min(pages.get(guild) ?? 0, Math.max(0, Math.ceil(candidates.length / 25) - 1));
        pages.set(guild, page);
        return guildView(color, guild, state, stats, token, unavailable, settings.memoryEnabled, settings, names, candidates, page, client.user);
    }

    async function setup(i) {
        const guild = i.guildId;
        const channel = await fetchChannel(i.options.getChannel('頻道', true).id).catch(() => null);
        check(usable(channel, guild) && !excluded.includes(channel.id), '請選擇本服可讀寫的一般文字頻道，避開日誌與擁有者頻道。');
        const state = await store.read('guild-' + guild);
        check(!state?.channels.includes(channel.id), '請先移除此頻道的 AI 聊天設定。');
        const old = await locator(guild);
        const token = nonce();
        await replace(guild, channel, await guildPayload(guild, token, await readStats(), channel.id), token, old);
        return infoReply(i, '已建立管理面板。舊面板已失效。');
    }

    async function refresh(guild, loc, stats, force, signal = context.signal) {
        const payload = await guildPayload(guild, loc.token, stats, loc.channel);
        const signature = JSON.stringify(payload).replace(/更新於 <t:\d+:R>/g, '');
        if (!force && rendered.get(guild)?.signature === signature && now() - rendered.get(guild).at < 900000) return;
        const current = await messageAt(loc);
        signal.throwIfAborted();
        await current.edit(payload);
        rendered.set(guild, { signature, at: now() });
    }

    function available(i, state) {
        return (state?.channels ?? []).filter(id => {
            const c = client.channels.cache.get(id);
            return c?.guildId === i.guildId && c.permissionsFor(i.member)?.has([P.ViewChannel, P.ReadMessageHistory]);
        });
    }

    function picker(i, state, channel, customId) {
        const options = available(i,state).map(value => ({
            label: ('#' + (client.channels.cache.get(value)?.name || value)).slice(0,100), value, default: channel === value
        }));
        check(options.some(o => o.default), '目前沒有可管理的 AI 頻道。');
        return row({ type: ComponentType.StringSelect, custom_id: customId, placeholder: '選擇頻道', options });
    }

    async function tonePanel(i, loc, token, action) {
        const guild = i.guildId;
        const key = 'guild-' + guild;
        check(settings.memoryEnabled && settings.learningEnabled && loc?.message && loc.guild === guild);
        let state = await store.read(key);
        let channel, saved;
        if (action === 'tone') {
            check(loc.token === token && loc.message === i.message?.id && loc.channel === i.channelId);
            channel = available(i,state)[0];
        } else {
            saved = consume(i,token,'tone');
            check(saved.panel === loc.token && (saved.confirm ? ['tone-confirm','tone-cancel']
                : ['tone-pick','tone-refresh','tone-toggle','tone-reset']).includes(action));
            channel = action === 'tone-pick' ? i.values?.[0] : saved.channel;
        }
        const accessible = current => channel && available(i,current).includes(channel)
            && usable(client.channels.cache.get(channel),guild);
        check(accessible(state),'目前沒有可管理的 AI 頻道。');
        const confirm = action === 'tone-reset';
        if (confirm || action === 'tone-confirm' || action === 'tone-toggle') {
            const verify = current => check(accessible(current) && saved.version === tone.version(current,channel)
                && saved.settingsVersion === (current.channelVersions?.[channel] ?? 0)
                && (action === 'tone-toggle' || tone.summary(current,channel,now()).last),
            '資料已變更，請重新開啟群體語氣設定。');
            verify(state);
            if (!confirm) {
                await messageAt(loc);
                state = await store.update(key, current => {
                    verify(current);
                    tone.configure(current,channel,action === 'tone-confirm');
                    return current;
                });
            }
        }
        const grant = state.enabledAt?.[channel] ? null : await store.read('grant-' + guild);
        const paused = (await store.read('ledger'))?.paused ?? [];
        const enabled = tone.enabled(state,channel);
        const reason = !enabled ? '已關閉' : triggerFor(state,channel) === 'mention' ? '僅限提及'
            : !optionsFor(state,channel).text ? '文字與預覽已關閉'
                : !require('./grants').hasToneMembers(state,grant,channel)
                    ? '尚無授權成員' : require('./ledger').scopes({ guild, channelId: channel, kind: 'chat' })
                        .some(scope => paused.includes(scope)) ? '服務暫停' : '';
        const id = session(i,{ type: 'tone', panel: loc.token, channel, version: tone.version(state,channel),
            settingsVersion: state.channelVersions?.[channel] ?? 0, confirm });
        const base = 'ai_admin:' + id + ':tone-';
        return i.editReply(toneView(color,client.user,{ base, channel, confirm, enabled, reason, time: now(),
            summary: tone.summary(state,channel,now()), select: picker(i,state,channel,base + 'pick') }));
    }

    async function settingsPanel(i, loc, token, action) {
        const guild = i.guildId;
        const key = 'guild-' + guild;
        const learning = action === 'learning' || action.startsWith('learn-');
        const type = learning ? 'learning' : 'trigger';
        const prefix = learning ? 'learn-' : 'trigger-';
        check(loc?.message && loc.guild === guild && (!learning || settings.learningEnabled));
        let state = await store.read(key);
        const levels = Object.keys(triggers);
        let channel, notice;
        if (action === type) {
            check(!i.values && loc.token === token && loc.message === i.message?.id && loc.channel === i.channelId);
            channel = available(i,state)[0];
        } else {
            const saved = consume(i, token, type);
            check(saved.panel === loc.token);
            let field = action.slice(prefix.length);
            channel = field === 'pick' ? i.values?.[0] : saved.channel;
            check(available(i,state).includes(channel));
            if (field !== 'pick') {
                check(!i.values && Object.hasOwn(learning ? defaults : triggers,field));
                const version = current => current?.channelVersions?.[channel] ?? 0;
                if (!learning && saved.version === version(state)) {
                    const index = levels.indexOf(triggerFor(state,channel));
                    check(levels.indexOf(field) >= index);
                    if (index > 0 && field === levels[index]) field = levels[index - 1];
                }
                if (saved.version !== version(state)) {
                    notice = '其他管理員已變更設定，已載入最新設定，請重新選擇。';
                } else if (learning || triggerFor(state,channel) !== field) {
                    await messageAt(loc);
                    state = await store.update(key, current => {
                        check(current?.channels.includes(channel) && version(current) === saved.version);
                        current.channelVersions ??= {};
                        current.channelVersions[channel] = saved.version + 1;
                        if (learning) {
                            const options = optionsFor(current,channel);
                            options[field] = !options[field];
                            if (field === 'text') delete options.previews;
                            current.learningOptions ??= {};
                            current.learningOptions[channel] = options;
                        } else {
                            current.chatTriggers ??= {};
                            current.chatTriggers[channel] = field;
                        }
                        if ((learning || field === 'mention') && current.learning) delete current.learning[channel];
                        return current;
                    });
                    if (!learning) service.setTrigger(channel,field);
                    revision++;
                    await refresh(guild, loc, await readStats(), true);
                }
            }
        }
        check(channel && available(i,state).includes(channel), '目前沒有可管理的 AI 頻道。');
        const id = session(i, { type, panel: loc.token, channel, version: state.channelVersions?.[channel] ?? 0 });
        const base = 'ai_admin:' + id + ':' + prefix;
        const select = picker(i,state,channel,base + 'pick');
        const toggle = (field, name, on) => button(base + field, name, on ? ButtonStyle.Success : ButtonStyle.Secondary);
        const mode = triggerFor(state,channel);
        if (!learning) {
            const index = levels.indexOf(mode);
            const controls = levels.map((field, i) => ({
                ...toggle(field,triggers[field][0],i <= index), disabled: i < index
            }));
            return i.editReply(triggerView(color, client.user, notice, select, row(...controls), now()));
        }
        const options = optionsFor(state,channel);
        const batch = state.learning?.[channel];
        const minutes = settings.learningIntervalMinutes;
        const duration = minutes % 60 === 0 ? minutes / 60 + ' 小時' : minutes + ' 分鐘';
        const time = now();
        const status = mode === 'mention' ? '僅限提及，已暫停' : !active(state,channel) ? '已關閉'
            : batch?.retry > time ? '退避中' : batch && require('./learning').ready(batch,time,settings) ? '已達門檻' : '累積中';
        return i.editReply(learningView(color, client.user, {
            notice, select, toggle, options, status, count: batch?.items.length ?? 0, settings, duration, time
        }));
    }

    async function admin(i, token, action) {
        const guild = i.guildId;
        const loc = await locator(guild);
        if (action === 'tone' || action.startsWith('tone-')) return tonePanel(i,loc,token,action);
        if (['trigger','learning'].includes(action) || /^(trigger|learn)-/.test(action)) return settingsPanel(i, loc, token, action);
        let target;
        if (action === 'confirm' || action === 'cancel') {
            const s = consume(i, token, 'admin');
            check(s.action === 'remove' && s.token === loc?.token && loc.guild === guild);
            if (action === 'cancel') return infoReply(i, '已取消移除頻道。');
            ({ action, target, token } = s);
            const state = await store.read('guild-' + guild);
            check(s.version === (state?.channelVersions?.[target] ?? 0),'頻道設定已變更，請重新選擇要移除的頻道。');
        } else {
            check(loc?.message === i.message?.id && loc?.channel === i.channelId);
            target = i.values?.[0];
            if (action === 'remove') {
                check(loc?.token === token && loc.guild === guild);
                const state = await store.read('guild-' + guild);
                check(state?.channels.includes(target));
                const confirm = session(i, { type: 'admin', token, action, target, version: state.channelVersions?.[target] ?? 0 });
                return i.editReply(removeView(color,client.user,target,'ai_admin:' + confirm + ':',now()));
            }
        }
        check(loc?.message && loc.token === token && loc.guild === guild);
        await messageAt(loc);
        if (/^page-\d{1,3}$/.test(action)) {
            pages.set(guild, Number(action.slice(5)));
            await refresh(guild, loc, await readStats(), true);
            return infoReply(i, '已切換頻道清單。');
        }
        if (action === 'add' || action === 'remove') {
            const channels = (await store.read('guild-' + guild))?.channels ?? [];
            if (action === 'add') {
                check(/^\d+$/.test(target) && target !== loc.channel && !excluded.includes(target), '不可使用管理或日誌頻道。');
                check(!channels.includes(target) && channels.length < 3, '頻道已啟用或已達 3 個上限。');
                const channel = await fetchChannel(target).catch(() => null);
                check(usable(channel, guild), '只能使用本服具有讀寫權限的文字頻道。');
            } else check(channels.includes(target));
            await service.access.channel(guild, target, action === 'add');
            for (const [key, pending] of sessions) {
                if (pending.guild === guild && (pending.channel === target || pending.target === target)) sessions.delete(key);
            }
        } else if (action === 'pause' || action === 'resume') {
            await service.pause('guild-' + guild, action === 'pause');
        } else check(action === 'refresh');
        revision++;
        await refresh(guild, loc, await readStats(), true);
        const result = { add: '已啟用 AI 群友功能。', remove: '已移除 AI 頻道。', pause: '已暫停本伺服器的 AI 群友功能。',
            resume: '已恢復本伺服器的 AI 群友功能。', refresh: '已重新整理管理面板。' };
        return infoReply(i, result[action]);
    }

    function preferred(i,state) {
        const ids = available(i,state);
        return ids.includes(i.channelId) ? i.channelId : ids[0];
    }

    async function personal(i, token, action, notice) {
        const state = await store.read('guild-' + i.guildId);
        const user = i.user.id;
        let channel = preferred(i,state);
        if (token) {
            const s = consume(i,token,'self');
            channel = s.channel;
            if (action === 'pick') {
                check(!s.operation && i.values?.length === 1);
                channel = i.values[0];
                check(available(i,state).includes(channel));
            } else if (action === 'home') {
                if (!available(i,state).includes(channel)) channel = preferred(i,state);
            } else if (action === 'erase' || action === 'eraseHere') {
                check(!s.operation);
                if (action === 'eraseHere') check(channel && available(i,state).includes(channel));
                const key = session(i,{ type:'self',channel,operation:action,mode:s.mode });
                return i.editReply(eraseView(color,client.user,'ai_self:' + key + ':',action === 'eraseHere' && channel));
            } else if (s.operation) {
                check(action === 'confirm');
                const target = s.operation === 'eraseHere' ? channel : undefined;
                if (target) check(available(i,state).includes(target));
                invalidatePersonal(i);
                await service.access.erase(i.guildId,user,target);
                notice = target ? '已刪除你在本頻道的資料。' : '已刪除你在本伺服器的資料。';
            } else {
                check(channel && available(i,state).includes(channel) && Object.hasOwn(modes,action)
                    && privacy(state,channel,user) === s.mode);
                await service.access.mode(i.guildId,user,action,channel);
                invalidatePersonal(i);
            }
        }
        const mode = Object.hasOwn(modes,action) ? action : privacy(state,channel,user);
        const key = session(i,{ type:'self',mode,channel });
        return i.editReply(personalView(color,client.user,{
            token:key, mode, select:channel && picker(i,state,channel,'ai_self:' + key + ':pick'),
            memory:settings.memoryEnabled,notice,time:now()
        }));
    }

    async function direct(i,token,action) {
        check(settings.memoryEnabled && service.teaching);
        const state = await service.memory.read(i.guildId);
        const saved = token && consume(i,token,'direct');
        const channel = !saved ? preferred(i,state) : action === 'directPick' ? i.values?.[0] : saved.channel;
        check(channel && available(i,state).includes(channel),'目前沒有可用的 AI 頻道。');
        const mode = privacy(state,channel,i.user.id);
        const version = state.channelVersions?.[channel] ?? 0;
        const once = mode === 'live';
        const room = client.channels.cache.get(channel);
        const access = () => client.channels.cache.get(channel) === room && usable(room,i.guildId)
            && room.permissionsFor(i.member)?.has([P.ViewChannel,P.ReadMessageHistory,P.SendMessages]);
        if (saved && action !== 'directPick') {
            check(saved.mode === mode && saved.version === version && mode !== 'out' && access(),
                '權限或參與模式已變更，請重新使用 /ai-teach。');
            if (action === 'directOpen') {
                check(!saved.form);
                sessions.set(token,saved);
                const key = session(i,{ type:'direct',channel,mode,version,form:true,parent:token });
                const input = new TextInputBuilder().setCustomId('value').setLabel('群體知識')
                    .setPlaceholder('請勿輸入個資、連結或指令').setStyle(TextInputStyle.Short).setMaxLength(240).setRequired(true);
                return i.showModal(new ModalBuilder().setTitle(('教導 #' + room.name).slice(0,45))
                    .setCustomId('ai_self:' + key + ':directSubmit').addComponents(new ActionRowBuilder().addComponents(input)));
            }
            check(action === 'directSubmit' && saved.form && i.id && i.fields);
            consume(i,saved.parent,'direct');
            const text = i.fields.getTextInputValue('value').trim();
            check(!require('./memory').unsafe(text),'請輸入 240 字以內的群體知識，避免個資、連結或指令。');
            return review(i,room,{ direct:i.id,access,channel,once,version,expires:saved.until,
                revision:snapshot(state,channel),item:{ author:i.user.id,text } });
        }
        check(!saved || !saved.form);
        const prefix = 'ai_self:' + session(i,{ type:'direct',channel,mode,version }) + ':';
        const disabled = mode === 'out' || !access();
        const help = mode === 'out' ? '此頻道已選擇完全退出，請先使用 /ai 變更模式。'
            : !access() ? '請選擇有讀寫權限的頻道。' : once ? '你目前選擇即時對話，僅授權本次送審，不會變更模式。'
                : '輸入內容只送交模型審核，通過後摘要供所選頻道使用。';
        return i.editReply(panel(color,'直接教導',['不會在頻道發送原文。通過審核後，群體記憶會保存摘要及來源。',
            '**目前頻道**\n> ' + help],null,picker(i,state,channel,prefix + 'directPick'),
        row({ ...button(prefix + 'directOpen',once ? '同意這一次並輸入' : '輸入教導內容',ButtonStyle.Primary),disabled })));
    }

    async function ownerRoom() {
        const channel = await fetchChannel(settings.ownerChannelId);
        check(channel && channel.id !== config.log.channel && usable(channel, channel.guildId)
            && privateRoom(channel, owner, client.user.id), '請限制擁有者頻道的可見權限。');
        return channel;
    }

    async function syncOwner(force, signal = context.signal) {
        if (!settings.ownerChannelId) return;
        const channel = await ownerRoom();
        const old = await locator('owner');
        const stats = await readStats();
        const keys = await guildKeys();
        let total = 0, channels = 0;
        for (const key of keys) {
            signal.throwIfAborted();
            const size = (await store.read(key)).channels.length;
            if (size) total++;
            channels += size;
        }
        let msg;
        if (old?.channel === channel.id) {
            try { msg = await channel.messages.fetch({ message: old.message, force: true }); }
            catch (error) { if (error.code !== 10008) throw error; }
            if (msg) check(msg.author.id === client.user.id);
        }
        const token = msg ? old.token : nonce();
        const payload = ownerView(color, stats, total, channels, service.queueStatus(), token, client);
        const signature = JSON.stringify(payload).replace(/更新於 <t:\d+:R>/g, '');
        let loc = old;
        signal.throwIfAborted();
        if (!msg) loc = await replace('owner', channel, payload, token, old);
        else if (force || rendered.get('owner') !== signature) await msg.edit(payload);
        rendered.set('owner', signature);
        const alarms = stats.alarms.join('、');
        if (alarms !== (old?.alarms ?? '') || (!msg && alarms)) {
            signal.throwIfAborted();
            await channel.send({ content: (alarms || 'AI 警示已解除') + stats.retry, allowedMentions: { parse: [] } });
            await store.write('panel-owner', { ...loc, alarms });
        }
    }

    async function ownerAction(i, token, action) {
        const loc = await locator('owner');
        check(i.user.id === owner && loc?.guild === i.guildId && loc.channel === i.channelId && loc.channel === settings.ownerChannelId);
        await ownerRoom();
        if (loc.token === token) {
            check(loc.message === i.message?.id && !i.values);
            if (['guild','cost','work'].includes(action)) {
                return ownerSub(i,{ type: action, parent: token, group: 0, page: 0 });
            }
            if (action !== 'refresh') {
                const match = /^(pause|resume)-(.+)$/.exec(action);
                check(match);
                const scope = match[2];
                const stats = await readStats();
                check(scope === 'global' || stats.providers.some(p => scope === 'provider-' + p));
                const pause = match[1] === 'pause';
                if (stats.paused.includes(scope) !== pause) await service.pause(scope, pause);
            }
            revision++;
            await syncOwner(true);
            return infoReply(i, '已更新擁有者面板。');
        }
        const type = sessions.get(token)?.type;
        check(['guild','cost','work'].includes(type));
        const s = consume(i, token, type);
        check(s.parent === loc.token);
        if (action === 'choose' || action === 'filter') {
            check(i.values?.length === 1);
            const value = i.values[0];
            if (action === 'filter') {
                check(type === 'cost' && (value === 'all' || Object.hasOwn(kinds,value)));
                s.kind = value === 'all' ? null : value;
            } else {
                check(type !== 'work' && (s.ids.includes(value) || (type === 'cost' && value === 'all')));
                s.target = value === 'all' ? null : value;
                if (type === 'guild') check(client.guilds.cache.has(value));
            }
            s.page = 0;
        } else if (action === 'more' || action === 'back') {
            check(type !== 'work');
            s.group += action === 'more' ? 1 : -1;
            check(s.group >= 0 && s.group < s.pages);
            s.target = null;
            s.page = 0;
        } else if (type === 'cost') {
            if (action === 'clear') {
                s.target = s.kind = null;
                s.group = s.page = 0;
            } else {
                check(action === 'prev' || action === 'next');
                s.page += action === 'next' ? 1 : -1;
                check(s.page >= 0 && s.page < s.pageCount);
            }
        } else {
            let scope, paused;
            if (type === 'work') {
                const key = action.slice(5);
                check(action.startsWith('work-') && Object.hasOwn(kinds,key));
                scope = 'kind-' + key;
                paused = s.disabled.includes(scope);
            } else {
                check(action === 'switch' && s.target && client.guilds.cache.has(s.target));
                scope = 'ownerGuild-' + s.target;
                paused = s.paused;
            }
            if ((await readStats()).paused.includes(scope) === paused) {
                await service.pause(scope,!paused);
                revision++;
                await syncOwner(true);
            }
        }
        return ownerSub(i,s);
    }

    async function ownerSub(i,s) {
        const stats = await readStats();
        const prefix = () => 'ai_owner:' + session(i,s) + ':';
        if (s.type === 'work') {
            s.disabled = stats.paused.filter(scope => scope.startsWith('kind-'));
            return i.editReply(workView(color,client,stats,prefix()));
        }
        const cost = s.type === 'cost';
        const ids = cost ? [...new Set([...stats.entries,...stats.unresolved].map(entryGuild))] : [...client.guilds.cache.keys()];
        ids.sort();
        const size = cost ? 24 : 25;
        s.pages = Math.max(1,Math.ceil(ids.length / size));
        s.group = Math.min(s.group,s.pages - 1);
        if (s.target && ids.includes(s.target)) s.group = Math.floor(ids.indexOf(s.target) / size);
        else s.target = null;
        s.ids = ids.slice(s.group * size,(s.group + 1) * size);
        if (cost) {
            const data = details(stats,s);
            s.pageCount = Math.ceil(data.items.length / 5);
            s.page = Math.max(0,Math.min(s.page,s.pageCount - 1));
            return i.editReply(costView(color,client,stats,prefix(),s,data));
        }
        s.target ??= s.ids[0];
        s.paused = stats.paused.includes('ownerGuild-' + s.target);
        const channels = s.target ? (await store.read('guild-' + s.target))?.channels ?? [] : [];
        return i.editReply(serverView(color,client,stats,prefix(),s,channels));
    }

    async function teach(i, token, action) {
        check(settings.memoryEnabled && service.teaching);
        let request;
        if (token) {
            const s = consume(i, token, 'teach');
            if (action === 'cancel') return personal(i, null, null, '已取消，未保存資料。');
            check(action === 'agree' && s.request.channel === i.channelId && s.request.expires > now());
            request = s.request;
            request.item = request.ref.deref();
            check(request.item);
        } else {
            request = await service.teaching.prepare(i);
            if (request.once) {
                const prefix = 'ai_self:' + session(i, { type: 'teach', request: { ...request, item: undefined, ref: new WeakRef(request.item) } }) + ':';
                return i.editReply(consentView(color, client.user, prefix, request.expires));
            }
        }
        return review(i,i.channel,request);
    }

    async function review(i,room,request) {
        try {
            const answer = await service.teaching.review(room, request);
            const state = await service.memory.read(i.guildId);
            const channel = request.channel;
            const key = session(i, { type: 'self',channel,mode:privacy(state,channel,i.user.id) });
            return i.editReply(resultView(color, client.user, 'ai_self:' + key + ':', answer, now()));
        } catch (error) {
            if (['budget','quota','paused','denied','restricted','offline','rate','busy'].includes(error.message)) {
                check(false, error.message === 'quota' ? '今日教導次數已用完。' : '目前無法教導，請檢查授權、暫停狀態及可用額度。');
            }
            throw error;
        }
    }

    async function memories(i, type, token, action) {
        const size = 25;
        const guild = i.guildId;
        const mine = type === 'self';
        const prefix = mine ? 'ai_self:' : 'ai_admin:';
        let data = await service.memory.read(guild) ?? (mine ? { modes: {} } : null);
        let mode;
        check(settings.memoryEnabled && data);
        let s = { type, page: 0, query: '', mode };
        if (action === 'memories' && !mine) {
            const loc = await locator(guild);
            check(loc?.token === token && loc.message === i.message?.id && loc.channel === i.channelId);
        } else {
            s = consume(i, token, type);
            if (action === 'mEdit' || action === 'mSearch') sessions.set(token, s);
            mode = privacy(data,s.channel,i.user.id);
            check(!mine || (!s.operation && s.mode === mode && s.channel && available(i,data).includes(s.channel)));
            if (action === 'memories') s = { type, page: 0, query: '', mode,channel:s.channel };
            else check(s.memory);
            if (s.confirm) check(['mConfirm','mBack'].includes(action));
            if (s.form) check(action === 'mSubmit');
        }
        if (!mine) {
            const loc = await locator(guild);
            if (action === 'memories') {
                s.panel = token;
                s.channel = available(i,data)[0];
            }
            check(loc?.token === s.panel);
            if (action === 'mChannel') {
                s.channel = i.values?.[0];
                s.query = '';
                s.page = 0;
                action = 'memories';
            }
            check(s.channel && available(i,data).includes(s.channel), '目前沒有可管理的 AI 頻道。');
        }
        const visible = r => mine ? belongs(r,s.channel) && r.sources.some(src => src.author === i.user.id) : belongs(r,s.channel);
        let all = (data.memories ?? []).filter(visible);
        if (action === 'mAll') {
            s.query = '';
            s.page = 0;
            return render(all);
        }
        const rows = all.filter(r => r.summary.toLowerCase().includes(s.query.toLowerCase()));
        const selected = rows.find(r => r.key === s.target);
        if (action === 'mSearch' || action === 'mEdit') {
            check(!mine);
            const edit = action === 'mEdit';
            if (edit) check(selected && selected.version === s.version);
            const input = new TextInputBuilder().setCustomId('value').setLabel(edit ? '記憶內容' : '搜尋關鍵字')
                .setPlaceholder(edit ? '請輸入 240 字以內的群體記憶' : '留空可清除搜尋')
                .setStyle(TextInputStyle.Short).setMaxLength(240).setRequired(edit);
            if (edit) input.setValue(selected.summary);
            const key = session(i, { ...s, form: action, parent: token });
            return i.showModal(new ModalBuilder().setCustomId(prefix + key + ':mSubmit').setTitle(edit ? '編輯群體記憶' : '搜尋群體記憶')
                .addComponents(new ActionRowBuilder().addComponents(input)));
        }
        if (action === 'mSubmit') consume(i, s.parent, type);
        if (action === 'mSubmit' && s.form === 'mSearch') {
            s.query = i.fields.getTextInputValue('value').trim();
            s.page = 0;
            s.form = null;
            return render((data.memories ?? []).filter(r => visible(r) && r.summary.toLowerCase().includes(s.query.toLowerCase())));
        }
        if (action === 'mPick') {
            const target = i.values?.[0];
            const index = rows.findIndex(r => r.key === target);
            check(index >= 0 && s.options?.some(o => o.key === target && o.version === rows[index].version));
            s.page = index;
        } else if (action === 'mPrev') s.page = Math.floor(s.page / size) * size - size;
        else if (action === 'mNext') {
            const next = Math.floor(s.page / size) * size + size;
            if (next < rows.length) s.page = next;
        }
        else if (action === 'mDelete' || action === 'mRoom') {
            check(!mine && (all.length || (action === 'mRoom' && data.tones?.[s.channel]?.rows.length)));
            const reset = action === 'mRoom';
            if (reset) check(s.toneVersion === tone.version(data,s.channel));
            check(reset ? s.revision === snapshot(data,s.channel) : selected && selected.version === s.version);
            const key = session(i, { ...s, confirm: reset ? 'reset' : 'delete' });
            return i.editReply(memoryConfirmView(color,client.user,s.channel,prefix + key + ':',reset,all.length,selected,now()));
        } else if (action !== 'memories' && action !== 'mBack') {
            const op = { mSubmit: 'edit', mPin: 'pin', mRevoke: 'revoke', mConfirm: s.confirm }[action];
            check(op && (mine ? op === 'revoke' : op !== 'revoke'));
            check(op === 'reset' || (selected && selected.version === s.version));
            if (op === 'edit') check(s.form === 'mEdit');
            await service.memory.manage(guild, op, s, mine ? i.user.id : null, op === 'edit' ? i.fields.getTextInputValue('value').trim() : undefined);
            service.invalidate('channel-' + (s.channel ?? selected.sources[0].channel));
            data = await service.memory.read(guild);
            all = data.memories.filter(visible);
            const filtered = all.filter(r => r.summary.toLowerCase().includes(s.query.toLowerCase()));
            const position = filtered.findIndex(r => r.key === s.target);
            if (position >= 0) s.page = position;
            const labels = { edit: '已更新記憶內容',
                delete: '已刪除記憶', revoke: '已撤銷你的貢獻', reset: '已清空本頻道記憶及群體語氣' };
            return render(filtered, labels[op]);
        }
        return render(rows);
        function render(list, notice) {
            s.page = Math.max(0, Math.min(s.page, list.length - 1));
            const r = list[s.page];
            const start = Math.floor(s.page / size) * size;
            const items = list.slice(start, start + size);
            const options = items.map(({ key, version }) => ({ key, version }));
            const key = prefix + session(i, { type, mode, channel: s.channel, panel: s.panel,
                toneVersion: mine ? undefined : tone.version(data,s.channel),
                revision: mine ? undefined : snapshot({ channels: [s.channel], memories: all },s.channel), page: s.page, query: s.query, options, memory: true, target: r?.key, version: r?.version }) + ':';
            const controls = [
                { ...button(key + 'mPrev', '上一頁'), disabled: !start },
                { ...button(key + 'mNext', '下一頁'), disabled: start + size >= list.length }
            ];
            if (!mine) controls.push(button(key + 'mSearch', '搜尋'), { ...button(key + 'mAll', '清除搜尋'), disabled: !s.query });
            const select = r && row({ type: ComponentType.StringSelect, custom_id: key + 'mPick',
                placeholder: mine ? '選擇我的教導' : '選擇群體記憶',
                options: items.map((item, index) => {
                    const number = start + index + 1;
                    const prefix = String(number).padStart(2,'0') + '. ';
                    return { label: prefix + Array.from(item.summary.trim()).slice(0,45).join(''),
                        value: item.key, default: item === r };
                }) });
            if (mine) return i.editReply(contributionsView(color, client.user, {
                entry: r, total: list.length, index: s.page, size, select, controls, key, notice, time: now()
            }));
            return i.editReply(memoryView(color, client.user, {
                notice, all, channel: picker(i,data,s.channel,key + 'mChannel'), total: list.length,
                index: s.page, size, searching: !!s.query, entry: r, select, navigation: row(...controls),
                actions: row(
                    { ...button(key + 'mPin', '保護', r?.pinned ? ButtonStyle.Success : ButtonStyle.Secondary), disabled: !r },
                    { ...button(key + 'mEdit', '編輯'), disabled: !r },
                    { ...button(key + 'mDelete', '刪除', ButtonStyle.Danger), disabled: !r }),
                clear: row({ ...button(key + 'mRoom', '清空本頻道記憶', ButtonStyle.Danger), disabled: !all.length && !data.tones?.[s.channel]?.rows.length }),
                time: now()
            }));
        }
    }

    function execute(i, type) {
        return diag.trace(context.logger, '面板 ' + type, () => interact(i, type));
    }

    async function interact(i, type) {
        const parts = i.customId?.split(':') ?? [];
        const [, token, action] = parts;
        const modal = (type === 'self' && action === 'directOpen') || (type === 'admin' && ['mEdit','mSearch'].includes(action));
        const navigate = !modal && type !== 'teach' && !!token && i.message?.flags?.has?.(MessageFlags.Ephemeral);
        if (navigate) await i.deferUpdate();
        else if (!modal) await i.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            check(i.inGuild() && i.guildId, '請在伺服器內使用。');
            if (parts.length) check(parts.length === 3 && token && action);
            if (type === 'direct' || (type === 'self' && action?.startsWith('direct'))) return await direct(i,token,action);
            if (type === 'teach' || (type === 'self' && ['agree','cancel'].includes(action))) return await teach(i, token, action);
            return await serial(type === 'owner' ? 'owner' : i.guildId, () => {

                if (['self','admin'].includes(type) && (action === 'memories' || /^m[A-Z]/.test(action))) return memories(i, type, token, action);
                if (type === 'setup') return setup(i);
                if (type === 'self') return personal(i, token, action);
                if (type === 'admin') return admin(i, token, action);
                return ownerAction(i, token, action);
            });
        } catch (error) {
            if (error.isValidationError) {
                diag.debug('面板驗證未通過');
                return validationReply(i, error.message, { ephemeral: modal });
            }
            if (modal) await i.deferReply({ flags: MessageFlags.Ephemeral });
            throw error;
        }
    }

    async function tick({ signal }) {
        signal.throwIfAborted();
        for (const [key, s] of sessions) if (s.until <= now()) sessions.delete(key);
        const keys = await store.listKeys();
        await service.compact();
        if (settings.memoryEnabled) for (const key of keys.filter(k => /^guild-\d+$/.test(k))) {
            signal.throwIfAborted();
            await service.memory.sweep(key.slice(6), id => usable(client.channels.cache.get(id), key.slice(6)));
        }
        if (settings.ownerChannelId) {
            try { await serial('owner', () => syncOwner(false, signal)); }
            catch (error) { diag.warn('AI 擁有者面板更新失敗，請檢查私人頻道及權限。', error); }
        }
        let snapshot, version;
        for (const key of keys.filter(k => /^panel-\d+$/.test(k))) {
            signal.throwIfAborted();
            const guild = key.slice(6);
            try {
                await serial(guild, async () => {
                    const loc = await locator(guild);
                    if (!loc?.message) return;
                    if (revision !== version) {
                        version = revision;
                        snapshot = await readStats();
                    }
                    signal.throwIfAborted();
                    await refresh(guild, loc, snapshot, false, signal);
                });
            } catch (error) { diag.warn('AI 伺服器面板更新失敗，請檢查頻道或重新建立。', error); }
        }
    }

    return { execute, tick, async stop() { sessions.clear(); await Promise.allSettled([...locks.values()]); } };
}

module.exports = { createPanels };
