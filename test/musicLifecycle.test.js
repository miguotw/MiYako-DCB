'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { createPanelReplies } = require('./helpers/interactionReplies');
const { muteConsole } = require('./helpers/muteConsole');
const { Collection, ComponentType, MessageFlags, MessageFlagsBitField } = require('discord.js');
const { loadConfig } = require('../core/config');
const { createStoreRegistry } = require('../core/storeRegistry');
const {
    guildStates, getGuildState, summonToVoiceChannel, togglePause, removeQueuedTracks, clearQueue,
    beginTrackPreparation, endTrackPreparation, handleVoiceStateUpdate,
    cleanupState, isCurrentPanel, restoreGuildState, skipCurrent, shutdownAllPlayers
} = require('../util/musicPlayer');
const {
    CACHE_DIRECTORY, resolveBinaryPath, setProcessManager, cleanupOrphanedCache,
    ensureCacheCapacity, setProtectedCachePaths
} = require('../util/ytDlpManager');
const { createCommand } = require('../src/commands/music');

muteConsole();

test('關機快照失敗仍釋放所有播放器，清除快照失敗交由 hook 記錄', async t => {
    const released = [];
    const errors = [];
    const states = ['first', 'second'].map(id => getGuildState(id, {}, {
        async persistSnapshot() { if (id === 'first') throw new Error('disk'); },
        onPersistenceError: (_state, error) => errors.push(error.message)
    }));
    t.after(() => states.forEach(state => guildStates.delete(state.guildID)));
    for (const state of states) {
        state.connection = { destroy: () => released.push(state.guildID) };
        state.progressTimer = setInterval(() => {}, 60000).unref();
        state.inactivityTimer = setTimeout(() => {}, 60000).unref();
    }
    await assert.rejects(shutdownAllPlayers(), AggregateError);
    assert.deepEqual(released, ['first', 'second']);
    for (const state of states) {
        assert.equal(state.connection, null);
        assert.equal(state.progressTimer, null);
        assert.equal(state.inactivityTimer, null);
        cleanupState(state, true);
    }
    await Promise.resolve();
    assert.deepEqual(errors, ['disk']);
});

test('快照寫入失敗後仍提交最新版本，其他 guild 不受阻塞', async () => {
    const command = createCommand(loadConfig());
    const first = Promise.withResolvers();
    const writes = [];
    const musicQueue = {
        async write(id, snapshot) {
            writes.push([id, snapshot]);
            if (writes.length === 1) await first.promise;
        }
    };
    const writer = command._test.snapshotWriter({ store: { musicQueue, musicPanel: {} } });
    const save = (id, snapshot) => writer.schedule(id, snapshot, { immediate: true });
    const failed = assert.rejects(save('a', { revision: 1 }), /disk/);
    const second = save('a', { revision: 2 });
    const deletion = save('a', null);
    await save('b', { revision: 1 });
    assert.deepEqual(writes, [['a', { revision: 1 }], ['b', { revision: 1 }]]);
    first.reject(new Error('disk'));
    await failed;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(writes.slice(2), [['a', null]]);
    await Promise.all([second, deletion, writer.flushAll()]);
});

function interactionFixture(voiceChannel) {
    const calls = [];
    function applyPayload(message, payload) {
        if (payload.flags !== undefined) message.flags = new MessageFlagsBitField(payload.flags);
        if (payload.components) message.components = payload.components.map(component => component.toJSON?.() || component);
        return message;
    }
    const panelMessage = {
        id: 'panel-message', channelId: 'text-channel', client: null,
        flags: new MessageFlagsBitField(), components: [],
        async edit(payload) { calls.push(['message.edit', payload, this.id]); return applyPayload(this, payload); }
    };
    const textChannel = {
        id: 'text-channel',
        send: async payload => applyPayload({ ...panelMessage, id: `panel-${calls.length}` }, payload),
        messages: { fetch: async () => panelMessage }
    };
    const client = {
        isReady: () => false,
        channels: { fetch: async id => id === 'text-channel' ? textChannel : voiceChannel }
    };
    panelMessage.client = client;
    const interaction = {
        client, guildId: 'music-guild', channelId: textChannel.id, channel: textChannel,
        guild: {
            id: 'music-guild',
            members: { fetch: async () => ({ voice: { channelId: 'different-channel' } }) }
        },
        member: { voice: { channel: voiceChannel } },
        user: { id: 'music-user', tag: 'music-user#0001' },
        message: panelMessage,
        customId: '', values: [], ...createPanelReplies(calls),
        fields: { getTextInputValue: () => 'https://youtu.be/test-track' },
        inGuild: () => true,
        async fetchReply() { return applyPayload(panelMessage, calls.findLast(([name]) => name === 'reply')[1]); }
    };
    return { interaction, panelMessage, textChannel, calls };
}

function cardText(payload) {
    return payload.components[0].toJSON().components
        .filter(component => component.type === ComponentType.TextDisplay)
        .map(component => component.content)
        .join('\n');
}

function temporaryTrack(root, name, queueID = name) {
    const localPath = path.join(root, `${name}.webm`);
    fs.writeFileSync(localPath, name);
    return {
        queueID, localPath, title: name, url: `https://youtu.be/${name}`,
        channel: 'Artist', duration: 180, requestedBy: 'music-user', uploadDate: '20250101'
    };
}

function streamingHandle() {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let rejectCompletion;
    let stopPromise = null;
    const completion = new Promise((_, reject) => { rejectCompletion = reject; });
    return {
        stdin, stdout, completion,
        stop(reason = new Error('stopped')) {
            if (!stopPromise) stopPromise = Promise.resolve().then(() => rejectCompletion(reason));
            return stopPromise;
        },
        fail(error = new Error('stream failed')) { rejectCompletion(error); }
    };
}

async function waitFor(predicate, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(predicate(), true, '等待非同步直播狀態逾時');
}

