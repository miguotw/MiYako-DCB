'use strict';

const { escapeMarkdown, MessageFlags, ComponentType: T, ButtonStyle: B } = require('discord.js');
const { modelRef, labels } = require('./models');
const { period, policy } = require('./ledger');

const modes = { normal: '完全參與', live: '即時對話', out: '完全退出' };
const kinds = { chat: '接話', learn: '學習', teach: '教導', recall: '撤回', reaction: '反應', cleanup: '整理', embedding: '向量' };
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

function toneView(color, user, { base, select, channel, confirm, summary, enabled, reason, time }) {
    const code = text => "`" + text + "`";
    const name = escapeMarkdown(user.username || 'MiYako');
    const footer = '更新於 ' + stamp(time);
    if (confirm) return panel(color, name + ' 確認重置群體語氣', [
        '確定要重置 <#' + channel + '> 的群體語氣嗎？',
        '**影響範圍**\n- 清除本頻道的語氣摘要及累積紀錄\n- 保留群體記憶、學習設定及原始人格\n> 重置後無法復原'
    ], footer, row(button(base + 'confirm','確認重置',B.Danger),button(base + 'cancel','取消')));
    const { last, habits, phrases, learned } = summary;
    const status = reason ? '已暫停（' + reason + '）' : learned.length ? '已套用' : last ? '累積中' : '尚無資料';
    const details = learned.length ? [
        '- 說話風格：' + ([...new Set(learned.filter(r => r.word).map(r => r.sense))].join('、') || '尚無資料'),
        '- 常用詞彙：' + (learned.filter(r => r.word).map(r => code(r.word)).join(' | ') || '尚無資料'),
        '- 表達習慣：' + (habits.join('、') || '尚無資料'),
        '- 群體用語：' + (phrases.join('、') || '尚無資料')
    ].join('\n') : '尚未學會固定的說話習慣。';
    return panel(color,name + ' 群體語氣設定',[
        '查看 <@' + user.id + '> 在指定頻道逐漸學會的說話習慣。','**目前頻道**'
    ],footer,select,textBlock('- 適應狀態：' + code(status) + '\n- 上次學習：' + (last ? stamp(last) : '尚無資料')),
    divider(),textBlock('**語氣摘要**\n' + details),divider(),
    textBlock('**語氣管理**\n> 停用後停止學習及套用群體語氣，保留既有語氣資料。\n> 重置只會清除本頻道的語氣資料，保留群體記憶及原始人格。'),
    row(button(base + 'toggle','群體語氣',enabled ? B.Success : B.Secondary),
        { ...button(base + 'reset','重置群體語氣',B.Danger), disabled: !last },button(base + 'refresh','重新整理')));
}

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
        '> 關閉所有來源會停止本頻道的學習。'
    ].filter(Boolean).join('\n');
    return panel(color, title + ' 學習設定',
        ['選擇 ' + mention + ' 在指定頻道可以學習的內容。', sources, progress], '更新於 ' + stamp(time),
        divider(), textBlock(channel), select, row(toggle('text','文字與預覽',options.text),
            toggle('tagged','提及 ' + name + ' 的附件',options.tagged),
            toggle('untagged','未提及 ' + name + ' 的附件',options.untagged)));
}

const summaryBlock = summary => '```\n' + summary.replace(/`(?=`)/g, '`\u200b') + '\n```';

function confirmationView(color, user, { title, intro, details, prefix, remove, reset, time }) {
    const label = remove ? '確認移除' : reset ? '確認清空' : '確認刪除';
    return panel(color, personalTitle(user,title),[intro,details], '更新於 ' + stamp(time),
        row(button(prefix + (remove ? 'confirm' : 'mConfirm'),label,B.Danger),
            button(prefix + (remove ? 'cancel' : 'mBack'),'取消')));
}

