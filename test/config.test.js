'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const yaml = require('yaml');
const { buildCommandCatalog } = require('../core/commandCatalog');
const { createFeatureManifests } = require('../src/features');
const {
    ConfigError,
    PROJECT_ROOT,
    loadConfig,
    _resetConfigCacheForTests
} = require('../core/config');
const {
    createConfigFixture,
    createValidConfigDocuments,
    removeConfigFixture,
    TEST_GAME_CHECK_IN_ENCRYPTION_KEY
} = require('./helpers/configFixture');

const originalConfigDirectory = process.env.MIYAKO_CONFIG_DIR;
const COMMAND_CONFIG_SECTIONS = [
    'announcement', 'globalAnnouncement', 'raffle', 'dataCollection', 'messageDelete', 'userInfo', 'stream',
    'about', 'ping', 'hitokoto', 'packageTracking', 'gameCheckIn', 'ipQuery', 'minecraft', 'unixTimestamp', 'music'
];

function useFixture(options) {
    const fixture = createConfigFixture(options);
    process.env.MIYAKO_CONFIG_DIR = fixture.directory;
    _resetConfigCacheForTests();
    return fixture;
}

function rewriteDocument(directory, fileName, document) {
    const filePath = path.join(directory, fileName);
    fs.writeFileSync(filePath, yaml.stringify(document), { mode: 0o600 });
    fs.chmodSync(filePath, 0o600);
}

function restoreEnvironment() {
    if (originalConfigDirectory === undefined) delete process.env.MIYAKO_CONFIG_DIR;
    else process.env.MIYAKO_CONFIG_DIR = originalConfigDirectory;
    _resetConfigCacheForTests();
}

test.after(restoreEnvironment);
test.beforeEach(() => _resetConfigCacheForTests());

test('loadConfig 回傳統一 camelCase 結構，空白外部憑證可停用輪詢', () => {
    const fixture = useFixture();
    try {
        const config = loadConfig();
        assert.deepEqual(Object.keys(config), ['startup', 'log', 'embed', 'emoji', 'commands', 'modules']);
        assert.equal(config.startup.clientId, '123456789012345678');
        assert.equal(config.startup.guildId, undefined);
        assert.equal(config.startup.statusType, 'online');
        assert.equal(config.commands.stream.twitchClientId, '');
        assert.equal(config.commands.stream.twitchClientSecret, '');
        assert.equal(config.commands.packageTracking.trackTwToken, '');
        assert.equal(config.commands.packageTracking.maxActivePackages, 20);
        assert.equal(config.commands.gameCheckIn.checkInTime, '04:00');
        assert.equal(config.commands.gameCheckIn.userDelayMinMs, 500);
        assert.equal(config.commands.gameCheckIn.userDelayMaxMs, 2500);
        assert.equal(config.commands.gameCheckIn.batchDelayMinMs, 5000);
        assert.equal(config.commands.gameCheckIn.batchDelayMaxMs, 15000);
        assert.equal(config.commands.gameCheckIn.credentialEncryptionKey, TEST_GAME_CHECK_IN_ENCRYPTION_KEY);
        assert.deepEqual(config.commands.gameCheckIn.resultEmojis, {
            success: '✅', already: '⚠️', skipped: '⚠️', error: '⚠️'
        });
        assert.deepEqual(config.commands.gameCheckIn.toggleEmojis, {
            enabled: '🟢', disabled: '🔴'
        });
        assert.equal(config.commands.gameCheckIn.timezone, undefined);
        assert.equal(config.log.timezone, 0);
        assert.equal(config.commands.music.maxQueueTracks, 100);
        assert.equal(config.commands.music.maxConcurrentYtDlpProcesses, 3);
        assert.equal(config.commands.music.maxFileSizeMiB, 256);
        assert.equal(config.commands.music.maxCacheSizeMiB, 2048);
        for (const section of COMMAND_CONFIG_SECTIONS) assert.equal(config.commands[section].enable, true, section);
        assert.equal(config.modules.temporaryVoice.enable, true);
        assert.equal(config.modules.temporaryVoice.deleteAfterMinutes, 5);
    } finally {
        removeConfigFixture(fixture.directory);
    }
});

test('共用狀態卡片預設停用側邊色，且開關只接受布林值', () => {
    for (const value of [undefined, true, false, 'true']) {
        const documents = createValidConfigDocuments();
        const embed = documents['config.yml'].embed;
        if (value === undefined) delete embed.showStatusAccentColor;
        else embed.showStatusAccentColor = value;
        const fixture = useFixture({ documents });
        try {
            if (value === 'true') {
                assert.throws(() => loadConfig(), /embed\.showStatusAccentColor/);
            } else {
                assert.equal(loadConfig().embed.showStatusAccentColor, value ?? false);
            }
        } finally {
            removeConfigFixture(fixture.directory);
        }
    }
});