async function waitForAsync(predicate, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (!await predicate() && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(await predicate(), true, '等待非同步狀態逾時');
}

test.after(() => {
    for (const state of guildStates.values()) cleanupState(state, true);
});

test('音樂面板、序列、暫停、移除、清空與 preparation 狀態皆走公開 handler', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-music-lifecycle-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = createStoreRegistry({ dataRoot: path.join(root, 'data') });
    const context = { store, signal: new AbortController().signal };
    const guild = {
        id: 'music-guild', voiceAdapterCreator: {},
        voiceStates: { cache: new Collection() }
    };
    const voiceChannel = { id: 'voice-channel', guild };
    const { interaction, panelMessage, textChannel, calls } = interactionFixture(voiceChannel);
    const localConfig = loadConfig();
    const backendLogs = [];
    interaction.client.isReady = () => true;
    interaction.client.channels.cache = new Map([[localConfig.log.channel, {
        send(payload) {
            backendLogs.push(payload);
            return Promise.resolve();
        }
    }]]);
    const command = createCommand(localConfig);

    const buttonRows = command._test.createButtons({ current: null, queue: [], paused: false });
    assert.equal(buttonRows.length, 2);
    assert.deepEqual(
        buttonRows.map(row => row.components.map(component => component.data.custom_id)),
        [['music_request', 'music_play_next', 'music_pause', 'music_skip'], ['music_queue_open:0', 'music_summon']]
    );
    assert.equal(buttonRows.every(row => row.components.length <= 5), true);
    assert.equal(buttonRows[0].components[1].data.disabled, true);
    assert.equal(command._test.createButtons({ current: null, queue: [{}] })[0].components[1].data.disabled, true);
    assert.equal(command._test.createButtons({ current: {}, queue: [] })[0].components[1].data.disabled, true);
    assert.equal(command._test.createButtons({ current: {}, queue: [{}] })[0].components[1].data.disabled, false);
    const liveState = {
        current: {
            title: 'Live', url: 'https://www.youtube.com/live/live-id', channel: 'Channel',
            provider: 'youtube', playbackType: 'live', requestedBy: 'music-user',
            thumbnail: 'https://example.com/live.jpg'
        },
        queue: [{ title: 'Next Live', url: 'https://youtu.be/live', playbackType: 'live' }],
        paused: false,
        liveStatus: 'connecting'
    };
    for (const [liveStatus, label] of [
        ['connecting', '正在連線'],
        ['reconnecting', '重新連線'],
        ['playing', 'LIVE'],
        ['paused', '已暫停']
    ]) {
        const paused = liveStatus === 'paused';
        const panel = command._test.createPanelPayload({ ...liveState, liveStatus, paused });
        const parts = panel.components[0].toJSON().components;
        const link = parts.find(part => part.content?.includes(`[Live](${liveState.current.url})`));
        assert.ok(link, liveStatus);
        assert.equal(link.content.includes('已暫停'), paused, liveStatus);
        const status = parts.find(part => part.content?.includes('<@music-user>'));
        assert.match(status.content, /YouTube/, liveStatus);
        assert.ok(status.content.includes(label), liveStatus);
        const gallery = parts.find(part => part.type === ComponentType.MediaGallery);
        assert.equal(gallery.items[0].media.url, liveState.current.thumbnail);
        assert.match(cardText(panel), /Next Live.*LIVE/);
    }

    await command.execute(interaction, context);
    const newPanel = calls.at(-1)[1];
    assert.equal(newPanel.flags, MessageFlags.IsComponentsV2);
    assert.equal(newPanel.components[0].toJSON().accent_color, localConfig.embed.color.default);
    assert.deepEqual(newPanel.allowedMentions, { parse: [] });
    assert.equal(newPanel.components[0].toJSON().components[1].content.split('\n')[0], '目前沒有播放中的音樂，使用下方按鈕加入歌曲。');
    const state = guildStates.get('music-guild');
    assert.ok(state);
    assert.equal(isCurrentPanel(state, panelMessage.id), true);
    state.voiceChannelID = voiceChannel.id;
    state.voiceChannel = voiceChannel;

    const existingConnection = new EventEmitter();
    existingConnection.state = { status: 'ready' };
    existingConnection.subscribe = () => {};
    existingConnection.destroy = () => {};
    state.connection = existingConnection;
    interaction.customId = 'music_summon';
    await command.buttonHandlers.music_summon(interaction, context);
    assert.match(cardText(calls.at(-1)[1]), /召喚成功/);
    assert.equal(calls.at(-1)[1].components[0].toJSON().accent_color, undefined);
    assert.equal(calls.at(-1)[1].components[0].toJSON().components[1].content,
        `<@music-user>，<@${localConfig.startup.clientId}> 已在 <#${voiceChannel.id}>。`);

    interaction.replied = false;
    interaction.message = { ...panelMessage, id: 'stale-panel' };
    await command.buttonHandlers.music_summon(interaction, context);
    assert.match(calls.at(-1)[1].components[0].toJSON().components[1].content, /面板已過期/);
    interaction.replied = false;
    interaction.message = panelMessage;
    interaction.member.voice.channel = null;
    await command.buttonHandlers.music_summon(interaction, context);
    assert.match(calls.at(-1)[1].components[0].toJSON().components[1].content, /先加入語音頻道/);
    interaction.member.voice.channel = voiceChannel;

    interaction.customId = 'music_request';
    await command.buttonHandlers.music_request(interaction, context);
    interaction.customId = 'music_play_next';
    await command.buttonHandlers.music_play_next(interaction, context);
    assert.equal(calls.filter(([name]) => name === 'showModal').length, 2);
    const modalInput = calls.find(([name]) => name === 'showModal')[1].components[0].components[0].data;
    assert.equal(modalInput.label, 'YouTube／Bilibili 連結或歌曲標題');
    assert.equal(modalInput.placeholder, '純文字將搜尋 YouTube');

    interaction.customId = 'music_pause';
    await command.buttonHandlers.music_pause(interaction, context);
    const current = temporaryTrack(root, 'current');
    current.thumbnail = 'https://example.com/cover.jpg';
    state.current = current;
    assert.equal(await togglePause(state), true);
    assert.equal(await togglePause(state), false);
    await command.buttonHandlers.music_pause(interaction, context);
    assert.ok(cardText(calls.findLast(([name]) => name === 'reply')[1]).endsWith('<@music-user> 暫停了目前的音樂。'));
    await command.buttonHandlers.music_pause(interaction, context);
    assert.ok(cardText(calls.findLast(([name]) => name === 'reply')[1]).endsWith('<@music-user> 繼續播放目前的音樂。'));
    await state.hooks.updatePanel(state);
    assert.match(cardText(calls.at(-1)[1]), /`\d+:\d+ [━●─]{26} 3:00`/);
    const pausedPanel = command._test.createPanelPayload({ ...state, paused: true });
    const pausedComponents = pausedPanel.components[0].toJSON().components;
    assert.equal(pausedComponents[1].content, '**已暫停** | **[current](https://youtu.be/current)**');
    assert.match(pausedComponents[3].content, /^`\d+:\d+ [━●─]{26} 3:00`$/);
    assert.equal(calls.at(-1)[1].embeds, undefined);
    assert.equal(calls.at(-1)[1].components[0].toJSON().components.some(component => component.type === ComponentType.Separator), false);

    state.queue = Array.from({ length: 12 }, (_, index) => temporaryTrack(root, `queue-${index}`, `queue-${index}`));
    const longTitle = `${'歌'.repeat(20)}曲`;
    const truncatedTitle = `${'歌'.repeat(20)}...`;
    state.queue[0].title = longTitle;
    state.queue[1].title = '詞'.repeat(20);
    await state.hooks.updatePanel(state);
    const playing = calls.at(-1)[1].components[0].toJSON().components;
    assert.equal(playing[1].content, '**[current](https://youtu.be/current)**');
    assert.equal(playing[2].content, '`Artist` | `3:00` | <@music-user>');
    assert.match(playing[3].content, /^`\d+:\d+ [━●─]{26} 3:00`$/);
    assert.equal(playing[4].items[0].media.url, current.thumbnail);
    assert.equal(playing[5].type, ComponentType.Separator);
    assert.equal(playing[5].divider, true);
    const upcomingComponents = playing.slice(6);
    assert.deepEqual(upcomingComponents.map(component => component.type), Array(3).fill(ComponentType.TextDisplay));
    const [upcomingTitle, upcoming, remaining] = upcomingComponents;
    assert.equal(upcomingTitle.content, '**接下來**');
    const tracks = upcoming.content.split('\n');
    assert.equal(tracks.length, 5);
    assert.equal(tracks[0], `01. [${truncatedTitle}](https://youtu.be/queue-0) | \`Artist\` | \`3:00\` | <@music-user>`);
    assert.ok(tracks[1].startsWith(`02. [${state.queue[1].title}]`));
    assert.match(tracks[4], /^05\. \[queue-4\]/);
    assert.equal(remaining.content, '-# 還有 7 首位於序列');
    for (const count of [4, 5]) {
        const payload = command._test.createPanelPayload({ ...state, queue: state.queue.slice(0, count) });
        assert.doesNotMatch(cardText(payload), /還有 \d+ 首位於序列/);
    }

    interaction.customId = 'music_queue_open:1';
    await command.buttonHandlers.music_queue_open(interaction, context);
    const queueReply = calls.at(-1)[1];
    assert.equal(queueReply.flags, MessageFlags.IsComponentsV2);
    assert.match(cardText(queueReply), /第 2 \/ 2 頁/);
    const queueMessage = { ...panelMessage, id: 'queue-message', components: queueReply.components.map(component => component.toJSON()) };
    interaction.message = queueMessage;
    textChannel.messages.fetch = async () => queueMessage;
    interaction.customId = 'music_queue_page:0';
    await command.buttonHandlers.music_queue_page(interaction, context);
    const pageReply = calls.at(-1)[1];
    assert.match(cardText(pageReply), /第 1 \/ 2 頁/);
    const queueOptions = pageReply.components[2].toJSON().components[0].options;
    assert.equal(queueOptions.length, 10);
    assert.equal(queueOptions[0].label, truncatedTitle);
    assert.ok(cardText(pageReply).includes(`01. [${truncatedTitle}](https://youtu.be/queue-0) | \`Artist\` | \`3:00\` | <@music-user>`));

    for (const track of state.queue.slice(0, 10)) track.url += `?ref=${'x'.repeat(400)}`;
    await command.buttonHandlers.music_queue_page(interaction, context);
    const overflowPage = calls.at(-1)[1];
    assert.equal(overflowPage.files[0].name, 'music.txt');
    assert.ok(overflowPage.files[0].attachment.toString().includes('queue-9'));
    interaction.customId = 'music_queue_page:1';
    await command.buttonHandlers.music_queue_page(interaction, context);
    assert.equal(calls.at(-1)[1].files, undefined);
    assert.deepEqual(calls.at(-1)[1].attachments, []);

    interaction.customId = 'music_queue_remove:0';
    interaction.values = ['queue-0', 'queue-1'];
    await command.componentHandlers.music_queue_remove(interaction, context);
    assert.equal(state.queue.length, 10);
    const removedPayload = calls.findLast(([name]) => name === 'update')[1];
    const removedCard = removedPayload.components[0].toJSON();
    assert.equal(removedCard.components[1].content, `${localConfig.emoji.success} 已從序列移除 2 首歌曲。`);
    assert.equal(removedCard.components.at(-1).content, '-# 第 1 / 1 頁');
    assert.equal(removedPayload.content, undefined);
    await command.componentHandlers.music_queue_remove(interaction, context);
    const staleSelectionCard = calls.findLast(([name]) => name === 'update')[1].components[0].toJSON();
    assert.equal(staleSelectionCard.components[1].content, `${localConfig.emoji.error} 選擇的歌曲已不在序列中。`);

    interaction.customId = 'music_queue_clear';
    await command.buttonHandlers.music_queue_clear(interaction, context);
    interaction.customId = `music_queue_clear_modal:${interaction.channelId}:${queueMessage.id}`;
    interaction.fields = { getTextInputValue: () => 'y' };
    await command.modalSubmitHandlers.music_queue_clear_modal(interaction, context);
    assert.equal(state.queue.length, 0);
    const clearReply = calls.findLast(([name]) => name === 'reply')[1].components[0].toJSON();
    assert.equal(clearReply.accent_color, undefined);
    assert.equal(clearReply.components[0].content, '### 🗑️ ┃ 已清空序列');
    assert.equal(clearReply.components[1].content, '<@music-user> 已移除全部 10 首待播歌曲。');
    const clearedPage = calls.findLast(([name, , id]) => name === 'message.edit' && id === queueMessage.id)[1];
    assert.equal(clearedPage.components[0].toJSON().components[1].content, '目前序列為空。');
    assert.equal(clearedPage.components.length, 1);

    interaction.message = panelMessage;
    interaction.customId = 'music_skip';
    await command.buttonHandlers.music_skip(interaction, context);
    assert.ok(cardText(calls.findLast(([name]) => name === 'reply')[1]).endsWith('<@music-user> 跳過了 **[current](https://youtu.be/current)**。'));
    assert.equal(state.current, null);
    await waitForAsync(async () => {
        const savedPanel = await store.musicPanel.read(interaction.guildId);
        return savedPanel?.messageID !== panelMessage.id;
    });
    assert.equal(state.panelMessage.flags.has(MessageFlags.IsComponentsV2), true);
    const disabledPanel = calls.findLast(([name, payload]) => name === 'message.edit' && payload.components[1]?.toJSON().components.every(button => button.disabled))[1];
    assert.equal(disabledPanel.components[0].type, ComponentType.Container);
    assert.equal(disabledPanel.components.slice(1).every(row => row.toJSON().components.every(button => button.disabled)), true);
    await command._test.snapshotWriter(context).flushAll();

    for (const message of ['暫停了目前的音樂', '繼續播放目前的音樂', '開啟了完整播放序列',
        '從播放序列移除了 2 首歌曲', '清空了播放序列，共移除 10 首歌曲', '跳過了歌曲：current']) {
        assert.ok(backendLogs.some(payload => payload.content.includes(message)), `後台應提示：${message}`);
    }

    state.queue = [temporaryTrack(root, 'direct-remove', 'direct-remove')];
    assert.equal(removeQueuedTracks(state, ['direct-remove']).length, 1);
    state.queue = [temporaryTrack(root, 'direct-clear', 'direct-clear')];
    assert.equal(clearQueue(state).length, 1);
    beginTrackPreparation(state);
    assert.equal(state.preparingTracks, 1);
    endTrackPreparation(state);
    assert.equal(state.preparingTracks, 0);
    cleanupState(state, true);
    await command._test.snapshotWriter(context).flushAll();
});

