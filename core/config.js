'use strict';

const fs = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');
const { z } = require('zod');
const { names, registry, validEndpoint, localEndpoint } = require('../util/aiChat/providers');
const { runtimeOptions } = require('../util/aiChat/models');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const CONFIG_FILES = Object.freeze({
    base: 'config.yml',
    commands: 'configCommands.yml',
    modules: 'configModules.yml'
});

const DISCORD_COMMAND_NAME = /^[-_\p{L}\p{N}\p{sc=Devanagari}\p{sc=Thai}]{1,32}$/u;
const SNOWFLAKE = /^[1-9]\d{16,19}$/;

let cachedConfig;

class ConfigError extends Error {
    constructor(message, options) {
        super(message, options);
        this.name = 'ConfigError';
    }
}

const strictObject = shape => z.strictObject(shape);
const trimmedText = (label, maximum = 2000) => z.string()
    .trim()
    .min(1, `${label}不得空白`)
    .max(maximum, `${label}不得超過 ${maximum} 個字元`);
const optionalSecret = maximum => z.string()
    .trim()
    .max(maximum, `憑證不得超過 ${maximum} 個字元`);
const snowflake = label => z.string()
    .trim()
    .regex(SNOWFLAKE, `${label}必須是有效的 Discord Snowflake`);
const httpUrl = label => z.string()
    .trim()
    .url(`${label}必須是有效網址`)
    .refine(value => value.startsWith('http://') || value.startsWith('https://'), `${label}只允許 HTTP(S) 網址`);
const integerRange = (label, minimum, maximum) => z.number()
    .int(`${label}必須是整數`)
    .min(minimum, `${label}不得小於 ${minimum}`)
    .max(maximum, `${label}不得大於 ${maximum}`);
const nonnegativeInteger = label => z.number()
    .int(`${label}必須是整數`)
    .min(0, `${label}不得小於 0`);
const color = label => integerRange(label, 0x000000, 0xffffff);
const messageList = label => z.array(trimmedText(`${label}內容`))
    .min(1, `${label}至少需要一筆內容`);
const emoji = label => trimmedText(label, 100);
const commandEnable = () => z.boolean().default(true);
const dailyTime = label => z.string()
    .trim()
    .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, `${label}必須使用 HH:mm 格式`);
const aes256Key = label => z.string()
    .trim()
    .refine(value => value === '' || /^[0-9a-f]{64}$/i.test(value), `${label}必須是 64 字元十六進位字串`)
    .default('');

const commandName = label => trimmedText(label, 32)
    .refine(value => DISCORD_COMMAND_NAME.test(value), `${label}不符合 Discord Slash Command 名稱規則`)
    .refine(value => value === value.toLocaleLowerCase(), `${label}中的英文必須為小寫`);

function createSecretsSchema(backupEnabled, checkInEnabled) {
    const r2Field = (maximum, pattern) => {
        const field = optionalSecret(maximum);
        return backupEnabled ? field.regex(pattern, '請填寫有效的 R2 設定') : field.default('');
    };
    return strictObject({
        ...Object.fromEntries(names.map(name => [name,
            strictObject({ apiKey: optionalSecret(512).default('') }).prefault({})])),
        discord: strictObject({ token: trimmedText('discord.token', 512) }),
        twitch: strictObject({
            clientId: optionalSecret(255),
            clientSecret: optionalSecret(255)
        }).refine(value => Boolean(value.clientId) === Boolean(value.clientSecret), {
            path: ['clientId'],
            message: 'Twitch Client ID 與 Client Secret 必須同時填寫或同時留空'
        }),
        trackTw: strictObject({ token: optionalSecret(512) }),
        r2: strictObject({
            accountId: r2Field(32, /^[a-f0-9]{32}$/i),
            accessKeyId: r2Field(128, /^[a-zA-Z0-9]+$/),
            secretAccessKey: r2Field(256, /^\S+$/)
        }).prefault({}),
        gameCheckIn: strictObject({
            credentialEncryptionKey: aes256Key('gameCheckIn.credentialEncryptionKey')
                .refine(key => !checkInEnabled || Boolean(key), '啟用遊戲簽到時必須設定加密金鑰')
        })
    });
}