test('startup.guildId 可省略，有填寫時必須是有效 Snowflake', () => {
    const validDocuments = createValidConfigDocuments();
    validDocuments['config.yml'].startup.guildId = '234567890123456789';
    let fixture = useFixture({ documents: validDocuments });
    try {
        assert.equal(loadConfig().startup.guildId, '234567890123456789');
    } finally {
        removeConfigFixture(fixture.directory);
    }

    for (const value of ['', 'not-a-snowflake', null]) {
        const documents = createValidConfigDocuments();
        documents['config.yml'].startup.guildId = value;
        fixture = useFixture({ documents });
        try {
            assert.throws(() => loadConfig(), error => {
                assert.ok(error instanceof ConfigError);
                assert.match(error.message, /startup\.guildId/);
                return true;
            });
        } finally {
            removeConfigFixture(fixture.directory);
        }
    }
});

test('17 個指令開關缺省為啟用，並接受顯式停用', () => {
    const defaults = createValidConfigDocuments();
    for (const section of COMMAND_CONFIG_SECTIONS) delete defaults['configCommands.yml'][section].enable;
    delete defaults['configCommands.yml'].globalAnnouncement;
    delete defaults['configCommands.yml'].music.maxConcurrentPreparationsPerGuild;
    delete defaults['configCommands.yml'].music.maxConcurrentYtDlpProcesses;
    delete defaults['configCommands.yml'].music.queueTitleMaxLength;
    delete defaults['configCommands.yml'].gameCheckIn.resultEmojis;
    delete defaults['configCommands.yml'].gameCheckIn.toggleEmojis;
    delete defaults['configCommands.yml'].gameCheckIn.userDelayMinMs;
    delete defaults['configCommands.yml'].gameCheckIn.userDelayMaxMs;
    delete defaults['configCommands.yml'].gameCheckIn.batchDelayMinMs;
    delete defaults['configCommands.yml'].gameCheckIn.batchDelayMaxMs;
    delete defaults['configModules.yml'].temporaryVoice.enable;
    let fixture = useFixture({ documents: defaults });
    try {
        const config = loadConfig();
        for (const section of COMMAND_CONFIG_SECTIONS) assert.equal(config.commands[section].enable, true, section);
        assert.equal(config.commands.globalAnnouncement.emoji, '📢');
        assert.equal(config.commands.music.maxConcurrentYtDlpProcesses, 3);
        assert.equal(config.commands.music.maxConcurrentPreparationsPerGuild, 2);
        assert.equal(config.commands.music.queueTitleMaxLength, 20);
        assert.deepEqual(config.commands.gameCheckIn.resultEmojis, {
            success: '🟢', already: '🟡', skipped: '🟠', error: '🔴'
        });
        assert.deepEqual(config.commands.gameCheckIn.toggleEmojis, {
            enabled: '✅', disabled: '⏸️'
        });
        assert.equal(config.commands.gameCheckIn.userDelayMinMs, 500);
        assert.equal(config.commands.gameCheckIn.userDelayMaxMs, 2500);
        assert.equal(config.commands.gameCheckIn.batchDelayMinMs, 5000);
        assert.equal(config.commands.gameCheckIn.batchDelayMaxMs, 15000);
        assert.equal(config.modules.temporaryVoice.enable, true);
    } finally {
        removeConfigFixture(fixture.directory);
    }

    const disabled = createValidConfigDocuments();
    for (const section of COMMAND_CONFIG_SECTIONS) disabled['configCommands.yml'][section].enable = false;
    disabled['configModules.yml'].temporaryVoice.enable = false;
    fixture = useFixture({ documents: disabled });
    try {
        const config = loadConfig();
        for (const section of COMMAND_CONFIG_SECTIONS) assert.equal(config.commands[section].enable, false, section);
        assert.equal(config.modules.temporaryVoice.enable, false);
    } finally {
        removeConfigFixture(fixture.directory);
    }
});

test('設定路徑不受目前工作目錄影響，且相對 MIYAKO_CONFIG_DIR 以專案根目錄解析', () => {
    const fixture = createConfigFixture();
    const originalCwd = process.cwd();
    try {
        process.env.MIYAKO_CONFIG_DIR = path.relative(PROJECT_ROOT, fixture.directory);
        process.chdir(os.tmpdir());
        _resetConfigCacheForTests();
        assert.equal(loadConfig().startup.adminCommandName, 'admin');
    } finally {
        process.chdir(originalCwd);
        removeConfigFixture(fixture.directory);
    }
});

test('設定只載入一次並回傳相同快取物件', () => {
    const fixture = useFixture();
    try {
        const first = loadConfig();
        fixture.documents['secrets.yml'].discord.token = '另一個不應被重新載入的值';
        rewriteDocument(fixture.directory, 'secrets.yml', fixture.documents['secrets.yml']);
        const second = loadConfig();
        assert.equal(second, first);
        assert.equal(second.startup.token, '請替換為 Discord Bot Token');
    } finally {
        removeConfigFixture(fixture.directory);
    }
});

test('packageTracking.maxActivePackages 未填時預設 20，邊界 1 與 100 有效', () => {
    for (const value of [undefined, 1, 100]) {
        const documents = createValidConfigDocuments();
        if (value === undefined) delete documents['configCommands.yml'].packageTracking.maxActivePackages;
        else documents['configCommands.yml'].packageTracking.maxActivePackages = value;
        const fixture = useFixture({ documents });
        try {
            assert.equal(loadConfig().commands.packageTracking.maxActivePackages, value ?? 20);
        } finally {
            removeConfigFixture(fixture.directory);
            _resetConfigCacheForTests();
        }
    }
});