test('重啟後依訊息旗標更新新舊音樂面板，舊 Embed 序列仍可操作', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-music-panel-restore-'));
    const store = createStoreRegistry({ dataRoot: root });
    const context = { store, signal: new AbortController().signal };
    const command = createCommand(loadConfig());
    const states = [];
    t.after(async () => {
        for (const state of states) cleanupState(state, true);
        await command._test.snapshotWriter(context).flushAll();
        fs.rmSync(root, { recursive: true, force: true });
    });

    for (const flags of [0, MessageFlags.IsComponentsV2]) {
        const guildId = `restore-music-panel-${flags}`;
        const voiceChannel = { id: 'voice-channel', guild: { id: guildId } };
        const { interaction, panelMessage, textChannel, calls } = interactionFixture(voiceChannel);
        interaction.guildId = guildId;
        panelMessage.flags = new MessageFlagsBitField(flags);
        await store.musicPanel.write(guildId, { guildID: guildId, channelID: textChannel.id, messageID: panelMessage.id });
        await command.restorePersistedPlayback(interaction.client, context);

        const state = guildStates.get(guildId);
        states.push(state);
        assert.equal(state.panelMessage, panelMessage);
        let [, payload] = calls.at(-1);
        if (flags) {
            assert.equal(payload.flags, flags);
            assert.match(cardText(payload), /目前沒有播放中的音樂/);
            continue;
        }

        assert.equal(payload.flags, undefined);
        assert.match(payload.embeds[0].toJSON().description, /目前沒有播放中的音樂/);
        interaction.customId = 'music_queue_page:0';
        await command.buttonHandlers.music_queue_page(interaction, context);
        [, payload] = calls.at(-1);
        assert.equal(payload.flags, undefined);
        assert.match(payload.embeds[0].toJSON().description, /目前序列為空/);

        await state.hooks.replacePanel(state);
        [, payload] = calls.at(-1);
        assert.equal(payload.flags, undefined);
        assert.equal(payload.embeds, undefined);
        assert.equal(payload.components.every(row => row.toJSON().components.every(button => button.disabled)), true);
        assert.equal(state.panelMessage.flags.has(MessageFlags.IsComponentsV2), true);
    }
});