const backupSchema = strictObject({
    enabled: z.boolean().default(false),
    times: z.array(z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)).min(1)
        .transform(times => [...new Set(times)].sort()).default(['04:00']),
    timezone: trimmedText('backup.timezone', 100).refine(zone => {
        try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; }
        catch { return false; }
    }, '時區無效').default('Asia/Taipei'),
    r2: strictObject({
        bucket: optionalSecret(63).default(''),
        prefix: z.string().regex(/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/).max(256).default('MiYako-DCB')
    }).prefault({})
}).superRefine(({ enabled, r2 }, ctx) => {
    if (enabled && !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(r2.bucket)) {
        ctx.addIssue({ code: 'custom', path: ['r2', 'bucket'], message: '請填寫有效的 R2 設定' });
    }
});

const alias = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
    .refine(value => !Object.hasOwn(Object.prototype, value));
const modelDefinition = strictObject({
    provider: z.enum(names),
    model: z.string().trim().max(128).regex(/^[a-zA-Z0-9._:-]+(?:\/[a-zA-Z0-9._:-]+)*$/).refine(v => v !== '__proto__'),
    tools: z.boolean(),
    vision: z.boolean().default(false),
    pricing: strictObject({
        input: z.number().nonnegative().max(100000),
        cached: z.number().nonnegative(),
        cacheWrite: z.number().positive().max(100000).optional(),
        output: z.number().nonnegative().max(100000),
        offPeakFactor: z.number().positive().max(1).default(1)
    })
}).refine(({ provider, model, tools, pricing: r }) =>
    (r.input > 0 || (provider === 'compatible' && !tools && !r.output && !r.cacheWrite))
    && (provider === 'compatible' || !model.includes('/')) && r.cached <= r.input
    && (tools ? r.output > 0 : registry[provider].embedding && !r.output)
    && (provider === 'deepseek' || r.offPeakFactor === 1));

