const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { createFeature } = require('./factory');
const { createReplyTools } = require('../../core/Reply');
const { runBackup } = require('../../util/r2Backup');

function createManifest(config, { backup = runBackup, now = () => new Date() } = {}) {
    const settings = config.startup.backup;
    const enabled = settings?.enabled === true;
    const { infoReply, validationReply, errorReply } = createReplyTools(config);
    let controller;
    let running;

    function startBackup(context, signal) {
        if (running || !controller || controller.signal.aborted) return null;
        const combined = AbortSignal.any([context.signal, controller.signal, signal, AbortSignal.timeout(300000)]);
        running = Promise.resolve().then(() => backup(context, combined)).finally(() => { running = null; });
        return running;
    }

    const command = {
        data: new SlashCommandBuilder().setName('立即備份').setDescription('將設定和持久資料備份至 Cloudflare R2'),
        async execute(interaction, context) {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const task = startBackup(context, context.signal);
            if (!task) return validationReply(interaction, '備份正在進行或服務尚未就緒，請稍後再試。');
            let filename;
            try { filename = await task; }
            catch (error) { return errorReply(interaction, error, { context: '手動備份' }); }
            return infoReply(interaction, '備份已上傳至 R2：' + filename);
        }
    };

    function initializer(_client, context) {
        const clock = new Intl.DateTimeFormat('sv-SE', {
            timeZone: settings.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
        });
        const completed = new Map();
        controller = new AbortController();
        const job = context.scheduler.register({
            name: 'backup.r2', intervalMs: 15000, immediate: true, timeoutMs: 305000,
            async run({ signal }) {
                const [date, time] = clock.format(now()).split(' ');
                if (!settings.times.includes(time) || completed.get(time) === date) return;
                completed.set(time, date);
                const task = startBackup(context, signal);
                if (task) {
                    const filename = await task;
                    context.logger.info?.('定時備份已上傳至 R2：' + filename);
                }
            }
        });
        return async () => {
            controller.abort();
            await Promise.allSettled([job.stop(), running]);
        };
    }

    return createFeature({ name: 'backup', enabled, scope: 'admin', command, initializer });
}

module.exports = { createManifest };