test('召喚等待 Ready、同頻道冪等，空閒可搬移但播放工作中拒絕', async t => {
    const guild = {
        id: 'summon-guild', voiceAdapterCreator: {},
        voiceStates: { cache: new Collection() }
    };
    const connections = [];
    class FakeConnection extends EventEmitter {
        constructor(channelID) {
            super();
            this.channelID = channelID;
            this.state = { status: 'connecting' };
            this.destroyed = false;
        }
        subscribe() {}
        destroy() { this.destroyed = true; this.state = { status: 'destroyed' }; }
    }
    const readyWaits = [];
    const state = getGuildState(guild.id, {
        inactivityTimeoutMinutes: 1,
        joinVoiceChannel(options) {
            const connection = new FakeConnection(options.channelId);
            connections.push(connection);
            return connection;
        },
        async entersState(connection, status) {
            readyWaits.push([connection.channelID, status]);
            connection.state = { status };
            return connection;
        }
    }, { persistSnapshot: async () => {} });
    t.after(() => cleanupState(state, true));
    const first = { id: 'voice-a', guild };
    const second = { id: 'voice-b', guild };

    assert.equal(await summonToVoiceChannel(state, first), 'joined');
    assert.equal(await summonToVoiceChannel(state, first), 'alreadyConnected');
    assert.equal(readyWaits.length, 2);
    assert.equal(await summonToVoiceChannel(state, second), 'moved');
    assert.equal(connections[0].destroyed, true);
    assert.ok(state.inactivityTimer, '召喚後沿用既有閒置退出計時器');

    state.current = { title: '正在播放' };
    await assert.rejects(summonToVoiceChannel(state, first), /正在其他語音頻道/);
    assert.equal(state.voiceChannelID, second.id);
    state.current = null;
    state.queue.push({ title: '排隊歌曲' });
    await assert.rejects(summonToVoiceChannel(state, first), /正在其他語音頻道/);
    state.queue.length = 0;
    state.preparingTracks = 1;
    await assert.rejects(summonToVoiceChannel(state, first), /正在其他語音頻道/);
    state.preparingTracks = 0;
    state.starting = true;
    await assert.rejects(summonToVoiceChannel(state, first), /正在其他語音頻道/);
    state.starting = false;
});

