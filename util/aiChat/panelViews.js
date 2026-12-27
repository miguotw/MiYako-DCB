'use strict';

const { escapeMarkdown, MessageFlags, ComponentType: T, ButtonStyle: B } = require('discord.js');
const { modelRef, labels } = require('./models');
const { period, policy } = require('./ledger');

const modes = { normal: '正常參與', live: '僅參與即時對話', out: '完全退出' };
const kinds = { chat: '接話', learn: '自主學習', teach: '教導', recall: '撤回', reaction: '反應', cleanup: '整理', embedding: '向量' };
const row = (...components) => ({ type: T.ActionRow, components });
const button = (custom_id, label, style = B.Secondary) => ({ type: T.Button, label, custom_id, style });
const money = n => 'US$' + (n / 1e6).toFixed(6);
const stamp = n => '<t:' + Math.floor(n / 1000) + ':R>';

function card(color, title, sections, ...rows) {
    return panel(color, title, sections, null, ...rows);
}

function panel(color, title, sections, footer, ...rows) {
    const display = content => ({ type: T.TextDisplay, content });
    const components = [display('### 🤖 ┃ ' + title)];
    for (const [index, text] of [sections].flat().entries()) {
        if (index > 0 && index < 3) components.push({ type: T.Separator, divider: true });
        components.push(display(text));
    }
    components.push(...rows);
    if (footer) components.push({ type: T.Separator, divider: true }, display('-# ' + footer));
    return {
        flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] },
        components: [{ type: T.Container, accent_color: color, components }]
    };
}

const divider = () => ({ type: T.Separator, divider: true });
const textBlock = content => ({ type: T.TextDisplay, content });

function learningView(color, user, { notice, select, toggle, options, status, count, settings, duration, time }) {
    const mention = '<@' + user.id + '>';
    const name = user.username ?? 'MiYako';
    const title = escapeMarkdown(name);
    const sources = [
        '**學習來源說明**',
        '- 文字與預覽：一般文字、自訂表情名稱、貼圖名稱及網址預覽的標題與描述',
        '- 提及 ' + title + ' 的附件：標記 ' + mention + ' 的訊息中的圖片、文字檔及影片縮圖',
        '- 未提及 ' + title + ' 的附件：未標記 ' + mention + ' 的訊息中的圖片、文字檔及影片縮圖',
        options.previews === false && '> 舊頻道目前排除網址預覽，關閉再開啟此類即可納入。'
    ].filter(Boolean).join('\n');
    const progress = [
        '**學習進度 (' + status + ')**',
        '> 累計達到任一門檻後，系統會在下一輪檢查時評估是否開始學習。',
        '- 待學習訊息：`' + count + ' 則`',
        '- 數量門檻：`' + settings.learningMessageCount + ' 則`',
        '- 時間門檻：`' + duration + ' (且至少需 ' + settings.learningMinMessages + ' 則)`'
    ].join('\n');
    const channel = [
        notice, '**目前頻道**',
        '> 變更來源會清除本頻道待學習的訊息定位，保留已收錄的記憶。',
        '> 關閉所有來源會停止本頻道的自主學習。'
    ].filter(Boolean).join('\n');
    return panel(color, title + ' 自主學習設定',
        ['選擇 ' + mention + ' 在指定頻道可以學習的內容。', sources, progress], '更新於 ' + stamp(time),
        divider(), textBlock(channel), select, row(toggle('text','文字與預覽',options.text),
            toggle('tagged','提及 ' + name + ' 的附件',options.tagged),
            toggle('untagged','未提及 ' + name + ' 的附件',options.untagged)));
}

