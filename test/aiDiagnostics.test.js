'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const diag = require('../util/aiChat/diagnostics');
const { createQueue } = require('../util/aiChat/queue');

function capture() {
    const entries = [];
    const logger = Object.fromEntries(['debug','info','warn','error'].map(method =>
        [method, (line, details) => entries.push({ method, line, ...details })]));
    return { entries, logger };
}

test('H.2 新版分級，僅在舊版缺少 debug 時沿用 info', async () => {
    const { logger, entries } = capture();
    await diag.trace(logger, '對話', () => {
        diag.debug('詳細');
        diag.info('切換');
        diag.warn('降級', Error('budget'));
    });
    assert.deepEqual(entries.map(e => e.method), ['debug','debug','info','warn','debug']);
    assert.deepEqual(entries.map(e => e.phase), ['start','step','step','step','complete']);
    entries.length = 0;
    logger.debug = () => undefined;
    await diag.trace(logger, '對話', () => diag.debug('詳細'));
    assert.equal(entries.length, 0);
    delete logger.debug;
    await diag.trace(logger, '舊版', () => diag.debug('詳細'), { quiet: true });
    assert.equal(entries[0].method, 'info');
    assert.equal(entries[0].level, 'debug');
});

test('H.2 佇列跨工作排程保持事件隔離，巢狀階段共用 ID', async () => {
    const { logger, entries } = capture();
    const queue = createQueue({ parallel: 1 });
    const signal = new AbortController().signal;
    const ids = await Promise.all(['甲','乙'].map(stage => diag.trace(logger, stage, async () => {
        const before = diag.id();
        const inside = await queue.enqueue({ signal, scopes: [] }, () =>
            diag.trace(logger, stage + '工具', () => diag.id()));
        assert.equal(inside, before);
        return before;
    })));
    await queue.stop();
    assert.notEqual(ids[0], ids[1]);
    for (const [i, name] of ['甲','乙'].entries()) {
        assert.deepEqual(entries.filter(e => e.eventId === ids[i]).map(e => e.stage), [name,name+'工具',name+'工具',name]);
    }
});

test('H.2 失敗保留安全原因、同一事件 ID，處理後不記為成功', async () => {
    const { logger, entries } = capture();
    const cause = Object.assign(Error('私人對話'), { response: { status: 429, data: { error: { code: 'rate_limit_exceeded', message: '機密' } } } });
    await diag.trace(logger, '對話', async () => { throw cause; }, {
        onFailure: error => diag.error('事件 ID ' + diag.id(), error)
    });
    assert.equal(entries.filter(e => e.phase === 'failure').length, 1);
    assert.ok(!entries.some(e => e.phase === 'complete'));
    assert.equal(entries.at(-1).method, 'error');
    assert.ok(entries.at(-1).line.includes('事件 ID ' + entries[0].eventId));
    assert.match(entries.at(-1).line, /HTTP=429 rate_limit_exceeded/);
    assert.doesNotMatch(JSON.stringify(entries), /私人對話|機密/);
    await assert.rejects(diag.trace(logger, '傳遞', () => { throw cause; }), e => e === cause);
});

test('H.2 同步及非同步日誌異常不改變工作結果，延遲回呼不可重用已結束事件', async () => {
    const { logger, entries } = capture();
    logger.warn = () => { throw Error('記錄失敗'); };
    logger.info = async () => { throw Error('發送失敗'); };
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let later;
    const result = await diag.trace(logger, '當前', () => {
        diag.warn('測試');
        diag.info('測試');
        later = gate.then(() => diag.trace(logger, '下一次', () => diag.id()));
        return 42;
    });
    release();
    assert.equal(result, 42);
    assert.notEqual(await later, entries[0].eventId);
});

test('J.1.4 AI 日誌共用指定符號，已有狀態符號時不重複', async () => {
    const { logger, entries } = capture();
    logger.aiChatEmoji = '🌟';
    await diag.trace(logger, '測試', () => {
        diag.info('執行');
        diag.warn('⚠️ 警告');
    });
    assert.match(entries[1].line, /^🌟 \[AI\] trace=/);
    assert.match(entries[2].line, /^\[AI\] .*⚠️ 警告/);
});
