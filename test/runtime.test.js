'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { Events } = require('discord.js');
const { loadConfig } = require('../core/config');

const players = require('../util/musicPlayer');
const { runProcess } = require('../util/ytDlpManager');
const { getIPInfo } = require('../util/getIPInfo');

let activeEvents = null;
const musicPlayerPath = require.resolve('../util/musicPlayer');
require.cache[musicPlayerPath] = {
    id: musicPlayerPath,
    filename: musicPlayerPath,
    loaded: true,
    exports: {
        prepareAllPlayersForShutdown() { activeEvents?.push('snapshot'); },
        shutdownAllPlayers() { activeEvents?.push('players'); return players.shutdownAllPlayers(); }
    }
};

const { createRuntime } = require('../core/runtime');
const { forceExit } = require('../index');

function createConfig() {
    const config = structuredClone(loadConfig());
    config.startup.token = 'fixture-token';
    config.startup.clientId = '12345678901234567';
    config.startup.adminCommandName = '管理';
    return config;
}

function createManifest(name, { start, stop } = {}) {
    return {
        name,
        enabled: true,
        intents: [],
        commands: [],
        interactions: [],
        start: start || (async () => {}),
        stop: stop || (async () => {})
    };
}

class FakeClient extends EventEmitter {
    constructor(events) {
        super();
        this.events = events;
        this.ready = false;
        this.user = { tag: 'fixture#0001' };
        this.guilds = { cache: new Map() };
        this.destroyed = false;
    }

    isReady() {
        return this.ready;
    }

    async login(token) {
        this.events.push(`login:${token}`);
        queueMicrotask(() => {
            this.ready = true;
            this.emit(Events.ClientReady, this);
        });
        return token;
    }

    destroy() {
        this.destroyed = true;
        this.events.push('client');
    }
}

function createHarness(manifests, events = [], overrides = {}) {
    activeEvents = events;
    let rootSignal;
    const client = new FakeClient(events);
    const runtime = createRuntime({
        config: createConfig(),
        manifests,
        clientFactory: () => client,
        logger: {
            attachClient() {},
            info() {},
            error() {}
        },
        httpFactory: overrides.httpFactory || (({ signal }) => {
            rootSignal = signal;
            signal.addEventListener('abort', () => events.push('abort'), { once: true });
            return { async request() {} };
        }),
        schedulerFactory: overrides.schedulerFactory || (() => ({
            async stop() { events.push('scheduler'); }
        })),
        processManagerFactory: overrides.processManagerFactory || (() => ({
            async stopAll() { events.push('process'); }
        })),
        storeFactory: () => Object.freeze({}),
        readyTimeoutMs: 100,
        shutdownTimeoutMs: overrides.shutdownTimeoutMs ?? 100
    });
    return { runtime, client, events, get rootSignal() { return rootSignal; } };
}

test('runtime 建構不登入，start 等待 fake Client ready 後依序啟動 features', async () => {
    const events = [];
    let receivedContext;
    const manifests = [createManifest('feature', {
        async start(context) {
            receivedContext = context;
            events.push('start:feature');
        },
        async stop() { events.push('stop:feature'); }
    })];
    const harness = createHarness(manifests, events);

    assert.deepEqual(events, []);
    const context = await harness.runtime.start();
    assert.equal(context, harness.runtime.context);
    assert.equal(receivedContext.client, harness.client);
    assert.equal(receivedContext.signal, harness.rootSignal);
    assert.deepEqual(events, ['login:fixture-token', 'start:feature']);
    assert.equal(harness.runtime.started, true);

    await harness.runtime.shutdown();
    assert.equal(harness.client.destroyed, true);
});

test('feature 啟動失敗時反向 rollback 已成功啟動的 features 並關閉 Client', async () => {
    const events = [];
    const manifests = [
        createManifest('first', {
            async start() { events.push('start:first'); },
            async stop() { events.push('stop:first'); }
        }),
        createManifest('second', {
            async start() { events.push('start:second'); },
            async stop() { events.push('stop:second'); }
        }),
        createManifest('failure', {
            async start() {
                events.push('start:failure');
                throw new Error('feature failed');
            },
            async stop() { events.push('stop:failure'); }
        })
    ];
    const harness = createHarness(manifests, events);

    await assert.rejects(harness.runtime.start(), /feature failed/);
    assert.deepEqual(
        events.filter(event => event.startsWith('start:') || event.startsWith('stop:')),
        ['start:first', 'start:second', 'start:failure', 'stop:second', 'stop:first']
    );
    assert.equal(events.includes('stop:failure'), false);
    assert.equal(harness.runtime.started, false);
    assert.equal(harness.client.destroyed, true);
});