function memoryView(color, user, { notice, all, channel, total, index, size, searching, entry, select, navigation, actions, clear, time }) {
    const instructions = [
        '**功能說明**',
        '- 保護：避免選取的記憶被自動淘汰或由自主學習改寫，再次點擊可解除保護',
        '- 編輯：修改選取的記憶內容',
        '- 刪除：確認後移除選取的記憶',
        '- 清空本頻道記憶：確認後移除本頻道所有記憶（含已保護的記憶）及待學習訊息定位'
    ].join('\n');
    const summary = [notice,
        '**目前頻道**\n- 狀態：`已收錄 ' + all.length + ' 筆` | `已保護 ' + all.filter(m => m.pinned).length + ' 筆`'
    ].filter(Boolean).join('\n');
    const page = total ? ' (第 ' + (Math.floor(index / size) + 1) + '/' + Math.ceil(total / size) + ' 頁)' : '';
    const list = '**記憶清單' + page + '**' + (searching ? '\n- 搜尋結果：`' + total + ' 筆`' : '');
    const content = entry ? [
        '**記憶內容**', '```\n' + entry.summary.replace(/`(?=`)/g, '`\u200b') + '\n```',
        '- 狀態：`' + (entry.sources[0].kind === 'learn' ? '自主學習' : '成員教導') +
            '` | `' + (entry.pinned ? '已保護' : '未保護') + '`'
    ].join('\n') : (searching ? '沒有符合的記憶。' : '本頻道尚未收錄記憶。');
    return panel(color, escapeMarkdown(user.username ?? 'MiYako') + ' 群體記憶設定',
        ['查看及管理 <@' + user.id + '> 在指定頻道收錄的群體記憶。', instructions, summary], '更新於 ' + stamp(time),
        channel, divider(), textBlock(list), ...(select ? [select] : []), navigation,
        divider(), textBlock(content), actions, divider(), clear);
}

const triggers = {
    mention: ['僅限提及', '只回應直接標記 @Bot 的對話'],
    conversation: ['對話延續', '也回應對 {name} 的回覆及延續話題'],
    auto: ['自主接話', '也可主動加入一般對話']
};

function triggerView(color, user, notice, select, buttons, now) {
    const mention = '<@' + user.id + '>';
    const name = escapeMarkdown(user.username ?? 'MiYako');
    const intro = '選擇 ' + mention + ' 在指定頻道參與對話的方式。';
    const descriptions = [
        '**模式介紹**',
        ...Object.values(triggers).map(([label, text]) =>
            '- ' + label + '：' + text.replace('@Bot', mention).replace('{name}', () => name))
    ].join('\n');
    const channel = [
        notice, '**目前頻道**',
        '> 切換模式會清空本頻道的短期上下文。',
        '> 選擇「僅限提及」也會暫停自主學習與上下文恢復，並清除待學習訊息定位。'
    ].filter(Boolean).join('\n');
    return panel(color, name + ' 接話模式設定',
        [intro, descriptions, channel], '更新於 ' + stamp(now), select, buttons);
}

function modeLabel(state, channel) {
    if (!channel || !state?.channels.includes(channel)) return '接話模式依頻道設定';
    return '接話模式：' + triggers[require('./learningOptions').triggerFor(state, channel)][0];
}

