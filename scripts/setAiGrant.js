'use strict';

const { z } = require('zod');
const { createStoreRegistry } = require('../core/storeRegistry');

const id = z.string().regex(/^[1-9]\d{16,19}$/);
const grantSchema = z.strictObject({
    guild: id, channels: z.array(id).max(3), users: z.array(id), restoreUsers: z.array(id)
}).refine(g => g.restoreUsers.every(user => g.users.includes(user)));

async function setAiGrant(input, store = createStoreRegistry().aiChat) {
    const { guild, ...grant } = grantSchema.parse(input);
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