test('shutdown 冪等，並先凍結音樂快照再取消 HTTP 與外部程序', async () => {
    const events = [];
    const manifests = [
        createManifest('first', { async stop() { events.push('stop:first'); } }),
        createManifest('second', { async stop() { events.push('stop:second'); } })
    ];
    const harness = createHarness(manifests, events);
    await harness.runtime.start();
    events.length = 0;

    const originalClose = harness.runtime.context.router.close;
    harness.runtime.context.router.close = () => {
        events.push('router');
        originalClose();
    };

    const firstShutdown = harness.runtime.shutdown(new Error('test shutdown'));
    const secondShutdown = harness.runtime.shutdown(new Error('ignored duplicate'));
    assert.equal(firstShutdown, secondShutdown);
    await firstShutdown;

    assert.deepEqual(events, [
        'router',
        'snapshot',
        'abort',
        'scheduler',
        'process',
        'stop:second',
        'stop:first',
        'players',
        'client'
    ]);
    assert.equal(harness.runtime.context.router.accepting, false);
    await harness.runtime.shutdown();
    assert.equal(events.filter(event => event === 'client').length, 1);
});

test('runtime 與 index import 不包含 Slash Commands REST PUT', () => {
    for (const relativePath of ['../core/runtime.js', '../index.js']) {
        const source = fs.readFileSync(path.resolve(__dirname, relativePath), 'utf8');
        assert.doesNotMatch(source, /\bREST\b|\bRoutes\b|\.put\s*\(/, relativePath);
    }
});

test('任一 shutdown phase 失敗仍會完成後續清理並回報 aggregate error', async () => {
    const events = [];
    const manifests = [createManifest('feature', { async stop() { events.push('stop:feature'); } })];
    const harness = createHarness(manifests, events, {
        schedulerFactory: () => ({
            async stop() {
                events.push('scheduler');
                throw new Error('scheduler failed');
            }
        })
    });
    await harness.runtime.start();
    events.length = 0;

    await assert.rejects(harness.runtime.shutdown(), /Graceful shutdown 有階段失敗/);
    assert.deepEqual(events, [
        'snapshot', 'abort', 'scheduler', 'process', 'stop:feature', 'players', 'client'
    ]);
    assert.equal(harness.client.destroyed, true);
});

test('feature start 與 shutdown 競態會等待啟動收尾、停止該 feature 並拒絕 start', async () => {
    let releaseStart;
    const entered = new Promise(resolve => { releaseStart = resolve; });
    let allowFinish;
    const finish = new Promise(resolve => { allowFinish = resolve; });
    const events = [];
    const feature = createManifest('slow', {
        async start() {
            events.push('start:slow');
            releaseStart();
            await finish;
        },
        async stop() { events.push('stop:slow'); }
    });
    const harness = createHarness([feature], events);
    const starting = harness.runtime.start();
    await entered;
    const reason = new Error('concurrent shutdown');
    const shuttingDown = harness.runtime.shutdown(reason);
    allowFinish();

    await assert.rejects(starting, error => error === reason);
    await shuttingDown;
    assert.equal(harness.runtime.started, false);
    assert.equal(events.filter(event => event === 'stop:slow').length, 1);
    assert.equal(harness.client.destroyed, true);
});

test('runtime 不將 HTTP root signal 傳給 scheduler/process manager，避免平行關閉', () => {
    let schedulerOptions;
    let processOptions;
    const harness = createHarness([], [], {
        schedulerFactory: options => {
            schedulerOptions = options;
            return { async stop() {} };
        },
        processManagerFactory: options => {
            processOptions = options;
            return { async stopAll() {} };
        }
    });
    assert.equal(schedulerOptions.signal, undefined);
    assert.equal(processOptions?.signal, undefined);
    return harness.runtime.shutdown();
});

test('graceful shutdown 超過總期限會拒絕，entrypoint 會強制失敗退出', async () => {
    const harness = createHarness([], [], {
        shutdownTimeoutMs: 5,
        schedulerFactory: () => ({ stop: () => new Promise(() => {}) })
    });
    await assert.rejects(harness.runtime.shutdown(), /Graceful shutdown 超過 5 毫秒/);
    const source = fs.readFileSync(path.resolve(__dirname, '../index.js'), 'utf8');
    assert.match(source, /main\(\)\.catch\(error => forceExit\(error\)\)/);
});

test('shutdown 已開始後 start 會在 attach/login 前直接拒絕', async () => {
    const events = [];
    const harness = createHarness([], events);
    const reason = new Error('stopped before start');
    await harness.runtime.shutdown(reason);

    await assert.rejects(harness.runtime.start(), error => error === reason);
    assert.equal(events.some(event => event.startsWith('login:')), false);
    assert.equal(harness.client.listenerCount(Events.InteractionCreate), 0);
    assert.equal(harness.runtime.context.router.accepting, false);
});

test('啟動 rollback timeout 到達 top-level catch 時會要求立即 exit(1)', () => {
    const previousExitCode = process.exitCode;
    let exitCode;
    let logged;
    const error = new Error('startup rollback timeout');
    try {
        forceExit(error, {
            exit(code) { exitCode = code; },
            log(value) { logged = value; }
        });
        assert.equal(exitCode, 1);
        assert.equal(logged, error);
        assert.equal(process.exitCode, 1);
    } finally {
        process.exitCode = previousExitCode;
    }
});

test('同程序依序啟動 runtime 不共用 HTTP、程序、signal 或已關機播放器', async () => {
    let previous;
    for (const id of ['first', 'second']) {
        const { runtime } = createHarness([], [], {
            httpFactory: ({ signal }) => ({
                async request() {},
                async get() {
                    assert.equal(signal.aborted, false);
                    return { data: { city: id } };
                }
            }),
            processManagerFactory: () => ({
                async run(_command, _args, { signal }) {
                    assert.equal(signal.aborted, false);
                    return id;
                },
                async stopAll() {}
            })
        });
        const context = await runtime.start();
        const state = players.getGuildState('same-guild', { signal: context.signal });
        try {
            assert.notEqual(state, previous);
            assert.equal(state.shuttingDown, false);
            assert.equal((await getIPInfo('192.0.2.1', context.http)).IPInfoCity, id);
            assert.equal(await runProcess('fake', [], {
                signal: context.signal, processManager: context.processManager
            }), id);
        } finally {
            await runtime.shutdown();
        }
        assert.equal(context.signal.aborted, true);
        assert.equal(players.guildStates.size, 0);
        previous = state;
    }
});

test('慢速 HTTP 不阻塞另一排程，關機取消在途請求及合併中的下一輪', { timeout: 5000 }, async t => {
    const { createHttpClient } = require('../core/http');
    const { createScheduler } = require('../core/scheduler');
    const entered = Promise.withResolvers();
    const requests = [];
    let cancelled = 0;
    const { runtime } = createHarness([], [], {
        schedulerFactory: createScheduler,
        httpFactory: ({ signal }) => createHttpClient({
            signal,
            transport: async request => {
                requests.push(request.url);
                if (request.url.endsWith('/fast')) return { data: 'ok' };
                return new Promise((_, reject) => {
                    request.signal.addEventListener('abort', () => {
                        cancelled++;
                        reject(request.signal.reason);
                    }, { once: true });
                    entered.resolve();
                });
            }
        })
    });
    t.after(() => runtime.shutdown());
    const context = await runtime.start();
    const register = name => context.scheduler.register({
        name, intervalMs: 60000, timeoutMs: 30000,
        run: ({ signal }) => context.http.get('https://example.test/' + name, { signal })
    });
    const slow = register('slow');
    const fast = register('fast');
    const running = slow.trigger();
    await entered.promise;
    const pending = slow.trigger();
    assert.equal(slow.trigger(), pending);
    assert.equal((await fast.trigger()).status, 'success');
    await runtime.shutdown();
    await running;
    assert.equal(cancelled, 1);
    assert.equal((await pending).status, 'stopped');
    assert.equal((await fast.trigger()).status, 'stopped');
    assert.deepEqual(requests, ['https://example.test/slow', 'https://example.test/fast']);
});