test('遊戲簽到加密金鑰啟用時必須是 32-byte hex，停用時可留空', () => {
    for (const value of [TEST_GAME_CHECK_IN_ENCRYPTION_KEY, TEST_GAME_CHECK_IN_ENCRYPTION_KEY.toUpperCase()]) {
        const documents = createValidConfigDocuments();
        documents['secrets.yml'].gameCheckIn.credentialEncryptionKey = value;
        const fixture = useFixture({ documents });
        try {
            assert.equal(loadConfig().commands.gameCheckIn.credentialEncryptionKey, value);
        } finally {
            removeConfigFixture(fixture.directory);
            _resetConfigCacheForTests();
        }
    }

    for (const value of ['', 'a'.repeat(63), 'z'.repeat(64), undefined]) {
        const documents = createValidConfigDocuments();
        if (value === undefined) delete documents['secrets.yml'].gameCheckIn.credentialEncryptionKey;
        else documents['secrets.yml'].gameCheckIn.credentialEncryptionKey = value;
        const fixture = useFixture({ documents });
        try {
            assert.throws(() => loadConfig(), error => {
                assert.ok(error instanceof ConfigError);
                assert.match(error.message, /credentialEncryptionKey/);
                if (typeof value === 'string' && value) assert.doesNotMatch(error.message, new RegExp(value));
                return true;
            });
        } finally {
            removeConfigFixture(fixture.directory);
            _resetConfigCacheForTests();
        }
    }

    const disabled = createValidConfigDocuments();
    disabled['configCommands.yml'].gameCheckIn.enable = false;
    disabled['secrets.yml'].gameCheckIn.credentialEncryptionKey = '';
    const fixture = useFixture({ documents: disabled });
    try {
        assert.equal(loadConfig().commands.gameCheckIn.credentialEncryptionKey, '');
    } finally {
        removeConfigFixture(fixture.directory);
    }
});

test('遊戲簽到批次延遲接受零值與設定上界', () => {
    for (const values of [
        { userDelayMinMs: 0, userDelayMaxMs: 0, batchDelayMinMs: 0, batchDelayMaxMs: 0 },
        { userDelayMinMs: 10000, userDelayMaxMs: 10000, batchDelayMinMs: 60000, batchDelayMaxMs: 60000 }
    ]) {
        const documents = createValidConfigDocuments();
        Object.assign(documents['configCommands.yml'].gameCheckIn, values);
        const fixture = useFixture({ documents });
        try {
            const settings = loadConfig().commands.gameCheckIn;
            for (const [key, value] of Object.entries(values)) assert.equal(settings[key], value);
        } finally {
            removeConfigFixture(fixture.directory);
        }
    }
});

test('舊設定鍵與未知鍵會被 strict schema 拒絕', () => {
    for (const mutate of [
        documents => {
            documents['config.yml'].Startup = documents['config.yml'].startup;
            delete documents['config.yml'].startup;
        },
        documents => {
            documents['config.yml'].startup.clientID = documents['config.yml'].startup.clientId;
            delete documents['config.yml'].startup.clientId;
        },
        documents => {
            documents['config.yml'].startup.deployGuildId = '234567890123456789';
        },
        documents => {
            documents['configModules.yml'].accountBook = { enable: true };
        },
        documents => {
            documents['configCommands.yml'].music.ytDlpPath = 'assets/music/yt-dlp';
        },
        documents => {
            documents['configCommands.yml'].gameCheckIn.timezone = 8;
        },
        documents => {
            documents['configCommands.yml'].gameCheckIn.resultEmojis.unknown = '❔';
        },
        documents => {
            documents['configCommands.yml'].gameCheckIn.toggleEmojis.unknown = '❔';
        }
    ]) {
        const documents = createValidConfigDocuments();
        mutate(documents);
        const fixture = useFixture({ documents });
        try {
            assert.throws(() => loadConfig(), error => {
                assert.ok(error instanceof ConfigError);
                assert.match(error.message, /驗證失敗|資料型別不正確/);
                return true;
            });
        } finally {
            removeConfigFixture(fixture.directory);
        }
    }
});

test('POSIX 上四份 YAML 必須精確為 0600', { skip: process.platform === 'win32' }, () => {
    const fixture = useFixture({ modes: { 'configCommands.yml': 0o640 } });
    try {
        assert.throws(() => loadConfig(), /configCommands\.yml.*0600/);
    } finally {
        removeConfigFixture(fixture.directory);
    }
});

