const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, EmbedBuilder,
    FileBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder, MessageFlags,
    SeparatorBuilder, TextDisplayBuilder
} = require('discord.js');
const { prepareRoleMention } = require('./discordCommandInput');

function createRaffleViews(config) {
const configCommands = config.commands;

const EMOJI = configCommands.raffle?.emoji || '🎁';
const COLOR = config.embed.color.default;

function participationRow(raffle, disabled = false) {
    return [new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`raffle_join:${raffle.id}`)
            .setLabel('參加/取消抽選')
            .setStyle(ButtonStyle.Primary)
            .setDisabled(disabled)
    )];
}

function mentionFields(name, ids) {
    if (!ids.length) return [{ name, value: '無' }];
    const chunks = [];
    let output = '';
    for (const id of ids) {
        const next = `${output ? '、' : ''}<@${id}>`;
        if (output.length + next.length > 1000) {
            chunks.push(output);
            output = `<@${id}>`;
            continue;
        }
        output += next;
    }
    if (output) chunks.push(output);
    return chunks.map((value, index) => ({ name: index === 0 ? name : `${name}（續）`, value }));
}

function createRaffleEmbed(raffle, closed = false) {
    const embed = new EmbedBuilder()
        .setColor(COLOR)
        .setTitle(`${EMOJI} ┃ 抽選系統 (BETA)`)
        .setDescription(raffle.description)
        .addFields(
            { name: '抽選人數', value: `${raffle.winnerCount} 位${raffle.autoDraw === false ? '' : ' `已啟用自動抽選`'}`, inline: true },
            { name: '截止倒數', value: `<t:${raffle.entryDeadline}:R>`, inline: true },
            ...mentionFields('已登記', raffle.participants)
        )
        .setFooter({ text: raffle.id })
        .setTimestamp(raffle.createdAt ? new Date(raffle.createdAt) : new Date());

    if (closed) {
        embed.addFields(...mentionFields('恭喜中選', raffle.winners));
    }
    if (raffle.imageURL) embed.setImage(raffle.imageURL);
    return embed;
}

function createRafflePayload(raffle, message) {
    const drawn = raffle.status === 'drawnPendingSync';
    const rows = participationRow(raffle, raffle.status !== 'open');
    const { mention: role, content: description, allowedMentions } = prepareRoleMention(
        raffle.roleID, raffle.guildID, raffle.description
    );
    if (message && !message.flags?.has(MessageFlags.IsComponentsV2)) {
        return { embeds: [createRaffleEmbed(raffle, drawn)], components: rows, allowedMentions: { parse: [] } };
    }

    const card = new ContainerBuilder().setAccentColor(COLOR);
    const files = [];
    const components = [];
    if (role) components.push(new TextDisplayBuilder().setContent(role));
    const title = `### ${EMOJI} ┃ 抽選系統 (BETA)`;
    const mode = raffle.autoDraw === false ? '' : ' `已啟用自動抽選`';
    const deadline = raffle.status === 'open' ? '截止倒數' : '已截止';
    const details = [
        `**抽選人數**：${raffle.winnerCount} 位${mode}`,
        `**${deadline}**：<t:${raffle.entryDeadline}:R>`
    ];
    const mentions = ids => ids.map(id => `<@${id}>`).join('、') || '無';
    const winners = drawn ? `**恭喜中選**：${mentions(raffle.winners)}` : '';
    const created = Math.floor(new Date(raffle.createdAt || Date.now()).getTime() / 1000);
    const footer = `-# ${raffle.id} ・ <t:${created}:f>`;
    const participants = `**已登記**：${mentions(raffle.participants)}`;
    const summary = `**已登記**：${raffle.participants.length} 位（完整名單見附件）`;
    const addText = content => card.addTextDisplayComponents(new TextDisplayBuilder().setContent(content));
    function addFile(name, content) {
        files.push({ name, attachment: Buffer.from(content) });
        card.addFileComponents(new FileBuilder().setURL(`attachment://${name}`));
    }

    // 優先保留中選名單，長文與大量登記資料改以完整文字檔提供。
    let remaining = 4000 - (role + title + details.join('') + winners + footer).length;
    addText(title);
    if (description.length + summary.length <= remaining) {
        addText(description);
        remaining -= description.length;
    } else {
        addFile('raffle-description.txt', raffle.description);
    }
    const imageURLs = raffle.imageURLs ?? (raffle.imageURL ? [raffle.imageURL] : []);
    if (imageURLs.length) {
        card.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(
            imageURLs.map(url => new MediaGalleryItemBuilder().setURL(url))
        ));
    }
    card.addSeparatorComponents(new SeparatorBuilder());
    const attachParticipants = participants.length > remaining;
    for (const detail of details) addText(detail);
    addText(attachParticipants ? summary : participants);
    if (attachParticipants) {
        addFile('raffle-participants.txt', raffle.participants.join('\n'));
    }
    if (drawn) {
        card.addSeparatorComponents(new SeparatorBuilder().setDivider(true));
        addText(winners);
    }
    addText(footer);
    return {
        flags: MessageFlags.IsComponentsV2, components: [...components, card, ...rows],
        // Discord 編輯 V2 元件時會重新解析提及，須沿用原公告的白名單。
        allowedMentions,
        files, ...(message && { attachments: [] })
    };
}

return { createRaffleEmbed, participationRow, createRafflePayload };
}

module.exports = { createRaffleViews };