const aiModule = strictObject({
    enabled: z.boolean().default(false),
    ownerChannelId: snowflake('aiChat.ownerChannelId').optional(),
    maintenance: strictObject({
        recoveryHold: z.boolean().default(false)
    }).prefault({}),
    chat: strictObject({
        trigger: z.enum(['mention', 'conversation', 'auto']).default('mention'),
        auto: strictObject({
            triggerPercent: z.int().min(0).max(100).default(50),
            cooldownSeconds: z.int().nonnegative().max(2147483).default(60)
        }).prefault({}),
        context: strictObject({
            limit: z.int().positive().default(30),
            idleMinutes: z.int().positive().default(30)
        }).prefault({}),
        attachments: strictObject({
            imageLimit: z.int().positive().max(10).default(3),
            documentLimit: z.int().positive().max(10000).default(5000)
        }).prefault({})
    }).prefault({}),
    providers: strictObject({
        allowed: z.array(z.enum(names)).default(['deepseek']),
        compatible: strictObject({
            baseUrl: z.string().max(512).refine(v => !v || validEndpoint(v)).default('')
        }).prefault({})
    }).prefault({}),
    billing: strictObject({
        monthlyUsd: z.number().min(0.1).max(100000).default(8),
        detailDays: z.int().positive().default(90),
        reportMonths: z.int().positive().default(12)
    }).prefault({}),
    memory: strictObject({
        enabled: z.boolean().default(false),
        learning: strictObject({
            enabled: z.boolean().default(false),
            trigger: strictObject({
                messageCount: z.int().min(1).max(300).default(100),
                intervalMinutes: z.int().min(1).max(104249991).default(1440),
                minMessages: z.int().min(1).max(300).default(20)
            }).prefault({})
        }).prefault({}),
        pinPercent: z.int().min(0).max(100).default(30),
        cleanupDays: z.int().positive().default(7),
        embedding: strictObject({
            localBaseUrl: z.string().max(512).refine(v => !v || localEndpoint(v)).default(''),
            dimensions: z.int().min(0).max(4096).default(0),
            threshold: z.number().positive().max(1).default(0.7),
            queryPrefix: z.string().max(128).default(''),
            documentPrefix: z.string().max(128).default(''),
            version: z.int().positive().default(1),
            model: alias.or(z.literal('')).default('')
        }).prefault({})
    }).prefault({}),
    models: strictObject({
        primary: alias.or(z.literal('')).default(''),
        fallback: alias.or(z.literal('')).default(''),
        catalog: z.record(alias, modelDefinition).default({})
    }).prefault({})
}).prefault({}).superRefine(({ models, memory, enabled }, ctx) => {
    const ids = new Set();
    for (const { provider, model } of Object.values(models.catalog)) {
        const id = provider + '/' + model;
        if (ids.has(id)) ctx.addIssue({ code: 'custom', message: '模型重複定義' });
        ids.add(id);
    }
    for (const [name, tools] of [[models.primary, true], [models.fallback, true], [memory.embedding.model, false]]) {
        if (name && models.catalog[name]?.tools !== tools) ctx.addIssue({ code: 'custom', message: '模型別名不存在或用途不符' });
    }
    if (enabled && !models.primary) ctx.addIssue({ code: 'custom', message: '缺少主模型' });
}).transform(value => {
    const ref = name => {
        if (!name) return '';
        const { provider, model } = value.models.catalog[name];
        return { provider, model };
    };
    return {
        enabled: value.enabled,
        ownerChannelId: value.ownerChannelId,
        recoveryHold: value.maintenance.recoveryHold,
        chatTrigger: value.chat.trigger,
        autoTriggerPercent: value.chat.auto.triggerPercent,
        autoCooldownSeconds: value.chat.auto.cooldownSeconds,
        contextLimit: value.chat.context.limit,
        idleMinutes: value.chat.context.idleMinutes,
        imageLimit: value.chat.attachments.imageLimit,
        documentLimit: value.chat.attachments.documentLimit,
        allowedProviders: value.providers.allowed,
        compatibleBaseUrl: value.providers.compatible.baseUrl,
        monthlyUsd: value.billing.monthlyUsd,
        detailDays: value.billing.detailDays,
        reportMonths: value.billing.reportMonths,
        memoryEnabled: value.memory.enabled,
        learningEnabled: value.memory.learning.enabled,
        learningMessageCount: value.memory.learning.trigger.messageCount,
        learningIntervalMinutes: value.memory.learning.trigger.intervalMinutes,
        learningMinMessages: value.memory.learning.trigger.minMessages,
        pinPercent: value.memory.pinPercent,
        cleanupDays: value.memory.cleanupDays,
        localEmbeddingBaseUrl: value.memory.embedding.localBaseUrl,
        embeddingDimensions: value.memory.embedding.dimensions,
        embeddingThreshold: value.memory.embedding.threshold,
        embeddingQueryPrefix: value.memory.embedding.queryPrefix,
        embeddingDocumentPrefix: value.memory.embedding.documentPrefix,
        embeddingVersion: value.memory.embedding.version,
        primaryModel: ref(value.models.primary),
        fallbackModel: ref(value.models.fallback),
        embeddingModel: ref(value.memory.embedding.model),
        rates: Object.values(value.models.catalog).map(({ pricing, ...item }) => ({ ...item, ...pricing }))
    };
});

const baseConfigSchema = strictObject({
    backup: backupSchema.prefault({}),
    startup: strictObject({
        clientId: snowflake('startup.clientId'),
        guildId: snowflake('startup.guildId').optional(),
        adminCommandName: commandName('startup.adminCommandName'),
        hitokotoRefresh: strictObject({
            enabled: z.boolean().default(true),
            intervalMinutes: integerRange('startup.hitokotoRefresh.intervalMinutes', 1, 1440).default(60)
        }).prefault({}),
        activityType: z.union([
            z.literal(0),
            z.literal(1),
            z.literal(2),
            z.literal(3),
            z.literal(5)
        ], { error: 'startup.activityType 必須是 Discord 支援的活動類型' }),
        statusType: z.enum(['online', 'idle', 'dnd', 'invisible'], {
            error: 'startup.statusType 必須是 online、idle、dnd 或 invisible'
        })
    }),
    log: strictObject({
        channel: snowflake('log.channel'),
        timezone: integerRange('log.timezone', -12, 14)
    }),
    embed: strictObject({
        showStatusAccentColor: z.boolean().default(false),
        color: strictObject({
            default: color('embed.color.default'),
            success: color('embed.color.success'),
            error: color('embed.color.error')
        })
    }),
    emoji: strictObject({
        success: emoji('emoji.success'),
        error: emoji('emoji.error'),
        loading: emoji('emoji.loading')
    })
});

