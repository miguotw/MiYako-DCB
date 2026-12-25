'use strict';

const { SlashCommandBuilder, ChannelType } = require('discord.js');
const { createFeature } = require('./factory');
const { createService } = require('../../util/aiChat/service');
const { createPanels } = require('../../util/aiChat/panels');
const { createReplyTools } = require('../../core/Reply');

function createManifest(config) {
    const enabled = config.startup?.aiChat?.enabled === true;
    if (!enabled) return createFeature({ name: 'aiChat', enabled: false });
    let panels;
    const handle = type => interaction => panels ? panels.execute(interaction, type)
        : createReplyTools(config).validationReply(interaction, 'AI 管理功能尚未就緒。', { ephemeral: true });
    const admin = createFeature({
        name: 'aiChat', scope: 'admin',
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
            const service = createService(context);
            try {
                const controller = createPanels(context, service);
                const task = context.scheduler.register({
                    name: 'aiChat.panels', intervalMs: 60000, timeoutMs: 55000, immediate: true, run: controller.tick
                });
                panels = controller;
                return async () => {
                    panels = null;
                    try { await task.stop(); }
                    finally { await Promise.all([controller.stop(), service.stop()]); }
                };
            } catch (error) {
                await service.stop();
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
    for (const kind of ['button', 'select', 'modal']) {
        admin.interactions.push({ kind, id: 'ai_owner', access: 'provider', match: 'prefix', execute: handle('owner') });
    }
    return admin;
}

module.exports = { createManifest };
