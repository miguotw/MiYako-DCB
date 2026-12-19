const path = require('path');
const {
    SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
    ContainerBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder, MessageFlags,
    SectionBuilder, SeparatorBuilder, TextDisplayBuilder, ThumbnailBuilder, escapeMarkdown
} = require('discord.js');
const { createLogTools } = require('../../core/sendLog');
const { createReplyTools } = require('../../core/Reply');
const { PROJECT_ROOT } = require('../../core/config');
const { getServerStatus } = require('../../util/getServerStatus');
const { MAX_MESSAGE_TEXT_LENGTH, addTextDisplaysWithOverflow } = require('../../util/textDisplay');

const HERO_LIMIT = 2 * 1024 * 1024;
const HERO_FILE = 'minecraft-hero.png';
const PNG_HEADER = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex');

async function fetchProfile(input, { http, signal }) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(6000);
    const options = {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        maxContentLength: 65536, maxRedirects: 0
    };
    let id = input;
    let profile;
    try {
        if (/^\w{1,16}$/.test(input)) {
            const lookup = await http.get(`https://api.mojang.com/users/profiles/minecraft/${input}`, options);
            if (lookup.status === 204) return null;
            id = lookup.data?.id;
        }
        if (!/^[a-f0-9]{32}$/i.test(id)) throw new Error('Mojang 回傳的 UUID 格式錯誤。');
        const response = await http.get(`https://sessionserver.mojang.com/session/minecraft/profile/${id}`, options);
        if (response.status === 204) return null;
        profile = response.data;
    } catch (error) {
        signal?.throwIfAborted();
        if (error.response?.status === 404) return null;
        throw error;
    }
    signal?.throwIfAborted();
    if (profile?.id !== id || !/^\w{1,16}$/.test(profile?.name || '')) {
        throw new Error('Mojang 玩家資料不完整。');
    }
    const value = profile.properties?.find(item => item.name === 'textures')?.value;
    let textures;
    try {
        textures = JSON.parse(Buffer.from(value, 'base64').toString('utf8')).textures;
        if (!textures || typeof textures !== 'object' || Array.isArray(textures)) throw new Error();
    } catch {
        throw new Error('Mojang 外觀資料格式錯誤。');
    }
    const uuid = id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
    const model = !textures.SKIN ? '預設外觀' :
        textures.SKIN.metadata?.model === 'slim' ? '纖細型 (Alex)' : '經典型 (Steve)';
    return { name: profile.name, uuid, model };
}

function playerLink(label, url) {
    return new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url);
}

async function fetchHero(player, { http, signal }) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(4000);
    let data;
    try {
        ({ data } = await http.get(`https://mc-heads.net/body/${player}`, {
            responseType: 'arraybuffer', maxContentLength: HERO_LIMIT, maxRedirects: 0,
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout
        }));
    } catch (error) {
        signal?.throwIfAborted();
        if (!timeout.aborted && !error.isAxiosError) throw error;
        return null;
    }
    // 避免將錯誤頁或截斷的回應當成圖片交給 Discord。
    if (Buffer.isBuffer(data) && data.length >= 57 && data.length <= HERO_LIMIT
        && data.subarray(0, PNG_HEADER.length).equals(PNG_HEADER)
        && data.subarray(-PNG_END.length).equals(PNG_END)) {
        return data;
    }
    return null;
}