const commandsConfigSchema = strictObject({
    announcement: strictObject({ enable: commandEnable(), emoji: emoji('announcement.emoji') }),
    globalAnnouncement: strictObject({
        enable: commandEnable(),
        emoji: emoji('globalAnnouncement.emoji')
    }).default({ enable: true, emoji: '📢' }),
    raffle: strictObject({ enable: commandEnable(), emoji: emoji('raffle.emoji') }),
    dataCollection: strictObject({
        enable: commandEnable(),
        emoji: emoji('dataCollection.emoji'),
        titleMaxLength: integerRange('dataCollection.titleMaxLength', 1, 45),
        submissionMaxLength: integerRange('dataCollection.submissionMaxLength', 1, 700)
    }),
    messageDelete: strictObject({
        enable: commandEnable(),
        emoji: emoji('messageDelete.emoji'),
        deleteLimit: integerRange('messageDelete.deleteLimit', 1, 100)
    }),
    userInfo: strictObject({ enable: commandEnable(), emoji: emoji('userInfo.emoji') }),
    stream: strictObject({
        enable: commandEnable(),
        checkInterval: integerRange('stream.checkInterval', 1, 1440),
        editInterval: integerRange('stream.editInterval', 1, 1440),
        notifyOnStartupLive: z.boolean(),
        message: z.array(trimmedText('stream.message 內容', 1900))
            .min(1, 'stream.message 至少需要一筆內容')
    }),
    about: strictObject({
        enable: commandEnable(),
        emoji: emoji('about.emoji'),
        botNickname: trimmedText('about.botNickname', 30),
        introduce: trimmedText('about.introduce', 4096),
        provider: snowflake('about.provider'),
        repository: httpUrl('about.repository')
    }).superRefine((about, context) => {
        const fullName = `關於${about.botNickname}`;
        if (!DISCORD_COMMAND_NAME.test(fullName) || fullName !== fullName.toLocaleLowerCase()) {
            context.addIssue({
                code: 'custom',
                path: ['botNickname'],
                message: '完整的「關於」指令名稱不符合 Discord Slash Command 名稱規則'
            });
        }
    }),
    ping: strictObject({ enable: commandEnable(), emoji: emoji('ping.emoji') }),
    hitokoto: strictObject({ enable: commandEnable(), emoji: emoji('hitokoto.emoji') }),
    packageTracking: strictObject({
        enable: commandEnable(),
        emoji: emoji('packageTracking.emoji'),
        checkInterval: integerRange('packageTracking.checkInterval', 1, 1440),
        historyStatusMaxLength: integerRange('packageTracking.historyStatusMaxLength', 1, 1024),
        archiveAfterDays: integerRange('packageTracking.archiveAfterDays', 1, 3650),
        maxActivePackages: integerRange('packageTracking.maxActivePackages', 1, 100).default(20)
    }),
    gameCheckIn: strictObject({
        enable: commandEnable(),
        emoji: emoji('gameCheckIn.emoji'),
        resultEmojis: strictObject({
            success: emoji('gameCheckIn.resultEmojis.success'),
            already: emoji('gameCheckIn.resultEmojis.already'),
            skipped: emoji('gameCheckIn.resultEmojis.skipped'),
            error: emoji('gameCheckIn.resultEmojis.error')
        }).default({ success: '🟢', already: '🟡', skipped: '🟠', error: '🔴' }),
        toggleEmojis: strictObject({
            enabled: emoji('gameCheckIn.toggleEmojis.enabled'),
            disabled: emoji('gameCheckIn.toggleEmojis.disabled')
        }).default({ enabled: '✅', disabled: '⏸️' }),
        checkInTime: dailyTime('gameCheckIn.checkInTime'),
        userDelayMinMs: integerRange('gameCheckIn.userDelayMinMs', 0, 10000).default(500),
        userDelayMaxMs: integerRange('gameCheckIn.userDelayMaxMs', 0, 10000).default(2500),
        batchDelayMinMs: integerRange('gameCheckIn.batchDelayMinMs', 0, 60000).default(5000),
        batchDelayMaxMs: integerRange('gameCheckIn.batchDelayMaxMs', 0, 60000).default(15000)
    }).superRefine((gameCheckIn, context) => {
        if (gameCheckIn.userDelayMinMs > gameCheckIn.userDelayMaxMs) {
            context.addIssue({
                code: 'custom',
                path: ['userDelayMaxMs'],
                message: 'gameCheckIn.userDelayMaxMs 不得小於 userDelayMinMs'
            });
        }
        if (gameCheckIn.batchDelayMinMs > gameCheckIn.batchDelayMaxMs) {
            context.addIssue({
                code: 'custom',
                path: ['batchDelayMaxMs'],
                message: 'gameCheckIn.batchDelayMaxMs 不得小於 batchDelayMinMs'
            });
        }
    }),
    ipQuery: strictObject({ enable: commandEnable(), emoji: emoji('ipQuery.emoji') }),
    minecraft: strictObject({
        enable: commandEnable(),
        emoji: emoji('minecraft.emoji'),
        defaultServer: z.record(
            trimmedText('minecraft.defaultServer 的伺服器名稱', 100),
            trimmedText('minecraft.defaultServer 的伺服器位址', 100)
        ).refine(servers => Object.keys(servers).length >= 1, 'minecraft.defaultServer 至少需要一筆伺服器')
            .refine(servers => Object.keys(servers).length <= 25, 'minecraft.defaultServer 最多只能有 25 筆伺服器')
    }),
    unixTimestamp: strictObject({ enable: commandEnable(), emoji: emoji('unixTimestamp.emoji') }),
    music: strictObject({
        enable: commandEnable(),
        emoji: emoji('music.emoji'),
        panelUpdateSeconds: integerRange('music.panelUpdateSeconds', 5, 3600),
        inactivityTimeoutMinutes: integerRange('music.inactivityTimeoutMinutes', 1, 1440),
        volumePercent: integerRange('music.volumePercent', 0, 100),
        queueTitleMaxLength: integerRange('music.queueTitleMaxLength', 1, 97).default(20),
        maxDurationMinutes: nonnegativeInteger('music.maxDurationMinutes').max(1440, 'music.maxDurationMinutes 不得大於 1440'),
        minDurationMinutes: nonnegativeInteger('music.minDurationMinutes').max(1440, 'music.minDurationMinutes 不得大於 1440'),
        allowPlaylists: z.boolean(),
        maxPlaylistTracks: integerRange('music.maxPlaylistTracks', 1, 100),
        allowLiveStreams: z.boolean().default(true),
        maxConcurrentPreparationsPerGuild: integerRange('music.maxConcurrentPreparationsPerGuild', 1, 10).default(2),
        maxConcurrentYtDlpProcesses: integerRange('music.maxConcurrentYtDlpProcesses', 1, 10).default(3),
        liveReconnectWindowSeconds: integerRange('music.liveReconnectWindowSeconds', 10, 600).default(120),
        ytDlpUpdateHours: integerRange('music.ytDlpUpdateHours', 1, 720),
        maxQueueTracks: integerRange('music.maxQueueTracks', 1, 1000).default(100),
        maxFileSizeMiB: integerRange('music.maxFileSizeMiB', 1, 4096).default(256),
        maxCacheSizeMiB: integerRange('music.maxCacheSizeMiB', 1, 102400).default(2048)
    }).superRefine((music, context) => {
        if (music.maxDurationMinutes > 0 && music.maxDurationMinutes < music.minDurationMinutes) {
            context.addIssue({
                code: 'custom',
                path: ['maxDurationMinutes'],
                message: 'music.maxDurationMinutes 啟用限制時不得小於 minDurationMinutes'
            });
        }
        if (music.maxCacheSizeMiB < music.maxFileSizeMiB) {
            context.addIssue({
                code: 'custom',
                path: ['maxCacheSizeMiB'],
                message: 'music.maxCacheSizeMiB 不得小於 maxFileSizeMiB'
            });
        }
    })
});

