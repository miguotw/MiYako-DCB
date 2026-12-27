'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { releaseInfo, packageRelease } = require('../scripts/packageRelease');

const TAG = 'v1.2.3';
const TITLE = 'MiYako-DCB ' + TAG;
const NOTES = 'docs/releases/' + TAG + '.md';

function fixture() {
    const version = TAG.slice(1);
    return {
        'package.json': JSON.stringify({ version }),
        'package-lock.json': JSON.stringify({ version, packages: { '': { version } } }),
        [NOTES]: '# ' + TITLE + '\r\n\r\n版本說明\n'
    };
}

test('正式版只接受三段版本及相符的標題與非空正文', () => {
    const files = fixture();
    const read = name => files[name];
    assert.deepEqual(releaseInfo(TAG, read), { title: TITLE, body: '版本說明' });
    for (const tag of ['1.2.3', 'v01.2.3', 'v1.2.3-rc.1', 'v1.2.3/../a']) {
        assert.throws(() => releaseInfo(tag, read), /標籤格式/);
    }
    for (const notes of ['# ' + TITLE, '# v1.2.4\n正文', '']) {
        files[NOTES] = notes;
        assert.throws(() => releaseInfo(TAG, read), /版本說明/);
    }
    assert.throws(() => releaseInfo(TAG, () => { throw new Error('git failure'); }), /git failure/);
});

test('package 及 lockfile 兩處版本都必須一致', () => {
    for (const key of ['package.json', 'package-lock.json', 'root']) {
        const files = fixture();
        const filename = key === 'root' ? 'package-lock.json' : key;
        const pkg = JSON.parse(files[filename]);
        const target = key === 'root' ? pkg.packages[''] : pkg;
        target.version = '1.2.4';
        files[filename] = JSON.stringify(pkg);
        assert.throws(() => releaseInfo(TAG, name => files[name]), /版本與標籤/);
    }
});

function build(t, fault) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-package-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const output = path.join(dir, 'release');
    const files = [
        '.npmrc', '.nvmrc', 'index.js', 'package.json', 'package-lock.json', 'LICENSE',
        'core/a.js', 'src/b.js', 'util/c.js', 'assets/minecraft/default_icon.png', 'assets/gameCheckIn/banner.png',
        'config_example/config.yml', 'config_example/configCommands.yml', 'config_example/configModules.yml', 'config_example/secrets.yml',
        'scripts/commandDeployment.js', 'scripts/deployGlobalCommands.js', 'scripts/deployGuildCommands.js',
        'scripts/undeployGlobalCommands.js', 'scripts/undeployGuildCommands.js', 'scripts/checkAiRestore.js', 'scripts/setAiGrant.js'
    ];
    const extra = ['config/config.yml', 'config/secrets.yml', 'runtime/data/private', 'assets/legacy', 'scripts/verifyCoverage.js', NOTES];
    const hash = createHash('sha1').update('blob 1\0x').digest('hex');
    function run(bin, args) {
        if (bin === 'git') {
            if (args[0] === 'rev-parse') return 'head';
            if (args[0] === 'show') return fixture()[args[1].slice(5)];
            if (args[0] === 'ls-tree') {
                return [...files, ...extra].filter(name => name !== fault)
                    .map(name => (fault === 'link' && name === 'index.js' ? '120000' : '100644') +
                        ' blob ' + hash + '\t' + name + '\0').join('');
            }
            assert.equal(args[0], 'archive');
            assert.deepEqual(args.slice(5), files);
            fs.writeFileSync(args[2].slice('--output='.length), 'zip');
            return;
        }
        assert.equal(bin, 'unzip');
        if (args[0] === '-Z1') {
            if (fault === 'extra') return [...files, ...extra].join('\n');
            if (fault === 'missing') return files.slice(1).join('\n');
            return ['core/', ...files].join('\n');
        }
        for (const file of files) {
            const dest = path.join(args[3], file);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.writeFileSync(dest, fault === 'corrupt' ? 'y' : 'x');
        }
    }
    packageRelease(TAG, output, run);
    return name => fs.readFileSync(path.join(output, name), 'utf8');
}

test('白名單只打包部署檔案，另存標題、正文及校驗檔', t => {
    const read = build(t);
    assert.equal(read('title.txt'), TITLE + '\n');
    assert.equal(read('notes.md'), '版本說明\n');
    const zip = 'MiYako-DCB-' + TAG + '.zip';
    assert.equal(read(zip + '.sha256'), createHash('sha256').update('zip').digest('hex') + '  ' + zip + '\n');
});

test('拒絕缺檔、空目錄、符號連結及遭修改的部署包', t => {
    for (const [fault, error] of [
        ['.npmrc', /缺少必要/], ['src/b.js', /缺少目錄/], ['link', /不支援/],
        ['extra', /非預期/], ['missing', /ZIP 缺少/], ['corrupt', /內容不符/]
    ]) assert.throws(() => build(t, fault), error);
});