function removeView(color, user, channel, prefix, time) {
    return confirmationView(color,user,{ title: '確認移除頻道', intro: '確定要停用 <#' + channel + '> 的 AI 群友功能嗎？',
        details: '**影響範圍**\n- 停止對話與學習，恢復原有的關鍵字回應規則\n- 清除短期上下文、待學習訊息定位及群體語氣\n- 已收錄的群體記憶依原有規則保留',
        prefix, remove: true, time });
}

function memoryConfirmView(color, user, channel, prefix, reset, count, entry, time) {
    const title = reset ? '確認清空記憶' : '確認刪除記憶';
    const intro = '確定要' + (reset ? '清空 <#' + channel + '> 的全部 ' + count + ' 筆記憶' : '刪除 <#' + channel + '> 的這筆記憶') + '嗎？';
    const details = reset ? '**影響範圍**\n- 清除所有記憶，包含已保護的記憶\n- 清除群體語氣及待學習訊息定位'
        : '**記憶內容**\n' + summaryBlock(entry.summary) + (entry.pinned ? '\n- 狀態：已保護' : '');
    return confirmationView(color,user,{ title, intro, details: details + '\n> 刪除後相關資料將無法復原', prefix, reset, time });
}

function memoryView(color, user, { notice, all, channel, total, index, size, searching, entry, select, navigation, actions, clear, time }) {
    const instructions = [
        '**功能說明**',
        '- 保護：避免選取的記憶被自動淘汰或在學習時被改寫，再次點擊可解除保護',
        '- 編輯：修改選取的記憶內容',
        '- 刪除：確認後移除選取的記憶',
        '- 清空本頻道記憶：確認後移除本頻道所有記憶（含已保護的記憶）、群體語氣及待學習訊息定位'
    ].join('\n');
    const summary = [notice,
        '**目前頻道**\n- 狀態：`已收錄 ' + all.length + ' 筆` | `已保護 ' + all.filter(m => m.pinned).length + ' 筆`'
    ].filter(Boolean).join('\n');
    const page = total ? ' (第 ' + (Math.floor(index / size) + 1) + '/' + Math.ceil(total / size) + ' 頁)' : '';
    const list = '**記憶清單' + page + '**' + (searching ? '\n- 搜尋結果：`' + total + ' 筆`' : '');
    const content = entry ? [
        '**記憶內容**', summaryBlock(entry.summary),
        '- 狀態：`' + (entry.sources[0].kind === 'learn' ? '學習' : '成員教導') +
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
        '> 選擇「僅限提及」也會暫停學習與上下文恢復，並清除待學習訊息定位。'
    ].filter(Boolean).join('\n');
    return panel(color, name + ' 接話模式設定',
        [intro, descriptions, channel], '更新於 ' + stamp(now), select, buttons);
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
    ].map(code).join(' | ') + (state.learning?.[c]?.retry > stats.now ? ' · 學習退避中' : '') +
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
        ['讓 <@' + botId + '> 在指定頻道參與對話。\n你可以為每個頻道設定接話模式、學習來源，並管理群體記憶。',
        [paused && '本服暫停', managed && '擁有者已暫停本服', global && '全域或供應商暫停'].filter(Boolean).join(' · '),
        stats.alarms.filter(a => !/預算|未結/.test(a)).join('、') + stats.retryNotice,
        stats.paused.filter(s => s.startsWith('kind-')).map(s => kinds[s.slice(5)] + '暫停').join('、'),
        ].filter(Boolean).join('\n'),
        ['**已啟用頻道 (今日/本月)**', '> 目前最多可以啟用 3 個頻道。', ...(lines.length ? lines : ['尚未啟用頻道'])].join('\n'),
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
        ...(settings.learningEnabled ? [{ ...button(prefix + 'learning', '學習設定'), disabled: !state.channels.length }] : []),
        ...(memory ? [{ ...button(prefix + 'memories', '群體記憶設定'), disabled: !state.channels.length }] : []),
        ...(memory && settings.learningEnabled ? [{ ...button(prefix + 'tone','群體語氣設定'), disabled: !state.channels.length }] : []),
    ),
    { type: T.Separator, divider: true },
    row(button(prefix + (paused ? 'resume' : 'pause'), paused ? '恢復本服' : '暫停本伺服器', B.Primary),
        button(prefix + 'refresh', '重新整理')));
}

