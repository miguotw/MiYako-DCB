/**
 * 音樂功能的 Discord 互動層。
 *
 * 本檔負責面板、互動驗證與下載流程；實際語音狀態由 `util/musicPlayer` 管理，
 * yt-dlp/ffmpeg 工作集中在 `util/ytDlpManager`。每個 guild 只有一個有效面板，
 * 舊面板會被停用，避免兩組按鈕同時修改同一播放序列。
 */
const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { createMusicViews } = require('../../util/musicViews');
const { createAvatarLoader } = require('../../util/musicAvatar');
const { createMusicSnapshotWriter } = require('../../util/musicSnapshotWriter');
const { createReplyTools } = require('../../core/Reply');
const { randomUUID } = require('node:crypto');
const { createLogTools } = require('../../core/sendLog');
const {
    extractTracks, prepareLiveTrack, downloadTrack, deleteTrackFile, cleanupOrphanedCache
} = require('../../util/ytDlpManager');
const { guildStates, getGuildState, enqueue, summonToVoiceChannel, togglePause, skipCurrent, isCurrentPanel, restoreGuildState, removeQueuedTracks, clearQueue, beginTrackPreparation, endTrackPreparation } = require('../../util/musicPlayer');
const { createMusicRepository } = require('../../util/musicRepository');
const { missingDiscordResource } = require('../../util/discordResource');
const {
    isMusicValidationError, musicValidationError
} = require('../../util/musicHelpers');