const triggerSchema = strictObject({
    keywords: messageList('keywords.triggers.keywords'),
    message: messageList('keywords.triggers.message').optional(),
    reaction: messageList('keywords.triggers.reaction').optional()
}).refine(trigger => trigger.message || trigger.reaction, {
    message: '每個關鍵字觸發器至少需要 message 或 reaction',
    path: ['message']
});

const modulesConfigSchema = strictObject({
    aiChat: aiModule,
    member: strictObject({
        emoji: strictObject({
            join: emoji('member.emoji.join'),
            leave: emoji('member.emoji.leave')
        }),
        message: strictObject({
            join: z.array(trimmedText('member.message.join 內容', 1024)).min(1, 'member.message.join 至少需要一筆內容'),
            leave: z.array(trimmedText('member.message.leave 內容', 1024)).min(1, 'member.message.leave 至少需要一筆內容')
        }),
        enable: z.boolean()
    }),
    message: strictObject({
        enable: strictObject({
            create: z.boolean(),
            update: z.boolean(),
            delete: z.boolean()
        })
    }),
    role: strictObject({ enable: z.boolean() }),
    voice: strictObject({ enable: z.boolean() }),
    temporaryVoice: strictObject({
        enable: commandEnable(),
        deleteAfterMinutes: integerRange('temporaryVoice.deleteAfterMinutes', 1, 1440)
    }),
    keywords: strictObject({
        whitelist: z.boolean(),
        channels: z.array(snowflake('keywords.channels 的頻道 ID'))
            .min(1, 'keywords.channels 至少需要一筆頻道 ID'),
        cooldown: integerRange('keywords.cooldown', 0, 600000),
        enable: z.boolean(),
        triggers: z.record(trimmedText('keywords.triggers 的名稱', 100), triggerSchema)
            .refine(triggers => Object.keys(triggers).length >= 1, 'keywords.triggers 至少需要一筆觸發器')
    })
});

