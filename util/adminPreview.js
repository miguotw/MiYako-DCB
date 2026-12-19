const { randomUUID } = require('node:crypto');
const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, MediaGalleryBuilder,
    MediaGalleryItemBuilder, MessageFlags, TextDisplayBuilder
} = require('discord.js');
const { createReplyTools } = require('../core/Reply');
const { addTextDisplaysWithOverflow } = require('./textDisplay');

const TTL = 10 * 60 * 1000;
const MAX_PENDING = 100;

function userSummary(ids) {
    if (!ids.length) return '無';
    const names = ids.slice(0, 10).map(id => `<@${id}>`).join('、');
    return ids.length > 10 ? `${names} 等共 ${ids.length} 人` : names;
}

function createAdminPreview(config, prefix, title, publish, now = Date.now) {
    const { infoReply, validationReply, errorReply } = createReplyTools(config);
    const pending = new Map();

    async function show(interaction, { channel, draft, details, deadline, disabledLabel, targets }) {
        const time = now();
        for (const [key, item] of pending) {
            if (item.expires <= time) pending.delete(key);
        }
        if (pending.size >= MAX_PENDING) return validationReply(interaction, '目前待確認的預覽過多，請稍後再試。');
        const token = randomUUID();
        const expires = time + TTL;
        const heading = `### ${title}預覽`;
        const summary = [
            `**發布頻道**：<#${channel.id}>`, ...details,
            deadline && `**截止時間**：<t:${deadline}:F>`,
            `-# 僅你可見，預覽將於 <t:${Math.floor(expires / 1000)}:R> 失效。`
        ].filter(Boolean).join('\n');
        const card = new ContainerBuilder().setAccentColor(config.embed.color.default)
            .addTextDisplayComponents(new TextDisplayBuilder().setContent(heading));
        const reserved = heading.length + summary.length;
        const files = draft.description.trim()
            ? addTextDisplaysWithOverflow(card, [draft.description], reserved, 'preview.txt')
            : [];
        if (draft.imageURLs.length) {
            card.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(
                draft.imageURLs.map(url => new MediaGalleryItemBuilder().setURL(url))
            ));
        }
        card.addSeparatorComponents(separator => separator.setDivider(true))
            .addTextDisplayComponents(new TextDisplayBuilder().setContent(summary));
        if (targets) {
            const used = reserved + (files.length ? 0 : draft.description.length);
            files.push(...addTextDisplaysWithOverflow(card, [`**通知對象**：${targets}`], used, 'targets.txt'));
        }
        const row = new ActionRowBuilder();
        if (disabledLabel) {
            row.addComponents(new ButtonBuilder().setCustomId(`${prefix}:disabled:${token}`)
                .setLabel(disabledLabel).setStyle(ButtonStyle.Primary).setDisabled(true));
        }
        row.addComponents(
            new ButtonBuilder().setCustomId(`${prefix}:confirm:${token}`).setLabel('確認發布').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`${prefix}:cancel:${token}`).setLabel('取消').setStyle(ButtonStyle.Secondary)
        );
        pending.set(token, { owner: interaction.user.id, guild: interaction.guildId, expires, channel, draft, deadline });
        try {
            await interaction.editReply({
                flags: MessageFlags.IsComponentsV2, components: [card, row], files, allowedMentions: { parse: [] }
            });
        } catch (error) {
            pending.delete(token);
            throw error;
        }
    }

    async function handle(interaction, context) {
        const [, action, token, ...extra] = interaction.customId.split(':');
        const session = pending.get(token);
        if (!session || extra.length || !['confirm', 'cancel'].includes(action)
            || session.owner !== interaction.user.id || session.guild !== interaction.guildId) {
            return validationReply(interaction, '預覽已失效或不屬於你。', { method: 'reply', ephemeral: true });
        }
        // 在首次 await 前消耗憑證，避免確認與取消同時生效。
        pending.delete(token);
        if (session.expires <= now()) {
            return validationReply(interaction, '預覽已逾時，請重新執行指令。', { method: 'update' });
        }
        if (action === 'cancel') return infoReply(interaction, `已取消發布${title}。`, { method: 'update' });
        await interaction.update({
            flags: MessageFlags.IsComponentsV2, attachments: [], allowedMentions: { parse: [] },
            components: [new TextDisplayBuilder().setContent(`正在發布${title}…`)]
        });
        if (session.deadline && session.deadline <= Math.floor(now() / 1000)) {
            return validationReply(interaction, '已超過截止時間，請重新設定截止時間。');
        }
        try {
            context?.signal?.throwIfAborted();
            const result = await publish(interaction, context, session.channel, session.draft);
            return infoReply(interaction, result);
        } catch (error) {
            if (error.isValidationError) return validationReply(interaction, error.message);
            return errorReply(interaction, error, { context: `發布${title}` });
        }
    }

    return { show, buttonHandlers: { [prefix]: handle } };
}

module.exports = { createAdminPreview, userSummary };