// 導入設定檔內容
function createCommand(config) {
const { sendLog } = createLogTools(config);
const { errorReply, validationReply } = createReplyTools(config);
const configCommands = config.commands;
const EMBED_COLOR = config.embed.color.default;
const EMBED_EMOJI = configCommands.minecraft.emoji;
const DEFAULT_SERVERS = configCommands.minecraft.defaultServer;

const command = {
    data: new SlashCommandBuilder()
        .setName('麥塊')
        .setDescription('麥塊相關的輔助功能')
        .addSubcommand(subcommand => 
            subcommand
                .setName('玩家外觀資訊')
                .setDescription('查詢 Minecraft 玩家的外觀資訊')
                .addStringOption(option => 
                    option.setName('玩家名稱')
                            .setDescription('要查詢的玩家名稱')
                            .setRequired(true)))
        .addSubcommand(subcommand => 
            subcommand
                .setName('伺服器狀態資訊')
                .setDescription('查詢 Minecraft 伺服器狀態資訊')
                .addStringOption(option => 
                    option.setName('選擇預設伺服器')
                            .setDescription('從預設列表中選擇伺服器')
                            .setRequired(false)
                            .addChoices(
                              // 動態添加預設伺服器選項
                                ...Object.entries(DEFAULT_SERVERS).map(([name, ip]) => ({
                                    name: name,
                                    value: ip
                                }))
                            ))
                .addStringOption(option => 
                    option.setName('輸入伺服器位址')
                            .setDescription('手動輸入伺服器 IP 位址')
                            .setRequired(false))),

    async execute(interaction, context = {}) {
        const subcommand = interaction.options.getSubcommand();

        //啟用延遲回覆
        await interaction.deferReply();

        if (subcommand === '玩家外觀資訊') {
            try {
                const playerName = interaction.options.getString('玩家名稱').trim();
                const input = /^[a-f0-9]{8}(-?)[a-f0-9]{4}\1[a-f0-9]{4}\1[a-f0-9]{4}\1[a-f0-9]{12}$/i.test(playerName)
                    ? playerName.replaceAll('-', '').toLowerCase() : playerName;
                if (!/^\w{1,16}$|^[a-f0-9]{32}$/i.test(input)) {
                    return validationReply(interaction, '請輸入有效的 Minecraft 玩家名稱。');
                }

                sendLog(interaction.client, `💾 ${interaction.user.tag} 執行了指令：/麥塊 外觀(${playerName})`, "INFO");
                const profile = await fetchProfile(input, context);
                if (!profile) return validationReply(interaction, '找不到這位 Minecraft 玩家。');
                const { name, uuid, model } = profile;
                const hero = await fetchHero(name, context);
                const row = new ActionRowBuilder().addComponents(playerLink('下載外觀', `https://mc-heads.net/download/${name}`));
                row.addComponents(playerLink('查看 NameMC', `https://namemc.com/profile/${uuid}`));

                const header = new SectionBuilder()
                    .addTextDisplayComponents(
                        new TextDisplayBuilder().setContent(`### ${EMBED_EMOJI} ┃ 玩家資訊 - ${escapeMarkdown(name)}`),
                        new TextDisplayBuilder().setContent(`**UUID**：||${uuid}||`),
                        new TextDisplayBuilder().setContent(`**模型**：${model}`)
                    )
                    .setThumbnailAccessory(new ThumbnailBuilder()
                        .setURL(`https://mc-heads.net/avatar/${name}/64`)
                        .setDescription(`${name} 的頭像`));
                const card = new ContainerBuilder()
                    .setAccentColor(EMBED_COLOR)
                    .addSectionComponents(header);
                if (hero) {
                    card.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(
                        new MediaGalleryItemBuilder().setURL(`attachment://${HERO_FILE}`).setDescription(`${name} 的全身外觀`)
                    ));
                } else {
                    card.addTextDisplayComponents(new TextDisplayBuilder().setContent('暫時無法載入全身圖，仍可下載外觀。'));
                }
                card.addTextDisplayComponents(new TextDisplayBuilder().setContent('-# 使用 Mojang 與 MCHeads API'));

                await interaction.editReply({
                    flags: MessageFlags.IsComponentsV2,
                    components: [card, row],
                    files: hero ? [{ attachment: hero, name: HERO_FILE }] : [],
                    allowedMentions: { parse: [] }
                });

            } catch (error) {
                // 錯誤處理
                return errorReply(interaction, error, { context: '查詢 Minecraft 玩家外觀' });
            };
            
        } else if (subcommand === '伺服器狀態資訊') {
            try {
                // 優先使用「選擇預設伺服器」，若未選擇則使用「輸入伺服器位址」
                const serverIP = interaction.options.getString('選擇預設伺服器') || interaction.options.getString('輸入伺服器位址');
        
                // 沒有填入必要參數時的回應
                if (!serverIP) {
                    return validationReply(interaction, '請選擇預設伺服器或手動輸入伺服器 IP 位址！');
                }
        
                // 發送執行指令的摘要到 sendLog
                sendLog(interaction.client, `💾 ${interaction.user.tag} 執行了指令：/麥塊 伺服器狀態資訊`, 'INFO');
                
                const serverStatus = await getServerStatus(serverIP, context.http);
                const { ServerStatusMOTD, ServerStatusPlayersOnline, ServerStatusOnline, ServerStatusVersionName, ServerStatusVersionProtocol, ServerStatusHostname, ServerStatusIP, ServerStatusPlayersList, ServerStatusDiagnostic } = serverStatus;

                if (ServerStatusDiagnostic) {
                    sendLog(
                        interaction.client,
                        '⚠️ Minecraft 伺服器未回應，但已回傳可取得的資訊。',
                        'WARN'
                    );
                }
        
                const icon = serverStatus.ServerStatusIcon ?? path.join(PROJECT_ROOT, 'assets', 'minecraft', 'default_icon.png');
                const iconFileName = serverStatus.ServerStatusIcon ? 'server_icon.png' : 'default_icon.png';
                const title = `### ${EMBED_EMOJI} ┃ 伺服器狀態 - ${escapeMarkdown(serverIP)}`;
                const details = [
                    `**遊戲版本**：${escapeMarkdown(ServerStatusVersionName)}`,
                    `**協定版本**：${ServerStatusVersionProtocol}`,
                    `**線上模式**：${ServerStatusOnline}`,
                    `**主機名稱**：${escapeMarkdown(ServerStatusHostname)}`,
                    `**真實位址**：||${escapeMarkdown(ServerStatusIP)}||`,
                    `**玩家在線**：${ServerStatusPlayersOnline}`
                ];
                const players = `**線上玩家**：${ServerStatusPlayersList}`;
                const source = '-# 使用 mcsrvstat.us API';
                const reservedLength = details.reduce((length, detail) => length + detail.length, title.length + source.length);
                const fitsInline = reservedLength + ServerStatusMOTD.length + players.length <= MAX_MESSAGE_TEXT_LENGTH;
                const header = new SectionBuilder()
                    .addTextDisplayComponents(new TextDisplayBuilder().setContent(title))
                    .setThumbnailAccessory(new ThumbnailBuilder().setURL(`attachment://${iconFileName}`).setDescription('Minecraft 伺服器圖示'));
                if (fitsInline) header.addTextDisplayComponents(new TextDisplayBuilder().setContent(ServerStatusMOTD));

                const card = new ContainerBuilder()
                    .setAccentColor(EMBED_COLOR)
                    .addSectionComponents(header)
                    .addSeparatorComponents(new SeparatorBuilder())
                    .addTextDisplayComponents(...details.map(detail => new TextDisplayBuilder().setContent(detail)));
                const extraFiles = fitsInline
                    ? addTextDisplaysWithOverflow(card, [players], reservedLength + ServerStatusMOTD.length, 'minecraft-status.txt')
                    : addTextDisplaysWithOverflow(card, [ServerStatusMOTD, players], reservedLength, 'minecraft-status.txt');
                card.addTextDisplayComponents(new TextDisplayBuilder().setContent(source));
                await interaction.editReply({
                    flags: MessageFlags.IsComponentsV2,
                    components: [card],
                    allowedMentions: { parse: [] },
                    files: [{ attachment: icon, name: iconFileName }, ...extraFiles]
                });
            } catch (error) {
                // 如果伺服器不是 Minecraft 伺服器或無法連接
                if (error.publicMessage) return validationReply(interaction, error.publicMessage);
                // 第三方診斷與 Discord 錯誤可能包含完整位址、編碼 URL 或回覆內容。
                const safeError = new Error('無法完成 Minecraft 伺服器狀態查詢。', { cause: error });
                return errorReply(interaction, safeError, { context: '查詢 Minecraft 伺服器狀態' });
            }
        }
    }
};
return command;
}

module.exports = { createCommand };
