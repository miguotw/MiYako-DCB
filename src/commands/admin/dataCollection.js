const { createAdminPreview, userSummary } = require('../../../util/adminPreview');
const {
    ActionRowBuilder, ChannelType, ModalBuilder, PermissionFlagsBits, SlashCommandBuilder,
    TextInputBuilder, TextInputStyle
} = require('discord.js');
const { createCommandPolicy } = require('../../../core/commandPolicy');
const { createReplyTools } = require('../../../core/Reply');
const { createLogTools } = require('../../../core/sendLog');
const { createDataCollectionRepository } = require('../../../util/dataCollectionRepository');
const { createDataCollectionViews } = require('../../../util/dataCollectionViews');
const { missingDiscordResource } = require('../../../util/discordResource');
const {
    fetchSourceMessage, findImageURLs, parseDeadline: parseDeadlineInput,
    parseMentionTargets: parseMentionTargetsInput, resolveMentionedUsers
} = require('../../../util/discordCommandInput');

function createCommand(config, { scheduleCollection = () => {} } = {}) {
const { getAdminCommandPath } = createCommandPolicy(config);
const { errorReply, infoReply, validationReply } = createReplyTools(config);
const { sendLog } = createLogTools(config);
const {
    publicMentionBatches, createPublicPanelPayload, createSubmissionCopyPayload, deleteAdminPanels, syncAdminPanels
} = createDataCollectionViews(config);
const configCommands = config.commands;
const repositories = new WeakMap();
const operationLocks = new Map();

function repository(context) {
    const json = context?.store?.dataCollection;
    if (!json) throw new Error('資料收集功能缺少 dataCollection repository context。');
    if (!repositories.has(json)) repositories.set(json, createDataCollectionRepository(json));
    return repositories.get(json);
}

async function withCollectionLock(collectionID, operation) {
    const key = String(collectionID);
    const previous = operationLocks.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    operationLocks.set(key, current);
    try { return await current; }
    finally { if (operationLocks.get(key) === current) operationLocks.delete(key); }
}

function getDataCollectionLimits(settings = {}) {
    return {
        titleMaxLength: Math.min(Math.max(Number(settings.titleMaxLength) || 10, 1), 45),
        submissionMaxLength: Math.min(Math.max(Number(settings.submissionMaxLength) || 20, 1), 700)
    };
}

const { titleMaxLength: TITLE_MAX_LENGTH, submissionMaxLength: SUBMISSION_MAX_LENGTH } =
    getDataCollectionLimits(configCommands.dataCollection);

function parseDeadline(value, timezoneOffset = config.log.timezone) {
    return parseDeadlineInput(value, timezoneOffset);
}

function parseMentionTargets(value) {
    return parseMentionTargetsInput(value, '白名單', { required: true });
}

async function resolveWhitelist(interaction, targets) {
    const userIDs = await resolveMentionedUsers(interaction, targets, '白名單');
    if (!userIDs.length) throw new Error('白名單沒有任何可提交資料的真人成員。');
    return userIDs;
}

async function buildWhitelist(interaction, value, resolver = resolveWhitelist) {
    const targets = parseMentionTargets(value);
    return { targets, userIDs: await resolver(interaction, targets) };
}

function createSubmitModal(record, userID) {
    const existing = record.submissions?.[userID];
    const modal = new ModalBuilder().setCustomId(`data_collection_modal:${record.id}`).setTitle('提交資料');
    record.fieldLabels.forEach((label, index) => {
        const input = new TextInputBuilder().setCustomId(`data_${index + 1}`).setLabel(label)
            .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(SUBMISSION_MAX_LENGTH);
        if (existing?.values?.[index]) input.setValue(existing.values[index]);
        modal.addComponents(new ActionRowBuilder().addComponents(input));
    });
    return modal;
}

async function disablePublicPanel(client, record) {
    const channel = await client.channels.fetch(record.publicChannelID).catch(missingDiscordResource);
    const message = await channel?.messages.fetch(record.publicMessageID).catch(missingDiscordResource);
    if (message) await message.edit(createPublicPanelPayload(record, { message, disabled: true })).catch(missingDiscordResource);
}

function canManageCollection(interaction, record) {
    if (interaction.user.id === record.creatorID) return true;
    return interaction.inGuild() && interaction.guildId === record.guildID
        && interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);
}