test('固定數值範圍與 Discord 欄位限制會被驗證', () => {
    const cases = [
        ['configCommands.yml', document => { document.stream.checkInterval = 0; }],
        ['configCommands.yml', document => { document.stream.editInterval = 1441; }],
        ['configCommands.yml', document => { document.music.panelUpdateSeconds = 4; }],
        ['configCommands.yml', document => { document.music.queueTitleMaxLength = 98; }],
        ['configCommands.yml', document => { document.music.inactivityTimeoutMinutes = 1441; }],
        ['configModules.yml', document => { document.temporaryVoice.deleteAfterMinutes = 0; }],
        ['configModules.yml', document => { document.keywords.cooldown = 600001; }],
        ['configCommands.yml', document => { document.packageTracking.archiveAfterDays = 3651; }],
        ['configCommands.yml', document => { document.packageTracking.maxActivePackages = 0; }],
        ['configCommands.yml', document => { document.packageTracking.maxActivePackages = 101; }],
        ['configCommands.yml', document => { document.gameCheckIn.checkInTime = '24:00'; }],
        ['configCommands.yml', document => { document.gameCheckIn.checkInTime = '9:00'; }],
        ['configCommands.yml', document => { document.gameCheckIn.userDelayMinMs = -1; }],
        ['configCommands.yml', document => { document.gameCheckIn.userDelayMaxMs = 10001; }],
        ['configCommands.yml', document => { document.gameCheckIn.userDelayMinMs = 1.5; }],
        ['configCommands.yml', document => { document.gameCheckIn.batchDelayMinMs = -1; }],
        ['configCommands.yml', document => { document.gameCheckIn.batchDelayMaxMs = 60001; }],
        ['configCommands.yml', document => { document.gameCheckIn.resultEmojis.error = ''; }],
        ['configCommands.yml', document => { document.gameCheckIn.toggleEmojis.enabled = ''; }],
        ['configCommands.yml', document => { document.music.ytDlpUpdateHours = 721; }],
        ...[0, 11, 1.5, '2'].map(value => ['configCommands.yml', document => {
            document.music.maxConcurrentPreparationsPerGuild = value;
        }]),
        ['configCommands.yml', document => { document.music.maxConcurrentYtDlpProcesses = 11; }],
        ['configCommands.yml', document => { document.music.liveReconnectWindowSeconds = 9; }],
        ['configCommands.yml', document => { document.music.maxDurationMinutes = 1441; }],
        ['configCommands.yml', document => { document.music.maxQueueTracks = 0; }],
        ['configCommands.yml', document => { document.music.maxFileSizeMiB = 4097; }],
        ['configCommands.yml', document => { document.music.maxCacheSizeMiB = 102401; }],
        ['configCommands.yml', document => { document.dataCollection.titleMaxLength = 46; }],
        ['configCommands.yml', document => { document.messageDelete.deleteLimit = 101; }],
        ['configCommands.yml', document => { document.stream.message = ['x'.repeat(1901)]; }],
        ['configCommands.yml', document => { document.minecraft.defaultServer['測試'] = 'x'.repeat(101); }],
        ['configModules.yml', document => { document.member.message.join = ['x'.repeat(1025)]; }],
        ['config.yml', document => { document.embed.color.default = 0x1000000; }],
        ['config.yml', document => { document.log.timezone = 15; }]
    ];

    for (const [fileName, mutate] of cases) {
        const documents = createValidConfigDocuments();
        mutate(documents[fileName]);
        const fixture = useFixture({ documents });
        try {
            assert.throws(() => loadConfig(), ConfigError);
        } finally {
            removeConfigFixture(fixture.directory);
        }
    }
});

test('音樂點播並行上下限皆可套用', () => {
    for (const value of [1, 10]) {
        const documents = createValidConfigDocuments();
        documents['configCommands.yml'].music.maxConcurrentPreparationsPerGuild = value;
        const fixture = useFixture({ documents });
        try { assert.equal(loadConfig().commands.music.maxConcurrentPreparationsPerGuild, value); }
        finally { removeConfigFixture(fixture.directory); }
    }
});

test('Discord UI 邊界值通過 config 後也能建立真實 command catalog', () => {
    const documents = createValidConfigDocuments();
    documents['configCommands.yml'].minecraft.defaultServer = { ['n'.repeat(100)]: 'x'.repeat(100) };
    documents['configModules.yml'].member.message.join = ['x'.repeat(1024)];
    const fixture = useFixture({ documents });
    try {
        const config = loadConfig();
        assert.doesNotThrow(() => buildCommandCatalog(createFeatureManifests(config), {
            adminCommandName: config.startup.adminCommandName
        }));
    } finally {
        removeConfigFixture(fixture.directory);
    }
});

test('Snowflake、HTTP(S) URL 與 Discord enum 會被驗證', () => {
    const cases = [
        ['config.yml', document => { document.startup.clientId = 'abc'; }],
        ['config.yml', document => { document.startup.activityType = 4; }],
        ['config.yml', document => { document.startup.statusType = 'offline'; }],
        ['configCommands.yml', document => { document.about.repository = 'ftp://example.test/repo'; }],
        ['configModules.yml', document => { document.keywords.channels = ['not-a-snowflake']; }]
    ];

    for (const [fileName, mutate] of cases) {
        const documents = createValidConfigDocuments();
        mutate(documents[fileName]);
        const fixture = useFixture({ documents });
        try {
            assert.throws(() => loadConfig(), ConfigError);
        } finally {
            removeConfigFixture(fixture.directory);
        }
    }
});

