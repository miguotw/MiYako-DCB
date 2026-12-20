const assert = require('node:assert/strict');
const test = require('node:test');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, MessageFlags } = require('discord.js');
const { loadConfig } = require('../core/config');
const { createReplyTools } = require('../core/Reply');
const { commandInputError } = require('../util/discordCommandInput');
const { errorReply, infoReply, validationReply } = createReplyTools(loadConfig());

function createInteraction(state = {}) {
    const calls = [];
    const interaction = { deferred: false, replied: false, ...state };
    for (const method of ['reply', 'editReply', 'update', 'followUp']) {
        interaction[method] = async payload => {
            calls.push({ method, payload });
            return payload;
        };
    }
    return { calls, interaction };
}

test('Reply auto 依生命週期選擇 reply 或 editReply', async () => {
    const fresh = createInteraction();
    await infoReply(fresh.interaction, '成功');
    assert.equal(fresh.calls[0].method, 'reply');
    const card = fresh.calls[0].payload.components[0].toJSON();
    assert.equal(card.type, ComponentType.Container);
    assert.equal(card.accent_color, undefined);
    assert.deepEqual(card.components.map(component => component.content), [
        `### ${loadConfig().emoji.success} ┃ 操作成功`, '成功'
    ]);

    const deferred = createInteraction({ deferred: true });
    await infoReply(deferred.interaction, '成功');
    assert.equal(deferred.calls[0].method, 'editReply');

    const replied = createInteraction({ replied: true });
    await infoReply(replied.interaction, '成功');
    assert.equal(replied.calls[0].method, 'editReply');
});

test('Reply 支援明確 method、components 與 ephemeral follow-up', async () => {
    for (const method of ['reply', 'editReply', 'update', 'followUp']) {
        const target = createInteraction();
        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('status_action').setLabel('操作').setStyle(ButtonStyle.Secondary)
        );
        const ephemeral = ['reply', 'followUp'].includes(method);
        await infoReply(target.interaction, '成功', {
            method,
            components: [row],
            ephemeral
        });
        assert.equal(target.calls[0].method, method);
        const { payload } = target.calls[0];
        assert.equal(payload.components[1].toJSON().components[0].custom_id, 'status_action');
        assert.equal(payload.flags, MessageFlags.IsComponentsV2 | (ephemeral ? MessageFlags.Ephemeral : 0));
        assert.deepEqual(payload.allowedMentions, { parse: [] });
        assert.equal(payload.content, ephemeral ? undefined : null);
        assert.deepEqual(payload.embeds, ephemeral ? undefined : []);
    }
});

test('deferUpdate 後的驗證錯誤可使用私密 follow-up', async () => {
    const target = createInteraction({ deferred: true });
    await validationReply(target.interaction, '沒有權限', { method: 'followUp', ephemeral: true });
    assert.equal(target.calls[0].method, 'followUp');
    assert.equal(target.calls[0].payload.flags, MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
    assert.equal(target.calls[0].payload.embeds, undefined);
});

test('update/editReply 不允許設定 ephemeral', async () => {
    for (const method of ['update', 'editReply']) {
        const target = createInteraction();
        await assert.rejects(infoReply(target.interaction, '成功', { method, ephemeral: true }), /無法.*可見性/);
    }
});

test('系統錯誤顯示遮罩後第一行與事件 ID，不洩漏後續內容', async () => {
    const originalConsoleLog = console.log;
    console.log = () => {};
    try {
        const target = createInteraction();
        await errorReply(target.interaction, new Error(`可辨識的第一行 /home/bot/private/config.yml\n後續秘密 ${loadConfig().startup.token}`), { context: '測試' });
        const description = target.calls[0].payload.components[0].toJSON().components[1].content;
        assert.match(description, /^可辨識的第一行/);
        assert.match(description, /路徑已遮罩/);
        assert.doesNotMatch(description, /\/home\/bot/);
        assert.doesNotMatch(description, /後續秘密|Discord Bot Token/);
        assert.match(description, /\n> 請稍後再試；若問題持續發生，請提供以下事件 ID。\n> ```\n> [0-9a-f-]{36}\n> ```$/);
    } finally {
        console.log = originalConsoleLog;
    }
});

test('輸入驗證錯誤經 errorReply 仍使用 validation，且不寫 ERROR 日誌', async () => {
    const target = createInteraction();
    const originalConsoleLog = console.log;
    let logCount = 0;
    console.log = () => { logCount += 1; };
    try {
        await errorReply(target.interaction, commandInputError('白名單僅接受 @用戶。'), { context: '測試' });
    } finally {
        console.log = originalConsoleLog;
    }
    const card = target.calls[0].payload.components[0].toJSON();
    assert.equal(card.accent_color, undefined);
    assert.match(card.components[0].content, /無法完成操作/);
    assert.match(card.components[1].content, /白名單僅接受/);
    assert.doesNotMatch(card.components[1].content, /事件 ID|Issue|GitHub|repository/i);
    assert.equal(logCount, 0);
});

test('啟用共用側邊色時依回覆狀態使用設定色', async () => {
    const config = structuredClone(loadConfig());
    config.embed.showStatusAccentColor = true;
    config.embed.color.success = 0x00ff00;
    config.embed.color.error = 0xff0000;
    const replies = createReplyTools(config);
    const target = createInteraction();
    await replies.infoReply(target.interaction, '成功');
    await replies.validationReply(target.interaction, '輸入有誤');
    assert.deepEqual(target.calls.map(({ payload }) => payload.components[0].toJSON().accent_color), [
        config.embed.color.success, config.embed.color.error
    ]);
});

test('超過 Text Display 上限的回覆以卡片中的附件保留全文', async () => {
    const target = createInteraction();
    const message = '驗'.repeat(4000);
    await validationReply(target.interaction, message);
    const { components, files } = target.calls[0].payload;
    assert.equal(components[0].toJSON().components[1].file.url, `attachment://${files[0].name}`);
    assert.equal(files[0].attachment.toString('utf8'), message);
});

test('單一系統錯誤只各送一次終端與 Discord 日誌', async () => {
    const logMessages = [];
    const discordLogs = [];
    const originalConsoleLog = console.log;
    console.log = message => { logMessages.push(message); };
    const target = createInteraction({
        client: {
            isReady: () => true,
            channels: { cache: new Map([[loadConfig().log.channel, { send: async payload => { discordLogs.push(payload); } }]]) }
        }
    });
    try {
        await errorReply(target.interaction, new Error('單次錯誤'), { context: '測試' });
        await new Promise(resolve => setImmediate(resolve));
    } finally {
        console.log = originalConsoleLog;
    }
    assert.equal(logMessages.length, 1);
    assert.equal(discordLogs.length, 1);
});

test('Discord 回覆失敗會向呼叫端拋出', async () => {
    const originalConsoleLog = console.log;
    console.log = () => {};
    try {
        const interaction = { deferred: false, replied: false, reply: async () => { throw new Error('send failed'); } };
        await assert.rejects(infoReply(interaction, '成功'), /send failed/);
    } finally {
        console.log = originalConsoleLog;
    }
});