const personalTitle = (user, title) => escapeMarkdown(user.username ?? 'MiYako') + ' ' + title;

function personalView(color, user, { token, mode, memory, notice, time, select }) {
    const prefix = 'ai_self:' + token + ':';
    const intro = '選擇你在指定頻道與 <@' + user.id + '> 互動的方式。';
    const explanation = [
        '**模式說明**',
        '- 完全參與：參與即時對話' + (memory ? '，允許教導、群體記憶及語氣學習' : ''),
        '- 即時對話：不參與學習' + (memory ? '，可透過右鍵或 /ai-teach 單次授權' : ''),
        '- 完全退出：不參與即時對話、教導或學習'
    ].join('\n');
    const current = [notice, '**目前頻道**', !select && '目前沒有可用的 AI 頻道。', '> 切換模式會保留已收錄的記憶'].filter(Boolean).join('\n');
    const teaching = ['**我的教導**',
        memory ? '> 查看你在本頻道參與建立的群體記憶，並撤銷你對個別記憶的貢獻。' : '> 群體記憶尚未啟用，無法使用教導功能。'
    ].join('\n');
    return panel(color, personalTitle(user,'我的 AI 隱私'), [intro, explanation, current], '更新於 ' + stamp(time),
        ...(select ? [select,row(...Object.entries(modes).map(([key, label]) => button(prefix + key, label, key === mode ? B.Success : B.Secondary)))] : []),
        divider(), textBlock(teaching), ...(memory && select ? [row(button(prefix + 'memories', '我的教導'))] : []),
        divider(), textBlock('**個人資料管理**\n> 刪除後相關資料將無法復原'),
        row({ ...button(prefix + 'eraseHere','刪除本頻道資料',B.Danger),disabled:!select },button(prefix + 'erase','刪除本伺服器資料',B.Danger)));
}

function contributionsView(color, user, { entry, total, index, size, select, controls, key, notice, time }) {
    const page = total ? ' (第 ' + (Math.floor(index / size) + 1) + '/' + Math.ceil(total / size) + ' 頁)' : '';
    const list = [notice, '**教導清單' + page + '**', !entry && '目前沒有你參與建立的群體記憶。'].filter(Boolean).join('\n');
    const back = button(key + 'home', '返回隱私設定');
    return panel(color, personalTitle(user,'我的教導'),
        ['查看你在本頻道參與建立的群體記憶。', list], '更新於 ' + stamp(time),
        ...(entry ? [select, row(...controls), divider(), textBlock([
            '**記憶內容**', summaryBlock(entry.summary),
            '- 來源：<#' + entry.sources[0].channel + '> | `' + (entry.pinned ? '已保護' : '未保護') + '`'
        ].join('\n')), divider(), textBlock('**撤銷說明**\n> 只撤銷你對這筆記憶的貢獻，若該記憶仍有其他來源，記憶可能以其他形式保留。'),
        row(button(key + 'mRevoke', '撤銷我的貢獻', B.Danger), back)] : [row(back)]));
}

function eraseView(color, user, prefix, channel) {
    return card(color, personalTitle(user,'確認刪除'), [channel ? '僅刪除你在 <#' + channel + '> 的資料。' : '刪除你在本伺服器所有頻道的資料。',
        '**刪除我的資料**\n- 清除可識別的個人使用紀錄，撤銷你對群體記憶的貢獻\n- 保留原有隱私模式\n> 刪除後無法復原'],
    row(button(prefix + 'confirm', '確認刪除', B.Danger), button(prefix + 'home', '取消')));
}