test('跨欄位規則拒絕半套 Twitch 憑證、反向音樂時長與無效關於指令名稱', () => {
    const cases = [
        document => {
            document.music.minDurationMinutes = 10;
            document.music.maxDurationMinutes = 5;
        },
        document => {
            document.music.maxFileSizeMiB = 512;
            document.music.maxCacheSizeMiB = 256;
        },
        document => {
            document.gameCheckIn.userDelayMinMs = 2501;
            document.gameCheckIn.userDelayMaxMs = 2500;
        },
        document => {
            document.gameCheckIn.batchDelayMinMs = 15001;
            document.gameCheckIn.batchDelayMaxMs = 15000;
        },
        document => { document.about.botNickname = 'Bad Name'; }
    ];

    for (const mutate of cases) {
        const documents = createValidConfigDocuments();
        mutate(documents['configCommands.yml']);
        const fixture = useFixture({ documents });
        try {
            assert.throws(() => loadConfig(), ConfigError);
        } finally {
            removeConfigFixture(fixture.directory);
        }
    }
});

test('中文錯誤不會包含設定中的敏感值', () => {
    const documents = createValidConfigDocuments();
    const secret = 'DO-NOT-LEAK-THIS-SECRET';
    documents['secrets.yml'].discord.token = secret;
    documents['secrets.yml'].twitch.clientSecret = secret;
    documents['secrets.yml'].twitch.clientId = '';
    const fixture = useFixture({ documents });
    try {
        assert.throws(() => loadConfig(), error => {
            assert.ok(error instanceof ConfigError);
            assert.match(error.message, /[\u3400-\u9fff]/u);
            assert.doesNotMatch(error.message, new RegExp(secret));
            return true;
        });
    } finally {
        removeConfigFixture(fixture.directory);
    }
});

test('R2 設定相容舊版、驗證欄位與時區並去重排序', t => {
    function read(backup) {
        const documents = createValidConfigDocuments();
        documents['secrets.yml'].r2 = { accountId: 'a'.repeat(32), accessKeyId: 'access', secretAccessKey: 'secret' };
        if (backup) documents['config.yml'].backup = backup;
        else delete documents['config.yml'].backup;
        const fixture = useFixture({ documents });
        t.after(() => removeConfigFixture(fixture.directory));
        return loadConfig().startup.backup;
    }
    assert.equal(read().enabled, false);
    const r2 = { bucket: 'test-bucket' };
    const valid = { enabled: true, times: ['16:00', '04:00', '16:00'], r2 };
    assert.deepEqual(read(valid).times, ['04:00', '16:00']);
    for (const invalid of [{ times: [] }, { times: ['24:00'] }, { timezone: 'bad/zone' }, { r2: {} },
        { r2: { ...r2, prefix: '../bad' } }, { extra: true }, { r2: { ...r2, invalid: true } }]) {
        assert.throws(() => read({ ...valid, ...invalid }), /backup/);
    }
});

test('一言排程支援舊設定與局部預設，拒絕未知欄位及無效間隔', () => {
    for (const [input, expected] of [
        [undefined, { enabled: true, intervalMinutes: 60 }],
        [{ enabled: false }, { enabled: false, intervalMinutes: 60 }],
        [{ intervalMinutes: 1440 }, { enabled: true, intervalMinutes: 1440 }],
        [{ enabled: 1 }], [{ unknown: true }], [{ intervalMinutes: 0 }],
        [{ intervalMinutes: 1.5 }], [{ intervalMinutes: 1441 }]
    ]) {
        const documents = createValidConfigDocuments();
        if (input) documents['config.yml'].startup.hitokotoRefresh = input;
        else delete documents['config.yml'].startup.hitokotoRefresh;
        const fixture = useFixture({ documents });
        try {
            if (expected) assert.deepEqual(loadConfig().startup.hitokotoRefresh, expected);
            else assert.throws(() => loadConfig(), ConfigError);
        } finally {
            removeConfigFixture(fixture.directory);
        }
    }
});

test('憑證載入後沿用既有介面、遮罩所有服務並解密遷移前資料', t => {
    const { createGameCheckInCredentialCodec } = require('../util/gameCheckInCredentialCodec');
    const { createLogTools } = require('../core/sendLog');
    const metadata = { userID: '123456789012345678', platform: 'hoyolab', revision: 1, updatedAt: '2026-07-22T01:02:03.000Z' };
    const encrypted = createGameCheckInCredentialCodec(TEST_GAME_CHECK_IN_ENCRYPTION_KEY).encrypt('cookie', metadata);
    const documents = createValidConfigDocuments();
    const secrets = documents['secrets.yml'];
    secrets.twitch = { clientId: 'fake-id', clientSecret: 'fake-client-secret' };
    secrets.trackTw.token = 'fake-track';
    secrets.openai.apiKey = 'fake-openai';
    secrets.deepseek.apiKey = 'fake-deepseek';
    for (const name of ['anthropic', 'google', 'compatible']) secrets[name].apiKey = 'fake-' + name;
    secrets.r2 = { accountId: 'a'.repeat(32), accessKeyId: 'fakeAccess', secretAccessKey: 'fakeR2' };
    const fixture = useFixture({ documents });
    t.after(() => removeConfigFixture(fixture.directory));
    const config = loadConfig();
    const { stream, packageTracking, gameCheckIn } = config.commands;
    assert.equal(stream.twitchClientId, secrets.twitch.clientId);
    assert.equal(stream.twitchClientSecret, secrets.twitch.clientSecret);
    assert.equal(packageTracking.trackTwToken, secrets.trackTw.token);
    assert.equal(createGameCheckInCredentialCodec(gameCheckIn.credentialEncryptionKey).decrypt(encrypted, metadata), 'cookie');
    const logger = createLogTools(config);
    for (const value of Object.values(secrets).flatMap(Object.values)) {
        assert.equal(logger.sanitizeLogText(value), '[已遮罩]');
    }
});

