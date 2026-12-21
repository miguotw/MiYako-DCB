const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { MessageFlags } = require('discord.js');
const { loadConfig } = require('../core/config');
const { createManifest } = require('../src/features/backup');
const { createStoreRegistry } = require('../core/storeRegistry');
const { createSnapshotGate, trackScheduler } = require('../core/snapshotGate');
const { buildCommandCatalog } = require('../core/commandCatalog');
const { runBackup } = require('../util/r2Backup');
const { createLogTools } = require('../core/sendLog');

function enabledConfig() {
    const config = structuredClone(loadConfig());
    config.startup.backup.enabled = true;
    config.startup.backup.times = ['04:00', '16:00'];
    config.startup.backup.r2 = {
        accountId: 'a'.repeat(32), bucket: 'test-bucket', prefix: 'daily',
        accessKeyId: 'fakeAccess', secretAccessKey: 'fakeSecret'
    };
    return config;
}

test('備份停用無指令或排程，啟用後僅提供管理子指令，跨日去重且與手動互斥', async () => {
    const disabled = createManifest(loadConfig());
    await disabled.start({});
    assert.deepEqual(buildCommandCatalog([disabled], { adminCommandName: 'admin' }).commands, []);
    let job;
    let date = new Date('2026-12-20T04:00:00+08:00');
    let count = 0;
    const wait = Promise.withResolvers();
    const manifest = createManifest(enabledConfig(), {
        now: () => date,
        async backup() { if (++count === 1) await wait.promise; return 'example.tar.gz'; }
    });
    const catalog = buildCommandCatalog([manifest], { adminCommandName: 'admin' });
    assert.equal(catalog.commands[0].access, 'admin');
    assert.equal(catalog.commandJson[0].options[0].name, '立即備份');
    const context = {
        signal: new AbortController().signal, client: new EventEmitter(), logger: {},
        scheduler: { register(options) { job = options; return { stop() {} }; } }
    };
    await manifest.start(context);
    const replies = [];
    const manual = () => manifest.commands[0].execute({
        deferred: true,
        deferReply: async options => assert.equal(options.flags, MessageFlags.Ephemeral),
        editReply: async payload => replies.push(JSON.stringify(payload))
    }, context);
    const tick = () => job.run({ signal: context.signal });
    const first = tick();
    await manual();
    assert.match(replies[0], /正在進行/);
    wait.resolve();
    await first;
    await tick();
    assert.equal(count, 1);
    await manual();
    assert.match(replies[1], /example.tar.gz/);
    date = new Date('2026-12-20T16:00:00+08:00');
    await tick();
    date = new Date('2026-12-21T04:00:00+08:00');
    await tick();
    assert.equal(count, 4);
    await manifest.stop(context);
    await manifest.stop(context);
});

test('快照等待跨 repository 工作，複製失敗仍解除阻擋，取消等待不執行複製', async () => {
    const gate = createSnapshotGate();
    const scheduler = trackScheduler({ register: options => options }, gate);
    const events = [];
    const pause = Promise.withResolvers();
    const copy = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const work = scheduler.register({ name: 'writer', async run() {
        events.push('first');
        await pause.promise;
        await gate.track(() => events.push('second'))();
    } }).run();
    await assert.rejects(gate.snapshot(AbortSignal.abort(), () => assert.fail()), /abort/i);
    const snapshot = gate.snapshot(new AbortController().signal, async () => {
        events.push('snapshot');
        entered.resolve();
        await copy.promise;
        throw new Error('copy failed');
    });
    pause.resolve();
    await work;
    await entered.promise;
    const next = gate.track(() => events.push('next'))();
    assert.deepEqual(events, ['first', 'second', 'snapshot']);
    copy.resolve();
    await assert.rejects(snapshot, /copy failed/);
    await next;
    assert.equal(events.at(-1), 'next');
});