function consentView(color, user, prefix, expires) {
    return panel(color, personalTitle(user,'單次教導確認'), [
        '你目前選擇「即時對話」，是否允許 <@' + user.id + '> 學習這則訊息？',
        '**授權範圍**\n- 僅將你選取的訊息送交模型審核\n- 通過後保存摘要及來源定位，供本頻道使用\n> 本次授權不會變更你的隱私模式'
    ], '確認期限至 ' + stamp(expires),
    row(button(prefix + 'agree', '同意這一次', B.Primary), button(prefix + 'cancel', '取消')));
}

function resultView(color, user, prefix, answer, time) {
    return panel(color, personalTitle(user,'教導結果'), answer, '更新於 ' + stamp(time), divider(),
        row(button(prefix + 'memories', '我的教導'), button(prefix + 'home', '返回隱私設定')));
}

const workDescriptions = {
    chat: '回應提及、延續話題及自主接話',
    learn: '從合格訊息學習群體知識',
    teach: '審核自然教導與右鍵教導',
    recall: '處理撤回 Bot 發言的請求',
    reaction: '聊天額度用盡時改用表情反應',
    cleanup: '定期淘汰低價值記憶，不影響失效來源清理',
    embedding: '建立記憶與搜尋詞的向量'
};
const workOptions = Object.entries(kinds);
const updated = stats => '更新於 ' + stamp(stats.now);
const shortName = name => escapeMarkdown(Array.from(name).slice(0,40).join(''));
const guildName = (client, id) => shortName(client.guilds.cache.get(id)?.name || id);
function scopeName(scope, client) {
    const [type, id] = scope.split('-');
    switch (type) {
    case 'global': return '全部';
    case 'ownerGuild': return '擁有者暫停 ' + guildName(client,id);
    case 'guild': return '管理員暫停 ' + guildName(client,id);
    case 'channel': return '<#' + id + '>';
    case 'provider': return labels[id];
    case 'kind': return kinds[id];
    default: return scope;
    }
}

function ownerView(color, stats, total, channels, queue, token, client) {
    const prefix = 'ai_owner:' + token + ':';
    const toggle = (scope, label, style = B.Primary) => {
        const paused = stats.paused.includes(scope);
        return button(prefix + (paused ? 'resume-' : 'pause-') + scope,
            (paused ? '恢復' : '暫停') + label, paused ? B.Success : style);
    };
    const paused = stats.paused.map(scope => scopeName(scope,client)).join('、');
    const overview = ['**服務概況**',
        '- 已啟用：`' + total + ' 個伺服器` | `' + channels + ' 個頻道`',
        '- 工作佇列：`執行中 ' + queue.active + ' 筆` | `等候中 ' + queue.pending + ' 筆`',
        '- 已暫停：' + (paused.length > 500 ? paused.slice(0,500) + '…' : paused || '無'),
        '- 服務警示：' + (stats.alarms.join('、') || '無') + stats.retry
    ].join('\n');
    const models = ['**模型狀態**', ...stats.models.map((model,index) =>
        '- ' + ['主要','備用','向量'][index] + '模型：' +
        (model === '未設定' ? '`未設定`' : model.replace(/（([^（）]+)）$/u,' | `$1`')))].join('\n');
    const usage = ['**本月用量**',
        '- 預估費用／月預算：`' + money(stats.amount) + '` | `' + money(stats.budget) + '`',
        '- 模型請求：`' + stats.requests + ' 次` | `失敗 ' + stats.failures + ' 次` | `備援 ' + stats.fallback + ' 次`',
        '- 本月未結：`' + stats.unknown + ' 筆`',
        '- 全部未結預留：`' + stats.pendingTotal + ' 筆` | `' + money(stats.pendingAmount) + '`',
        '> 本月預估費用已含本月未結預留，無須另行加總'
    ].join('\n');
    return panel(color,personalTitle(client.user,'AI 群友管理（擁有者）'),
        ['查看 <@' + client.user.id + '> 在各伺服器的服務狀態、模型用量及預估費用。',overview,models], updated(stats),
        divider(),textBlock(usage),row(button(prefix + 'cost','費用明細')),
        divider(),textBlock('**服務管理**\n> 暫停全部、供應商或工作類別會影響所有伺服器'),
        row(button(prefix + 'guild','伺服器管理'),button(prefix + 'work','工作類別管理')),
        row(...stats.providers.map(p => toggle('provider-' + p, ' ' + labels[p]))),
        divider(),row(toggle('global','全部',B.Danger),button(prefix + 'refresh','重新整理')));
}