function createCommand(config, { resolveTracks = extractTracks, download = downloadTrack } = {}) {
const { errorReply, validationReply } = createReplyTools(config);
const { sendLog } = createLogTools(config);
const configCommands = config.commands;
const MUSIC_CONFIG = configCommands.music || {};
const configuredMaxDurationMinutes = Number(MUSIC_CONFIG.maxDurationMinutes);
const configuredMinDurationMinutes = Number(MUSIC_CONFIG.minDurationMinutes);
const configuredVolumePercent = Number(MUSIC_CONFIG.volumePercent);
const OPTIONS = {
    updateHours: Number(MUSIC_CONFIG.ytDlpUpdateHours) || 24,
    maxDurationSeconds: (Number.isFinite(configuredMaxDurationMinutes) ? Math.max(configuredMaxDurationMinutes, 0) : 120) * 60,
    minDurationSeconds: (Number.isFinite(configuredMinDurationMinutes) ? Math.max(configuredMinDurationMinutes, 0) : 0) * 60,
    allowPlaylists: MUSIC_CONFIG.allowPlaylists === true,
    maxPlaylistTracks: Math.min(Math.max(Number(MUSIC_CONFIG.maxPlaylistTracks) || 25, 1), 100),
    allowLiveStreams: MUSIC_CONFIG.allowLiveStreams !== false,
    maxConcurrentPreparationsPerGuild: MUSIC_CONFIG.maxConcurrentPreparationsPerGuild ?? 2,
    maxConcurrentYtDlpProcesses: Math.min(Math.max(Number(MUSIC_CONFIG.maxConcurrentYtDlpProcesses) || 3, 1), 10),
    liveReconnectWindowSeconds: Math.min(Math.max(Number(MUSIC_CONFIG.liveReconnectWindowSeconds) || 120, 10), 600),
    panelUpdateSeconds: Number(MUSIC_CONFIG.panelUpdateSeconds) || 10,
    inactivityTimeoutMinutes: Number(MUSIC_CONFIG.inactivityTimeoutMinutes) > 0 ? Number(MUSIC_CONFIG.inactivityTimeoutMinutes) : 5,
    volumePercent: Number.isFinite(configuredVolumePercent) ? Math.min(Math.max(configuredVolumePercent, 0), 100) : 50,
    maxQueueTracks: Number(MUSIC_CONFIG.maxQueueTracks) || 100,
    maxFileSizeBytes: (Number(MUSIC_CONFIG.maxFileSizeMiB) || 256) * 1024 ** 2,
    maxCacheSizeBytes: (Number(MUSIC_CONFIG.maxCacheSizeMiB) || 2048) * 1024 ** 2
};
const { createButtons, createPanelPayload, createMusicPayload, createQueuePayload, createDownloadPayload, createClearQueueModal, createMusicRequestModal, disablePanel } = createMusicViews(config);
const SUCCESS_EMOJI = config.emoji.success;
const ERROR_EMOJI = config.emoji.error;
const EMOJI = MUSIC_CONFIG.emoji || '🎵';
const repositories = new WeakMap();
const snapshotWriters = new WeakMap();
const hooksByContext = new WeakMap();
const pendingUsers = new Set();
const guildOperations = new Map();

function repository(context) {
    const store = context?.store;
    if (!store?.musicQueue || !store?.musicPanel) throw new Error('音樂功能缺少 music repository context。');
    if (!repositories.has(store)) {
        repositories.set(store, createMusicRepository({
            queueRepository: store.musicQueue,
            panelRepository: store.musicPanel
        }));
    }
    return repositories.get(store);
}

function withGuildLock(guildID, operation) {
    const previous = guildOperations.get(guildID) || Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    guildOperations.set(guildID, current);
    return current.finally(() => { if (guildOperations.get(guildID) === current) guildOperations.delete(guildID); });
}

function snapshotWriter(context) {
    if (snapshotWriters.has(context.store)) return snapshotWriters.get(context.store);
    const writer = createMusicSnapshotWriter(repository(context));
    snapshotWriters.set(context.store, writer);
    return writer;
}

/** 建立 player 反向更新 UI 的 hooks，避免底層播放器直接依賴指令模組。 */
function createHooks(client, context) {
    if (hooksByContext.has(context)) return hooksByContext.get(context);
    const uiStates = new WeakMap();
    async function editSingleFlight(state, operation) {
        let ui = uiStates.get(state);
        if (!ui) {
            ui = { running: false, pending: null, promise: Promise.resolve() };
            uiStates.set(state, ui);
        }
        ui.pending = operation;
        if (ui.running) return ui.promise;
        ui.running = true;
        ui.promise = (async () => {
            while (ui.pending) {
                const next = ui.pending;
                ui.pending = null;
                await next();
            }
        })().finally(() => { ui.running = false; });
        return ui.promise;
    }
    const avatars = createAvatarLoader(context, state => hooks.updatePanel(state));
    const hooks = {
        avatar: avatars.get,
        async replacePanel(state) {
            await editSingleFlight(state, async () => {
                if (state.panelMessage) await disablePanel(state, state.panelMessage);
                if (!state.panelChannel?.send) return;
                state.panelMessage = await state.panelChannel.send(createPanelPayload(state, null, avatars.get(state)));
                await repository(context).savePanel(state.guildID, state.panelMessage);
            });
            avatars.load(state);
        },
        async updatePanel(state) {
            return editSingleFlight(state, async () => {
                if (!state.panelMessage) return;
                await state.panelMessage.edit(createPanelPayload(state, state.panelMessage, avatars.get(state))).catch(() => {});
            });
        },
        async notifyError(state, track, error) {
            const isLive = track.playbackType === 'live';
            sendLog(state.panelMessage?.client, `${ERROR_EMOJI} ${isLive ? '直播已結束或無法恢復' : '播放歌曲失敗'}：${track.title}`, isLive ? 'WARN' : 'ERROR', error);
            await state.panelChannel?.send?.(createMusicPayload(
                `${ERROR_EMOJI} ┃ ${isLive ? '直播已結束' : '播放歌曲失敗'}`,
                [`${isLive ? '直播已結束或無法恢復' : '無法播放'} **[${track.title}](${track.url})**，已嘗試播放下一首。`]
            )).catch(() => {});
        },
        async notifyPlaybackStatus(state, type, message) {
            if (!state.panelChannel?.send) return;
            const titles = {
                success: `${SUCCESS_EMOJI} ┃ 語音連線已恢復`,
                warning: `${ERROR_EMOJI} ┃ 音樂播放狀態`,
                disconnect: '🚧 ┃ 已退出語音頻道'
            };
            await state.panelChannel.send(createMusicPayload(titles[type] || `${EMOJI} ┃ 音樂狀態`, [message.replace('正在重新連線', '正在**重新連線**')])).catch(() => {});
        },
        async getVoiceChannel(state) {
            return client?.channels.fetch(state.voiceChannelID).catch(() => null);
        },
        persistSnapshot(state, snapshot, options) {
            return snapshotWriter(context).schedule(state.guildID, snapshot, options);
        },
        onPersistenceError(state, error) {
            sendLog(client, `${ERROR_EMOJI} 保存伺服器 ${state.guildID} 的音樂快照失敗。`, 'ERROR', error);
        }
    };
    hooksByContext.set(context, hooks);
    return hooks;
}

function playbackOptions({ signal, http, processManager }) {
    return { ...OPTIONS, signal, http, processManager };
}

function getState(guildID, client, context) {
    return getGuildState(guildID, playbackOptions(context), createHooks(client, context));
}

/** Bot ready 後逐一恢復落盤序列；單一 guild 失敗不影響其他 guild。 */
async function restorePersistedPlayback(client, context) {
    const musicRepository = repository(context);
    const snapshots = await musicRepository.loadQueues();
    const references = snapshots.flatMap(snapshot => [snapshot.current, ...(snapshot.queue || [])])
        .filter(track => track?.playbackType !== 'live')
        .map(track => track?.localPath).filter(Boolean);
    cleanupOrphanedCache(references);
    for (const snapshot of snapshots) {
        try {
            const voiceChannel = await client.channels.fetch(snapshot.voiceChannelID);
            const panelChannel = await client.channels.fetch(snapshot.panelChannelID);
            const panelMessage = panelChannel?.messages && snapshot.panelMessageID
                ? await panelChannel.messages.fetch(snapshot.panelMessageID).catch(missingDiscordResource).catch(error => {
                    sendLog(client, '⚠️ 讀取原音樂面板失敗，將繼續恢復播放。', 'WARN', error);
                    return null;
                }) : null;
            if (!voiceChannel || !panelChannel) throw new Error('找不到先前的語音或文字頻道。');
            await restoreGuildState(snapshot, voiceChannel, panelChannel, panelMessage,
                playbackOptions(context), createHooks(client, context));
            sendLog(client, `🎵 已恢復伺服器 ${snapshot.guildID} 的音樂播放。`);
        } catch (error) {
            sendLog(client, `${ERROR_EMOJI} 無法恢復伺服器 ${snapshot.guildID} 的音樂播放。`, 'WARN', error);
        }
    }
    // 沒有序列快照的最新面板也需要在重啟後同步按鈕狀態。
    for (const panel of await musicRepository.listPanels()) {
        try {
            const state = getState(panel.guildID, client, context);
            if (state.panelMessage) continue;
            const channel = await client.channels.fetch(panel.channelID).catch(missingDiscordResource);
            const message = await channel?.messages?.fetch(panel.messageID).catch(missingDiscordResource);
            if (!message) continue;
            state.panelChannel = channel;
            state.panelMessage = message;
            await message.edit(createPanelPayload(state, message));
        } catch (error) {
            sendLog(client, `${ERROR_EMOJI} 無法同步伺服器 ${panel.guildID} 的最新音樂面板。`, 'WARN', error);
        }
    }
}

// 互動前置條件：操作人必須在語音頻道，且舊面板不得再改動狀態。
function requireGuildVoice(interaction, state = null) {
    if (!interaction.inGuild()) throw musicValidationError('音樂功能僅能在伺服器中使用。');
    const channel = interaction.member?.voice?.channel;
    if (!channel) throw musicValidationError('請先加入語音頻道。');
    if (state?.voiceChannelID && state.voiceChannelID !== channel.id) throw musicValidationError('請先加入 Bot 所在的語音頻道。');
    return channel;
}

function requireCurrentPanel(interaction, state) {
    const messageID = interaction.message?.id;
    if (!isCurrentPanel(state, messageID)) throw musicValidationError('此面板已過期，請創建一個新的音樂面板。');
}

async function replyError(interaction, error) {
    const options = interaction.deferred
        ? {}
        : interaction.replied
            ? { method: 'followUp', ephemeral: true }
            : { method: 'reply', ephemeral: true };
    if (isMusicValidationError(error)) {
        if (error.accessDiagnostic) {
            sendLog(null, `❌ 執行音樂功能失敗（事件 ID：${randomUUID()}）。`, 'ERROR', error.accessDiagnostic);
        }
        return validationReply(interaction, error.message, options);
    }
    return errorReply(interaction, error, { ...options, context: '執行音樂功能' });
}

async function handleQueueOpen(interaction, context) {
    try {
        const state = getState(interaction.guildId, interaction.client, context);
        requireGuildVoice(interaction, state);
        requireCurrentPanel(interaction, state);
        const page = Number(interaction.customId.split(':')[1] || 0);
        const payload = createQueuePayload(state, page);
        const reply = await interaction.reply(payload);
        sendLog(interaction.client, `🎵 ${interaction.user.tag} 開啟了完整播放序列。`);
        return reply;
    } catch (error) { return replyError(interaction, error); }
}

async function handleQueuePage(interaction, context) {
    try {
        const state = getState(interaction.guildId, interaction.client, context);
        requireGuildVoice(interaction, state);
        const page = Number(interaction.customId.split(':')[1] || 0);
        return await interaction.update(createQueuePayload(state, page, { message: interaction.message }));
    } catch (error) { return replyError(interaction, error); }
}

// `index.js` 依下列 handler map 的 customId（冒號前綴）分派互動。
const command = {
    data: new SlashCommandBuilder().setName('音樂').setDescription('音樂播放相關功能')
        .setDMPermission(false)
        .addSubcommand(command => command.setName('管理面板').setDescription('開啟音樂管理面板')),
    async execute(interaction, context) {
        try {
            requireGuildVoice(interaction);
            const state = getState(interaction.guildId, interaction.client, context);
            state.panelChannel = interaction.channel;
            await interaction.reply(createPanelPayload(state, null, state.hooks.avatar(state)));
            const message = await interaction.fetchReply();
            if (state.panelMessage && state.panelMessage.id !== message.id) await disablePanel(state, state.panelMessage);
            state.panelMessage = message;
            await repository(context).savePanel(interaction.guildId, message);
        } catch (error) { return replyError(interaction, error); }
    },
    buttonHandlers: {
        music_request: async (interaction, context) => {
            try {
                const state = getState(interaction.guildId, interaction.client, context);
                requireGuildVoice(interaction, state);
                requireCurrentPanel(interaction, state);
                await interaction.showModal(createMusicRequestModal(false));
            } catch (error) { return replyError(interaction, error); }
        },
        music_play_next: async (interaction, context) => {
            try {
                const state = getState(interaction.guildId, interaction.client, context);
                requireGuildVoice(interaction, state);
                requireCurrentPanel(interaction, state);
                await interaction.showModal(createMusicRequestModal(true));
            } catch (error) { return replyError(interaction, error); }
        },
        music_pause: async (interaction, context) => {
            try {
                const state = getState(interaction.guildId, interaction.client, context);
                requireGuildVoice(interaction, state);
                requireCurrentPanel(interaction, state);
                const paused = await togglePause(state);
                if (paused === null) throw musicValidationError('目前沒有播放中的音樂。');
                await interaction.reply(createMusicPayload(paused ? '⏸️ ┃ 已暫停播放' : `${SUCCESS_EMOJI} ┃ 已繼續播放`, [
                    `<@${interaction.user.id}> ${paused ? '暫停了目前的音樂。' : '繼續播放目前的音樂。'}`
                ]));
                sendLog(interaction.client, `🎵 ${interaction.user.tag} ${paused ? '暫停了' : '繼續播放'}目前的音樂。`);
            } catch (error) { return replyError(interaction, error); }
        },
        music_skip: async (interaction, context) => {
            try {
                const state = getState(interaction.guildId, interaction.client, context);
                requireGuildVoice(interaction, state);
                requireCurrentPanel(interaction, state);
                const skipped = state.current;
                if (!skipCurrent(state)) throw musicValidationError('目前沒有播放中的音樂。');
                await interaction.reply(createMusicPayload('⏭️ ┃ 已跳過歌曲', [
                    `<@${interaction.user.id}> 跳過了 **[${skipped.title}](${skipped.url})**。`
                ]));
                sendLog(interaction.client, `🎵 ${interaction.user.tag} 跳過了歌曲：${skipped.title}`);
            } catch (error) { return replyError(interaction, error); }
        },
        music_summon: async (interaction, context) => {
            try {
                const state = getState(interaction.guildId, interaction.client, context);
                const voiceChannel = requireGuildVoice(interaction);
                requireCurrentPanel(interaction, state);
                const result = await withGuildLock(interaction.guildId, () => summonToVoiceChannel(state, voiceChannel));
                const action = result === 'moved' ? '已移動至' : result === 'alreadyConnected' ? '已在' : '已加入';
                await interaction.reply(createMusicPayload(`${SUCCESS_EMOJI} ┃ 召喚成功`, [
                    `<@${interaction.user.id}>，<@${config.startup.clientId}> ${action} <#${voiceChannel.id}>。`
                ]));
            } catch (error) { return replyError(interaction, error); }
        },
        music_queue_open: handleQueueOpen,
        music_queue_page: handleQueuePage,
        music_queue_clear: async (interaction, context) => {
            try {
                const state = getState(interaction.guildId, interaction.client, context);
                requireGuildVoice(interaction, state);
                if (!state.queue.length) throw musicValidationError('目前沒有待播歌曲。');
                await interaction.showModal(createClearQueueModal(interaction.channelId, interaction.message.id));
            } catch (error) { return replyError(interaction, error); }
        }
    },
    componentHandlers: {
        music_queue_remove: async (interaction, context) => {
            try {
                const state = getState(interaction.guildId, interaction.client, context);
                requireGuildVoice(interaction, state);
                const removed = removeQueuedTracks(state, interaction.values);
                const page = Number(interaction.customId.split(':')[1] || 0);
                const feedback = removed.length
                    ? { emoji: SUCCESS_EMOJI, text: `已從序列移除 ${removed.length} 首歌曲。` }
                    : { emoji: ERROR_EMOJI, text: '選擇的歌曲已不在序列中。' };
                await interaction.update(createQueuePayload(state, page, { message: interaction.message, feedback }));
                if (removed.length) {
                    sendLog(interaction.client, `🎵 ${interaction.user.tag} 從播放序列移除了 ${removed.length} 首歌曲。`);
                }
            } catch (error) { return replyError(interaction, error); }
        }
    },
    modalSubmitHandlers: {
        music_queue_clear_modal: async (interaction, context) => {
            try {
                if (interaction.fields.getTextInputValue('confirmation').trim().toLowerCase() !== 'y') throw musicValidationError('確認文字不正確，未清空序列。');
                const state = getState(interaction.guildId, interaction.client, context);
                requireGuildVoice(interaction, state);
                const removed = clearQueue(state);
                const [, channelID, messageID] = interaction.customId.split(':');
                const channel = await interaction.client.channels.fetch(channelID).catch(() => null);
                const message = await channel?.messages?.fetch(messageID).catch(() => null);
                await message?.edit(createQueuePayload(state, 0, { message })).catch(() => {});
                await interaction.reply(createMusicPayload('🗑️ ┃ 已清空序列', [
                    `<@${interaction.user.id}> 已移除全部 ${removed.length} 首待播歌曲。`
                ]));
                sendLog(interaction.client, `🎵 ${interaction.user.tag} 清空了播放序列，共移除 ${removed.length} 首歌曲。`);
            } catch (error) { return replyError(interaction, error); }
        },
        music_request_modal: async (interaction, context) => {
            // 點播／插播包含搜尋、下載進度與結果，僅讓操作使用者看見；
            // 暫停、跳過與序列等其他 handler 仍維持公開回覆。
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            let progressEdits = Promise.resolve();
            const downloadedTracks = [];
            const enqueuedTracks = new Set();
            let state = null;
            let preparationStarted = false;
            let userPendingAcquired = false;
            try {
                state = getState(interaction.guildId, interaction.client, context);
                const voiceChannel = requireGuildVoice(interaction, state);
                if (pendingUsers.has(interaction.user.id)) throw musicValidationError('你已有一個尚未完成的音樂點播。');
                if (state.preparingTracks >= OPTIONS.maxConcurrentPreparationsPerGuild) {
                    throw musicValidationError(`此伺服器正在處理 ${state.preparingTracks} 筆點播，已達上限，請稍後再試。`);
                }
                pendingUsers.add(interaction.user.id);
                userPendingAcquired = true;
                beginTrackPreparation(state);
                preparationStarted = true;
                const insertNext = interaction.customId.endsWith(':next');
                const query = interaction.fields.getTextInputValue('query');
                await interaction.editReply(createDownloadPayload(null, 0, 1, 0));
                const requestOptions = playbackOptions(context);
                const metadataTracks = await resolveTracks(query, interaction.user.id, requestOptions);
                if (state.queue.length + metadataTracks.length > OPTIONS.maxQueueTracks) {
                    throw musicValidationError(`播放序列最多只能有 ${OPTIONS.maxQueueTracks} 首歌曲。`);
                }
                let lastProgressUpdate = 0;
                for (let index = 0; index < metadataTracks.length; index++) {
                    const metadata = metadataTracks[index];
                    await interaction.editReply({ ...createDownloadPayload(metadata, index + 1, metadataTracks.length, 0), attachments: [] });
                    const downloaded = metadata.playbackType === 'live'
                        ? prepareLiveTrack(metadata)
                        : await download(metadata, requestOptions, percent => {
                            const now = Date.now();
                            if (percent < 100 && now - lastProgressUpdate < 1000) return;
                            lastProgressUpdate = now;
                            progressEdits = progressEdits.then(() => interaction.editReply({
                                ...createDownloadPayload(metadata, index + 1, metadataTracks.length, percent),
                                attachments: []
                            })).catch(() => {});
                        });
                    downloadedTracks.push(downloaded);
                    progressEdits = progressEdits.then(() => interaction.editReply({
                        ...createDownloadPayload(metadata, index + 1, metadataTracks.length, 100), attachments: []
                    })).catch(() => {});
                    if (index < metadataTracks.length - 1) await progressEdits;
                }
                // 最後一首就緒即按完成順序登記入列，不讓進度回覆或成員查詢改變順序。
                endTrackPreparation(state);
                preparationStarted = false;
                let firstPosition = null;
                let insertAhead;
                await withGuildLock(interaction.guildId, async () => {
                    if (state.queue.length + downloadedTracks.length > OPTIONS.maxQueueTracks) {
                        throw musicValidationError(`播放序列最多只能有 ${OPTIONS.maxQueueTracks} 首歌曲。`);
                    }
                    const latestMember = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
                    if (latestMember?.voice?.channelId !== voiceChannel.id) {
                        throw musicValidationError('下載完成前你已離開原本的語音頻道，已取消點播。');
                    }
                    context.signal?.throwIfAborted();
                    if (guildStates.get(interaction.guildId) !== state || (state.voiceChannelID && state.voiceChannelID !== voiceChannel.id)) {
                        throw musicValidationError('語音頻道已變更，請重新點播。');
                    }
                    insertAhead = insertNext && Boolean(state.current);
                    const enqueueOrder = insertAhead ? [...downloadedTracks].reverse() : downloadedTracks;
                    for (const track of enqueueOrder) {
                        const position = await enqueue(state, track, voiceChannel, interaction.channel, insertAhead);
                        if (firstPosition === null) firstPosition = position;
                        enqueuedTracks.add(track);
                    }
                });
                await progressEdits;
                const first = downloadedTracks[0];
                sendLog(interaction.client, `🎵 ${interaction.user.tag} ${insertNext ? '插播' : '點播'}：${first.title}${downloadedTracks.length > 1 ? ` 等 ${downloadedTracks.length} 首` : ''}`, 'INFO');
                const singleTrack = downloadedTracks.length === 1;
                const subject = singleTrack
                    ? `**[${first.title}](${first.url})**`
                    : `${insertNext ? '插播' : '加入'}了 ${downloadedTracks.length} 首歌曲`;
                const position = `${singleTrack ? '' : '第一首'}目前位於序列第 ${insertAhead ? 2 : firstPosition} 首`;
                await interaction.editReply({
                    ...createMusicPayload(`${SUCCESS_EMOJI} ┃ ${insertNext ? '插播' : '點播'}成功`, [subject, `\`${position}\``]),
                    attachments: []
                });
            } catch (error) {
                for (const track of downloadedTracks) if (!enqueuedTracks.has(track)) deleteTrackFile(track);
                if (preparationStarted) {
                    endTrackPreparation(state);
                    preparationStarted = false;
                }
                await progressEdits;
                await replyError(interaction, error);
            } finally {
                if (preparationStarted) endTrackPreparation(state);
                if (userPendingAcquired) pendingUsers.delete(interaction.user.id);
            }
        }
    },
    restorePersistedPlayback
};
command._test = { createButtons, createPanelPayload, snapshotWriter };
return command;
}

module.exports = { createCommand };