function privateReply(interaction) { return interaction.inGuild(); }

async function publish(interaction, context, publicChannel, draft) {
    let record = null;
    let publicMessage = null;
    const mentionMessages = [];
    try {
        record = await repository(context).create(interaction.guildId, draft);
        for (const batch of publicMentionBatches(record).slice(0, -1)) {
            mentionMessages.push(await publicChannel.send({
                content: batch.content,
                allowedMentions: { parse: [], users: batch.userIDs, roles: batch.roleIDs }
            }));
        }
        publicMessage = await publicChannel.send(createPublicPanelPayload(record));
        record = await repository(context).update(interaction.guildId, record.id, current => {
            current.publicMessageID = publicMessage.id;
            current.publicMentionMessageIDs = mentionMessages.map(message => message.id);
        });
        await syncAdminPanels(interaction.client, record, repository(context));
        scheduleCollection(await repository(context).get(interaction.guildId, record.id));
        return `已在 ${publicChannel} 建立資料收集面板。\n唯一 ID：\`${record.id}\``;
    } catch (error) {
        if (publicMessage) await publicMessage.delete().catch(() => {});
        for (const message of mentionMessages) await message.delete().catch(() => {});
        if (record) {
            await deleteAdminPanels(interaction.client, await repository(context).get(interaction.guildId, record.id) || record);
            await repository(context).remove(interaction.guildId, record.id);
        }
        throw error;
    }
}

const preview = createAdminPreview(config, 'data_collection_preview', '資料收集', publish);

