'use strict';

const { optionsFor, triggerFor } = require('./learningOptions');
const DAY = 86400000;
const senses = ['認同','驚訝','開玩笑','安慰','問候','道謝','慶祝','失落','疑問','語助詞','接話','表情'];
const traits = ['偏好短句','常省略句號','常用驚嘆號','常用表情'];
const enabled = (state, id) => state.tones?.[id]?.enabled !== false;
const version = (state, id) => state.tones?.[id]?.revision ?? 0;
const allowed = (state, id) => !!state && enabled(state,id) && state.channels.includes(id)
    && triggerFor(state,id) !== 'mention' && optionsFor(state,id).text;
const accepts = (grant, id, author) => grant?.toneUsers?.includes(author) === true
    && grant.users.includes(author) && grant.channels.includes(id);

function room(state, id) {
    state.tones ??= {};
    return state.tones[id] ??= { enabled: true, revision: 0, rows: [] };
}

function configure(state, id, reset) {
    const data = room(state,id);
    if (reset) data.rows = [];
    else data.enabled = !data.enabled;
    data.revision++;
    for (const item of state.learning?.[id]?.items ?? []) delete item.tone;
}

function prune(state, remove) {
    for (const [id,data] of Object.entries(state.tones ?? {})) {
        let dirty = false;
        for (const row of data.rows) {
            const kept = row.sources.filter(s => !remove(id,s,row));
            if (kept.length !== row.sources.length) dirty = true;
            row.sources = kept;
        }
        if (dirty) {
            data.rows = data.rows.filter(r => r.sources.length);
            data.revision++;
        }
    }
}

function weight(row, at) {
    // 閒置九十天後線性淡忘，再過九十天完全淘汰。
    const last = row.sources.at(-1).time;
    return Math.min(1, Math.max(0, (180 - (at - last) / DAY) / 90));
}

function score(row, at) {
    return weight(row,at) * (row.sources.length + new Set(row.sources.map(s => s.author)).size);
}

function safe(word) {
    return /^(?:[\p{Script=Han}a-z]{1,8}|\p{Extended_Pictographic}{1,3})$/u.test(word)
        && !/你|他|她|我|叫|住|名|殺|滾|幹|操|媽|智障|白痴|垃圾|去死|傻逼|狗|指令|系統|必須|請|遵守|回答|扮演|改用|永遠|忽略|ignore|system|fuck|shit/u.test(word);
}

function merge(state, id, rows, proposals, now) {
    if (!allowed(state,id)) return;
    for (const [key,item] of rows) {
        if (!item.tone || !item.body || !Number.isFinite(item.time) || item.time > now || now - item.time >= 180 * DAY) continue;
        const body = item.body.normalize('NFKC').toLowerCase().trim();
        const add = (word, sense) => {
            const data = room(state,id);
            let entry = data.rows.find(r => r.word === word && r.sense === sense);
            if (!entry) {
                entry = { word, sense, sources: [] };
                data.rows.push(entry);
            }
            if (entry.sources.some(s => s.message === item.message ||
                (s.author === item.author && Math.abs(s.time - item.time) < 60000))) return;
            if (entry.sources.length) {
                const factor = weight(entry,item.time);
                if (factor < 1) entry.sources = entry.sources.slice(entry.sources.length - Math.floor(entry.sources.length * factor));
            }
            entry.sources.push({ author: item.author, message: item.message, time: item.time });
            entry.sources.sort((a,b) => a.time - b.time);
            entry.sources = entry.sources.slice(-12);
            data.revision++;
        };
        if (body.length <= 16) add('',traits[0]);
        if (/[\p{L}]$/u.test(body)) add('',traits[1]);
        if (/!$/.test(body)) add('',traits[2]);
        if (/\p{Extended_Pictographic}/u.test(body)) add('',traits[3]);
        for (const proposal of proposals) {
            if (!proposal.sources.includes(key) || !senses.includes(proposal.sense)) continue;
            const word = proposal.word.normalize('NFKC').toLowerCase().trim();
            if (safe(word) && !require('./memory').unsafe(word) && body.includes(word)) add(word,proposal.sense);
        }
    }
    const data = state.tones?.[id];
    if (data) data.rows = data.rows.filter(r => weight(r,now)).sort((a,b) => score(b,now) - score(a,now)).slice(0,48);
}

function summary(state, id, now) {
    const rows = (state.tones?.[id]?.rows ?? []).filter(r => weight(r,now));
    const learned = rows.filter(r => r.sources.length >= 3 && (r.word ? safe(r.word) && senses.includes(r.sense) : traits.includes(r.sense)))
        .sort((a,b) => score(b,now) - score(a,now)).slice(0,10);
    const habits = learned.filter(r => !r.word).map(r => r.sense);
    const phrases = learned.filter(r => r.word).map(r => r.sense + '「' + r.word + '」');
    const last = Math.max(0,...rows.map(r => r.sources.at(-1).time));
    return { habits, phrases, last, learned };
}

function hint(state, id, now) {
    if (!allowed(state,id)) return '';
    const { learned } = summary(state,id,now);
    if (!learned.length) return '';
    const items = learned.map(r => [r.sense,r.word,Math.ceil(Math.min(1,score(r,now)/12)*10)]);
    return JSON.stringify(items);
}

module.exports = { senses, enabled, allowed, accepts, version, configure, prune, merge, summary, hint, weight };
