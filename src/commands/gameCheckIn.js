'use strict';

const { MessageFlags, SlashCommandBuilder } = require('discord.js');
const { createReplyTools } = require('../../core/Reply');
const { createLogTools } = require('../../core/sendLog');
const { missingDiscordResource } = require('../../util/discordResource');
const {
    buildHoyolabCookie,
    GameCheckInAdapterError,
    createGameCheckInAdapters,
    parseSkportAccountTokenResponse
} = require('../../util/gameCheckInAdapters');
const { getGameByID } = require('../../util/gameCheckInCatalog');
const { createGameCheckInCredentialCodec } = require('../../util/gameCheckInCredentialCodec');
const { createGameCheckInRepository } = require('../../util/gameCheckInRepository');
const { dateKeyAt, nextCheckInEpoch } = require('../../util/gameCheckInSchedule');
const {
    PLATFORM_NAMES, createGameCheckInSettingsViews,
    createCheckInPayload,
    createPanelPayload,
    disabledPanelPayload,
    isV2Panel,
    createGameCheckInPanelRow
} = require('../../util/gameCheckInViews');

const MODE_NAMES = Object.freeze({
    all: '啟用所有通知',
    failures: '僅失敗時通知',
    off: '停用所有通知'
});

function createCommand(config, {
    adapters = createGameCheckInAdapters(),
    logTools = createLogTools(config),
    repositoryFactory = createGameCheckInRepository,
    wakeCoordinator = () => {},
    now = () => Date.now()
} = {}) {
    const { errorReply, validationReply } = createReplyTools(config);
    const { sendLog } = logTools;
    const repositoryCache = new WeakMap();
    let credentialCodec = null;
    const {
        createCredentialGuide, createCredentialPlatformRow, createCredentialModal,
        createGameSettingsView, createGameSettingsRows, createSuccessPayload
    } = createGameCheckInSettingsViews(config);

    function repository(context) {
        const json = context?.store?.gameCheckIn;
        if (!json) throw new Error('遊戲簽到功能缺少 gameCheckIn repository context。');
        if (!repositoryCache.has(json)) {
            credentialCodec ||= createGameCheckInCredentialCodec(
                config.commands.gameCheckIn.credentialEncryptionKey
            );
            repositoryCache.set(json, repositoryFactory(json, { credentialCodec }));
        }
        return repositoryCache.get(json);
    }

    function panelScope(interaction, fallbackChannelID = '') {
        const guildID = String(interaction.guildId || '');
        if (guildID) return { type: 'guild', id: guildID };
        const channelID = String(interaction.channelId || fallbackChannelID || '');
        if (channelID) return { type: 'dm', id: channelID };
        throw new Error('遊戲簽到主面板無法判斷 Guild 或 DM scope。');
    }

    async function fetchPanelMessage(client, panel) {
        let channel = client.channels?.cache?.get(panel.channelID);
        if (!channel && typeof client.channels?.fetch === 'function') {
            channel = await client.channels.fetch(panel.channelID).catch(missingDiscordResource);
        }
        return channel?.messages?.fetch?.(panel.messageID).catch(missingDiscordResource) || null;
    }

    async function disableReplacedPanels(client, panels) {
        for (const panel of panels) {
            try {
                const message = await fetchPanelMessage(client, panel);
                if (message) await message.edit(disabledPanelPayload(message));
            } catch (error) {
                sendLog(client, '⚠️ 停用被取代的遊戲自動簽到面板失敗。', 'WARN', error);
            }
        }
    }

    async function requireCurrentPanel(interaction, context) {
        const messageID = String(interaction.message?.id || '');
        const current = messageID && await repository(context).isCurrentPanel(panelScope(interaction), messageID);
        if (current) return true;
        await validationReply(interaction, '此遊戲簽到面板已被取代，請使用最新面板。', {
            method: 'reply', ephemeral: true
        });
        return false;
    }

    function createPanel() {
        const nextTriggerAt = nextCheckInEpoch(
            now(),
            config.commands.gameCheckIn.checkInTime,
            config.log.timezone
        );
        return createPanelPayload(config, nextTriggerAt);
    }

    async function showCredentialGuide(interaction, context) {
        const record = await repository(context).readUser(interaction.user.id);
        await interaction.reply(createCheckInPayload(
            createCredentialGuide(record), [createCredentialPlatformRow()], { ephemeral: true }
        ));
    }

    async function showCredentialModal(interaction, platform) {
        return interaction.showModal(createCredentialModal(platform));
    }

    async function showGameSettings(interaction, context) {
        const record = await repository(context).readUser(interaction.user.id);
        await interaction.reply(createCheckInPayload(
            createGameSettingsView(), createGameSettingsRows(record), { ephemeral: true }
        ));
    }

    async function toggleGame(interaction, context) {
        const gameID = interaction.customId.slice('game_checkin_game_toggle:'.length);
        if (!getGameByID(gameID)) {
            return validationReply(interaction, '遊戲設定按鈕已失效，請重新開啟設定。', {
                method: 'reply', ephemeral: true
            });
        }
        try {
            const updated = await repository(context).toggleGame(interaction.user.id, gameID, {
                date: dateKeyAt(now(), config.log.timezone)
            });
            await interaction.update(createCheckInPayload(
                createGameSettingsView(), createGameSettingsRows(updated.record), { legacy: !isV2Panel(interaction.message) }
            ));
            try {
                await wakeCoordinator();
            } catch (error) {
                sendLog(interaction.client, '⚠️ 喚醒遊戲自動簽到排程失敗。', 'WARN', error);
            }
        } catch (error) {
            return errorReply(interaction, error, { context: '切換單一遊戲自動簽到設定' });
        }
    }

    async function submitCredential(interaction, context) {
        const platform = interaction.customId.split(':')[1];
        if (!PLATFORM_NAMES[platform]) {
            return validationReply(interaction, '憑證表單已失效，請重新開啟設定。', { method: 'reply', ephemeral: true });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const value = platform === 'hoyolab'
                ? buildHoyolabCookie(
                    interaction.fields.getTextInputValue('ltoken_v2'),
                    interaction.fields.getTextInputValue('ltuid_v2')
                )
                : parseSkportAccountTokenResponse(interaction.fields.getTextInputValue('credential'));
            if (value) await adapters.validate[platform](value, { http: context.http, signal: context.signal });
            const changed = await repository(context).setCredential(interaction.user.id, platform, value);
            const action = value ? (changed.changed ? '已驗證並保存' : '未變更') : '已清除並停用';
            await interaction.editReply(createSuccessPayload('憑證設定完成', `${PLATFORM_NAMES[platform]} 憑證${action}。`));
            const username = interaction.user?.username || interaction.user?.tag
                || String(interaction.user?.id || '未知使用者');
            sendLog(
                interaction.client,
                `🎮 遊戲簽到 ${username} 的 ${PLATFORM_NAMES[platform]} 憑證已${value ? '更新' : '停用'}。`
            );
        } catch (error) {
            if (error instanceof GameCheckInAdapterError) {
                return validationReply(interaction, error.message, { method: 'editReply' });
            }
            return errorReply(interaction, error, { context: `更新 ${PLATFORM_NAMES[platform]} 遊戲簽到憑證` });
        }
    }

    async function cycleNotifications(interaction, context) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const updated = await repository(context).cycleNotification(interaction.user.id);
            await interaction.editReply(createSuccessPayload('通知設定完成', `通知模式已切換為：${MODE_NAMES[updated.mode]}。`));
        } catch (error) {
            return errorReply(interaction, error, { context: '切換遊戲簽到通知模式' });
        }
    }

    const command = {
        data: new SlashCommandBuilder()
            .setName('遊戲簽到')
            .setDescription('開啟遊戲自動簽到設定面板'),

        async execute(interaction, context) {
            await interaction.reply(createPanel());
            const message = await interaction.fetchReply();
            const saved = await repository(context).savePanel(panelScope(interaction, message.channelId), message);
            await disableReplacedPanels(interaction.client, saved.replaced);
        },

        buttonHandlers: {
            game_checkin_credentials: async (interaction, context) => {
                if (await requireCurrentPanel(interaction, context)) return showCredentialGuide(interaction, context);
            },
            game_checkin_notifications: async (interaction, context) => {
                if (await requireCurrentPanel(interaction, context)) return cycleNotifications(interaction, context);
            },
            game_checkin_games: async (interaction, context) => {
                if (await requireCurrentPanel(interaction, context)) return showGameSettings(interaction, context);
            },
            game_checkin_credentials_hoyolab: interaction => showCredentialModal(interaction, 'hoyolab'),
            game_checkin_credentials_skport: interaction => showCredentialModal(interaction, 'skport'),
            game_checkin_game_toggle: toggleGame
        },

        modalSubmitHandlers: {
            game_checkin_credentials_modal: submitCredential
        }
    };

    command._test = {
        createCredentialGuide,
        createCredentialModal,
        createCredentialPlatformRow,
        createGameSettingsView,
        createGameSettingsRows,
        createPanel,
        createPanelRow: createGameCheckInPanelRow,
        panelScope,
        requireCurrentPanel
    };
    return command;
}

module.exports = { MODE_NAMES, PLATFORM_NAMES, createCommand };
