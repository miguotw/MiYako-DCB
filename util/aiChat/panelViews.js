'use strict';

const { MessageFlags, ComponentType: T, ButtonStyle: B, ChannelType } = require('discord.js');
const { modelRef, labels, operatingMode } = require('./models');
const { period, policy } = require('./ledger');

const reports = { privacy: '隱私疑慮', controls: '面板操作異常', other: '其他 AI 問題' };
const modes = { normal: '正常參與', live: '僅參與即時對話', out: '完全退出' };
const kinds = { chat: '接話', learn: '背景學習', teach: '教導', recall: '撤回', reaction: '反應', cleanup: '整理', embedding: '向量' };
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

function modeLabel(settings, guild) {
    const mode = operatingMode(settings);
    const trigger = { conversation: '提及、回覆及延續', auto: '含自主接話' }[settings.chatTrigger] ?? '僅 @Bot';
    if (mode === 'trial' && (!guild || guild === settings.trialGuildId)) {
        const who = settings.trialUserIds?.length ? '驗收名單' : '僅擁有者';
        return '驗收中（' + who + ' · ' + trigger + '）';
    }
    if (mode === 'live' && (!guild || guild === settings.liveGuildId)) return '受控聊天（授權成員 · ' + trigger + '）';
    return '僅面板 · 即時聊天尚未開放';
}

function summarize(ledger, settings, health, now, verified = new Set()) {
    const { day, month, days } = period(now);
    const all = Object.values(ledger?.entries ?? {});
    const trialSpent = (ledger?.archivedTrial ?? 0) + all.filter(e => e.trial).reduce((sum, e) => sum + e.amount, 0);
    const trialLimit = Math.round((settings.trialBudgetUsd ?? 0.1) * 1e6);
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
    if (operatingMode(settings) === 'trial' && trialSpent >= trialLimit) alarms.push('驗收預算用完');
    const reset = Date.parse(day + 'T04:00:00+08:00') + 86400000;
    const monthly = Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 1) - 4 * 3600000;
    const resetHint = alarms.includes('日額用完') ? ' · 日額重置 ' + stamp(reset)
        : alarms.some(a => ['月額用完','僅剩撤回專款'].includes(a)) ? ' · 月額重置 ' + stamp(monthly) : '';
    const retry = recovery.length ? '，' + (Math.min(...recovery) > now ? stamp(Math.min(...recovery)) : '下一次請求') + '可重試' : '';
    return { unresolved, mode: modeLabel(settings), trialSpent, trialLimit, pendingTotal: unresolved.length,
        pendingAmount: unresolved.reduce((sum, e) => sum + e.amount, 0), entries, day, now, paused: ledger?.paused ?? [], budget, amount, unknown, failures, fallback, requests,
        alarms, retry: retry + resetHint, providers, chatProviders: refs.filter(r => r.model).map(r => r.provider),
        models: [...refs, embedding].map(({ model, key, provider }, index) =>
            !model ? '未設定' : labels[provider] + ' ・ ' + model + (ledger?.paused?.includes('provider-' + provider)
                || (index === 2 && ledger?.paused?.includes('kind-embedding')) ? '（已暫停）' : health.has(key) ? '（故障）' : verified.has(key) ? '（正常）' : '（未確認）')) };
}

function guildView(color, guild, state, stats, token, unavailable = [], status = '即時聊天尚未開放', memory = false, settings = {}) {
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
    function progress(channel) {
        const batch = state.learning?.[channel];
        if (!batch) return '';
        const due = require('./learning').ready(batch, stats.now, settings);
        const status = batch.retry > stats.now ? '退避中' : due ? '已達門檻' : '累積中';
        return ' · ' + (batch.mode === 'collect' ? '定位驗收' : '自動學習') + ' ' + batch.items.length + ' 則（' + status + '）';
    }
    const lines = state.channels.map(c => '<#' + c + '>　接話 ' + count('chat', c).join('／') +
        ' · 學習 ' + count('learn', c).join('／') + progress(c) + (unavailable.includes(c) ? ' · 無法存取' : ''));
    const prefix = 'ai_admin:' + token + ':';
    const select = (action, placeholder) => row({ type: T.ChannelSelect, channel_types: [ChannelType.GuildText],
        custom_id: prefix + action, placeholder, min_values: 1, max_values: 1 });
    return panel(color, 'AI 群友管理', [
        [[paused && '本服暫停', managed && '擁有者已暫停本服', global && '全域或供應商暫停', status].filter(Boolean).join(' · '),
        stats.alarms.filter(a => !/預算|未結/.test(a)).join('、') + stats.retry,
        stats.paused.filter(s => s.startsWith('kind-')).map(s => kinds[s.slice(5)] + '暫停').join('、'),
        ].filter(Boolean).join('\n'),
        ['**啟用頻道（' + state.channels.length + '/3）**', ...(lines.length ? lines : ['尚未啟用頻道'])].join('\n'),
        ['**使用額度（今日／本月）**', '接話｜' + d + '/50 ・ ' + m + '/1,000',
            '背景學習｜' + bd + '/3 ・ ' + bm + '/75', '> 啟用後，該頻道將停止關鍵字回應。移除面板不影響頻道設定。'].join('\n')
    ], '台灣時間每日及每月 1 日 04:00 重置 ・ 更新於 ' + stamp(stats.now), select('add', '啟用文字頻道'), select('remove', '移除指定頻道…'),
    row(button(prefix + (paused ? 'resume' : 'pause'), paused ? '恢復本服' : '暫停本服', B.Primary),
        button(prefix + 'refresh', '重新整理'), button(prefix + 'reports', '問題回報'), ...(memory ? [button(prefix + 'memories', '群體記憶')] : []), button(prefix + 'delete', '移除面板…', B.Danger)));
}

function personalView(color, token, mode, status = '正式聊天與教導尚未開放。', memory = false, notice) {
    const prefix = 'ai_self:' + token + ':';
    return panel(color, '我的 AI 隱私', [
        ...(notice ? [notice] : []),
        '**目前模式**：' + modes[mode] + '\n切換模式會保留既有資料。',
        '**正常參與**｜參與即時對話與群體學習\n**僅參與即時對話**｜' + (memory ? '自然教導不保存，可右鍵「教導 AI」單次確認' : '不參與自動學習') + '\n**完全退出**｜不參與對話或學習'
    ], status,
        row(...Object.entries(modes).map(([key, label]) => button(prefix + key, label, key === mode ? B.Primary : B.Secondary))),
        row(...(memory ? [button(prefix + 'memories', '我的教導')] : []), button(prefix + 'erase', '僅刪除我的資料…', B.Danger), button(prefix + 'leave', '刪除並退出學習…', B.Danger)),
        row({ type: T.StringSelect, custom_id: prefix + 'report', placeholder: '向本服管理員匿名回報（僅記錄類別）',
            options: Object.entries(reports).map(([value, label]) => ({ value, label })) }));
}

function ownerView(color, stats, total, channels, queue, token) {
    const prefix = 'ai_owner:' + token + ':';
    const operation = scope => (stats.paused.includes(scope) ? 'resume-' : 'pause-') + scope;
    const toggle = (scope, label) => button(prefix + operation(scope), (stats.paused.includes(scope) ? '恢復' : '暫停') + label, B.Primary);
    return panel(color, 'AI 群友 · 擁有者', [
        stats.mode + '\n驗收累計（含預留）｜' + money(stats.trialSpent) + ' / ' + money(stats.trialLimit)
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

module.exports = { modeLabel, reports, summarize, guildView, ownerView, personalView, details, modes, kinds, card, button, row };