test('多人點播依完成順序入列，限制每人及每伺服器名額並保留清單與插播順序', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-parallel-music-'));
    const store = createStoreRegistry({ dataRoot: path.join(root, 'data') });
    const context = { store };
    const guild = { id: 'parallel', voiceStates: { cache: new Collection() } };
    const voice = { id: 'voice', guild };
    const state = getGuildState(guild.id);
    state.current = temporaryTrack(root, 'playing');
    state.voiceChannelID = voice.id;
    state.voiceChannel = voice;
    state.connection = { state: { status: 'ready' }, destroy() {} };
    const gates = new Map();
    const entered = [];
    const command = createCommand(loadConfig(), {
        async resolveTracks(query, user) {
            entered.push(query);
            if (query === 'failure') throw new Error('解析失敗');
            return query.split(',').map(title => ({
                title, requestedBy: user, duration: 120, url: `https://youtu.be/${title}`, provider: 'youtube'
            }));
        },
        async download(track) {
            if (gates.has(track.title)) await gates.get(track.title).promise;
            return { ...track, queueID: track.title };
        }
    });
    t.after(async () => {
        cleanupState(state, true);
        await command._test.snapshotWriter(context).flushAll();
        fs.rmSync(root, { recursive: true, force: true });
    });
    async function request(user, query, next = false, channel = voice.id) {
        const { interaction, calls } = interactionFixture(voice);
        interaction.guildId = interaction.guild.id = guild.id;
        interaction.guild.members.fetch = async () => ({ voice: { channelId: channel } });
        interaction.user.id = user;
        interaction.fields.getTextInputValue = () => query;
        interaction.customId = next ? 'music_request_modal:next' : 'music_request_modal';
        await command.modalSubmitHandlers.music_request_modal(interaction, context);
        return cardText(calls.at(-1)[1]);
    }
    gates.set('slow', Promise.withResolvers());
    gates.set('fast', Promise.withResolvers());
    const slow = request('a', 'slow,second');
    const fast = request('b', 'fast');
    await waitFor(() => entered.length === 2);
    assert.equal(state.preparingTracks, 2);
    assert.match(await request('a', 'repeat'), /你已有/);
    assert.match(await request('c', 'full'), /2 筆點播/);
    assert.deepEqual(entered, ['slow,second', 'fast']);
    gates.get('fast').resolve();
    assert.match(await fast, /點播成功/);
    assert.equal(state.preparingTracks, 1);
    assert.deepEqual(state.queue.map(track => track.title), ['fast']);
    assert.match(await request('c', 'failure'), /解析失敗/);
    assert.equal(state.preparingTracks, 1);
    assert.match(await request('c', 'left', false, 'other'), /已離開/);
    assert.equal(state.preparingTracks, 1);
    assert.match(await request('c', 'first,next', true), /插播成功/);
    gates.get('slow').resolve();
    assert.match(await slow, /點播成功/);
    assert.deepEqual(state.queue.map(track => track.title), ['first', 'next', 'fast', 'slow', 'second']);
    assert.equal(state.preparingTracks, 0);
    const config = structuredClone(loadConfig());
    config.commands.music.maxConcurrentPreparationsPerGuild = 1;
    const limited = createCommand(config, { resolveTracks: assert.fail });
    beginTrackPreparation(state);
    const { interaction, calls } = interactionFixture(voice);
    interaction.guildId = guild.id;
    await limited.modalSubmitHandlers.music_request_modal(interaction, context);
    assert.match(cardText(calls.at(-1)[1]), /1 筆點播/);
    assert.equal(state.preparingTracks, 1);
    endTrackPreparation(state);
});

