const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, EmbedBuilder,
    MediaGalleryBuilder, MediaGalleryItemBuilder, MessageFlags, SeparatorBuilder, TextDisplayBuilder, escapeMarkdown
} = require('discord.js');
const { addTextDisplaysWithOverflow } = require('./textDisplay');
const { missingDiscordResource } = require('./discordResource');

function createDataCollectionViews(config) {
const configCommands = config.commands;

const COLOR = config.embed.color.default;
const EMOJI = configCommands.dataCollection?.emoji || '📝';
const PAGE_DESCRIPTION_LIMIT = 3800;

function textDisplay(content) {
    return new TextDisplayBuilder().setContent(content);
}

function discordTimestamp(date = Date.now()) {
    return `<t:${Math.floor(new Date(date).getTime() / 1000)}:f>`;
}

/**
 * 將用戶與身分組提及切成 Discord 一般訊息可接受的批次。
 * 最後一批放進公開卡片，其餘批次先行發送。
 */
function createMentionBatches(targets, maxLength = 1900) {
    const batches = [];
    for (const target of targets) {
        const mention = target.type === 'role' ? `<@&${target.id}>` : `<@${target.id}>`;
        const current = batches[batches.length - 1];
        if (!current || `${current.content} ${mention}`.length > maxLength) {
            batches.push({
                content: mention,
                userIDs: target.type === 'user' ? [target.id] : [],
                roleIDs: target.type === 'role' ? [target.id] : []
            });
            continue;
        }
        current.content += ` ${mention}`;
        if (target.type === 'user') current.userIDs.push(target.id);
        else current.roleIDs.push(target.id);
    }
    return batches;
}

function submitRow(record, disabled = false) {
    return [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`data_collection_submit:${record.id}`)
            .setLabel('提交資料').setStyle(ButtonStyle.Primary).setDisabled(disabled)
    )];
}

function deleteRow(record) {
    return [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`data_collection_delete:${record.id}`)
            .setLabel('刪除資料').setStyle(ButtonStyle.Danger)
    )];
}

function publicMentionBatches(record) {
    const targets = record.whitelistMentionTargets?.length
        ? record.whitelistMentionTargets
        : (record.whitelistUserIDs || []).map(id => ({ type: 'user', id }));
    return createMentionBatches(targets);
}

function createPublicPanelPayload(record, { message, disabled = false } = {}) {
    const rows = submitRow(record, disabled);
    const allowedMentions = { parse: [] };
    if (message && !message.flags?.has(MessageFlags.IsComponentsV2)) {
        return { components: rows, allowedMentions };
    }

    const title = `### ${EMOJI} ┃ 資料收集（BETA）`;
    const deadline = `**截止倒數**：<t:${record.deadline}:R>`;
    const batch = publicMentionBatches(record).at(-1);
    const footer = `-# ${[batch?.content, record.id, discordTimestamp(record.createdAt)].filter(Boolean).join(' ・ ')}`;
    const card = new ContainerBuilder().setAccentColor(COLOR);
    // Discord 編輯 V2 元件時會重新解析提及，停用按鈕時也要保留底欄白名單。
    if (batch) {
        allowedMentions.users = batch.userIDs;
        allowedMentions.roles = batch.roleIDs;
    }
    card.addTextDisplayComponents(textDisplay(title));
    const files = addTextDisplaysWithOverflow(
        card, [record.description], title.length + deadline.length + footer.length,
        'data-collection-description.txt'
    );
    const imageURLs = record.imageURLs ?? (record.imageURL ? [record.imageURL] : []);
    if (imageURLs.length) {
        card.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(
            imageURLs.map(url => new MediaGalleryItemBuilder().setURL(url))
        ));
    }
    card.addSeparatorComponents(new SeparatorBuilder())
        .addTextDisplayComponents(textDisplay(deadline), textDisplay(footer));
    return {
        flags: MessageFlags.IsComponentsV2, components: [card, ...rows], allowedMentions,
        files, ...(message && files.length > 0 && { attachments: [] })
    };
}

function createSubmissionCopyPayload(record, values) {
    const card = new ContainerBuilder().setAccentColor(COLOR).addTextDisplayComponents(
        textDisplay('### 📝 ┃ 您提交的資料副本（BETA）'),
        ...record.fieldLabels.map((label, index) => textDisplay(`**${label}**\n${values[index]}`)),
        textDisplay(`-# ${record.id} ・ ${discordTimestamp()}`)
    );
    return { flags: MessageFlags.IsComponentsV2, components: [card], allowedMentions: { parse: [] } };
}