test('拒絕舊欄位、未知鍵、無效憑證及缺檔，YAML 錯誤不帶原文', t => {
    for (const mutate of [
        docs => { docs['config.yml'].startup.token = 'legacy'; },
        docs => { docs['configCommands.yml'].gameCheckIn.credentialEncryptionKey = 'legacy'; },
        docs => { docs['secrets.yml'].discord.extra = true; },
        docs => { docs['secrets.yml'].discord.token = ''; },
        docs => { docs['secrets.yml'].twitch.clientId = 'alone'; },
        docs => {
            docs['config.yml'].backup = { enabled: true, r2: { bucket: 'valid-bucket' } };
        }
    ]) {
        const documents = createValidConfigDocuments();
        mutate(documents);
        const fixture = useFixture({ documents });
        t.after(() => removeConfigFixture(fixture.directory));
        assert.throws(loadConfig, ConfigError);
    }
    const fixture = useFixture();
    t.after(() => removeConfigFixture(fixture.directory));
    const file = path.join(fixture.directory, 'secrets.yml');
    fixture.documents['secrets.yml'].discord['fake-private-token'] = '';
    rewriteDocument(fixture.directory, 'secrets.yml', fixture.documents['secrets.yml']);
    assert.throws(loadConfig, error => error instanceof ConfigError && !error.message.includes('fake-private-token'));
    fs.writeFileSync(file, 'discord: [fake-private-token');
    assert.throws(loadConfig, error => error instanceof ConfigError && !error.cause && !error.message.includes('fake-private-token'));
    fs.unlinkSync(file);
    assert.throws(loadConfig, /secrets.yml/);
});

test('POSIX 拒絕過寬的憑證檔與設定目錄權限', { skip: process.platform === 'win32' }, t => {
    const fixture = useFixture({ modes: { 'secrets.yml': 0o640 } });
    t.after(() => removeConfigFixture(fixture.directory));
    assert.throws(loadConfig, /secrets.yml.*0600/);
    fs.chmodSync(fixture.directory, 0o750);
    assert.throws(loadConfig, /0700/);
});

test('AI 設定相容舊版、拒絕覆寫並遮罩金鑰', () => {
    for (const variant of ['legacy', 'enabled', 'missing', 'budget', 'override']) {
        const documents = createValidConfigDocuments();
        const ai = documents['config.yml'].aiChat;
        if (variant === 'legacy') {
            delete documents['config.yml'].aiChat;
            delete documents['secrets.yml'].openai;
        }
        if (variant === 'budget') ai.monthlyUsd = 0.09;
        if (variant === 'override') ai.guilds = {};
        if (['enabled', 'missing'].includes(variant)) ai.enabled = true;
        if (variant === 'enabled') documents['secrets.yml'].openai.apiKey = 'synthetic-key';
        const fixture = useFixture({ documents });
        try {
            if (['budget', 'override', 'missing'].includes(variant)) assert.throws(loadConfig, ConfigError);
            else {
                const config = loadConfig();
                assert.equal(config.startup.aiChat.enabled, variant === 'enabled');
                assert.equal(config.startup.aiChat.monthlyUsd, 8);
                if (ai.enabled) assert.equal(require('../core/sendLog').createLogTools(config).sanitizeLogText('synthetic-key'), '[已遮罩]');
            }
        } finally {
            removeConfigFixture(fixture.directory);
        }
    }
});

test('E.1 雙供應商設定、舊字串、必要金鑰、遮罩與嚴格模型欄位', () => {
    const deep = { provider: 'deepseek', model: 'deepseek-flash' };
    const open = { provider: 'openai', model: 'fake' };
    for (const [primary, fallback, embedding, openKey, deepKey, valid] of [
        [deep, '', '', false, true, true],
        [deep, open, '', true, true, true],
        ['old-model', '', '', true, false, true],
        [open, deep, '', true, false, false],
        [deep, open, '', false, true, false],
        [deep, '', deep, true, true, false],
        [{ ...deep, provider: 'unknown' }, '', '', true, true, false],
        [{ ...deep, url: 'https://invalid.test' }, '', '', true, true, false]
    ]) {
        const documents = createValidConfigDocuments();
        Object.assign(documents['config.yml'].aiChat, {
            enabled: true, primaryModel: primary, fallbackModel: fallback, embeddingModel: embedding
        });
        const secrets = documents['secrets.yml'];
        if (openKey) secrets.openai.apiKey = 'synthetic-open';
        if (deepKey) secrets.deepseek.apiKey = 'synthetic-deep';
        else delete secrets.deepseek;
        const fixture = useFixture({ documents });
        try {
            if (!valid) assert.throws(loadConfig, ConfigError);
            else {
                const config = loadConfig();
                assert.deepEqual(config.startup.aiChat.primaryModel, primary);
                if (deepKey) assert.equal(require('../core/sendLog').createLogTools(config).sanitizeLogText('synthetic-deep'), '[已遮罩]');
            }
        } finally { removeConfigFixture(fixture.directory); }
    }
});