const command = {
    buttonHandlers: preview.buttonHandlers,
    data: new SlashCommandBuilder().setName('資料收集').setDescription('建立資料收集面板')
        .addStringOption(opt => opt.setName('訊息id或連結').setDescription('作為介紹內文的訊息 ID 或連結').setRequired(true))
        .addChannelOption(opt => opt.setName('選擇頻道').setDescription('發送資料收集消息的頻道').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true))
        .addStringOption(opt => opt.setName('截止時間').setDescription('格式：yyyy-mm-dd hh:mm；依 log.timezone 偏移').setRequired(true))
        .addStringOption(opt => opt.setName('白名單').setDescription('使用 @用戶 或 @身分組；只有白名單可提交').setMaxLength(6000).setRequired(true))
        .addStringOption(opt => opt.setName('管理面板').setDescription('管理面板要發送到目前頻道或私訊').addChoices(
            { name: '目前頻道', value: 'channel' },
            { name: '私信我', value: 'dm' }
        ).setRequired(true))
        .addStringOption(opt => opt.setName('資料1').setDescription('第一個資料欄位的標題').setMinLength(1).setMaxLength(TITLE_MAX_LENGTH).setRequired(true))
        .addStringOption(opt => opt.setName('資料2').setDescription('第二個資料欄位的標題').setMinLength(1).setMaxLength(TITLE_MAX_LENGTH))
        .addStringOption(opt => opt.setName('資料3').setDescription('第三個資料欄位的標題').setMinLength(1).setMaxLength(TITLE_MAX_LENGTH))
        .addStringOption(opt => opt.setName('資料4').setDescription('第四個資料欄位的標題').setMinLength(1).setMaxLength(TITLE_MAX_LENGTH))
        .addStringOption(opt => opt.setName('資料5').setDescription('第五個資料欄位的標題').setMinLength(1).setMaxLength(TITLE_MAX_LENGTH)),

    async execute(interaction, _context) {
        await interaction.deferReply({ ephemeral: true });
        sendLog(interaction.client, `💾 ${interaction.user.tag} 執行了指令：${getAdminCommandPath('資料收集')}`);
        try {
            const source = await fetchSourceMessage(interaction, interaction.options.getString('訊息id或連結', true));
            if (!source.content.trim()) return validationReply(interaction, '來源訊息沒有可作為介紹的文字內容。');
            if (source.content.length > 4096) return validationReply(interaction, '來源訊息的介紹內文最多可使用 4096 字元。');
            const publicChannel = interaction.options.getChannel('選擇頻道', true);
            if (!publicChannel.isTextBased() || typeof publicChannel.send !== 'function') return validationReply(interaction, '請選擇可發送訊息的文字頻道。');
            if (!interaction.channel?.isTextBased() || typeof interaction.channel.send !== 'function') return validationReply(interaction, '目前頻道無法建立管理面板。');
            const deadline = parseDeadline(interaction.options.getString('截止時間', true));
            if (!deadline || deadline <= Math.floor(Date.now() / 1000)) return validationReply(interaction, '截止時間格式錯誤或已過期，請使用 yyyy-mm-dd hh:mm。');
            const whitelist = await buildWhitelist(interaction, interaction.options.getString('白名單', true));
            const whitelistTargets = whitelist.targets;
            const whitelistUserIDs = whitelist.userIDs;
            const fieldLabels = [1, 2, 3, 4, 5].map(index => interaction.options.getString(`資料${index}`)?.trim()).filter(Boolean);
            const imageURLs = findImageURLs(source);
            const adminPanelTarget = interaction.options.getString('管理面板', true);
            const adminChannel = adminPanelTarget === 'dm'
                ? await interaction.user.createDM()
                : interaction.channel;
            if (!adminChannel?.isTextBased() || typeof adminChannel.send !== 'function') {
                return validationReply(interaction, '無法建立管理面板頻道；若選擇私信我，請確認 Bot 可以私訊您。');
            }

            const draft = {
                creatorID: interaction.user.id,
                sourceChannelID: source.channelId,
                sourceMessageID: source.id,
                publicChannelID: publicChannel.id,
                adminChannelID: adminChannel.id,
                adminPanelTarget,
                description: source.content,
                imageURL: imageURLs[0] || null,
                imageURLs,
                deadline,
                whitelistUserIDs,
                whitelistMentionTargets: whitelistTargets,
                fieldLabels,
                adminSyncPending: true
            };
            await preview.show(interaction, {
                channel: publicChannel, draft, deadline, disabledLabel: '提交資料',
                targets: publicMentionBatches(draft).map(batch => batch.content).join(' '),
                details: [
                    `**管理面板**：${adminPanelTarget === 'dm' ? '私訊' : `<#${adminChannel.id}>`}`,
                    `**收集欄位**：${fieldLabels.join('、')}`,
                    `**白名單**：${userSummary(whitelistUserIDs)}`
                ]
            });
        } catch (error) {
            if (error.isValidationError) return validationReply(interaction, error.message);
            return errorReply(interaction, error, { context: '建立資料收集面板' });
        }
    },

    modalSubmitHandlers: {},

    publicButtonHandlers: {
        data_collection_delete: async (interaction, context) => {
            const collectionID = interaction.customId.split(':')[1];
            const record = await repository(context).find(collectionID);
            if (!record) return validationReply(interaction, '找不到這筆資料收集。', { ephemeral: privateReply(interaction) });
            if (!canManageCollection(interaction, record)) return validationReply(interaction, '只有資料收集建立者或伺服器管理員可以刪除資料。', { ephemeral: privateReply(interaction) });
            const modal = new ModalBuilder().setCustomId(`data_collection_delete_modal:${collectionID}`).setTitle('確認刪除資料收集')
                .addComponents(new ActionRowBuilder().addComponents(
                    new TextInputBuilder().setCustomId('confirmation').setLabel('輸入 y 以刪除所有收集資料')
                        .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(1)
                ));
            return interaction.showModal(modal);
        },
        data_collection_submit: async (interaction, context) => {
            const collectionID = interaction.customId.split(':')[1];
            const record = await repository(context).get(interaction.guildId, collectionID);
            if (!record) return validationReply(interaction, '找不到這筆資料收集。', { ephemeral: true });
            if (record.status !== 'open' || Math.floor(Date.now() / 1000) >= record.deadline) return validationReply(interaction, '資料提交已截止。', { ephemeral: true });
            if (!record.whitelistUserIDs.includes(interaction.user.id)) return validationReply(interaction, '您不在本次資料收集的白名單中。', { ephemeral: true });
            return interaction.showModal(createSubmitModal(record, interaction.user.id));
        }
    },

    publicModalSubmitHandlers: {
        data_collection_delete_modal: async (interaction, context) => {
            const collectionID = interaction.customId.split(':')[1];
            await interaction.deferReply({ ephemeral: privateReply(interaction) });
            if (interaction.fields.getTextInputValue('confirmation').trim().toLowerCase() !== 'y') {
                return validationReply(interaction, '確認文字不正確，未刪除資料。');
            }
            return withCollectionLock(collectionID, async () => {
                const record = await repository(context).find(collectionID);
                if (!record) return validationReply(interaction, '找不到這筆資料收集。');
                if (!canManageCollection(interaction, record)) return validationReply(interaction, '只有資料收集建立者或伺服器管理員可以刪除資料。');
                await disablePublicPanel(interaction.client, record);
                await deleteAdminPanels(interaction.client, record);
                await repository(context).remove(record.guildID, collectionID);
                sendLog(interaction.client, `💾 ${interaction.user.tag} 刪除資料收集 ${collectionID} 及全部提交資料。`);
                return infoReply(interaction, '已停用公開面板並刪除所有收集資料。');
            });
        },
        data_collection_modal: async (interaction, context) => {
            const collectionID = interaction.customId.split(':')[1];
            await interaction.deferReply({ ephemeral: true });
            return withCollectionLock(collectionID, async () => {
                let record = await repository(context).get(interaction.guildId, collectionID);
                if (!record) return validationReply(interaction, '找不到這筆資料收集。');
                if (record.status !== 'open' || Math.floor(Date.now() / 1000) >= record.deadline) return validationReply(interaction, '資料提交已截止。');
                if (!record.whitelistUserIDs.includes(interaction.user.id)) return validationReply(interaction, '您不在本次資料收集的白名單中。');
                const values = record.fieldLabels.map((_, index) => interaction.fields.getTextInputValue(`data_${index + 1}`).trim());
                if (values.some(value => !value)) return validationReply(interaction, '所有資料欄位皆為必填。');
                const previous = record.submissions?.[interaction.user.id];
                const now = new Date().toISOString();
                record = await repository(context).update(interaction.guildId, collectionID, current => {
                    current.submissions[interaction.user.id] = {
                        values, submittedAt: previous?.submittedAt || now, updatedAt: now
                    };
                    current.adminSyncPending = true;
                });
                try { await syncAdminPanels(interaction.client, record, repository(context)); }
                catch (error) {
                    sendLog(interaction.client, `❌ 更新資料收集 ${collectionID} 管理面板失敗：`, 'ERROR', error);
                    scheduleCollection(record);
                }

                const dmSent = await interaction.user.send(createSubmissionCopyPayload(record, values))
                    .then(() => true).catch(() => false);
                return infoReply(interaction, dmSent
                    ? `資料已${previous ? '更新' : '提交'}，副本已透過私訊寄送給您。`
                    : `資料已${previous ? '更新' : '提交'}，但副本寄送失敗。\n可能原因包含關閉伺服器成員私訊、封鎖 Bot，或 Discord 隱私設定限制。`, [], true);
            });
        }
    }
};

command._test = {
    buildWhitelist, getDataCollectionLimits, parseDeadline, parseMentionTargets
};
return command;
}

module.exports = { createCommand };
