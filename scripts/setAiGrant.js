'use strict';

const { z } = require('zod');
const { createStoreRegistry } = require('../core/storeRegistry');

const id = z.string().regex(/^[1-9]\d{16,19}$/);
const upgrade = z.strictObject({ guild: id, managedChannels: z.array(id).min(1).max(3) });
const grantSchema = z.strictObject({
    guild: id, channels: z.array(id).max(3), users: z.array(id), restoreUsers: z.array(id), toneUsers: z.array(id).optional()
}).refine(g => [...g.restoreUsers,...(g.toneUsers ?? [])].every(user => g.users.includes(user)));

async function setAiGrant(input, store = createStoreRegistry().aiChat) {
    const { guild, ...grant } = z.union([upgrade,grantSchema]).parse(input);
    const tone = require('../util/aiChat/tone');
    const key = 'guild-' + guild;
    if (grant.managedChannels) {
        // 舊頻道僅在已確認範圍後手動升級，不覆寫個人選擇或舊授權。
        await store.update(key, state => {
            if (!grant.managedChannels.every(id => state?.channels.includes(id))) throw Error('channel');
            state.enabledAt ??= {};
            for (const channel of grant.managedChannels) state.enabledAt[channel] ??= Date.now();
            return state;
        });
        return;
    }
    if (await store.read(key)) await store.update(key, state => {
        if (Object.keys(state.enabledAt ?? {}).length) throw Error('managed');
        tone.prune(state, (channel,s) => !tone.accepts(grant,channel,s.author));
        for (const [channel,batch] of Object.entries(state.learning ?? {})) {
            for (const item of batch.items) if (!tone.accepts(grant,channel,item.author)) delete item.tone;
        }
        return state;
    });
    await store.write('grant-' + guild, grant);
}

if (require.main === module) {
    const main = async () => {
        let data = '';
        for await (const chunk of process.stdin) data += chunk;
        await setAiGrant(JSON.parse(data));
    };
    main().then(() => console.log('已更新單服 AI 授權，請啟動 Bot。')).catch(() => {
        console.error('AI 授權寫入失敗，請檢查輸入格式或儲存狀態。');
        process.exitCode = 1;
    });
}

module.exports = { setAiGrant };
