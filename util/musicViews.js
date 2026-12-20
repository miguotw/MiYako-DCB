const { isV2Panel } = require('./discordPanel');
const {
    EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, SectionBuilder, ThumbnailBuilder,
    ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags, StringSelectMenuBuilder,
    ComponentType, ContainerBuilder, TextDisplayBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder, SeparatorBuilder
} = require('discord.js');
const { elapsedSeconds } = require('./musicPlayer');
const { addTextDisplaysWithOverflow } = require('./textDisplay');
const { formatDuration, getUploadYear, createProgressBar, paginateQueue } = require('./musicHelpers');

function createMusicViews(config) {
    const MUSIC_CONFIG = config.commands.music || {};
    const COLOR = config.embed.color.default;
    const LOADING_EMOJI = config.emoji.loading;
    const EMOJI = MUSIC_CONFIG.emoji || '🎵';
    const QUEUE_TITLE_MAX_LENGTH = Math.min(Math.max(Number(MUSIC_CONFIG.queueTitleMaxLength) || 20, 1), 97);

    // Discord 元件與主面板建構 --------------------------------------------------

    /** 根據播放狀態建立主面板按鈕；disabled 用於讓被取代的舊面板失效。 */
    function createButtons(state, disabled = false) {
        return [
            new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('music_request').setLabel('點播').setStyle(ButtonStyle.Success).setDisabled(disabled),
                new ButtonBuilder().setCustomId('music_play_next').setLabel('插播').setStyle(ButtonStyle.Success).setDisabled(disabled || !state?.current || !state?.queue?.length),
                new ButtonBuilder().setCustomId('music_pause').setLabel(state?.paused ? '繼續' : '暫停').setStyle(ButtonStyle.Primary).setDisabled(disabled || !state?.current),
                new ButtonBuilder().setCustomId('music_skip').setLabel('跳過').setStyle(ButtonStyle.Danger).setDisabled(disabled || !state?.current)
            ),
            new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('music_queue_open:0').setLabel('播放序列').setStyle(ButtonStyle.Secondary).setDisabled(disabled || !state?.queue?.length),
                new ButtonBuilder().setCustomId('music_summon').setLabel('召喚加入').setStyle(ButtonStyle.Secondary).setDisabled(disabled)
            )
        ];
    }

    function createMusicPayload(title, texts, color, reservedTextLength = 0) {
        const heading = `### ${title}`;
        const card = new ContainerBuilder()
            .addTextDisplayComponents(new TextDisplayBuilder().setContent(heading));
        if (color !== undefined) card.setAccentColor(color);
        const files = addTextDisplaysWithOverflow(card, texts, heading.length + reservedTextLength, 'music.txt');
        const payload = {
            flags: MessageFlags.IsComponentsV2,
            components: [card],
            allowedMentions: { parse: [] }
        };
        if (files.length) payload.files = files;
        return payload;
    }

    function panelContent(state, legacy) {
        if (!state.current) {
            const idleText = '目前沒有播放中的音樂，使用下方按鈕加入歌曲。';
            return {
                description: `${idleText}\n> 支援 [YouTube](https://www.youtube.com/) 影片、播放清單、直播連結及標題搜尋。\n> 支援 [Bilibili](https://www.bilibili.com/) 影片連結。`,
                fields: [],
                upcoming: ''
            };
        }
        const track = state.current;
        const songLayout = !legacy && track.playbackType !== 'live';
        const upcoming = state.queue.slice(0, 5).map((item, index) => formatQueuedTrack(item, index + 1, legacy));
        const remaining = state.queue.length - upcoming.length;
        const progressWidth = songLayout ? 26 : 27;
        const elapsed = elapsedSeconds(state);
        const fields = track.playbackType === 'live'
            ? [
                { name: '直播狀態', value: liveStatusLabel(state) },
                { name: '頻道', value: track.channel, inline: true },
                { name: '來源', value: 'YouTube', inline: true }
            ]
            : [
                { name: state.paused ? '已暫停' : '播放進度', value: `\`${formatElapsedTime(Math.min(elapsed, track.duration))} ${createProgressBar(elapsed, track.duration, progressWidth)} ${formatDuration(track.duration)}\`` },
                { name: '藝人', value: track.channel, inline: true },
                { name: '年份', value: getUploadYear(track.uploadDate), inline: true }
            ];
        const songLink = `**[${track.title}](${track.url})**`;
        const requester = track.requestedBy ? `<@${track.requestedBy}>` : '未知點播者';
        return {
            description: `${songLink} · ${requester}`,
            songLink,
            requester,
            songLayout,
            fields,
            upcoming: upcoming.join('\n'),
            remaining,
            thumbnail: track.thumbnail
        };
    }

    function createPanelPayload(state, message, avatar) {
        const title = `${EMOJI} ┃ 音樂 - 管理面板`;
        const legacy = message && !isV2Panel(message);
        const { description, songLink, requester, songLayout, fields, upcoming, remaining, thumbnail } = panelContent(state, legacy);
        if (legacy) {
            const embed = new EmbedBuilder().setColor(COLOR).setTitle(title).setDescription(description).addFields(fields);
            if (upcoming) embed.addFields({ name: '接下來', value: upcoming });
            if (thumbnail) embed.setImage(thumbnail);
            return { embeds: [embed], components: createButtons(state), allowedMentions: { parse: [] } };
        }

        let texts;
        if (songLayout) {
            const [progress, artist] = fields;
            texts = [
                state.paused ? `**${progress.name}** | ${songLink}` : songLink,
                `\`${artist.value || '未知藝人'}\` | ${formatTrackLength(state.current)} | ${requester}`,
                progress.value
            ];
        } else if (state.current) {
            const [status, , source] = fields;
            const paused = state.paused || state.liveStatus === 'paused';
            texts = [
                paused ? `**已暫停** | ${songLink}` : songLink,
                `\`${source.value}\` | ${status.value} | ${requester}`
            ];
        } else {
            texts = [description];
        }
        const upcomingTitle = upcoming ? '**接下來**' : '';
        const remainingText = remaining > 0 ? `-# 還有 ${remaining} 首位於序列` : '';
        const reservedTextLength = upcomingTitle.length + remainingText.length;
        const payload = createMusicPayload(title, texts, COLOR, reservedTextLength);
        const [card] = payload.components;
        if (state.current && avatar && !payload.files) {
            // Section 最多容納三個文字模組，歌曲進度條留在下方使用完整寬度。
            const section = new SectionBuilder()
                .addTextDisplayComponents(...card.components.slice(0, 3))
                .setThumbnailAccessory(new ThumbnailBuilder().setURL(avatar).setDescription('頻道頭貼'));
            card.spliceComponents(0, 3, section);
        }
        if (thumbnail) card.addMediaGalleryComponents(
            new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(thumbnail))
        );
        if (upcoming) {
            card.addSeparatorComponents(new SeparatorBuilder().setDivider(true));
            card.addTextDisplayComponents(new TextDisplayBuilder().setContent(upcomingTitle));
            const headingLength = `### ${title}`.length;
            const textLength = payload.files ? headingLength : texts.reduce((length, text) => length + text.length, headingLength);
            const files = addTextDisplaysWithOverflow(card, [upcoming], textLength + reservedTextLength, 'music-upcoming.txt');
            if (files.length) payload.files = [...(payload.files || []), ...files];
            if (remainingText) card.addTextDisplayComponents(new TextDisplayBuilder().setContent(remainingText));
        }
        payload.components.push(...createButtons(state));
        if (message) payload.attachments = [];
        return payload;
    }

    function disablePanel(state, message) {
        const layout = isV2Panel(message)
            ? message.components.filter(component => component.type !== ComponentType.ActionRow)
            : [];
        return message.edit({ components: [...layout, ...createButtons(state, true)], allowedMentions: { parse: [] } }).catch(() => {});
    }

    /** 建立指定頁面的序列、翻頁按鈕與多選移除選單。 */
    function createQueuePayload(state, requestedPage, { message, feedback } = {}) {
        const tracks = [...state.queue];
        const { items, page, totalPages } = paginateQueue(tracks, requestedPage);
        const offset = page * 10;
        const legacy = message && !isV2Panel(message);
        const description = items.length
            ? items.map((track, index) => formatQueuedTrack(track, offset + index + 1, legacy)).join('\n')
            : '目前序列為空。';
        const title = `${EMOJI} ┃ 音樂 - 完整播放序列`;
        const pageLabel = `第 ${page + 1} / ${totalPages} 頁`;
        const components = totalPages > 1 ? [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`music_queue_page:${page - 1}`).setLabel('上一頁').setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
            new ButtonBuilder().setCustomId(`music_queue_page:${page + 1}`).setLabel('下一頁').setStyle(ButtonStyle.Secondary).setDisabled(page === totalPages - 1)
        )] : [];
        const pageQueueItems = items;
        if (pageQueueItems.length) components.push(new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder().setCustomId(`music_queue_remove:${page}`).setPlaceholder('選擇要從序列移除的歌曲')
                .setMinValues(1).setMaxValues(pageQueueItems.length)
                .addOptions(pageQueueItems.map(track => ({ label: truncateTitle(track.title), value: String(track.queueID).slice(0, 100) })))
        ));
        if (state.queue.length) components.push(new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('music_queue_clear').setLabel('移除所有序列').setStyle(ButtonStyle.Danger)
        ));
        if (legacy) {
            const embed = new EmbedBuilder().setColor(COLOR).setTitle(title).setDescription(description).setFooter({ text: pageLabel });
            const payload = { embeds: [embed], components, allowedMentions: { parse: [] } };
            if (feedback) payload.content = `${feedback.emoji} ${feedback.text}`;
            return payload;
        }
        const status = feedback ? `${feedback.emoji} ${feedback.text}` : '';
        const pageText = `-# ${pageLabel}`;
        const payload = createMusicPayload(title, status ? [status] : [], COLOR, pageText.length);
        const [card] = payload.components;
        const reservedTextLength = `### ${title}`.length + status.length + pageText.length;
        const files = addTextDisplaysWithOverflow(card, [description], reservedTextLength, 'music.txt');
        if (files.length) payload.files = files;
        card.addTextDisplayComponents(new TextDisplayBuilder().setContent(pageText));
        payload.components.push(...components);
        if (message) payload.attachments = [];
        return payload;
    }

    function formatQueuedTrack(track, index, legacy) {
        const number = String(index).padStart(2, '0');
        const title = `${number}. [${truncateTitle(track.title)}](${track.url})`;
        const duration = formatTrackLength(track);
        const requester = track.requestedBy ? `<@${track.requestedBy}>` : '未知點播者';
        if (legacy) return `${title} ${duration} · ${requester}`;
        return `${title} | \`${track.channel || '未知藝人'}\` | ${duration} | ${requester}`;
    }

    function truncateTitle(title, maxLength = QUEUE_TITLE_MAX_LENGTH) {
        const value = String(title || '未知標題');
        const characters = Array.from(value);
        return characters.length > maxLength ? `${characters.slice(0, maxLength).join('')}...` : value;
    }

    function formatElapsedTime(seconds) {
        const value = formatDuration(seconds);
        return value.includes(':') && value.split(':').length === 2 ? value.padStart(5, '0') : value;
    }

    function formatTrackLength(track) {
        return track?.playbackType === 'live' ? '`🔴 LIVE`' : `\`${formatDuration(track?.duration)}\``;
    }

    function liveStatusLabel(state) {
        if (state.paused || state.liveStatus === 'paused') return '`⏸️ 已暫停`';
        const labels = {
            connecting: '`🟡 正在連線`',
            reconnecting: '`🟠 來源中斷，正在重新連線`',
            playing: '`🔴 LIVE`'
        };
        return labels[state.liveStatus] || '`🟡 正在準備直播`';
    }

    function createDownloadPayload(track, index, total, percent = 0) {
        if (track?.playbackType === 'live') {
            return createMusicPayload(`${LOADING_EMOJI} ┃ 正在準備直播`, [
                `**[${track.title}](${track.url})**`,
                `\`來源 YouTube\` | \`${percent >= 100 ? '已加入播放序列' : '確認公開直播中'}\``
            ]);
        }
        const safePercent = Math.min(Math.max(Number(percent) || 0, 0), 100);
        const subject = track ? `**[${track.title}](${track.url})**` : '正在解析內容…';
        const progress = `\`下載項目 ${index} / ${total}\` | \`進度 ${safePercent.toFixed(1)}%\``;
        return createMusicPayload(`${LOADING_EMOJI} ┃ 正在下載音樂`, [subject, progress]);
    }

    function createClearQueueModal(channelID, messageID) {
        return new ModalBuilder().setCustomId(`music_queue_clear_modal:${channelID}:${messageID}`).setTitle('確認清空所有序列').addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder()
                .setCustomId('confirmation').setLabel('輸入 y 以清空所有待播歌曲')
                .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(1))
        );
    }

    function createMusicRequestModal(insertNext = false) {
        return new ModalBuilder().setCustomId(insertNext ? 'music_request_modal:next' : 'music_request_modal').setTitle(insertNext ? '插播音樂' : '點播音樂').addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('query').setLabel('YouTube／Bilibili 連結或歌曲標題')
                .setPlaceholder('純文字將搜尋 YouTube').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(1000))
        );
    }

    return { createButtons, createPanelPayload, createMusicPayload, createQueuePayload, createDownloadPayload, createClearQueueModal, createMusicRequestModal, disablePanel };
}

module.exports = { createMusicViews };