function resolveConfigDirectory() {
    const configured = process.env.MIYAKO_CONFIG_DIR;
    if (!configured) return path.join(PROJECT_ROOT, 'config');
    return path.isAbsolute(configured)
        ? path.normalize(configured)
        : path.resolve(PROJECT_ROOT, configured);
}

function assertSecurePermissions(filePath, displayName, directory = false) {
    if (process.platform === 'win32') return;

    let stat;
    try {
        stat = fs.lstatSync(filePath);
    } catch (error) {
        throw new ConfigError(`無法存取設定檔 ${displayName}，請確認檔案存在且可讀取。`, { cause: error });
    }

    const permissions = stat.mode & 0o7777;
    if (directory) {
        if (!stat.isDirectory() || permissions !== 0o700) {
            throw new ConfigError('設定目錄必須是一般目錄，且權限必須精確設為 0700。');
        }
        return;
    }
    if (!stat.isFile() || permissions !== 0o600) {
        throw new ConfigError(`設定檔 ${displayName} 必須是一般檔案，且權限必須精確設為 0600。`);
    }
}

function readYaml(filePath, displayName) {
    assertSecurePermissions(filePath, displayName);

    let source;
    try {
        source = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
        throw new ConfigError(`無法讀取設定檔 ${displayName}，請確認檔案權限。`, { cause: error });
    }

    try {
        const parsed = yaml.parse(source, { logLevel: 'error', prettyErrors: false });
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new ConfigError(`設定檔 ${displayName} 的最上層必須是物件。`);
        }
        return parsed;
    } catch (error) {
        if (error instanceof ConfigError) throw error;
        throw new ConfigError(`設定檔 ${displayName} 不是有效的 YAML，請檢查格式。`);
    }
}

function describeIssue(issue) {
    const location = issue.path.length ? issue.path.join('.') : '最上層';
    if (issue.code === 'unrecognized_keys') {
        return `${location} 含有不支援的設定鍵：${issue.keys.join('、')}`;
    }
    if (issue.code === 'invalid_type') return `${location} 的資料型別不正確`;
    return `${location}：${issue.message}`;
}

