'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID } = require('node:crypto');

const sessions = new AsyncLocalStorage();
const reasons = {
    'invalid-tools': '工具數量不符', 'invalid-tool': '工具不可用、混用或識別碼重複',
    'invalid-arguments': '工具參數驗證失敗', duplicate: '重複行動', denied: '授權或操作條件不符',
    'action-failed': '工具執行未成功', 'reaction-limit': '表情操作超限', 'round-limit': '觀察輪數超限',
    'request-limit': '請求次數或預留超限', 'embedding-dimensions': '向量維度或數值不符',
    format: '模型工具回應格式錯誤', usage: '模型用量缺漏或不一致', vector: '模型向量無效',
    configuration: '模型、金鑰或端點設定不符', unavailable: '供應商拒絕或限流',
    refused: '存取或內容遭拒', offline: '沒有可用模型', estimate: '實際費用超過預留',
    pricing: '價格或用量不符', reservation: '預留參數錯誤', amount: '結算金額無效',
    busy: '佇列已滿或已關閉', rate: '請求頻率超限', budget: '預算或請求大小超限',
    restricted: '預算節流', quota: '配額已用盡', paused: '已暫停', cancelled: '請求取消',
    excluded: '排除頻道', unknown: '未分類錯誤', AbortError: '操作中止', TimeoutError: '操作逾時',
    ECONNABORTED: '連線中止或逾時', ECONNREFUSED: '連線遭拒', ETIMEDOUT: '網路逾時',
    ECONNRESET: '連線重設', ENOTFOUND: '主機解析失敗', EAI_AGAIN: 'DNS 暫時失敗',
    EACCES: '檔案權限不足', ENOSPC: '磁碟空間不足', 50013: 'Discord 權限不足',
    50001: 'Discord 無存取權', 10008: 'Discord 訊息不存在'
};

// 原始例外、堆疊首行、工具參數及供應商回應可能包含對話與憑證。
function reason(error) {
    const code = [error?.code, error?.message, error?.name].find(value =>
        (typeof value === 'string' || Number.isSafeInteger(value)) && Object.hasOwn(reasons, value));
    const status = error?.response?.status ?? error?.status;
    const remote = error?.response?.data?.error?.code;
    const known = ['unsupported_country_region_territory','invalid_api_key','insufficient_quota','rate_limit_exceeded',
        'model_not_found','context_length_exceeded','invalid_request_error','server_error'];
    const frame = typeof error?.stack === 'string' && error.stack.match(/\n +at [^\n]*?\/(?:util\/aiChat|core|src\/features)\/([a-zA-Z]+\.js:\d+:\d+)/);
    const type = ['TypeError','SyntaxError','RangeError'].includes(error?.name) ? error.name : 'unknown';
    return [code ? code + '(' + reasons[code] + ')' : type,
        Number.isSafeInteger(status) && status >= 100 && status <= 599 && 'HTTP=' + status,
        Number.isSafeInteger(error?.code) && error.code > 0 && error.code < 1000000 && 'code=' + error.code,
        known.includes(remote) && remote, frame && frame[1]].filter(Boolean).join(' ');
}

function current() {
    const scope = sessions.getStore();
    return scope?.session.closed ? undefined : scope;
}

function id() { return current()?.session.id ?? randomUUID(); }

function emit(level, message, cause, phase = 'step') {
    const scope = current();
    if (!scope) return;
    const { session, stage } = scope;
    const { logger } = session;
    try {
        // 舊版沒有 debug。若新版自行過濾 debug，不得再次回送 info。
        const method = level === 'debug' && typeof logger?.debug !== 'function' ? 'info' : level;
        const elapsedMs = Date.now() - session.start;
        const emoji = logger?.aiChatEmoji ?? '🤖';
        const prefix = message.startsWith(emoji) || /^\p{Extended_Pictographic}/u.test(message) ? '' : emoji + ' ';
        const line = prefix + '[AI] trace=' + session.id + ' +' + elapsedMs + 'ms ' + message;
        const details = { feature: 'aiChat', eventId: session.id, stage, phase, level, elapsedMs };
        const result = logger?.[method]?.(line + (cause == null ? '' : ' 原因=' + reason(cause)), details);
        // 逐筆發送，最外層工作負責等待，日誌失敗不可重播工具。
        if (result?.then) session.pending.push(Promise.resolve(result).catch(() => {}));
    } catch { /* 診斷不可影響原工作結果。 */ }
}

function debug(message, cause) { emit('debug', message, cause); }
function info(message) { emit('info', message); }
function warn(message, cause) { emit('warn', message, cause); }
function error(message, cause) { emit('error', message, cause); }

function trace(logger, stage, work, { quiet = false, onFailure } = {}) {
    const parent = current();
    const session = parent?.session ?? { logger, id: randomUUID(), start: Date.now(), pending: [] };
    return sessions.run({ session, stage }, async () => {
        const start = Date.now();
        if (!quiet) emit('debug', stage + ' 開始', null, 'start');
        try {
            const result = await work();
            if (!quiet) emit('debug', stage + ' 完成 ms=' + (Date.now() - start), null, 'complete');
            return result;
        } catch (cause) {
            emit('debug', stage + ' 失敗 ms=' + (Date.now() - start), cause, 'failure');
            if (onFailure) return await onFailure(cause);
            throw cause;
        } finally {
            if (!parent) {
                session.closed = true;
                await Promise.all(session.pending);
                session.pending.length = 0;
            }
        }
    });
}

module.exports = { debug, info, warn, error, trace, reason, id };
