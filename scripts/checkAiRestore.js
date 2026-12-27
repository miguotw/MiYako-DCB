'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

async function snapshot(root) {
    const result = new Map();
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
        const file = path.join(root, entry.name);
        if (entry.isDirectory() && ['.blocked', '.quarantine'].includes(entry.name)
            && !(await fs.readdir(file)).length) continue;
        if (!entry.isFile() || !/^[a-zA-Z0-9_-]+\.json$/.test(entry.name)) throw Error('unsafe');
        const record = JSON.parse(await fs.readFile(file, 'utf8'));
        const data = record?.data;
        if (record?.schemaVersion !== 1 || typeof record.updatedAt !== 'string'
            || !Number.isFinite(Date.parse(record.updatedAt)) || !data || typeof data !== 'object'
            || Array.isArray(data)) throw Error('invalid');
        if (entry.name.startsWith('guild-') && Object.values(data.learning ?? {}).some(b => b.items?.length !== 0)) {
            throw Error('learning');
        }
        result.set(entry.name, data);
    }
    const ledger = result.get('ledger.json');
    if (!Array.isArray(ledger?.paused) || !ledger.entries || typeof ledger.entries !== 'object'
        || Array.isArray(ledger.entries)) throw Error('ledger');
    if (Object.values(ledger.entries).some(e => e.pending !== false)) throw Error('pending');
    if (![...result.keys()].some(k => /^guild-\d+\.json$/.test(k))) throw Error('guild');
    return result;
}

async function checkAiRestore(candidate, latest) {
    const roots = [candidate, latest];
    for (const root of roots) {
        if (!(await fs.lstat(root)).isDirectory() || await fs.realpath(root) !== path.resolve(root)) throw Error('unsafe');
    }
    if (path.resolve(candidate) === path.resolve(latest)) throw Error('same');
    const [a, b] = await Promise.all(roots.map(snapshot));
    // 不合併舊帳或隱私資料。差異一律留給人工處理。
    if (!isDeepStrictEqual(a, b)) throw Error('different');
    return a.size;
}

if (require.main === module) {
    checkAiRestore(...process.argv.slice(2)).then(count => {
        console.log('AI 資料一致，共 ' + count + ' 檔。仍需人工核對基準來源與外部刪除紀錄。');
    }).catch(error => {
        const known = ['unsafe','invalid','ledger','pending','learning','guild','same','different'];
        console.error('保持隔離，檢查未通過。原因 ' + (known.includes(error.message) ? error.message : 'read'));
        process.exitCode = 1;
    });
}

module.exports = { checkAiRestore };