function summarize(ledger, settings, health, now, verified = new Set()) {
    const { day, month, days } = period(now);
    const all = Object.values(ledger?.entries ?? {});
    const unresolved = all.filter(e => e.pending);
    const entries = all.filter(e => e.month === month);
    const budget = Math.round(settings.monthlyUsd * 1e6);
    let amount = 0, special = 0, today = 0, unknown = 0, failures = 0, fallback = 0, requests = 0;
    for (const entry of entries) {
        amount += entry.amount;
        if (entry.special) special += entry.amount;
        else if (entry.day === day) today += entry.amount;
        if (entry.pending) unknown++;
        for (const attempt of entry.attempts ?? []) {
            requests++;
            if (!attempt.success) failures++;
            if (attempt.fallback) fallback++;
        }
    }
    const daily = Math.floor((budget - 100000 - amount + special + today) * 1.5 / days);
    const rules = policy(amount, budget);
    const alarms = [];
    const refs = [settings.primaryModel, settings.fallbackModel].map(modelRef);
    const models = refs.map(ref => ref.key);
    const providers = [...new Set([...refs, modelRef(settings.embeddingModel)].filter(ref => ref.model).map(ref => ref.provider))];
    if (!providers.length) providers.push(refs[0].provider);
    const failed = [...new Set(models.filter(m => m && health.has(m)))];
    const embedding = modelRef(settings.embeddingModel);
    const vectorFault = embedding.model && health.has(embedding.key);
    const recovery = [...new Set([...failed, ...(vectorFault ? [embedding.key] : [])])].map(m => health.get(m).until);
    if (failed.length) alarms.push(models.every(key => failed.includes(key)) ? '主備模型皆故障'
        : failed.includes(models[0]) ? '主要模型故障' : '備用模型故障');
    if (vectorFault) alarms.push('向量模型故障');
    if (rules.exhausted) alarms.push('月額用完');
    else if (amount - special >= budget - 100000) alarms.push('僅剩撤回專款');
    else if (today >= daily) alarms.push('日額用完');
    else if (rules.notify) alarms.push('月預算達 ' + (rules.directOnly ? 95 : rules.lowCost ? 90 : rules.probability < 1 ? 80 : 70) + '%');
    if (unresolved.some(e => !Number.isFinite(e.time) || now - e.time >= 180000)) alarms.push('有未結預留');
    const reset = Date.parse(day + 'T04:00:00+08:00') + 86400000;
    const monthly = Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 1) - 4 * 3600000;
    const resetHint = alarms.includes('日額用完') ? ' · 日額重置 ' + stamp(reset)
        : alarms.some(a => ['月額用完','僅剩撤回專款'].includes(a)) ? ' · 月額重置 ' + stamp(monthly) : '';
    const retry = recovery.length ? '，' + (Math.min(...recovery) > now ? stamp(Math.min(...recovery)) : '下一次請求') + '可重試' : '';
    return { unresolved, mode: '接話模式由各伺服器設定', pendingTotal: unresolved.length,
        pendingAmount: unresolved.reduce((sum, e) => sum + e.amount, 0), entries, day, now, paused: ledger?.paused ?? [], budget, amount, unknown, failures, fallback, requests,
        alarms, reset, monthly, retryNotice: retry, retry: retry + resetHint, providers, chatProviders: refs.filter(r => r.model).map(r => r.provider),
        models: [...refs, embedding].map(({ model, key, provider }, index) =>
            !model ? '未設定' : labels[provider] + ' ・ ' + model + (ledger?.paused?.includes('provider-' + provider)
                || (index === 2 && ledger?.paused?.includes('kind-embedding')) ? '（已暫停）' : health.has(key) ? '（故障）' : verified.has(key) ? '（正常）' : '（未確認）')) };
}

