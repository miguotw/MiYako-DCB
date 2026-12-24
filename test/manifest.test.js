'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { GatewayIntentBits } = require('discord.js');
const { buildCommandCatalog } = require('../core/commandCatalog');
const { loadConfig } = require('../core/config');
const { createFeatureManifests } = require('../src/features');

function disabledLoggerConfig() {
    const config = structuredClone(loadConfig());
    config.modules.member.enable = false;
    config.modules.message.enable.create = false;
    config.modules.message.enable.update = false;
    config.modules.message.enable.delete = false;
    config.modules.role.enable = false;
    config.modules.voice.enable = false;
    return config;
}

const FEATURE_FILES = [
    'about', 'hitokoto', 'ipQuery', 'minecraft', 'ping', 'unixTimestamp',
    'announcement', 'globalAnnouncement', 'messageDelete', 'userInfo', 'music', 'packageTracking',
    'gameCheckIn', 'dataCollection', 'raffle', 'temporaryVoice', 'twitchStream', 'keywords',
    'memberLifecycle', 'memberLogger', 'messageLogger', 'roleLogger', 'voiceLogger', 'backup', 'aiChat', 'presence'
];

const COMMAND_FEATURES = new Map([
    ['about', config => config.commands.about],
    ['hitokoto', config => config.commands.hitokoto],
    ['ipQuery', config => config.commands.ipQuery],
    ['minecraft', config => config.commands.minecraft],
    ['ping', config => config.commands.ping],
    ['unixTimestamp', config => config.commands.unixTimestamp],
    ['announcement', config => config.commands.announcement],
    ['globalAnnouncement', config => config.commands.globalAnnouncement],
    ['messageDelete', config => config.commands.messageDelete],
    ['userInfo', config => config.commands.userInfo],
    ['music', config => config.commands.music],
    ['packageTracking', config => config.commands.packageTracking],
    ['gameCheckIn', config => config.commands.gameCheckIn],
    ['dataCollection', config => config.commands.dataCollection],
    ['raffle', config => config.commands.raffle],
    ['temporaryVoice', config => config.modules.temporaryVoice],
    ['twitchStream', config => config.commands.stream]
]);

test('每個 feature 模組各自匯出 createManifest(config)', () => {
    for (const file of FEATURE_FILES) {
        const feature = require(`../src/features/${file}`);
        assert.equal(typeof feature.createManifest, 'function', file);
    }
});

test('實際 feature manifest 名稱唯一，重複名稱會在 catalog 建立時失敗', () => {
    const config = loadConfig();
    const manifests = createFeatureManifests(config);
    const names = manifests.map(manifest => manifest.name);
    assert.equal(new Set(names).size, names.length);

    const duplicate = { ...manifests[0], commands: [], interactions: [] };
    assert.throws(
        () => buildCommandCatalog([...manifests, duplicate], { adminCommandName: config.startup.adminCommandName }),
        /Feature manifest 名稱重複/
    );
});

test('runtime/deploy 共用 catalog 的 command JSON 與 enabled command descriptor 一致', () => {
    const config = loadConfig();
    const catalog = buildCommandCatalog(createFeatureManifests(config), {
        adminCommandName: config.startup.adminCommandName
    });

    assert.deepEqual(
        catalog.commandJson,
        catalog.commands.map(command => command.data.toJSON())
    );
    assert.equal(catalog.commandJson.length, catalog.commands.length);
    assert.deepEqual(
        catalog.commandJson.map(command => command.name),
        ['關於みやこ', '一言', '網際協定位址資訊', '麥塊', '延遲', '時間戳', '發送全域消息', '音樂', '物流追蹤', '遊戲簽到', config.startup.adminCommandName]
    );

    const admin = catalog.commands.find(command => command.name === config.startup.adminCommandName);
    assert.equal(admin.access, 'admin');
    assert.equal(admin.data.toJSON().options.length, 7);
});