test('E.3 限定驗收服及 DeepSeek Flash，禁止跨供應商備援', () => {
    for (const [trialGuildId, fallbackModel, valid] of [
        ['123456789012345678', '', true], ['bad', '', false], ['123456789012345678', 'other', false]
    ]) {
        const documents = createValidConfigDocuments();
        Object.assign(documents['config.yml'].aiChat, { enabled: true, mode: 'trial', trialGuildId, fallbackModel,
            primaryModel: { provider: 'deepseek', model: 'deepseek-flash' } });
        documents['secrets.yml'].deepseek.apiKey = 'synthetic';
        documents['secrets.yml'].openai.apiKey = 'synthetic';
        const fixture = useFixture({ documents });
        try {
            if (valid) assert.equal(loadConfig().startup.aiChat.trialGuildId, trialGuildId);
            else assert.throws(loadConfig, ConfigError);
        } finally { removeConfigFixture(fixture.directory); }
    }
});

test('E.4 模式及價目表嚴格驗證，拒絕未授權的備援及空白名單', () => {
    for (const [patch, valid] of [
        [{ embeddingDimensions: -1 }, false], [{ embeddingDimensions: 4097 }, false], [{ embeddingDimensions: 2 }, false],
        [{ embeddingVersion: 0 }, false], [{ embeddingVersion: 2 }, true],
        [{ learningMessageCount: 3, learningIntervalMinutes: 10, learningMinMessages: 1 }, true],
        [{ learningMessageCount: 301 }, false], [{ learningMessageCount: 0 }, false],
        [{ learningIntervalMinutes: 0 }, false], [{ learningIntervalMinutes: 1.5 }, false],
        [{ learningMinMessages: 0 }, false], [{ learningMinMessages: 301 }, false],
        [{ learningMode: 'auto' }, false], [{ learningMode: 'collect' }, false],
        [{ learningChannels: ['bad'] }, false], [{ learningMedia: 'yes' }, false], [{ learningMedia: true }, true],
        ...['collect','active'].map(learningMode => [{ learningMode, memoryEnabled: true, chatTrigger: 'auto',
            learningChannels: ['123456789012345678'] }, learningMode === 'collect']),
        [{ recoveryHold: true }, true], [{ recoveryHold: 'true' }, false],
        [{ memoryEnabled: 'true' }, false], [{ memoryEnabled: true }, true],
        [{ imageLimit: 11 }, false], [{ documentLimit: 10001 }, false], [{ imageLimit: 1, documentLimit: 10 }, true],
        [{ autoCooldownSeconds: 0 }, true], [{ autoCooldownSeconds: 120 }, true],
        [{ autoCooldownSeconds: -1 }, false], [{ autoCooldownSeconds: 1.5 }, false],
        [{ autoTriggerPercent: 0 }, true], [{ autoTriggerPercent: 100 }, true],
        [{ autoTriggerPercent: -1 }, false], [{ autoTriggerPercent: 101 }, false], [{ autoTriggerPercent: 0.5 }, false],
        [{}, true], [{ mode: 'unknown' }, false], [{ chatTrigger: 'unknown' }, false], [{ trialUserIds: ['bad'] }, false], [{ liveUserIds: [] }, false],
        [{ trialBudgetUsd: 0 }, false], [{ rates: [] }, false], [{ fallbackModel: 'other' }, false],
        [{ allowedProviders: ['openai'] }, false], [{ offPeakDates: ['bad'] }, false]
    ]) {
        const documents = createValidConfigDocuments();
        Object.assign(documents['config.yml'].aiChat, { enabled: true, mode: 'live',
            liveGuildId: '123456789012345678', liveUserIds: ['123456789012345679'],
            primaryModel: { provider: 'deepseek', model: 'deepseek-flash' }, ...patch });
        documents['secrets.yml'].deepseek.apiKey = 'synthetic';
        documents['secrets.yml'].openai.apiKey = 'synthetic';
        const fixture = useFixture({ documents });
        try {
            if (valid) {
                assert.equal(loadConfig().startup.aiChat.mode, 'live');
                assert.equal(loadConfig().startup.aiChat.embeddingDimensions, 0);
                assert.equal(loadConfig().startup.aiChat.embeddingVersion, patch.embeddingVersion ?? 1);
                const ai = loadConfig().startup.aiChat;
                assert.equal(ai.learningMessageCount, patch.learningMessageCount ?? 100);
                assert.equal(ai.learningIntervalMinutes, patch.learningIntervalMinutes ?? 1440);
                assert.equal(ai.learningMinMessages, patch.learningMinMessages ?? 20);
                assert.equal(loadConfig().startup.aiChat.learningMedia, patch.learningMedia ?? false);
                assert.equal(loadConfig().startup.aiChat.learningMode, patch.learningMode ?? 'off');
                assert.equal(loadConfig().startup.aiChat.recoveryHold, patch.recoveryHold ?? false);
                assert.equal(loadConfig().startup.aiChat.memoryEnabled, patch.memoryEnabled ?? false);
                assert.equal(loadConfig().startup.aiChat.autoCooldownSeconds, patch.autoCooldownSeconds ?? 60);
                assert.equal(loadConfig().startup.aiChat.autoTriggerPercent, patch.autoTriggerPercent ?? 50);
            }
            else assert.throws(loadConfig, ConfigError);
        } finally { removeConfigFixture(fixture.directory); }
    }
});

