'use strict';

const diag = require('./diagnostics');

const { optionsFor, defaults } = require('./learningOptions');
const { pauseScopes } = require('./providers');

const { randomBytes } = require('node:crypto');
const { ComponentType, ChannelType, PermissionFlagsBits: P, MessageFlags, ButtonStyle, ModalBuilder,
    ActionRowBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { createReplyTools } = require('../../core/Reply');
const { modeLabel, reports, summarize, guildView, ownerView, personalView, details, modes, kinds, card, button, row } = require('./panelViews');

const nonce = () => randomBytes(9).toString('hex');
const stale = '操作已過期或無效，請重新開啟面板。';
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
    const rendered = new Map();
    function invalidatePersonal(i) {
        for (const [key, s] of sessions) {
            if (['self','teach'].includes(s.type) && s.user === i.user.id && s.guild === i.guildId) sessions.delete(key);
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

    async function guildPayload(guild, token, stats) {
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
        return guildView(color, guild, state, stats, token, unavailable, modeLabel(settings, guild), settings.memoryEnabled, settings, names);
    }

    async function setup(i) {
        const guild = i.guildId;
        const channel = await fetchChannel(i.options.getChannel('頻道', true).id).catch(() => null);
        check(usable(channel, guild) && !excluded.includes(channel.id), '請選擇本服可讀寫的一般文字頻道，避開日誌與擁有者頻道。');
        const state = await store.read('guild-' + guild);
        check(!state?.channels.includes(channel.id), '請先移除此頻道的 AI 聊天設定。');
        const old = await locator(guild);
        const token = nonce();
        await replace(guild, channel, await guildPayload(guild, token, await readStats()), token, old);
        return infoReply(i, '已建立管理面板。舊面板已失效。');
    }

    async function refresh(guild, loc, stats, force, signal = context.signal) {
        const payload = await guildPayload(guild, loc.token, stats);
        const signature = JSON.stringify(payload).replace(/更新於 <t:\d+:R>/g, '');
        if (!force && rendered.get(guild)?.signature === signature && now() - rendered.get(guild).at < 900000) return;
        const current = await messageAt(loc);
        signal.throwIfAborted();
        await current.edit(payload);
        rendered.set(guild, { signature, at: now() });
    }

    async function learningPanel(i, loc, token, action) {
        check(settings.learningEnabled && loc?.message && loc.guild === i.guildId);
        const key = 'guild-' + i.guildId;
        let target;
        if (action === 'learning') {
            check(loc.token === token && loc.message === i.message?.id && loc.channel === i.channelId);
            target = i.values?.[0];
        } else {
            const sessionData = consume(i, token, 'learning');
            target = sessionData.target;
            const field = action.slice(6);
            check(loc.token === sessionData.panel && Object.hasOwn(defaults, field));
            await store.update(key, state => {
                check(state?.channels.includes(target));
                const options = optionsFor(state, target);
                check(JSON.stringify(options) === sessionData.snapshot, '設定已被其他管理員變更，請重新選擇頻道。');
                const next = { ...options, [field]: !options[field] };
                if (field === 'text') delete next.previews;
                state.learningOptions ??= {};
                state.learningOptions[target] = next;
                if (state.learning) delete state.learning[target];
                return state;
            });
            revision++;
            await refresh(i.guildId, loc, await readStats(), true);
        }
        const state = await store.read(key);
        check(state?.channels.includes(target), '請選擇已啟用 AI 的文字頻道。');
        const options = optionsFor(state, target);
        const id = session(i, { type: 'learning', panel: loc.token, target, snapshot: JSON.stringify(options) });
        const toggle = (field, name) => button('ai_admin:' + id + ':learn-' + field,
            name + (options[field] ? ' · 開' : ' · 關'), options[field] ? ButtonStyle.Success : ButtonStyle.Secondary);
        return i.editReply(card(color, '自動學習設定', [
            '<#' + target + '>　' + (options.enabled ? '自動學習已開啟' : '自動學習已關閉'),
            '文字與預覽包含一般文字、自訂表情名稱、貼圖名稱、網址預覽標題與描述。' +
                (options.previews === false ? '舊頻道目前排除網址預覽，關閉再開啟此類即可納入。' : ''),
            '附件包含圖片、文字檔及影片縮圖，依訊息是否明確提及 Bot 分開設定。',
            '切換會清除本頻道待學習定位，保留已收錄記憶。仍受成員授權及隱私設定限制。'
        ], row(toggle('enabled','自動學習')), row(toggle('text','文字與預覽'),
            toggle('tagged','提及 Bot 的附件'), toggle('untagged','未提及 Bot 的附件'))));
    }

    async function admin(i, token, action) {
        const guild = i.guildId;
        const loc = await locator(guild);
        if (action === 'learning' || action?.startsWith('learn-')) return learningPanel(i, loc, token, action);
        let target;
        if (action === 'confirm') {
            const s = consume(i, token, 'admin');
            ({ action, target, token } = s);
        } else {
            check(loc?.message === i.message?.id && loc?.channel === i.channelId);
            target = i.values?.[0];
            if (action === 'remove' || action === 'delete') {
                check(loc?.token === token && loc.guild === guild);
                if (action === 'remove') check((await store.read('guild-' + guild))?.channels.includes(target));
                const confirm = session(i, { type: 'admin', token, action, target });
                return i.editReply(card(color, '確認操作', action === 'delete' ? '只移除面板，頻道設定與服務狀態不變。'
                    : '停止 <#' + target + '> 的 AI 功能，恢復原關鍵字規則，保留既有資料。',
                row(button('ai_admin:' + confirm + ':confirm', '確認移除', ButtonStyle.Danger))));
            }
        }
        check(loc?.message && loc.token === token && loc.guild === guild);
        const msg = await messageAt(loc);
        if (action === 'reports') {
            const counts = await store.read('reports-' + guild);
            return i.editReply(card(color, '本服匿名回報累計', Object.entries(reports)
                .map(([key, label]) => label + '　' + (counts?.[key] ?? 0)).join('\n')));
        }
        if (action === 'delete') {
            await msg.delete();
            await store.write('panel-' + guild, {});
            rendered.delete(guild);
            return infoReply(i, '已移除面板，頻道設定不變。');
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
                if (pending.type === 'admin' && pending.guild === guild && pending.target === target) sessions.delete(key);
            }
        } else if (action === 'pause' || action === 'resume') {
            await service.pause('guild-' + guild, action === 'pause');
        } else check(action === 'refresh');
        revision++;
        await refresh(guild, loc, await readStats(), true);
        return infoReply(i, '已更新本服面板。');
    }

    async function personal(i, token, action, notice) {
        const state = await store.read('guild-' + i.guildId);
        let mode = state?.modes[i.user.id] ?? 'normal';
        if (token) {
            const s = consume(i, token, 'self');
            check(s.mode === mode);
            if (action === 'home') return personal(i);
            if (s.operation) {
                check(action === 'confirm');
                invalidatePersonal(i);
                await service.access.erase(i.guildId, i.user.id, s.operation === 'leave');
                return personal(i, null, null, '已清除可識別的個人使用紀錄，保留隱私選擇及去識別帳務。');
            }
            if (action === 'report') {
                const category = i.values?.[0];
                check(Object.hasOwn(reports, category));
                await store.update('reports-' + i.guildId, value => {
                    const counts = value ?? {};
                    counts[category] = (counts[category] ?? 0) + 1;
                    return counts;
                });
                return personal(i, null, null, '已匿名記錄問題類別，供本服管理員查閱。');
            }
            if (action === 'erase' || action === 'leave') {
                const key = session(i, { type: 'self', mode, operation: action });
                return i.editReply(card(color, '確認刪除', '清除本人可識別的使用紀錄，保留去識別帳務。' +
                    (action === 'leave' ? '同時退出學習，完全退出者維持原設定。' : '不變更隱私模式。'),
                row(button('ai_self:' + key + ':confirm', '確認刪除', ButtonStyle.Danger), button('ai_self:' + key + ':home', '取消'))));
            }
            check(Object.hasOwn(modes, action));
            await service.access.mode(i.guildId, i.user.id, action);
            mode = action;
            invalidatePersonal(i);
        }
        return i.editReply(personalView(color, session(i, { type: 'self', mode }), mode, modeLabel(settings, i.guildId) + (settings.memoryEnabled ? ' · 右鍵教導每日共 5 次' : ' · 教導尚未開放'), settings.memoryEnabled, notice));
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
        const payload = ownerView(color, stats, total, channels, service.queueStatus(), token);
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
        const modal = action === 'apply';
        const page = action === 'next';
        await ownerRoom();
        if (modal || page) {
            const s = consume(i, token, action);
            check(s.token === loc.token);
            if (page) return costPage(i, s.token, s.offset);
        } else check(loc.message === i.message?.id && loc.token === token);
        if (action === 'guild') {
            const field = new TextInputBuilder().setCustomId('guild').setLabel('伺服器 ID').setStyle(TextInputStyle.Short).setRequired(true);
            const operation = new TextInputBuilder().setCustomId('operation').setLabel('輸入「暫停」或「恢復」').setStyle(TextInputStyle.Short).setRequired(true);
            return i.showModal(new ModalBuilder().setCustomId('ai_owner:' + session(i, { type: 'apply', token }) + ':apply')
                .setTitle('管理指定伺服器').addComponents(...[field, operation].map(f => new ActionRowBuilder().addComponents(f))));
        }
        if (action === 'cost') return costPage(i, token, 0);
        if (modal) {
            const guild = i.fields.getTextInputValue('guild').trim();
            const op = i.fields.getTextInputValue('operation').trim();
            check(/^\d{1,20}$/.test(guild) && client.guilds.cache.has(guild) && ['暫停','恢復'].includes(op), '請核對伺服器 ID 和操作。');
            await service.pause('ownerGuild-' + guild, op === '暫停');
        } else if (action !== 'refresh') {
            const value = action === 'kind' ? i.values?.[0] : action;
            const match = /^(pause|resume)-(.+)$/.exec(value);
            check(match);
            const [, operation, scope] = match;
            if (action === 'kind') check(scope.startsWith('kind-') && Object.hasOwn(kinds, scope.slice(5)));
            else check(['global', ...pauseScopes].includes(scope));
            await service.pause(scope, operation === 'pause');
        }
        revision++;
        await syncOwner(true);
        return infoReply(i, '已更新擁有者面板。');
    }

    async function costPage(i, token, offset) {
        const lines = details(await readStats());
        const rows = [];
        if (lines.length > offset + 10) {
            const key = session(i, { type: 'next', offset: offset + 10, token });
            rows.push(row(button('ai_owner:' + key + ':next', '下一頁')));
        }
        return i.editReply(card(color, '本月費用估算 · 第 ' + (offset / 10 + 1) + ' 頁',
            '伺服器 · 頻道 · 供應商 · 工作 · 模型\n' + (lines.slice(offset, offset + 10).join('\n') || '尚無紀錄'), ...rows));
    }

    async function teach(i, token, action) {
        check(settings.memoryEnabled && service.teaching);
        let request;
        if (token) {
            const s = consume(i, token, 'teach');
            if (action === 'cancel') return personal(i, null, null, '已取消，未保存資料。');
            check(action === 'agree' && s.request.channel === i.channelId);
            request = s.request;
            request.item = request.ref.deref();
            check(request.item);
        } else {
            request = await service.teaching.prepare(i);
            if (request.once) {
                const prefix = 'ai_self:' + session(i, { type: 'teach', request: { ...request, item: undefined, ref: new WeakRef(request.item) } }) + ':';
                return i.editReply(card(color, '單次教導確認', '你目前選擇「僅參與即時對話」，不會自動保存教導。若同意這一次，只將你選取的這則訊息送交模型審核。通過後保存群體摘要與來源定位，供本服或本頻道使用。60 秒內有效，不改變你的隱私模式。',
                    row(button(prefix + 'agree', '同意這一次', ButtonStyle.Primary), button(prefix + 'cancel', '取消'))));
            }
        }
        try {
            const answer = await service.teaching.review(i.channel, request);
            const state = await service.memory.read(i.guildId);
            const key = session(i, { type: 'self', mode: state.modes[i.user.id] ?? 'normal' });
            return i.editReply(card(color, '教導結果', answer, row(button('ai_self:' + key + ':memories', '我的教導'),
                button('ai_self:' + key + ':home', '隱私設定'))));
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
        const data = await service.memory.read(guild);
        const mode = data?.modes[i.user.id] ?? 'normal';
        check(settings.memoryEnabled && data);
        let s = { type, page: 0, query: '', mode };
        if (action === 'memories' && !mine) {
            const loc = await locator(guild);
            check(loc?.token === token && loc.message === i.message?.id && loc.channel === i.channelId);
        } else {
            s = consume(i, token, type);
            if (action === 'mEdit' || action === 'mSearch') sessions.set(token, s);
            check(!mine || s.mode === mode);
            if (action === 'memories') s = { type, page: 0, query: '', mode };
            else check(s.memory);
        }
        const visible = r => r.sources.some(src => mine ? src.author === i.user.id
            : client.channels.cache.get(src.channel)?.permissionsFor(i.member)?.has([P.ViewChannel, P.ReadMessageHistory]));
        const rows = (data.memories ?? []).filter(r => visible(r) && r.summary.toLowerCase().includes(s.query.toLowerCase()));
        const selected = rows.find(r => r.key === s.target);
        if (action === 'mSearch' || action === 'mEdit') {
            check(!mine);
            const edit = action === 'mEdit';
            if (edit) check(selected && selected.version === s.version);
            const input = new TextInputBuilder().setCustomId('value').setLabel(edit ? '群體知識摘要' : '關鍵字（留空顯示全部）')
                .setStyle(TextInputStyle.Short).setMaxLength(240).setRequired(edit);
            if (edit) input.setValue(selected.summary);
            const key = session(i, { ...s, form: action, parent: token });
            return i.showModal(new ModalBuilder().setCustomId(prefix + key + ':mSubmit').setTitle(edit ? '編輯群體知識' : '搜尋記憶')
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
        else if (action === 'mNext') s.page = Math.floor(s.page / size) * size + size;
        else if (action === 'mReset' || action === 'mRoom') {
            check(!mine && selected && selected.version === s.version);
            const channel = action === 'mRoom' ? selected.sources[0].channel : null;
            const key = session(i, { ...s, channel, revision: data.memoryRevision ?? 0, reset: true });
            return i.editReply(card(color, '確認清空記憶', channel ? '將移除 <#' + channel + '> 的全部來源，包含釘選。' : '將清空本服所有記憶，包含釘選及未顯示項目。',
                row(button(prefix + key + ':mConfirm', '確認清空', ButtonStyle.Danger), button(prefix + key + ':mBack', '取消'))));
        } else if (action !== 'memories' && action !== 'mBack') {
            const op = { mSubmit: 'edit', mPin: 'pin', mDelete: 'delete', mRevoke: 'revoke', mConfirm: 'reset' }[action];
            check(op && (mine ? op === 'revoke' : op !== 'revoke'));
            check(op === 'reset' ? s.reset : selected && selected.version === s.version);
            if (op === 'edit') check(s.form === 'mEdit');
            await service.memory.manage(guild, op, s, mine ? i.user.id : null, op === 'edit' ? i.fields.getTextInputValue('value').trim() : undefined);
            service.invalidate('guild-' + guild);
            const latest = await service.memory.read(guild);
            const filtered = latest.memories.filter(r => visible(r) && r.summary.toLowerCase().includes(s.query.toLowerCase()));
            const position = filtered.findIndex(r => r.key === s.target);
            if (position >= 0) s.page = position;
            const labels = { edit: '已更新摘要', pin: selected?.pinned ? '已解除釘選' : '已釘選',
                delete: '已刪除記憶', revoke: '已撤銷你的貢獻', reset: '已清空指定範圍' };
            return render(filtered, labels[op]);
        }
        return render(rows);
        function render(list, notice) {
            s.page = Math.max(0, Math.min(s.page, list.length - 1));
            const r = list[s.page];
            const start = Math.floor(s.page / size) * size;
            const items = list.slice(start, start + size);
            const options = items.map(({ key, version }) => ({ key, version }));
            const key = prefix + session(i, { type, mode, page: s.page, query: s.query, options, memory: true, target: r?.key, version: r?.version }) + ':';
            const controls = [];
            if (start) controls.push(button(key + 'mPrev', '上一頁'));
            if (start + size < list.length) controls.push(button(key + 'mNext', '下一頁'));
            if (!mine) controls.push(button(key + 'mSearch', '搜尋'));
            if (mine) controls.push(button(key + 'home', '返回隱私設定'));
            if (mine && r) controls.push(button(key + 'mRevoke', '撤銷我的貢獻', ButtonStyle.Danger));
            return i.editReply(card(color, mine ? '我的教導' : '群體記憶',
                [notice, ...(r ? [(s.page + 1) + '／' + list.length + ' ・ ' + (r.shared ? '群體文化' : '<#' + r.sources[0].channel + '>') +
                    (r.pinned ? ' ・ 已釘選' : ''), r.summary] : ['沒有符合的記憶。'])].filter(Boolean),
                ...(r ? [row({ type: ComponentType.StringSelect, custom_id: key + 'mPick',
                    placeholder: mine ? '選擇我的教導' : '選擇群體記憶',
                    options: items.map((item, index) => ({
                        label: (start + index + 1) + ' ・ ' + Array.from(item.summary.trim()).slice(0, 45).join(''),
                        value: item.key, default: item === r
                    })) })] : []),
                ...(controls.length ? [row(...controls)] : []),
                ...(!mine && r ? [row(button(key + 'mEdit', '編輯'), button(key + 'mPin', r.pinned ? '解除釘選' : '釘選'),
                    button(key + 'mDelete', '刪除', ButtonStyle.Danger)), row(button(key + 'mRoom', '清空來源頻道…'), button(key + 'mReset', '清空全服…'))] : [])));
        }
    }

    function execute(i, type) {
        return diag.trace(context.logger, '面板 ' + type, () => interact(i, type));
    }

    async function interact(i, type) {
        const parts = i.customId?.split(':') ?? [];
        const [, token, action] = parts;
        const modal = (type === 'owner' && action === 'guild') || (type === 'admin' && ['mEdit','mSearch'].includes(action));
        const navigate = !modal && type !== 'teach' && !!token && i.message?.flags?.has?.(MessageFlags.Ephemeral);
        if (navigate) await i.deferUpdate();
        else if (!modal) await i.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            check(i.inGuild() && i.guildId, '請在伺服器內使用。');
            if (parts.length) check(parts.length === 3 && token && action);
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