test('快照保留設定、隱藏目錄與資料權限，簽署 PUT，失敗清理並遮罩憑證', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'r2-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const dataRoot = path.join(root, 'data');
    const tempRoot = path.join(root, 'temp');
    await fs.mkdir(tempRoot);
    const config = enabledConfig();
    const store = createStoreRegistry({ gate: createSnapshotGate(), dataRoot });
    await store.raffle.write('123', { value: 1 });
    await fs.mkdir(path.join(dataRoot, '.hidden'));
    const urls = new Set();
    const context = {
        store, config,
        processManager: { async run(command, args, { cwd }) {
            assert.equal(command, 'tar');
            assert.deepEqual(args.slice(2), ['config', 'runtime/data']);
            assert.deepEqual((await fs.readdir(path.join(cwd, 'config'))).sort(),
                ['config.yml', 'configCommands.yml', 'configModules.yml']);
            assert.equal((await fs.stat(path.join(cwd, 'config/config.yml'))).mode & 0o777, 0o600);
            assert.equal((await fs.stat(path.join(cwd, 'runtime/data/.hidden'))).mode & 0o777, 0o700);
            assert.match(await fs.readFile(path.join(cwd, 'runtime/data/raffle/123.json'), 'utf8'), /value/);
            await store.raffle.write('123', { value: 2 });
            await fs.writeFile(path.join(cwd, args[1]), 'payload');
        } },
        http: { async request({ method, headers, data, url, maxRedirects }) {
            assert.equal(method, 'PUT');
            assert.equal(maxRedirects, 0);
            assert.ok(url.startsWith('https://' + 'a'.repeat(32) + '.r2.cloudflarestorage.com/test-bucket/daily/'));
            urls.add(url);
            assert.match(headers.Authorization, /auto\/s3\/aws4_request.*Signature=[a-f0-9]{64}$/);
            assert.equal(headers['x-amz-content-sha256'], createHash('sha256').update('payload').digest('hex'));
            let body = '';
            for await (const chunk of data) body += chunk;
            assert.equal(body, 'payload');
            return { status: 200 };
        } }
    };
    const run = () => runBackup(context, new AbortController().signal, { tempRoot });
    await run();
    await run();
    assert.equal(urls.size, 2);
    context.http.request = async () => { throw Object.assign(new Error('fakeSecret'), { response: { status: 403 } }); };
    await assert.rejects(run(), { message: '上傳至 R2 失敗。 HTTP 403' });
    assert.doesNotMatch(createLogTools(config).sanitizeLogText('fakeSecret fakeAccess'), /fake/);
    const controller = new AbortController();
    context.http.request = async ({ signal }) => {
        controller.abort();
        signal.throwIfAborted();
    };
    await assert.rejects(runBackup(context, controller.signal, { tempRoot }), /取消/);
    await assert.rejects(runBackup(context, new AbortController().signal, {
        tempRoot, configRoot: dataRoot
    }), /建立快照失敗/);
    await fs.symlink(dataRoot, path.join(dataRoot, 'loop'));
    await assert.rejects(run(), /建立快照失敗/);
    assert.deepEqual(await fs.readdir(tempRoot), []);
});

test('runtime 透過 Router 拒絕非管理員，允許管理員手動備份並在停止時取消', async () => {
    const { createRuntime } = require('../core/runtime');
    const config = enabledConfig();
    const entered = Promise.withResolvers();
    const client = Object.assign(new EventEmitter(), {
        isReady: () => true, login: async () => {}, user: { tag: 'test' }, guilds: { cache: new Map() }
    });
    let calls = 0;
    const manifest = createManifest(config, {
        now: () => new Date('2026-12-20T09:00:00+08:00'),
        async backup(context, signal) {
            calls++;
            await context.store.snapshot(signal, async () => {});
            entered.resolve();
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            signal.throwIfAborted();
        }
    });
    const runtime = createRuntime({
        config, manifests: [manifest, { name: 'probe', commands: [], interactions: [] }],
        clientFactory: () => client, logger: {}
    });
    const context = await runtime.start();
    const replies = [];
    const dispatch = admin => context.router.dispatch({
        client, isChatInputCommand: () => true, commandName: config.startup.adminCommandName,
        inGuild: () => true, memberPermissions: { has: () => admin },
        options: { getSubcommandGroup: () => null, getSubcommand: () => '立即備份' },
        reply: async payload => replies.push(payload),
        async deferReply() { this.deferred = true; },
        editReply: async payload => replies.push(payload)
    });
    await dispatch(false);
    assert.equal(calls, 0);
    assert.ok(replies[0].flags & MessageFlags.Ephemeral);
    const request = dispatch(true);
    await entered.promise;
    await runtime.shutdown();
    await request;
    assert.equal(calls, 1);
    assert.match(JSON.stringify(replies[1]), /系統錯誤/);
});