test('E.4.1 供應商註冊、第三方端點、獨立金鑰遮罩與向量授權', () => {
    for (const [url, ok] of [['https://example.org/v1', true], ['', false], ['http://example.org', false],
        ['https://user@example.org', false], ['https://example.org?key=x', false], ['https://127.0.0.1', false]]) {
        const documents = createValidConfigDocuments();
        const primaryModel = { provider: 'anthropic', model: 'claude-test' };
        const fallbackModel = { provider: 'compatible', model: 'team/test' };
        const embeddingModel = { provider: 'google', model: 'gemini-test' };
        const refs = [primaryModel, fallbackModel, embeddingModel];
        Object.assign(documents['config.yml'].aiChat, { enabled: true, mode: 'trial', trialGuildId: '123456789012345678',
            primaryModel, fallbackModel, embeddingModel, embeddingDimensions: 768, compatibleBaseUrl: url, allowedProviders: refs.map(r => r.provider),
            rates: refs.map(r => ({ ...r, tools: r !== embeddingModel, input: 1, cached: 0, output: r === embeddingModel ? 0 : 1 })) });
        for (const r of refs) documents['secrets.yml'][r.provider].apiKey = 'synthetic-' + r.provider;
        const fixture = useFixture({ documents });
        try {
            if (!ok) assert.throws(loadConfig, ConfigError);
            else {
                const config = loadConfig();
                const log = require('../core/sendLog').createLogTools(config);
                for (const r of refs) assert.equal(log.sanitizeLogText('synthetic-' + r.provider), '[已遮罩]');
            }
        } finally { removeConfigFixture(fixture.directory); }
    }
});

test('F 每個模型分別宣告圖片能力，省略關閉，拒絕字串', () => {
    for (const vision of [undefined, true, 'true']) {
        const documents = createValidConfigDocuments();
        documents['config.yml'].aiChat.rates = [{ provider: 'deepseek', model: 'deepseek-flash', tools: true,
            input: 1, cached: 0, output: 1, vision }];
        const fixture = useFixture({ documents });
        try {
            if (typeof vision === 'string') assert.throws(loadConfig, ConfigError);
            else assert.equal(loadConfig().startup.aiChat.rates[0].vision, vision ?? false);
        } finally { removeConfigFixture(fixture.directory); }
    }
});

test('H.1 免金鑰和零費率僅適用本機相容向量，外部仍需 HTTPS', () => {
    const localEmbeddingBaseUrl = 'http://127.0.0.1:8081/v1';
    for (const [patch, ok] of [[{}, true], [{ localEmbeddingBaseUrl: '' }, false],
        [{ localEmbeddingBaseUrl: 'http://127.0.0.1:65536' }, false], [{ embeddingThreshold: 0 }, false],
        [{ localEmbeddingBaseUrl: 'http://127.0.0.1:8081@evil.example/v1' }, false],
        [{ allowedProviders: ['deepseek'] }, false], [{ embeddingQueryPrefix: 'x'.repeat(129) }, false]]) {
        const documents = createValidConfigDocuments();
        const embeddingModel = { provider: 'compatible', model: 'org/vec' };
        const primaryModel = { provider: 'deepseek', model: 'deepseek-flash' };
        Object.assign(documents['config.yml'].aiChat, { enabled: true, mode: 'trial', trialGuildId: '123456789012345678',
            primaryModel, embeddingModel, localEmbeddingBaseUrl, embeddingDimensions: 512, allowedProviders: ['deepseek','compatible'],
            rates: [{ ...primaryModel, tools: true, input: 1, cached: 0, output: 1 },
                { ...embeddingModel, tools: false, input: 0, cached: 0, output: 0 }], ...patch });
        documents['secrets.yml'].deepseek.apiKey = 'synthetic';
        const fixture = useFixture({ documents });
        try {
            if (ok) assert.equal(loadConfig().startup.aiChat.embeddingThreshold, 0.7);
            else assert.throws(loadConfig, ConfigError);
        } finally { removeConfigFixture(fixture.directory); }
    }
});
