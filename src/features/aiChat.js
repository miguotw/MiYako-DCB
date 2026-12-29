'use strict';

const diag = require('../../util/aiChat/diagnostics');

const { ContextMenuCommandBuilder, ApplicationCommandType, SlashCommandBuilder, ChannelType, GatewayIntentBits } = require('discord.js');
const { createFeature } = require('./factory');
const { createService } = require('../../util/aiChat/service');
const { createPanels } = require('../../util/aiChat/panels');
const { createReplyTools } = require('../../core/Reply');
const { modelRef, priceFor, runtimeOptions } = require('../../util/aiChat/models');
const { createLiveChat } = require('../../util/aiChat/liveChat');

function createManifest(config, { live } = {}) {
    const enabled = config.startup?.aiChat?.enabled === true;
    if (!enabled) return createFeature({ name: 'aiChat', enabled: false });
    const primary = modelRef(config.startup.aiChat.primaryModel);
    const injected = live;
    live ??= runtimeOptions(config.startup.aiChat);
    const price = priceFor(live?.prices, primary);
    const hold = config.startup.aiChat.recoveryHold;
    const listen = !hold && Boolean(primary.model) && typeof live?.authorize === 'function' && Number.isSafeInteger(price?.maximum)
        && price.maximum > 0 && Number.isSafeInteger(live.maximum) && live.maximum >= price.maximum;
    let panels;
    const handle = type => interaction => panels ? panels.execute(interaction, type)
        : createReplyTools(config).validationReply(interaction, hold ? 'AI 資料還原隔離中，暫停操作。請聯絡擁有者。' : 'AI 管理功能尚未就緒。', { ephemeral: true });
    const admin = createFeature({
        name: 'aiChat', scope: 'admin',
        intents: listen ? [GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] : [],
        command: {
            data: new SlashCommandBuilder().setName('ai-chat').setDescription('AI 群友管理')
                .addSubcommand(sub => sub.setName('setup').setDescription('建立或重建 AI 群友管理面板')
                    .addChannelOption(option => option.setName('頻道').setDescription('建議選擇私人管理頻道')
                        .addChannelTypes(ChannelType.GuildText).setRequired(true))),
            execute: handle('setup'),
            buttonHandlers: { ai_admin: handle('admin') },
            componentHandlers: { ai_admin: handle('admin') }
        },
        async initializer(_client, context) {
            if (hold) return;
            let chat, task, indexTask, learnTask;
            const triggers = new Map();
            const service = createService(context, { ...live, triggers,
                channelChanged: (...args) => chat?.channelChanged(...args),
                invalidate: scope => chat?.invalidate(scope) });
            try {
                const controller = createPanels(context, service);
                task = context.scheduler.register({
                    name: 'aiChat.panels', intervalMs: 60000, timeoutMs: 55000, immediate: true, run: job => diag.trace(context.logger, '面板維護', () => controller.tick(job), { quiet: true })
                });
                if (listen) {
                    const store = context.store.aiChat;
                    const grants = new Map();
                    const guilds = injected ? injected.guilds ?? [] : (await store.listKeys())
                        .filter(key => /^guild-\d+$/.test(key)).map(key => key.slice(6));
                    for (const guild of guilds) {
                        const state = await store.read('guild-' + guild);
                        if (!state?.channels?.length) continue;
                        if (!injected) {
                            const managed = new Set(state.channels.filter(id => Number.isSafeInteger(state.enabledAt?.[id]) && state.enabledAt[id] > 0));
                            const legacy = managed.size < state.channels.length ? await store.read('grant-' + guild) : null;
                            grants.set(guild,{ ...legacy, managed });
                        }
                        for (const channel of state.channels) {
                            triggers.set(channel, require('../../util/aiChat/learningOptions').triggerFor(state, channel));
                        }
                    }
                    const options = injected ?? runtimeOptions(config.startup.aiChat, grants);
                    chat = createLiveChat(context, service, { ...options,
                        enabledChannel: injected ? undefined : channel => triggers.has(channel),
                        triggerFor: (_guild, channel) => triggers.get(channel) ?? 'auto' });
                }
                if (chat?.learning) {
                    await chat.learning.sync();
                    if (config.startup.aiChat.learningEnabled) {
                        learnTask = context.scheduler.register({
                            name: 'aiChat.learning', intervalMs: 60000, timeoutMs: 180000, immediate: true,
                            run: job => diag.trace(context.logger, '學習', () => chat.learning.tick(job), { quiet: true })
                        });
                    }
                }
                if (chat && live.group && service.semantic.enabled) {
                    indexTask = context.scheduler.register({
                        name: 'aiChat.embedding', intervalMs: 60000, timeoutMs: 20000, immediate: true,
                        async run(job) {
                            try { await diag.trace(context.logger, '向量重建', () => chat.rebuild(job), { quiet: true }); }
                            catch (error) {
                                if (job.signal.aborted) return;
                                if (['budget','restricted','paused','denied'].includes(error.message)) return;
                                throw Error('AI 向量重建失敗，保留關鍵字檢索。' + diag.reason(error));
                            }
                        }
                    });
                }
                chat?.restore();
                service.teaching = chat?.teaching;
                panels = controller;
                return async () => {
                    panels = null;
                    try { await Promise.all([task.stop(), indexTask?.stop(), learnTask?.stop()]); }
                    finally { await Promise.all([chat?.stop(), controller.stop(), service.stop()]); }
                };
            } catch (error) {
                await Promise.allSettled([chat?.stop(), task?.stop(), indexTask?.stop(), learnTask?.stop(), service.stop()]);
                throw error;
            }
        }
    });
    const self = createFeature({ name: 'aiChat', command: {
        data: new SlashCommandBuilder().setName('ai').setDescription('管理我的 AI 隱私與資料').setDMPermission(false),
        execute: handle('self'), buttonHandlers: { ai_self: handle('self') },
        componentHandlers: { ai_self: handle('self') }
    } });
    admin.commands.push(...self.commands);
    admin.interactions.push(...self.interactions);
    for (const kind of ['button', 'select']) {
        admin.interactions.push({ kind, id: 'ai_owner', access: 'provider', match: 'prefix', execute: handle('owner') });
    }
    if (config.startup.aiChat.memoryEnabled && live?.group) {
        admin.commands.push({ data: new SlashCommandBuilder().setName('ai-teach')
            .setDescription('私密輸入要教導給指定頻道的群體知識').setDMPermission(false), execute: handle('direct'), access: 'public' });
        admin.interactions.push({ kind: 'modal', id: 'ai_self', match: 'prefix', access: 'public', execute: handle('self') });
        admin.commands.push({ data: new ContextMenuCommandBuilder().setName('教導 AI')
            .setType(ApplicationCommandType.Message).setDMPermission(false), execute: handle('teach'), access: 'public' });
        admin.interactions.push({ kind: 'modal', id: 'ai_admin', match: 'prefix', access: 'admin', execute: handle('admin') });
    }
    return admin;
}

module.exports = { createManifest };