function sanitizeCell(value) {
    return escapeMarkdown(String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '｜').trim());
}

function createSubmissionLines(record) {
    return Object.entries(record.submissions || {}).sort(([, a], [, b]) =>
        Date.parse(a.submittedAt || 0) - Date.parse(b.submittedAt || 0)
    ).map(([userID, submission]) => `- <@${userID}> | ${submission.values.map(sanitizeCell).join(' | ')}`);
}

function paginateLines(lines, limit = PAGE_DESCRIPTION_LIMIT) {
    if (!lines.length) return ['尚未收到資料。'];
    const pages = [];
    let page = '';
    const safeLines = lines.flatMap(line => {
        if (line.length <= limit) return [line];
        const chunks = [];
        for (let index = 0; index < line.length; index += limit) chunks.push(line.slice(index, index + limit));
        return chunks;
    });
    for (const line of safeLines) {
        const next = page ? `${page}\n${line}` : line;
        if (next.length > limit && page) {
            pages.push(page);
            page = line;
        } else page = next;
    }
    if (page) pages.push(page);
    return pages;
}

function createAdminPanelPayload(record, description, page, totalPages, message) {
    const title = `${EMOJI} ┃ 資料收集管理面板（BETA）`;
    const footer = `${record.id} ・ 第 ${page + 1}/${totalPages} 頁`;
    const rows = page === 0 ? deleteRow(record) : [];
    const allowedMentions = { parse: [] };
    if (message && !message.flags?.has(MessageFlags.IsComponentsV2)) {
        return {
            embeds: [new EmbedBuilder().setColor(COLOR).setTitle(title)
                .setDescription(description).setFooter({ text: footer }).setTimestamp()],
            components: rows, allowedMentions
        };
    }
    const card = new ContainerBuilder().setAccentColor(COLOR).addTextDisplayComponents(
        textDisplay(`### ${title}`), textDisplay(description),
        textDisplay(`-# ${footer} ・ ${discordTimestamp()}`)
    );
    return { flags: MessageFlags.IsComponentsV2, components: [card, ...rows], allowedMentions };
}

async function syncAdminPanels(client, record, repository) {
    if (!repository) throw new Error('同步資料收集面板缺少 repository。');
    const channel = await client.channels.fetch(record.adminChannelID);
    if (!channel || typeof channel.send !== 'function') throw new Error('找不到資料收集管理面板頻道。');
    const pages = paginateLines(createSubmissionLines(record));
    const oldIDs = [...(record.adminPageMessageIDs || [])];
    const nextIDs = [];

    for (let index = 0; index < pages.length; index++) {
        const existing = oldIDs[index]
            ? await channel.messages.fetch(oldIDs[index]).catch(missingDiscordResource)
            : null;
        const payload = createAdminPanelPayload(record, pages[index], index, pages.length, existing);
        const message = existing ? await existing.edit(payload) : await channel.send(payload);
        nextIDs.push(message.id);
        // 後續分頁若暫時無法讀取，保留其 ID 供下次重試。
        try {
            await repository.update(record.guildID, record.id, current => {
                current.adminPageMessageIDs = [...nextIDs, ...oldIDs.slice(index + 1)];
            });
        } catch (error) {
            if (!existing) await message.delete().catch(missingDiscordResource);
            throw error;
        }
    }
    for (const obsoleteID of oldIDs.slice(pages.length)) {
        const message = await channel.messages.fetch(obsoleteID).catch(missingDiscordResource);
        if (message) await message.delete().catch(missingDiscordResource);
    }
    await repository.update(record.guildID, record.id, current => {
        current.adminPageMessageIDs = nextIDs;
        current.adminSyncPending = false;
    });
    return nextIDs;
}

async function deleteAdminPanels(client, record) {
    if (!record.adminPageMessageIDs?.length) return;
    const channel = await client.channels.fetch(record.adminChannelID).catch(missingDiscordResource);
    if (!channel) return;
    for (const messageID of [...(record.adminPageMessageIDs || [])].reverse()) {
        const message = await channel.messages.fetch(messageID).catch(missingDiscordResource);
        if (message) await message.delete().catch(missingDiscordResource);
    }
}

return {
    createMentionBatches, publicMentionBatches, createPublicPanelPayload, createSubmissionCopyPayload, createSubmissionLines,
    deleteAdminPanels, paginateLines, sanitizeCell, syncAdminPanels
};
}

module.exports = { createDataCollectionViews };