test('manifest factory 完全使用呼叫端注入的 config 建立指令', () => {
    const config = structuredClone(loadConfig());
    config.commands.about.botNickname = '測試機器人';
    const catalog = buildCommandCatalog(createFeatureManifests(config), {
        adminCommandName: config.startup.adminCommandName
    });
    assert.equal(catalog.commandJson[0].name, '關於測試機器人');
    assert.equal(catalog.commandJson.some(command => command.name === '關於みやこ'), false);
});

test('實際 enabled manifests 推導出預設最小 Gateway Intents 聯集', () => {
    const config = loadConfig();
    const catalog = buildCommandCatalog(createFeatureManifests(config), {
        adminCommandName: config.startup.adminCommandName
    });
    const minimumIntents = [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildVoiceStates
    ];

    assert.deepEqual(new Set(catalog.intents), new Set(minimumIntents));
    assert.equal(catalog.intents.includes(GatewayIntentBits.DirectMessages), false);
});

test('遊戲簽到 manifest 註冊遊戲設定 exact 與 toggle prefix 路由', () => {
    const config = loadConfig();
    const manifest = createFeatureManifests(config).find(item => item.name === 'gameCheckIn');
    const games = manifest.interactions.find(route => route.kind === 'button' && route.id === 'game_checkin_games');
    const toggle = manifest.interactions.find(route => route.kind === 'button'
        && route.id === 'game_checkin_game_toggle');
    assert.equal(games.match, 'exact');
    assert.equal(toggle.match, 'prefix');
    assert.equal(games.access, 'public');
    assert.equal(toggle.access, 'public');
});

test('全域消息 manifest 使用 provider gate 與動態確認按鈕路由', () => {
    const config = loadConfig();
    const manifest = createFeatureManifests(config).find(item => item.name === 'globalAnnouncement');
    assert.equal(manifest.commands[0].scope, 'provider');
    assert.equal(manifest.commands[0].access, 'provider');
    assert.equal(manifest.commands[0].data.toJSON().dm_permission, false);
    assert.equal(manifest.intents.includes(GatewayIntentBits.MessageContent), true);
    for (const id of ['global_announcement_confirm', 'global_announcement_cancel']) {
        const route = manifest.interactions.find(item => item.kind === 'button' && item.id === id);
        assert.equal(route.match, 'prefix');
        assert.equal(route.access, 'provider');
    }
});

test('停用四種 logger 後不會加入 manifest 或額外 Gateway Intent', () => {
    const config = disabledLoggerConfig();
    const manifests = createFeatureManifests(config);
    const loggerNames = ['memberLogger', 'messageLogger', 'roleLogger', 'voiceLogger'];
    for (const name of loggerNames) {
        assert.equal(manifests.find(manifest => manifest.name === name).enabled, false);
    }

    const catalog = buildCommandCatalog(manifests, {
        adminCommandName: config.startup.adminCommandName
    });
    for (const name of loggerNames) {
        assert.equal(catalog.manifests.some(manifest => manifest.name === name), false);
    }

    const enabledIntentUnion = new Set(
        manifests
            .filter(manifest => manifest.enabled !== false)
            .flatMap(manifest => manifest.intents || [])
    );
    assert.deepEqual(new Set(catalog.intents), enabledIntentUnion);

    const disabledOnlyIntent = GatewayIntentBits.GuildModeration;
    const isolatedCatalog = buildCommandCatalog([
        {
            name: 'enabled',
            enabled: true,
            intents: [GatewayIntentBits.Guilds],
            commands: [],
            interactions: []
        },
        {
            name: 'disabledLogger',
            enabled: false,
            intents: [disabledOnlyIntent],
            commands: [],
            interactions: []
        }
    ], { adminCommandName: config.startup.adminCommandName });
    assert.deepEqual(isolatedCatalog.intents, [GatewayIntentBits.Guilds]);
    assert.equal(isolatedCatalog.intents.includes(disabledOnlyIntent), false);
});