function parseSection(schema, value, displayName) {
    const result = schema.safeParse(value);
    if (result.success) return result.data;

    const issues = result.error.issues.map(issue => {
        // 誤貼為鍵名的憑證也不得出現在診斷中。
        if (displayName === 'secrets.yml' && issue.code === 'unrecognized_keys') {
            return (issue.path.join('.') || '最上層') + ' 含有不支援的設定鍵';
        }
        return describeIssue(issue);
    }).join('；');
    throw new ConfigError(`設定檔 ${displayName} 驗證失敗：${issues}`);
}

function loadConfig() {
    if (cachedConfig) return cachedConfig;

    const directory = resolveConfigDirectory();
    assertSecurePermissions(directory, '設定目錄', true);
    const baseRaw = readYaml(path.join(directory, CONFIG_FILES.base), CONFIG_FILES.base);
    const commandsRaw = readYaml(path.join(directory, CONFIG_FILES.commands), CONFIG_FILES.commands);
    const modulesRaw = readYaml(path.join(directory, CONFIG_FILES.modules), CONFIG_FILES.modules);

    if (baseRaw?.aiChat !== undefined) throw new ConfigError('請將 aiChat 移至 configModules.yml 並更新設定結構');
    const base = parseSection(baseConfigSchema, baseRaw, CONFIG_FILES.base);
    const commands = parseSection(commandsConfigSchema, commandsRaw, CONFIG_FILES.commands);
    const modules = parseSection(modulesConfigSchema, modulesRaw, CONFIG_FILES.modules);

    const secrets = parseSection(
        createSecretsSchema(base.backup.enabled, commands.gameCheckIn.enable),
        readYaml(path.join(directory, 'secrets.yml'), 'secrets.yml'),
        'secrets.yml'
    );

    const { aiChat, ...otherModules } = modules;
    aiChat.keys = Object.fromEntries(names.map(name => [name, secrets[name].apiKey]));
    aiChat.apiKey = secrets.openai.apiKey;
    aiChat.deepseekApiKey = secrets.deepseek.apiKey;
    if (aiChat.enabled) {
        const { primaryModel, fallbackModel, embeddingModel } = aiChat;
        try { runtimeOptions(aiChat); }
        catch (error) { throw new ConfigError(error.message); }
        const local = Boolean(aiChat.localEmbeddingBaseUrl);
        if (local && embeddingModel.provider !== 'compatible') throw new ConfigError('本機端點僅限 compatible 向量模型');
        const providers = new Set([primaryModel, fallbackModel, local ? '' : embeddingModel]
            .filter(value => typeof value === 'string' ? value : value.model)
            .map(value => value.provider ?? 'openai'));
        if (!providers.size && !local) providers.add(primaryModel.provider ?? 'openai');
        if (providers.has('compatible') && !aiChat.compatibleBaseUrl) throw new ConfigError('缺少 compatibleBaseUrl');
        for (const provider of providers) {
            if (!secrets[provider].apiKey) throw new ConfigError('secrets.yml 缺少 ' + provider + '.apiKey');
        }
    }
    Object.assign(base.backup.r2, secrets.r2);
    commands.stream.twitchClientId = secrets.twitch.clientId;
    commands.stream.twitchClientSecret = secrets.twitch.clientSecret;
    commands.packageTracking.trackTwToken = secrets.trackTw.token;
    commands.gameCheckIn.credentialEncryptionKey = secrets.gameCheckIn.credentialEncryptionKey;

    cachedConfig = Object.freeze({
        startup: { ...base.startup, aiChat: aiChat, token: secrets.discord.token, backup: base.backup },
        log: base.log,
        embed: base.embed,
        emoji: base.emoji,
        commands,
        modules: otherModules
    });
    return cachedConfig;
}

/** 僅供隔離測試在切換 MIYAKO_CONFIG_DIR 後重設單次載入快取。 */
function _resetConfigCacheForTests() {
    cachedConfig = undefined;
}

module.exports = {
    ConfigError,
    PROJECT_ROOT,
    CONFIG_FILES,
    resolveConfigDirectory,
    loadConfig,
    _resetConfigCacheForTests
};