function guildView(color, guild, state, stats, token, unavailable = [], memory = false, settings = {}, names = new Map(), candidates = [], page = 0, { username = 'MiYako', id: botId }) {
    const name = escapeMarkdown(username);
    const entries = stats.entries.filter(e => e.account.split('-')[0] === guild && e.count);
    const count = (kind, channel) => {
        const items = entries.filter(e => e.kind === kind && (!channel || e.channel === channel));
        return [items.filter(e => e.day === stats.day).length, items.length];
    };
    const [d, m] = count('chat');
    const [bd, bm] = count('learn');
    const paused = stats.paused.includes('guild-' + guild);
    const managed = stats.paused.includes('ownerGuild-' + guild);
    const global = stats.paused.includes('global') || (stats.chatProviders.length > 0 && stats.chatProviders.every(p => stats.paused.includes('provider-' + p)));
    const { triggerFor } = require('./learningOptions');
    const code = text => '`' + text + '`';
    const lines = state.channels.map(c => '- <#' + c + '>：' + [
        triggers[triggerFor(state,c)][0] + ' ' + count('chat', c).join('/') + ' 則',
        '已學習 ' + count('learn', c).join('/') + ' 則'
    ].map(code).join(' | ') + (state.learning?.[c]?.retry > stats.now ? ' · 自主學習退避中' : '') +
        (unavailable.includes(c) ? ' · 無法存取' : ''));
    const prefix = 'ai_admin:' + token + ':';
    const pages = Math.max(1, Math.ceil(candidates.length / 25));
    const select = (action, placeholder, options, empty) => row({
        type: T.StringSelect, custom_id: prefix + action, disabled: !options.length,
        placeholder: options.length ? placeholder : empty,
        options: options.length ? options : [{ label: empty, value: 'empty' }]
    });
    const full = state.channels.length >= 3;
    const available = full ? [] : candidates.slice(page * 25, page * 25 + 25);
    return panel(color, name + ' AI 群友管理', [
        ['讓 <@' + botId + '> 在指定頻道參與對話。\n你可以為每個頻道設定接話模式、自主學習來源，並管理群體記憶。',
        [paused && '本服暫停', managed && '擁有者已暫停本服', global && '全域或供應商暫停'].filter(Boolean).join(' · '),
        stats.alarms.filter(a => !/預算|未結/.test(a)).join('、') + stats.retryNotice,
        stats.paused.filter(s => s.startsWith('kind-')).map(s => kinds[s.slice(5)] + '暫停').join('、'),
        ].filter(Boolean).join('\n'),
        ['**已啟用頻道 (今日/本月)**', '> 最多可以啟用 3 個頻道', ...(lines.length ? lines : ['尚未啟用頻道'])].join('\n'),
        ['**已使用額度 (今日/本月)**', '- 對話：' + code(d + '/50') + ' | ' + code(m + '/1,000'),
            '- 學習：' + code(bd + '/3') + ' | ' + code(bm + '/75')].join('\n')
    ], '更新於 ' + stamp(stats.now),
    { type: T.Separator, divider: true },
    { type: T.TextDisplay, content: ['**距額度重置**',
        '- 今日：將於 ' + stamp(stats.reset) + ' 後重置', '- 本月：將於 ' + stamp(stats.monthly) + ' 後重置'].join('\n') },
    { type: T.Separator, divider: true },
    { type: T.TextDisplay, content: '**頻道設定**\n> 本功能與「關鍵字回應」不相容，啟用後將停用該頻道的「關鍵字回應」功能。' },
    select('add', '選擇啟用文字頻道' + (pages > 1 ? '（' + (page + 1) + '/' + pages + '）' : ''), available,
        full ? '已達 3 個頻道上限' : '沒有可啟用的文字頻道'),
    ...(!full && pages > 1 ? [row(
        { ...button(prefix + 'page-' + (page - 1), '上一頁'), disabled: page === 0 },
        { ...button(prefix + 'page-' + (page + 1), '下一頁'), disabled: page + 1 >= pages })] : []),
    select('remove', '移除已啟用的頻道', state.channels.map(id => ({
        label: ('#' + (names.get(id) || id)).slice(0,100), value: id
    })), '尚未啟用頻道'),
    row(
        { ...button(prefix + 'trigger', '接話模式設定'), disabled: !state.channels.length },
        ...(settings.learningEnabled ? [{ ...button(prefix + 'learning', '自主學習設定'), disabled: !state.channels.length }] : []),
        ...(memory ? [{ ...button(prefix + 'memories', '群體記憶設定'), disabled: !state.channels.length }] : []),
    ),
    { type: T.Separator, divider: true },
    row(button(prefix + (paused ? 'resume' : 'pause'), paused ? '恢復本服' : '暫停本伺服器', B.Primary),
        button(prefix + 'refresh', '重新整理')));
}

function personalView(color, token, mode, status = '正式聊天與教導尚未開放。', memory = false, notice) {
    const prefix = 'ai_self:' + token + ':';
    return panel(color, '我的 AI 隱私', [
        ...(notice ? [notice] : []),
        '**目前模式**：' + modes[mode] + '\n切換模式會保留既有資料。',
        '**正常參與**｜參與即時對話與自主學習\n**僅參與即時對話**｜' + (memory ? '自然教導不保存，可右鍵「教導 AI」單次確認' : '不參與自主學習') + '\n**完全退出**｜不參與對話或學習'
    ], status,
        row(...Object.entries(modes).map(([key, label]) => button(prefix + key, label, key === mode ? B.Primary : B.Secondary))),
        row(...(memory ? [button(prefix + 'memories', '我的教導')] : []), button(prefix + 'erase', '僅刪除我的資料…', B.Danger), button(prefix + 'leave', '刪除並退出學習…', B.Danger)));
}

