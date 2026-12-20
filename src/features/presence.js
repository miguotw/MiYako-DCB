const { GatewayIntentBits } = require('discord.js');
const { getHitokoto } = require('../../util/getHitokoto');
const { createLogTools } = require('../../core/sendLog');
function createManifest(config) {
    const { sendLog } = createLogTools(config);
    let job;
    return {
        name: 'presence', enabled: true, intents: [GatewayIntentBits.Guilds], commands: [], interactions: [],
        async start(context) {
            const { activityType, statusType, hitokotoRefresh } = config.startup;
            let lastText;
            async function refresh({ signal }) {
                if (signal.aborted) return;
                try {
                    const { hitokotoText } = await getHitokoto({ http: context.http, signal });
                    if (signal.aborted || hitokotoText === lastText) return;
                    context.client.user.setActivity(hitokotoText, { type: activityType });
                    if (lastText === undefined) context.client.user.setStatus(statusType);
                    lastText = hitokotoText;
                    sendLog(context.client, '✅ 已更新一言活動狀態');
                } catch (error) {
                    if (!signal.aborted) sendLog(context.client, '❌ 無法更新一言活動狀態', 'ERROR', error);
                }
            }

            await refresh(context);
            if (hitokotoRefresh.enabled && !context.signal.aborted) {
                job = context.scheduler.register({
                    name: 'presence.hitokoto',
                    intervalMs: hitokotoRefresh.intervalMinutes * 60_000,
                    run: refresh
                });
            }
        },
        async stop() {
            await job?.stop();
        }
    };
}
module.exports = { createManifest };