test('17 個指令開關會停用整個 feature、互動、啟動與 intents', () => {
    for (const [featureName, selectConfig] of COMMAND_FEATURES) {
        const config = structuredClone(loadConfig());
        selectConfig(config).enable = false;
        const manifest = createFeatureManifests(config).find(item => item.name === featureName);
        assert.equal(manifest.enabled, false, featureName);
        const catalog = buildCommandCatalog([manifest], { adminCommandName: config.startup.adminCommandName });
        assert.deepEqual(catalog.manifests, [], featureName);
        assert.deepEqual(catalog.commands, [], featureName);
        assert.deepEqual(catalog.interactions, [], featureName);
        assert.deepEqual(catalog.intents, [], featureName);
    }
});

test('全部管理指令停用時不建立 admin aggregate', () => {
    const config = structuredClone(loadConfig());
    for (const section of ['announcement', 'raffle', 'dataCollection', 'messageDelete', 'userInfo', 'stream']) {
        config.commands[section].enable = false;
    }
    config.modules.temporaryVoice.enable = false;
    const catalog = buildCommandCatalog(createFeatureManifests(config), {
        adminCommandName: config.startup.adminCommandName
    });
    assert.equal(catalog.commands.some(command => command.name === config.startup.adminCommandName), false);
});

test('物流、音樂新舊 ID 保持 exact，動態 ID 保留 prefix 與權限', () => {
    const routes = createFeatureManifests(loadConfig()).flatMap(feature => feature.interactions);
    for (const [kind, id, match, access] of [
        ['button', 'package_panel_add', 'exact', 'public'],
        ['button', 'package_panel_add:detached', 'exact', 'public'],
        ['modal', 'package_panel_add_modal', 'exact', 'public'],
        ['modal', 'package_panel_add_modal:detached', 'exact', 'public'],
        ['modal', 'music_request_modal', 'exact', 'public'],
        ['modal', 'music_request_modal:next', 'exact', 'public'],
        ['select', 'music_queue_remove', 'prefix', 'public'],
        ['button', 'raffle_join', 'prefix', 'public'],
        ['button', 'announcement_preview', 'prefix', 'admin'],
        ['button', 'raffle_preview', 'prefix', 'admin'],
        ['button', 'data_collection_preview', 'prefix', 'admin'],
        ['select', 'twitch_stream_remove', 'prefix', 'admin'],
        ['button', 'global_announcement_cancel', 'prefix', 'provider']
    ]) {
        const matches = routes.filter(route => route.kind === kind && route.id === id);
        assert.deepEqual(matches.map(route => [route.match, route.access]), [[match, access]], id);
    }
});

test('所有功能的指令及互動權限一致，管理功能僅開放指定的成員操作', () => {
    const manifests = createFeatureManifests(loadConfig());
    assert.deepEqual(manifests.map(item => item.name).sort(), [...FEATURE_FILES].sort());
    const admin = new Set(['backup', 'announcement', 'messageDelete', 'userInfo', 'dataCollection', 'raffle', 'temporaryVoice', 'twitchStream']);
    const publicActions = new Set([
        'raffle:raffle_join', 'dataCollection:data_collection_submit', 'dataCollection:data_collection_modal',
        'dataCollection:data_collection_delete', 'dataCollection:data_collection_delete_modal'
    ]);
    for (const { name, commands, interactions } of manifests) {
        const access = name === 'globalAnnouncement' ? 'provider' : admin.has(name) ? 'admin' : 'public';
        assert.equal(commands.length, (name === 'backup' || COMMAND_FEATURES.has(name)) ? 1 : 0, name);
        for (const command of commands) assert.equal(command.access, access, name);
        for (const route of interactions) {
            const key = name + ':' + route.id;
            assert.equal(route.access, publicActions.delete(key) ? 'public' : access, key);
        }
    }
    assert.deepEqual([...publicActions], []);
});
