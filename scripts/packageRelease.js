'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const REQUIRED = [
    'index.js', 'package.json', 'package-lock.json', '.npmrc', '.nvmrc', 'LICENSE',
    'assets/gameCheckIn/banner.png', 'assets/minecraft/default_icon.png',
    'config_example/config.yml', 'config_example/configCommands.yml', 'config_example/configModules.yml', 'config_example/secrets.yml',
    'scripts/commandDeployment.js', 'scripts/deployGlobalCommands.js', 'scripts/deployGuildCommands.js',
    'scripts/undeployGlobalCommands.js', 'scripts/undeployGuildCommands.js', 'scripts/checkAiRestore.js', 'scripts/setAiGrant.js'
];
const ROOTS = ['core', 'src', 'util'];

function releaseInfo(tag, read) {
    if (!/^v(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(tag)) throw new Error('正式版標籤格式錯誤');
    const pkg = JSON.parse(read('package.json'));
    const lock = JSON.parse(read('package-lock.json'));
    for (const version of [pkg.version, lock.version, lock.packages?.['']?.version]) {
        if (version !== tag.slice(1)) throw new Error('專案版本與標籤不一致');
    }
    const [heading, ...lines] = read('docs/releases/' + tag + '.md').split(/\r?\n/);
    const title = 'MiYako-DCB ' + tag;
    const body = lines.join('\n').trim();
    if (heading !== '# ' + title || !body) throw new Error('版本說明標題錯誤或缺少正文');
    return { title, body };
}

function selectFiles(tree) {
    const files = new Map();
    for (const entry of tree.split('\0').filter(Boolean)) {
        const [meta, name] = entry.split(/\t(.*)/s);
        const [mode, type, hash] = meta.split(' ');
        if (!REQUIRED.includes(name) && !ROOTS.some(root => name.startsWith(root + '/'))) continue;
        if (type !== 'blob' || !['100644', '100755'].includes(mode) ||
            !/^[\w-][\w.-]*(\/[\w-][\w.-]*)*$/.test(name) && name !== '.npmrc' && name !== '.nvmrc') {
            throw new Error('不支援的發布項目：' + name);
        }
        files.set(name, hash);
    }
    for (const name of REQUIRED) {
        if (!files.has(name)) throw new Error('缺少必要檔案：' + name);
    }
    for (const root of ROOTS) {
        if (![...files.keys()].some(name => name.startsWith(root + '/'))) throw new Error('缺少目錄：' + root);
    }
    return files;
}

function packageRelease(tag, output, run = execFileSync) {
    const git = (...args) => run('git', args, { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
    const commit = git('rev-parse', 'HEAD').trim();
    const info = releaseInfo(tag, name => git('show', commit + ':' + name));
    const files = selectFiles(git('ls-tree', '-rz', commit));
    const name = 'MiYako-DCB-' + tag + '.zip';
    const zip = path.resolve(output, name);
    fs.mkdirSync(output);
    git('archive', '--format=zip', '--output=' + zip, commit, '--', ...files.keys());

    // 解壓前拒絕額外或重複項目，解壓後逐檔與 Git blob 比對。
    const entries = run('unzip', ['-Z1', zip], { encoding: 'utf8' }).trimEnd().split('\n');
    const remaining = new Set(files.keys());
    for (const entry of entries) {
        if (entry.endsWith('/') && [...files.keys()].some(file => file.startsWith(entry))) continue;
        if (!remaining.delete(entry)) throw new Error('非預期的 ZIP 項目：' + entry);
    }
    if (remaining.size) throw new Error('ZIP 缺少檔案');
    const unpacked = path.join(output, 'unpacked');
    run('unzip', ['-q', zip, '-d', unpacked]);
    for (const [file, hash] of files) {
        const bytes = fs.readFileSync(path.join(unpacked, file));
        const actual = createHash(hash.length === 64 ? 'sha256' : 'sha1')
            .update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
        if (actual !== hash) throw new Error('ZIP 內容不符：' + file);
    }
    const digest = createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
    fs.writeFileSync(zip + '.sha256', digest + '  ' + name + '\n');
    fs.writeFileSync(path.join(output, 'title.txt'), info.title + '\n');
    fs.writeFileSync(path.join(output, 'notes.md'), info.body + '\n');
}

if (require.main === module) packageRelease(process.argv[2], process.argv[3]);

module.exports = { releaseInfo, selectFiles, packageRelease };