function workView(color, client, stats, prefix) {
    const controls = workOptions.map(([key,label]) => button(prefix + 'work-' + key,label,
        stats.paused.includes('kind-' + key) ? B.Secondary : B.Success));
    const instructions = ['**工作類別說明**', ...workOptions.map(([key,label]) =>
        '- ' + label + '：' + workDescriptions[key])].join('\n');
    return panel(color,personalTitle(client.user,'工作類別管理'),[
        '設定 <@' + client.user.id + '> 在所有伺服器可執行的工作。', instructions,
        '**工作類別設定**\n> 綠色代表啟用，灰色代表暫停。變更會影響所有伺服器。' +
        (stats.paused.includes('global') ? '\n> 目前已暫停全部服務，恢復後才會執行已啟用的工作。' : '')
    ],updated(stats),row(...controls.slice(0,4)),row(...controls.slice(4)));
}

const selectRow = (custom_id,placeholder,options) => row({ type: T.StringSelect, custom_id, placeholder, options });
function pageRow(prefix,page,count,prev,next) {
    return row({ ...button(prefix + prev,'上一頁'),disabled: page === 0 },
        { ...button(prefix + next,'下一頁'),disabled: page + 1 >= count });
}

function guildSelector(client, prefix, state) {
    const options = state.ids.map(value => ({
        label: (client.guilds.cache.get(value)?.name || value).slice(0,100),
        description: 'ID ' + value, value, default: state.target === value
    }));
    if (state.type === 'cost') options.unshift({ label: '全部伺服器', value: 'all', default: !state.target });
    const result = [selectRow(prefix + 'choose','選擇伺服器',options)];
    if (state.pages > 1) result.push(textBlock('伺服器清單 (第 ' + (state.group + 1) + '/' + state.pages + ' 頁)'),
        pageRow(prefix,state.group,state.pages,'back','more'));
    return result;
}

function serverView(color, client, stats, prefix, state, channels) {
    const id = state.target;
    const intro = '選擇要管理的伺服器，暫停或恢復 <@' + client.user.id + '> 的 AI 服務。';
    const title = personalTitle(client.user,'伺服器管理');
    if (!id) return panel(color,title,[intro,'目前沒有可管理的伺服器。'],updated(stats));
    const limits = stats.paused.filter(s => s === 'global' || s === 'guild-' + id || s.startsWith('provider-') ||
        s.startsWith('kind-') || channels.some(c => s === 'channel-' + c)).map(s => scopeName(s,client));
    const summary = ['- 伺服器 ID：`' + id + '`','- 已啟用頻道：`' + channels.length + ' 個`',
        '- 擁有者設定：`' + (state.paused ? '已暫停' : '未暫停') + '`',
        '- 其他暫停限制：' + (limits.join('、') || '無')].join('\n');
    return panel(color,title,[intro,'**目前伺服器**'],updated(stats),...guildSelector(client,prefix,state),
        textBlock(summary),divider(),textBlock('**服務管理**\n> 恢復服務只會解除你對此伺服器設定的暫停'),
        row(button(prefix + 'switch',state.paused ? '恢復此伺服器' : '暫停此伺服器',state.paused ? B.Success : B.Danger)));
}