test('Bilibili 音樂下載使用 fake process，下載後離開原語音會拒絕加入序列', async t => {
    const bilibiliUrl = 'https://www.bilibili.com/video/BV1xx411c7mD?p=2';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-music-download-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = createStoreRegistry({ dataRoot: path.join(root, 'data') });
    const context = { store, signal: new AbortController().signal };
    const guild = { id: 'download-guild', voiceAdapterCreator: {}, voiceStates: { cache: new Collection() } };
    const voiceChannel = { id: 'download-voice', guild };
    const { interaction, calls } = interactionFixture(voiceChannel);
    interaction.guildId = guild.id;
    interaction.guild.id = guild.id;
    interaction.customId = 'music_request_modal';
    interaction.fields = { getTextInputValue: () => bilibiliUrl };

    fs.mkdirSync(CACHE_DIRECTORY, { recursive: true, mode: 0o700 });
    const binaryPath = resolveBinaryPath();
    const createdTestBinary = !fs.existsSync(binaryPath);
    if (createdTestBinary) {
        fs.mkdirSync(path.dirname(binaryPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(binaryPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
        t.after(() => {
            fs.rmSync(binaryPath, { force: true });
            fs.rmSync(`${binaryPath}.update.json`, { force: true });
        });
    }
    assert.equal(fs.existsSync(binaryPath), true);
    setProcessManager({
        async run(_command, args, options) {
            if (args.includes('--dump-single-json')) {
                return { code: 0, stderr: '', stdout: JSON.stringify({
                    id: 'test-track', title: 'Test Track', webpage_url: bilibiliUrl,
                    uploader: 'Artist', upload_date: '20250101', duration: 120
                }) };
            }
            const outputIndex = args.indexOf('-o');
            if (outputIndex >= 0) {
                assert.equal(args.at(-1), bilibiliUrl);
                const localPath = args[outputIndex + 1].replace('%(ext)s', 'webm');
                fs.writeFileSync(localPath, Buffer.alloc(64));
                // 模擬同時另一筆下載觸發容量檢查，此時第一筆尚未回報最終路徑。
                assert.throws(() => ensureCacheCapacity({ maxCacheSizeBytes: 1 }), /快取空間/);
                assert.equal(fs.existsSync(localPath), true);
                options.onStderr?.('[download] 50.0%\n[download] 100.0%');
                return { code: 0, stderr: '', stdout: `${localPath}\n` };
            }
            return { code: 0, stderr: '', stdout: '' };
        }
    });
    t.after(() => setProcessManager(null));

    const command = createCommand(loadConfig());
    const state = getGuildState(guild.id);
    state.voiceChannelID = voiceChannel.id;
    state.voiceChannel = voiceChannel;
    await command.modalSubmitHandlers.music_request_modal(interaction, context);
    assert.deepEqual(calls[0], ['deferReply', { flags: MessageFlags.Ephemeral }]);
    const progress = calls.filter(([name]) => name === 'editReply').map(([, payload]) => payload);
    assert.ok(progress.every(payload => payload.flags === MessageFlags.IsComponentsV2));
    const download = progress.find(payload => cardText(payload).includes('`進度 100.0%`'));
    assert.ok(download);
    for (const [payload, subject, status] of [
        [progress[0], '正在解析內容…', '`下載項目 0 / 1` | `進度 0.0%`'],
        [download, `**[Test Track](${bilibiliUrl})**`, '`下載項目 1 / 1` | `進度 100.0%`']
    ]) {
        const components = payload.components[0].toJSON().components;
        assert.deepEqual(components.map(component => component.type), Array(3).fill(ComponentType.TextDisplay));
        assert.match(components[0].content, /^### .* ┃ 正在下載音樂$/);
        assert.equal(components[1].content, subject);
        assert.equal(components[2].content, status);
    }
    assert.ok(progress.slice(0, -1).every(payload => payload.components[0].toJSON().accent_color === undefined));
    assert.match(cardText(progress.at(-1)), /離開原本的語音頻道/);
    assert.equal(state.queue.length, 0);
    cleanupOrphanedCache([]);
});

test('YouTube 直播略過 cache，暫停會終止管線且繼續時重新接回 live edge', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-music-live-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = createStoreRegistry({ dataRoot: path.join(root, 'data') });
    const context = { store, signal: new AbortController().signal };
    const guild = { id: 'live-guild', voiceAdapterCreator: {}, voiceStates: { cache: new Collection() } };
    const voiceChannel = { id: 'live-voice', guild };
    const { interaction, calls } = interactionFixture(voiceChannel);
    const channelMessages = [];
    const send = interaction.channel.send;
    interaction.channel.send = async payload => {
        channelMessages.push(payload);
        return send(payload);
    };
    interaction.guildId = guild.id;
    interaction.guild.id = guild.id;
    interaction.guild.members.fetch = async () => ({ voice: { channelId: voiceChannel.id } });
    interaction.customId = 'music_request_modal';
    interaction.fields = { getTextInputValue: () => 'https://www.youtube.com/live/live-id' };

    const binaryPath = resolveBinaryPath();
    const createdTestBinary = !fs.existsSync(binaryPath);
    if (createdTestBinary) {
        fs.mkdirSync(path.dirname(binaryPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(binaryPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
        t.after(() => {
            fs.rmSync(binaryPath, { force: true });
            fs.rmSync(`${binaryPath}.update.json`, { force: true });
        });
    }
    fs.writeFileSync(`${binaryPath}.update.json`, JSON.stringify({ lastCheckedAt: Date.now() }), { mode: 0o600 });
    const spawned = [];
    let liveOnline = true;
    setProcessManager({
        async run(_command, args) {
            if (args.includes('--dump-single-json')) {
                if (!liveOnline) return { code: 0, stderr: '', stdout: JSON.stringify({
                    id: 'ended-live', title: 'Ended Live', webpage_url: 'https://www.youtube.com/live/live-id',
                    uploader: 'Test Channel', live_status: 'post_live'
                }) };
                return { code: 0, stderr: '', stdout: JSON.stringify({
                    id: `stream-${spawned.length}`, title: 'YouTube Live',
                    webpage_url: 'https://www.youtube.com/live/live-id', uploader: 'Test Channel',
                    is_live: true, live_status: 'is_live'
                }) };
            }
            return { code: 0, stderr: '', stdout: '' };
        },
        spawnStreaming(command, args) {
            const handle = streamingHandle();
            spawned.push({ command, args, handle });
            return handle;
        }
    });
    t.after(() => setProcessManager(null));

    const command = createCommand(loadConfig());
    const state = getGuildState(guild.id);
    state.voiceChannelID = voiceChannel.id;
    state.voiceChannel = voiceChannel;
    const connection = new EventEmitter();
    connection.state = { status: 'ready' };
    connection.subscribe = () => {};
    connection.destroy = () => {};
    state.connection = connection;

    await command.modalSubmitHandlers.music_request_modal(interaction, context);
    await waitFor(() => spawned.length >= 2);
    assert.equal(state.current.playbackType, 'live');
    assert.equal(state.current.localPath, undefined);
    assert.equal(spawned.length, 2);
    assert.equal(spawned[0].args.includes('--no-live-from-start'), true);
    const preparing = calls.find(([name, payload]) => name === 'editReply' && cardText(payload).includes('確認公開直播中'))[1];
    const preparingComponents = preparing.components[0].toJSON().components;
    assert.deepEqual(preparingComponents.map(component => component.type), Array(3).fill(ComponentType.TextDisplay));
    assert.equal(preparingComponents[1].content, '**[YouTube Live](https://www.youtube.com/live/live-id)**');
    assert.equal(preparingComponents[2].content, '`來源 YouTube` | `確認公開直播中`');
    assert.ok(calls.some(([name, payload]) => name === 'editReply' && cardText(payload).includes('`來源 YouTube` | `已加入播放序列`')));
    const successReply = calls.findLast(([name, payload]) => name === 'editReply' && /點播成功/.test(cardText(payload)))[1];
    const successCard = successReply.components[0].toJSON();
    assert.equal(successCard.accent_color, undefined);
    assert.deepEqual(successCard.components.map(component => component.type), Array(3).fill(ComponentType.TextDisplay));
    assert.equal(successCard.components[1].content, '**[YouTube Live](https://www.youtube.com/live/live-id)**');
    assert.equal(successCard.components[2].content, '`目前位於序列第 1 首`');

    interaction.customId = 'music_request_modal:next';
    await command.modalSubmitHandlers.music_request_modal(interaction, context);
    const insertedCard = calls.at(-1)[1].components[0].toJSON();
    assert.equal(insertedCard.accent_color, undefined);
    assert.deepEqual(insertedCard.components.map(component => component.type), Array(3).fill(ComponentType.TextDisplay));
    assert.match(insertedCard.components[0].content, /^### .* ┃ 插播成功$/);
    assert.equal(insertedCard.components[1].content, '**[YouTube Live](https://www.youtube.com/live/live-id)**');
    assert.equal(insertedCard.components[2].content, '`目前位於序列第 2 首`');
    assert.equal(clearQueue(state).length, 1);

    assert.equal(await togglePause(state), true);
    await Promise.allSettled(spawned.slice(0, 2).map(item => item.handle.completion));
    assert.equal(state.liveStatus, 'paused');
    assert.equal(await togglePause(state), false);
    await waitFor(() => spawned.length >= 4);
    assert.equal(spawned.length, 4);
    assert.equal(state.current.playbackType, 'live');
    assert.equal(state.current.id, 'stream-2');

    state.options.liveRetryDelaysSeconds = [0];
    const interruptedGeneration = state.playbackGeneration;
    spawned[3].handle.fail(new Error('temporary network failure'));
    await waitFor(() => spawned.length >= 6);
    assert.equal(spawned.length, 6);
    assert.equal(state.current.id, 'stream-4');
    assert.ok(state.playbackGeneration > interruptedGeneration);
    const reconnecting = channelMessages.find(payload => cardText(payload).includes('┃ 音樂播放狀態'));
    assert.ok(reconnecting);
    assert.equal(reconnecting.components[0].toJSON().components[1].content, '直播來源中斷，正在**重新連線**。');
    state.player.emit('error', Object.assign(new Error('late old resource error'), {
        resource: { metadata: { playbackGeneration: interruptedGeneration } }
    }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(spawned.length, 6);

    liveOnline = false;
    // current 清空後仍要通知頻道並保存新面板，刻意讓面板更新晚於曲目結束。
    const panelGate = Promise.withResolvers();
    const replacePanel = state.hooks.replacePanel;
    t.mock.method(state.hooks, 'replacePanel', async player => {
        await panelGate.promise;
        return replacePanel(player);
    });
    const previousPanel = state.panelMessage;
    spawned[5].handle.fail(new Error('stream ended'));
    try {
        await waitFor(() => state.current === null);
        assert.ok(state.liveHandlingKeys.size > 0);
    } finally {
        panelGate.resolve();
        await waitFor(() => state.liveHandlingKeys.size === 0);
    }
    assert.notEqual(state.panelMessage, previousPanel);
    const savedPanel = await store.musicPanel.read(guild.id);
    assert.equal(savedPanel.messageID, state.panelMessage.id);
    assert.equal(state.current, null);
    assert.equal(state.queue.length, 0);
    const ended = channelMessages.find(payload => cardText(payload).includes('┃ 直播已結束'));
    assert.ok(ended);
    assert.equal(ended.components[0].toJSON().components[1].content,
        '直播已結束或無法恢復 **[YouTube Live](https://www.youtube.com/live/live-id)**，已嘗試播放下一首。');

    cleanupState(state, true);
    await Promise.allSettled(spawned.map(item => item.handle.completion));
    await command._test.snapshotWriter(context).flushAll();
});

test('直播錯誤與暫停的延遲清理不會跨 generation 汙染新狀態', async () => {
    const deferred = () => {
        let resolve;
        const promise = new Promise(done => { resolve = done; });
        return { promise, resolve };
    };
    const state = getGuildState('live-generation-race', { liveReconnectWindowSeconds: 120 }, {
        updatePanel: async () => {}, persistSnapshot: async () => {}
    });
    const firstStop = deferred();
    const secondStop = deferred();
    let firstStops = 0;
    let secondStops = 0;
    state.current = {
        id: 'old-live', queueID: 'old-live', title: 'Old Live', url: 'https://www.youtube.com/live/old-live',
        channel: 'Old', duration: null, playbackType: 'live', provider: 'youtube'
    };
    state.playbackGeneration = 1;
    state.livePipeline = { stop: () => { firstStops += 1; return firstStop.promise; } };
    state.player.emit('error', Object.assign(new Error('old failed'), {
        resource: { metadata: { playbackGeneration: 1 } }
    }));

    state.current = {
        id: 'new-live', queueID: 'new-live', title: 'New Live', url: 'https://www.youtube.com/live/new-live',
        channel: 'New', duration: null, playbackType: 'live', provider: 'youtube'
    };
    state.playbackGeneration = 2;
    state.livePipeline = { stop: () => { secondStops += 1; return secondStop.promise; } };
    state.player.emit('error', Object.assign(new Error('new failed'), {
        resource: { metadata: { playbackGeneration: 2 } }
    }));
    assert.equal(firstStops, 1);
    assert.equal(secondStops, 1);
    assert.equal(state.liveHandlingKeys.size, 2);

    state.liveStatus = 'reconnecting';
    state.liveRetryStartedAt = 100;
    state.liveRetryAttempt = 3;
    state.player.emit('stateChange', {}, {
        status: 'playing', resource: { metadata: { playbackGeneration: 1 } }
    });
    assert.equal(state.liveStatus, 'reconnecting');
    assert.equal(state.liveRetryAttempt, 3);

    state.shuttingDown = true;
    firstStop.resolve();
    secondStop.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.liveHandlingKeys.size, 0);
    cleanupState(state, true);

    const pauseState = getGuildState('live-toggle-race', {}, {
        updatePanel: async () => {}, persistSnapshot: async () => {}
    });
    const pauseStop = deferred();
    let pauseStops = 0;
    pauseState.current = {
        id: 'pause-live', queueID: 'pause-live', title: 'Pause Live', url: 'https://www.youtube.com/live/pause-live',
        channel: 'Pause', duration: null, playbackType: 'live', provider: 'youtube'
    };
    pauseState.playbackGeneration = 4;
    pauseState.livePipeline = { stop: () => { pauseStops += 1; return pauseStop.promise; } };
    const firstToggle = togglePause(pauseState);
    const secondToggle = togglePause(pauseState);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pauseStops, 1);
    assert.equal(pauseState.paused, true);
    assert.equal(pauseState.playbackGeneration, 5);

    assert.equal(skipCurrent(pauseState), true);
    pauseStop.resolve();
    await Promise.all([firstToggle, secondToggle]);
    assert.equal(pauseState.current, null);
    assert.equal(pauseState.liveStatus, null);
    assert.equal(pauseState.playbackGeneration, 6);
    cleanupState(pauseState, true);
});

test('暫停中的 live snapshot 重啟後不開啟上游串流', async () => {
    const guild = { id: 'restore-live-guild', voiceAdapterCreator: {}, voiceStates: { cache: new Collection() } };
    const voiceChannel = { id: 'restore-live-voice', guild };
    const panelChannel = { id: 'restore-live-text', send: async () => null };
    const connection = new EventEmitter();
    connection.state = { status: 'ready' };
    connection.subscribe = () => {};
    connection.destroy = () => {};
    let snapshot;
    const state = await restoreGuildState({
        guildID: guild.id,
        voiceChannelID: voiceChannel.id,
        panelChannelID: panelChannel.id,
        panelMessageID: null,
        paused: true,
        progressSeconds: null,
        current: {
            id: 'saved-live', queueID: 'saved-live', title: 'Saved Live',
            url: 'https://www.youtube.com/live/saved-live', channel: 'Channel', duration: null,
            playbackType: 'live', provider: 'youtube', requestedBy: 'user',
            localPath: '/tmp/should-not-survive', token: 'short-lived-token',
            http_headers: { Authorization: 'secret' }
        },
        queue: []
    }, voiceChannel, panelChannel, null, {
        joinVoiceChannel: () => connection,
        entersState: async value => value,
        inactivityTimeoutMinutes: 5
    }, {
        replacePanel: async () => {},
        updatePanel: async () => {},
        persistSnapshot: async (_state, value) => { snapshot = structuredClone(value); }
    });

    assert.equal(state.current.playbackType, 'live');
    assert.equal(state.paused, true);
    assert.equal(state.liveStatus, 'paused');
    assert.equal(state.livePipeline, null);
    assert.equal(snapshot.current.localPath, undefined);
    assert.equal(snapshot.current.token, undefined);
    assert.equal(snapshot.current.http_headers, undefined);
    assert.equal(snapshot.progressSeconds, null);
    cleanupState(state, true);

    let disabledSnapshot = 'not-written';
    const disabled = await restoreGuildState({
        guildID: 'restore-disabled-live', paused: false,
        current: {
            id: 'disabled-live', queueID: 'disabled-live', title: 'Disabled Live',
            url: 'https://www.youtube.com/live/disabled-live', channel: 'Channel', duration: null,
            playbackType: 'live', provider: 'youtube'
        },
        queue: []
    }, { ...voiceChannel, id: 'restore-disabled-voice', guild: { ...guild, id: 'restore-disabled-live' } }, panelChannel, null, {
        allowLiveStreams: false,
        joinVoiceChannel: () => { throw new Error('停用直播時不應連線'); }
    }, {
        persistSnapshot: async (_state, value) => { disabledSnapshot = value; }
    });
    assert.equal(disabled, null);
    assert.equal(disabledSnapshot, null);
    cleanupState(guildStates.get('restore-disabled-live'), true);
});

test('播放器語音人數、快取容量與清理邊界不遺留 timer 或檔案', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-player-state-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const guild = {
        id: 'voice-event-guild',
        voiceStates: { cache: new Collection() }
    };
    const state = getGuildState(guild.id, { inactivityTimeoutMinutes: 1 }, {
        updatePanel: async () => {}, persistSnapshot: async () => {}, notifyPlaybackStatus: async () => {}
    });
    state.voiceChannelID = 'voice';
    state.voiceChannel = { id: 'voice', guild };
    state.current = temporaryTrack(root, 'voice-current');
    handleVoiceStateUpdate({ guild, channelId: 'voice' }, { guild, channelId: null });
    await new Promise(resolve => setTimeout(resolve, 275));
    assert.equal(state.paused, true);

    fs.mkdirSync(CACHE_DIRECTORY, { recursive: true, mode: 0o700 });
    const protectedFile = path.join(CACHE_DIRECTORY, 'protected-test.webm');
    fs.writeFileSync(protectedFile, Buffer.alloc(16));
    setProtectedCachePaths([protectedFile]);
    assert.throws(() => ensureCacheCapacity({ maxCacheSizeBytes: 8 }, 0), /快取空間/);
    fs.rmSync(protectedFile, { force: true });
    cleanupState(state, true);
    assert.equal(guildStates.has(guild.id), false);
});
