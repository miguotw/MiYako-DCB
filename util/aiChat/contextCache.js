'use strict';

const { privacy } = require('./access');

const { scopes } = require('./ledger');

// 快取不參與 R2 快照。只存定位與時間，不保存內文、暱稱、附件或觸發狀態。
function createContextCache({ cache, store, settings, client, now, signal, permitted, consent, merge, warn }) {
    const writes = new Map();
    const loading = new Map();
    const changed = new Set();
    const invalidated = new Set();
    let restoring = true;
    const idle = settings.idleMinutes * 60000;
    const key = id => 'room-' + id;
    async function eligible(guild, channel, author) {
        if (!consent(guild, channel, author)) return false;
        const state = await store.read('guild-' + guild);
        return state?.channels.includes(channel) && privacy(state,channel,author) === 'normal';
    }
    function save(room) {
        const { id, guild, expires, lastSpeaker, lastSent } = room;
        if (restoring) changed.add(id);
        const rows = room.items.filter(m => !m.edited && m.text).map(m => m.self
            ? { id: m.id, time: m.time, self: true, recipient: m.recipient }
            : { id: m.id, time: m.time, author: m.author });
        const write = (writes.get(id) ?? Promise.resolve()).then(async () => {
            const state = rows.length ? await store.read('guild-' + guild) : null;
            const users = new Set(rows.filter(m => !m.self && state?.channels.includes(id)
                && privacy(state,id,m.author) === 'normal' && consent(guild,id,m.author)).map(m => m.author));
            // 混合對話只保留獲准的人類定位，避免帶回引用其他參與者的 Bot 回覆。
            const mixed = rows.some(m => !m.self && !users.has(m.author));
            const items = rows.filter(m => m.self ? !mixed && users.size && (!m.recipient || users.has(m.recipient))
                : users.has(m.author));
            const until = Math.min(expires, (items.findLast(m => !m.self)?.time ?? 0) + idle);
            const last = items.some(m => m.self && m.time === lastSent) && items.some(m => m.author === lastSpeaker);
            await cache.write(key(id), items.length && until > now() ? {
                guild, expires: until, items, ...(last && { lastSent, lastSpeaker })
            } : null);
        }).catch(warn).finally(() => { if (writes.get(id) === write) writes.delete(id); });
        writes.set(id, write);
        return write;
    }

    function cancel(scope) {
        if (restoring) invalidated.add(scope);
        for (const [channelId, job] of loading) {
            if (scopes({ guild: job.guild, channelId, kind: 'chat' }).includes(scope)) job.cancelled = true;
        }
    }
    function remove(channel, id) { loading.get(channel)?.removed.add(id); }

    async function restoreOne(id, data, job) {
        const { guild, expires, items } = data;
        const channel = client.channels.cache.get(id);
        const valid = () => !signal.aborted && !job.cancelled && channel?.guildId === guild
            && client.channels.cache.get(id) === channel && expires > now();
        if (!valid() || !Array.isArray(items) || !Number.isSafeInteger(expires) || expires > now() + idle) return;
        const restored = [];
        const authors = new Set();
        const members = new Set();
        let mixed = false;
        for (const row of items.slice(-settings.contextLimit)) {
            if (!valid() || !await permitted(channel, [], signal) || !valid()) return;
            if (!/^\d+$/.test(row.id) || !Number.isSafeInteger(row.time) || row.time > now() || job.removed.has(row.id)) continue;
            if (!row.self && (!await eligible(guild, id, row.author) || !await permitted(channel, [row.author], signal))) {
                mixed = true;
                continue;
            }
            if (row.self && (!authors.size || mixed || (row.recipient && !authors.has(row.recipient)))) continue;
            if (!valid()) return;
            if (!row.self && !members.has(row.author) && channel.guild.members.fetch) {
                const member = await channel.guild.members.fetch({ user: row.author, force: true, cache: false });
                if (!valid() || member?.id !== row.author || !channel.permissionsFor(member)?.has('ViewChannel')) return;
                members.add(row.author);
            }
            let m;
            try { m = await channel.messages.fetch({ message: row.id, force: true, cache: false }); }
            catch (error) {
                if (error.code === 10008) continue;
                throw error;
            }
            if (!valid() || !m?.content || m.id !== row.id || m.guildId !== guild || m.channelId !== id ||
                m.system || m.webhookId || m.editedTimestamp || m.author?.id !== (row.self ? client.user.id : row.author)) continue;
            const common = { id: row.id, time: row.time, text: m.content, reply: m.reference?.messageId };
            if (row.self) restored.push({ ...common, self: true, nickname: 'MiYako', recipient: row.recipient });
            else if (!m.author.bot) {
                authors.add(row.author);
                restored.push({ ...common, author: row.author, nickname: m.member?.displayName ?? m.author.username,
                    reactions: new Map(), files: [], previews: [] });
            }
        }
        if (!valid() || !authors.size || !await permitted(channel, authors, signal)) return;
        for (const author of authors) if (!await eligible(guild,id,author)) return;
        if (!valid()) return;
        const rows = restored.filter(m => !job.removed.has(m.id) && !(mixed && m.self));
        if (!rows.some(m => !m.self)) return;
        data.expires = Math.min(expires, rows.findLast(m => !m.self).time + idle);
        if (data.expires <= now()) return;
        return merge(guild, id, data, rows);
    }

    async function restore() {
        for (const name of await cache.listKeys()) {
            if (signal.aborted) break;
            if (!/^room-\d+$/.test(name)) continue;
            const id = name.slice(5);
            try {
                const data = await cache.read(name);
                if (!data || changed.has(id)) continue;
                const job = { guild: data.guild, removed: new Set(),
                    cancelled: scopes({ guild: data.guild, channelId: id, kind: 'chat' }).some(scope => invalidated.has(scope)) };
                loading.set(id, job);
                if (!await restoreOne(id,data,job) && !signal.aborted && !changed.has(id)) await cache.write(name,null);
            } catch (error) {
                warn(error);
                if (!signal.aborted && !changed.has(id)) await cache.write(name, null).catch(warn);
            }
            finally { loading.delete(id); }
        }
    }
    return { restore: () => restore().finally(() => { restoring = false; changed.clear(); invalidated.clear(); }), save, cancel, remove, drain: () => Promise.all([...writes.values()]) };
}

module.exports = { createContextCache };