const entryGuild = e => e.account.split('-')[0];
function details(stats, state = {}) {
    const groups = new Map();
    const current = new Set(stats.entries);
    const earlier = stats.unresolved.filter(e => !current.has(e));
    let subtotal = 0;
    for (const e of [...stats.entries,...earlier]) {
        const guild = entryGuild(e);
        if ((state.target && guild !== state.target) || (state.kind && state.kind !== e.kind)) continue;
        const prior = !current.has(e);
        if (!prior) subtotal += e.amount;
        const add = (model, amount, provider = e.provider, attempt) => {
            const month = prior ? e.month : '';
            const key = JSON.stringify([month,guild,e.channel,provider,e.kind,model]);
            const group = groups.get(key) ?? { month,guild,channel:e.channel,provider,kind:e.kind,model,
                amount:0,input:0,output:0,cached:0,missing:false };
            group.amount += amount;
            for (const field of ['input','output','cached']) {
                if (Number.isSafeInteger(attempt?.[field])) group[field] += attempt[field];
                else group.missing = true;
            }
            groups.set(key,group);
        };
        if (e.pending || !e.attempts?.length) add(e.pending ? '未結' : '未分類',e.amount);
        else for (const a of e.attempts) add(a.model + (a.estimated ? '（用量估算）' : ''),a.amount ?? 0,a.provider,a);
    }
    return { items: [...groups.values()], subtotal };
}

function costView(color, client, stats, prefix, state, { items, subtotal }) {
    const count = Math.ceil(items.length / 5);
    const start = state.page * 5;
    const options = [['all','全部工作類別'],...workOptions].map(([value,label]) =>
        ({ value,label,default: value === (state.kind || 'all') }));
    const lines = items.slice(start,start + 5).map((g,n) => {
        const channel = client.channels.cache.get(g.channel);
        const tokens = ['input','output','cached'].map((field,j) =>
            '`' + ['輸入','輸出','快取'][j] + ' ' + g[field].toLocaleString('en-US') + '`');
        return ['**' + String(start + n + 1).padStart(2,'0') + '. ' + (kinds[g.kind] ?? '未分類') +
            (g.month ? '（' + g.month + ' 前期未結）' : '') + '** | `' + money(g.amount) + '`',
        '- 來源：' + guildName(client,g.guild) + ' | ' + (channel?.name ? '#' + shortName(channel.name) : g.channel || '未指定'),
        '- 模型：' + (labels[g.provider] ?? '未分類') + ' ・ ' + shortName(g.model),
        '- Token 用量：' + (g.missing ? '`用量不詳`' : tokens.join(' | '))].join('\n');
    });
    const summary = '**費用摘要**\n- 本月預估費用：`' + money(stats.amount) + '`\n- 月預算：`' + money(stats.budget) + '`';
    const list = count ? '**費用清單 (第 ' + (state.page + 1) + '/' + count + ' 頁)**\n- 本月篩選小計：`' +
        money(subtotal) + '` | `共 ' + items.length + ' 筆`\n\n' + lines.join('\n\n')
        : state.target || state.kind ? '沒有符合篩選條件的費用紀錄。' : '本月尚無費用紀錄。';
    return panel(color, personalTitle(client.user,'本月費用明細'),
        ['依伺服器、頻道、工作類別、供應商及模型彙整預估費用。',summary,'**篩選條件**'],updated(stats),
        ...guildSelector(client,prefix,state),selectRow(prefix + 'filter','選擇工作類別',options),
        row({ ...button(prefix + 'clear','清除篩選'),disabled: !state.target && !state.kind }),
        divider(),textBlock(list),pageRow(prefix,state.page,count,'prev','next'));
}

module.exports = { removeView, memoryConfirmView, toneView, learningView, memoryView, triggerView, panel, stamp, triggers, contributionsView, eraseView, consentView, resultView, summarize, guildView, ownerView, serverView, workView, costView, entryGuild, personalView, details, modes, kinds, card, button, row };