function ownerView(color, stats, total, channels, queue, token) {
    const prefix = 'ai_owner:' + token + ':';
    const operation = scope => (stats.paused.includes(scope) ? 'resume-' : 'pause-') + scope;
    const toggle = (scope, label) => button(prefix + operation(scope), (stats.paused.includes(scope) ? '恢復' : '暫停') + label, B.Primary);
    return panel(color, 'AI 群友 · 擁有者', [
        stats.mode
            + '\n跨期未結｜' + stats.pendingTotal + ' 筆 ・ ' + money(stats.pendingAmount),
        '**服務範圍**：' + total + ' 個伺服器 ・ ' + channels + ' 個頻道\n**工作佇列**：執行中 ' + queue.active + ' ・ 等候中 ' + queue.pending,
        '**模型狀態**\n主要模型｜' + stats.models[0] + '\n備用模型｜' + stats.models[1] + '\n向量模型｜' + stats.models[2],
        '**本月用量**\n預估費用（含預留）｜' + money(stats.amount) + ' / ' + money(stats.budget) +
            '\n請求 ' + stats.requests + ' ・ 失敗 ' + stats.failures + ' ・ 備用 ' + stats.fallback + ' ・ 未結 ' + stats.unknown,
        '**暫停範圍**：' + (stats.paused.join('、').slice(0, 500) || '無') +
            '\n**服務警示**：' + (stats.alarms.join('、') || '無') + stats.retry
    ], '更新於 ' + stamp(stats.now), row(toggle('global', '全部'), ...stats.providers.map(p => toggle('provider-' + p, labels[p]))),
    row(button(prefix + 'guild', '指定伺服器'), button(prefix + 'cost', '費用明細'), button(prefix + 'refresh', '刷新')),
    row({ type: T.StringSelect, custom_id: prefix + 'kind', placeholder: '切換工作類別',
        options: Object.entries(kinds).map(([value, label]) => ({ value: operation('kind-' + value), label:
            (stats.paused.includes('kind-' + value) ? '恢復' : '暫停') + label })) }));
}

function details(stats) {
    const groups = new Map();
    for (const e of stats.entries) {
        const add = (model, amount, provider = e.provider, attempt) => {
            const base = [e.account.split('-')[0], e.channel, labels[provider] ?? provider, kinds[e.kind]].join(' · ');
            const key = base + ' · ' + model;
            const group = groups.get(key) ?? { amount: 0, input: 0, output: 0, cached: 0, missing: false };
            group.amount += amount;
            for (const field of ['input', 'output', 'cached']) {
                if (Number.isSafeInteger(attempt?.[field])) group[field] += attempt[field];
                else group.missing = true;
            }
            groups.set(key, group);
        };
        if (e.pending || !e.attempts?.length) add(e.pending ? '未結' : '未分類', e.amount);
        else for (const a of e.attempts) add(a.model + (a.estimated ? '（用量估算）' : ''), a.amount ?? 0, a.provider, a);
    }
    return [...(stats.unresolved ?? []).filter(e => !stats.entries.includes(e)).map(e =>
        e.month + " · 前期未結 · " + (labels[e.provider] ?? e.provider) + "　" + money(e.amount)),
    ...[...groups].map(([key, value]) => key + '　' + money(value.amount)
        + (value.missing ? ' · 用量不詳' : ' · 輸入／輸出／快取 ' + [value.input, value.output, value.cached].join('／')))];
}

module.exports = { learningView, memoryView, triggerView, panel, stamp, triggers, modeLabel, summarize, guildView, ownerView, personalView, details, modes, kinds, card, button, row };
