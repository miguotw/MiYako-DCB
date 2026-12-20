const test = require('node:test');
const assert = require('node:assert/strict');
const {
    toYtDlpQuery, validateBilibiliUrl, validateYouTubeUrl, normalizeTrack, validateTrack,
    formatDuration, getUploadYear, createProgressBar, paginateQueue
} = require('../util/musicHelpers');
const {
    ffmpegPath, checkFfmpeg, createYtDlpArgs, shouldCheckUpdate, isExtractorFailure,
    normalizeMediaError, resolveBilibiliShortUrl, resolveBinaryPath, CACHE_DIRECTORY,
    extractTracks, prepareLiveTrack, startLivePipeline, runYtDlp, setProcessManager,
    getYtDlpConcurrencyStateForTests, downloadTrack, deleteTrackFile
} = require('../util/ytDlpManager');
const { PassThrough } = require('node:stream');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getGuildState, guildStates, shutdownAllPlayers } = require('../util/musicPlayer');
const { createJsonRepository } = require('../core/jsonRepository');
const { createMusicRepository } = require('../util/musicRepository');
const { PROJECT_ROOT, loadConfig } = require('../core/config');
const { createCommand: createMusicCommand } = require('../src/commands/music');

function installFakeYtDlp(t, run) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-bilibili-'));
    const binaryPath = path.join(root, 'yt-dlp');
    fs.writeFileSync(binaryPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    fs.writeFileSync(`${binaryPath}.update.json`, JSON.stringify({ lastCheckedAt: Date.now() }), { mode: 0o600 });
    setProcessManager({ run });
    t.after(() => {
        setProcessManager(null);
        fs.rmSync(root, { recursive: true, force: true });
    });
    return binaryPath;
}

function fakeStreamingHandle() {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let resolveCompletion;
    let rejectCompletion;
    let stopPromise = null;
    const completion = new Promise((resolve, reject) => {
        resolveCompletion = resolve;
        rejectCompletion = reject;
    });
    return {
        stdin, stdout, completion,
        stop(reason = new Error('stopped')) {
            if (!stopPromise) {
                stopPromise = Promise.resolve().then(() => rejectCompletion(reason));
            }
            return stopPromise;
        },
        finish(result = { code: 0, signal: null, stderr: '' }) { resolveCompletion(result); }
    };
}

test('網址原樣傳入，標題使用 ytsearch1', () => {
    assert.deepEqual(toYtDlpQuery('https://youtu.be/abc'), { query: 'https://youtu.be/abc', isUrl: true, source: 'youtube' });
    assert.deepEqual(toYtDlpQuery('歌曲名稱'), { query: 'ytsearch1:歌曲名稱', isUrl: false, source: 'youtube' });
});

test('只接受精確且安全的 YouTube URL', () => {
    const accepted = [
        'https://www.youtube.com/watch?v=abc',
        'https://youtube.com/shorts/abc',
        'https://m.youtube.com/live/abc',
        'https://music.youtube.com/playlist?list=abc',
        'https://www.youtube.com/embed/abc',
        'https://youtu.be/abc'
    ];
    for (const url of accepted) assert.doesNotThrow(() => validateYouTubeUrl(url));

    const rejected = [
        'http://youtube.com/watch?v=abc',
        'https://user@youtube.com/watch?v=abc',
        'https://youtube.com:444/watch?v=abc',
        'https://youtube.com.evil.test/watch?v=abc',
        'https://youtu.be.evil.test/abc',
        'https://localhost/watch?v=abc',
        'https://127.0.0.1/watch?v=abc',
        'https://192.168.1.1/watch?v=abc',
        'https://www.youtube.com/redirect?q=http://127.0.0.1',
        'https://www.twitch.tv/channel',
        'https://vimeo.com/123'
    ];
    for (const url of rejected) assert.throws(() => toYtDlpQuery(url));
});

test('只接受並正規化一般 Bilibili 影片、分 P 與官方短網址', () => {
    assert.equal(
        validateBilibiliUrl('https://m.bilibili.com/video/BV1xx411c7mD/?share_source=copy_web&p=2#reply'),
        'https://www.bilibili.com/video/BV1xx411c7mD?p=2'
    );
    assert.equal(validateBilibiliUrl('https://bilibili.com/video/av1074402'), 'https://www.bilibili.com/video/av1074402');
    assert.equal(validateBilibiliUrl('https://b23.tv/Abc_123?share=true'), 'https://b23.tv/Abc_123');
    assert.deepEqual(toYtDlpQuery('https://www.bilibili.com/video/BV1xx411c7mD'), {
        query: 'https://www.bilibili.com/video/BV1xx411c7mD', isUrl: true, source: 'bilibili'
    });

    const rejected = [
        'http://www.bilibili.com/video/BV1xx411c7mD',
        'https://user@www.bilibili.com/video/BV1xx411c7mD',
        'https://www.bilibili.com:444/video/BV1xx411c7mD',
        'https://www.bilibili.com.evil.test/video/BV1xx411c7mD',
        'https://www.bilibili.com/bangumi/play/ep123',
        'https://www.bilibili.com/list/watchlater',
        'https://live.bilibili.com/123',
        'https://www.bilibili.com/video/not-a-video',
        'https://www.bilibili.com/video/BV1xx411c7mD?p=0',
        'https://www.bilibili.com/video/BV1xx411c7mD?p=1&p=2',
        'https://b23.tv/a/b'
    ];
    for (const url of rejected) assert.throws(() => toYtDlpQuery(url), undefined, url);
});

test('b23.tv 僅逐跳跟隨官方短網址並驗證最終 Bilibili 影片', async t => {
    const calls = [];
    const http = {
        async get(url, options) {
            calls.push([url, options]);
            if (url === 'https://b23.tv/first') return { status: 302, headers: { location: '/second' } };
            return { status: 301, headers: { location: 'https://m.bilibili.com/video/BV1xx411c7mD?p=3&share_source=copy' } };
        }
    };
    assert.equal(
        await resolveBilibiliShortUrl('https://b23.tv/first', { http }),
        'https://www.bilibili.com/video/BV1xx411c7mD?p=3'
    );
    assert.equal(calls.length, 2);
    assert.equal(calls.every(([, options]) => options.maxRedirects === 0), true);

    await t.test('外部目的地不會被請求', async () => {
        let requests = 0;
        const externalHttp = { get: async () => {
            requests += 1;
            return { status: 302, headers: { location: 'https://example.com/video' } };
        } };
        await assert.rejects(resolveBilibiliShortUrl('https://b23.tv/external', { http: externalHttp }), /YouTube 或 Bilibili/);
        assert.equal(requests, 1);
    });

    await t.test('拒絕缺少目的地、循環與過多跳轉', async () => {
        await assert.rejects(resolveBilibiliShortUrl('https://b23.tv/missing', {
            http: { get: async () => ({ status: 302, headers: {} }) }
        }), /未回傳有效/);
        await assert.rejects(resolveBilibiliShortUrl('https://b23.tv/a', {
            http: { get: async url => ({ status: 302, headers: { location: url.endsWith('/a') ? '/b' : '/a' } }) }
        }), /循環/);
        let requests = 0;
        await assert.rejects(resolveBilibiliShortUrl('https://b23.tv/one', {
            http: { get: async () => ({ status: 302, headers: { location: `/${++requests + 1}` } }) }
        }), /不可超過 3 次/);
        assert.equal(requests, 3);
    });
});

test('所有 yt-dlp 參數都強制忽略本機設定', () => {
    assert.deepEqual(createYtDlpArgs(['--dump-single-json', 'query']), ['--ignore-config', '--dump-single-json', 'query']);
    assert.equal(resolveBinaryPath(), path.join(PROJECT_ROOT, 'runtime', 'bin', 'yt-dlp'));
    assert.equal(CACHE_DIRECTORY, path.join(PROJECT_ROOT, 'runtime', 'cache', 'music'));
});

test('metadata 正規化並取得年份', () => {
    const track = normalizeTrack({ id: 'a', title: 'Song', webpage_url: 'https://youtu.be/a', uploader: 'Artist', upload_date: '20250709', duration: 123, thumbnail: 'x' }, 'user');
    assert.equal(track.channel, 'Artist');
    assert.equal(getUploadYear(track.uploadDate), '2025');
    assert.equal(getUploadYear(null), '未知年份');
    assert.equal(validateTrack(track, 7200), track);
});

test('拒絕直播與超長內容', () => {
    const url = 'https://youtu.be/abc';
    assert.throws(() => validateTrack({ isLive: true, url, duration: 1 }, 7200), /直播/);
    assert.throws(() => validateTrack({ isLive: false, url, duration: 7201 }, 7200), /2:00:00/);
    assert.throws(() => validateTrack({ isLive: false, url, duration: 30 }, 7200, 60), /1:00/);
    assert.doesNotThrow(() => validateTrack({ isLive: false, url, duration: 999999 }, 0, 0));
});

test('只允許直接公開 URL 建立 YouTube live track', () => {
    const youtube = normalizeTrack({
        id: 'live-id', title: 'Live', webpage_url: 'https://youtu.be/live-id',
        uploader: 'Channel', is_live: true, live_status: 'is_live'
    }, 'user', 'youtube');
    assert.equal(youtube.duration, null);
    assert.equal(youtube.playbackType, 'live');
    assert.equal(validateTrack(youtube, 1, 9999, { allowLiveStreams: true, directInput: true }), youtube);
    assert.throws(() => validateTrack({ ...youtube }, 7200, 0, { allowLiveStreams: true, directInput: false }), /直接貼上/);
    assert.throws(() => validateTrack({ ...youtube }, 7200, 0, { allowLiveStreams: false, directInput: true }), /設定不允許/);

    const upcoming = normalizeTrack({
        webpage_url: 'https://youtu.be/upcoming', live_status: 'is_upcoming'
    }, 'user', 'youtube');
    assert.throws(() => validateTrack(upcoming, 7200, 0, { allowLiveStreams: true, directInput: true }), /尚未開始/);
    const postLive = normalizeTrack({
        webpage_url: 'https://youtu.be/post-live', live_status: 'post_live'
    }, 'user', 'youtube');
    assert.throws(() => validateTrack(postLive, 7200, 0, { allowLiveStreams: true, directInput: true }), /轉檔中/);
    const finished = normalizeTrack({
        webpage_url: 'https://youtu.be/finished', live_status: 'was_live', duration: 3600
    }, 'user', 'youtube');
    assert.equal(validateTrack(finished, 7200, 0, { allowLiveStreams: true, directInput: true }).playbackType, 'file');
});

test('格式化時間、進度與佇列分頁', () => {
    assert.equal(formatDuration(65), '1:05');
    assert.equal(formatDuration(7200), '2:00:00');
    assert.equal(createProgressBar(50, 100, 10).length, 10);
    const tracks = Array.from({ length: 21 }, (_, id) => ({ id }));
    assert.deepEqual(paginateQueue(tracks, 1), { items: tracks.slice(10, 20), page: 1, totalPages: 3 });
    assert.equal(paginateQueue(tracks, 99).page, 2);
});

test('yt-dlp 更新檢查依時間節流', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-music-'));
    const binary = path.join(directory, 'yt-dlp');
    assert.equal(shouldCheckUpdate(binary, 24, 1000), true);
    fs.writeFileSync(`${binary}.update.json`, JSON.stringify({ lastCheckedAt: 1000 }));
    assert.equal(shouldCheckUpdate(binary, 24, 2000), false);
    assert.equal(shouldCheckUpdate(binary, 24, 1000 + 24 * 3600000), true);
});

test('只將抽取機制錯誤分類為可更新重試', () => {
    assert.equal(isExtractorFailure(new Error('Unable to extract nsig function')), true);
    assert.equal(isExtractorFailure(new Error('unable to download video data: HTTP Error 403: Forbidden')), true);
    assert.equal(isExtractorFailure(new Error('Private video')), false);
    assert.equal(isExtractorFailure(new Error('HTTP Error 429')), false);
    assert.equal(normalizeMediaError(new Error('This video is only available for registered users')).code, 'MUSIC_VALIDATION');
    assert.equal(normalizeMediaError(new Error('unexpected parser bug')).code, undefined);
});

test('Bilibili HTTP 412 分類為存取遭拒並提供替代建議', () => {
    const processError = new Error('yt-dlp 執行失敗');
    processError.stderr = 'ERROR: [BiliBili] BV1test: Unable to download webpage: HTTP Error 412: Precondition Failed';

    const normalized = normalizeMediaError(processError, 'bilibili');
    assert.equal(normalized.code, 'MUSIC_VALIDATION');
    assert.match(normalized.message, /Bilibili.*拒絕/);
    assert.match(normalized.message, /再試|其他來源/);
    assert.equal(normalizeMediaError(new Error('HTTP Error 412: Precondition Failed'), 'youtube').code, undefined);
});

test('存取診斷保留階段、狀態與堆疊，排除原始敏感內容', () => {
    const error = Object.assign(new Error('secret-query'), {
        stderr: 'HTTP Error 403: Sign in to confirm you are not a bot https://example.com/?token=secret',
        exitCode: 1
    });
    const failure = normalizeMediaError(error, 'youtube', '單曲解析');
    assert.equal(failure.code, 'MUSIC_VALIDATION');
    assert.match(failure.message, /無法公開存取/);
    assert.match(failure.accessDiagnostic.stack, /YouTube.*單曲解析.*機器人驗證.*HTTP 403.*exitCode=1\n {4}at /);
    assert.doesNotMatch(failure.accessDiagnostic.stack, /secret|example.com/);
    assert.equal(normalizeMediaError(failure, 'youtube'), failure);
    assert.equal(normalizeMediaError(new Error('upcoming'), 'youtube').accessDiagnostic, undefined);
});

test('Bilibili 抽取流程將 HTTP 412 傳遞為可預期的使用者提示', async t => {
    const binaryPath = installFakeYtDlp(t, async () => {
        const error = new Error('ERROR: [BiliBili] BV1xx411c7mD: Unable to download webpage: HTTP Error 412: Precondition Failed');
        error.stderr = error.message;
        throw error;
    });

    await assert.rejects(
        extractTracks('https://www.bilibili.com/video/BV1xx411c7mD', 'user', {
            binaryPath, updateHours: 24, allowPlaylists: true
        }),
        error => {
            assert.equal(error.code, 'MUSIC_VALIDATION');
            assert.match(error.message, /Bilibili.*拒絕/);
            assert.match(error.accessDiagnostic.message, /Bilibili.*分集解析.*HTTP 412/);
            return true;
        }
    );
});

test('ffmpeg-static 提供可執行的 FFmpeg', async () => {
    assert.ok(ffmpegPath);
    assert.equal(fs.existsSync(ffmpegPath), true);
    const result = await checkFfmpeg();
    assert.match(result.stdout, /ffmpeg version/i);
});

test('每個伺服器使用獨立的 runtime 序列 envelope', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-music-repository-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repository = createMusicRepository({
        queueRepository: createJsonRepository({ directory: path.join(root, 'queues') }),
        panelRepository: createJsonRepository({ directory: path.join(root, 'panels') })
    });
    await repository.saveQueue('999999999999999999', { current: { title: 'Test' }, queue: [] });
    await repository.saveQueue('888888888888888888', { current: { title: 'Other' }, queue: [] });
    const snapshots = await repository.loadQueues();
    assert.equal(snapshots.find(item => item.guildID === '999999999999999999').current.title, 'Test');
    assert.equal(snapshots.find(item => item.guildID === '888888888888888888').current.title, 'Other');
});

test('graceful shutdown 先保存目前歌曲與序列且不刪 cache', async () => {
    const guildID = '888888888888888888';
    let snapshot;
    const state = getGuildState(guildID, {}, {
        persistSnapshot: async (_state, value) => { snapshot = structuredClone(value); }
    });
    state.voiceChannelID = '777777777777777777';
    state.current = { title: 'Current', url: 'https://youtu.be/current', localPath: '/tmp/current.webm' };
    state.queue = [{ title: 'Next', url: 'https://youtu.be/next', localPath: '/tmp/next.webm' }];

    await shutdownAllPlayers();
    assert.equal(snapshot.current.title, 'Current');
    assert.equal(snapshot.queue[0].title, 'Next');

    guildStates.delete(guildID);
});

test('快照 immediate flush 等待最新內容且寫入不重疊', async () => {
    const releases = [];
    const snapshots = [];
    let active = 0;
    let maximumActive = 0;
    const queueRepository = {
        write: async (_guildID, snapshot) => {
            snapshots.push(snapshot);
            active += 1;
            maximumActive = Math.max(maximumActive, active);
            await new Promise(resolve => releases.push(resolve));
            active -= 1;
        }
    };
    const context = {
        store: {
            musicQueue: queueRepository,
            musicPanel: { write: async () => {} }
        }
    };
    const writer = createMusicCommand(loadConfig())._test.snapshotWriter(context);
    const first = writer.schedule('guild', { value: 'first' }, { immediate: true });
    const second = writer.schedule('guild', { value: 'latest' }, { immediate: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(snapshots.length, 1);
    releases.shift()();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[1].value, 'latest');
    releases.shift()();
    await Promise.all([first, second]);
    assert.equal(maximumActive, 1);
});

test('yt-dlp 預設同時執行三個 child，並接受較低的設定上限', async () => {
    const tasks = Array.from({ length: 4 }, () => runYtDlp(process.execPath, [
        '-e', 'setTimeout(() => process.exit(0), 150)'
    ], { timeout: 2000 }));
    const deadline = Date.now() + 1000;
    while (getYtDlpConcurrencyStateForTests().waiting !== 1 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.deepEqual(getYtDlpConcurrencyStateForTests(), { active: 3, waiting: 1 });
    await Promise.all(tasks);
    assert.deepEqual(getYtDlpConcurrencyStateForTests(), { active: 0, waiting: 0 });

    const configuredTasks = Array.from({ length: 3 }, () => runYtDlp(process.execPath, [
        '-e', 'setTimeout(() => process.exit(0), 150)'
    ], { timeout: 2000, maxConcurrentYtDlpProcesses: 2 }));
    const configuredDeadline = Date.now() + 1000;
    while (getYtDlpConcurrencyStateForTests().waiting !== 1 && Date.now() < configuredDeadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.deepEqual(getYtDlpConcurrencyStateForTests(), { active: 2, waiting: 1 });
    await Promise.all(configuredTasks);
    assert.deepEqual(getYtDlpConcurrencyStateForTests(), { active: 0, waiting: 0 });
});

test('直播管線不設全域路數上限，並串接 yt-dlp、FFmpeg', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miyako-live-pipeline-'));
    const binaryPath = path.join(root, 'yt-dlp');
    fs.writeFileSync(binaryPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    fs.writeFileSync(`${binaryPath}.update.json`, JSON.stringify({ lastCheckedAt: Date.now() }));
    const calls = [];
    setProcessManager({
        run: async () => ({ code: 0, stdout: '', stderr: '' }),
        spawnStreaming(command, args) {
            const handle = fakeStreamingHandle();
            calls.push({ command, args, handle });
            return handle;
        }
    });
    t.after(() => {
        setProcessManager(null);
        fs.rmSync(root, { recursive: true, force: true });
    });
    const track = prepareLiveTrack({
        id: 'live', title: 'Live', url: 'https://youtu.be/live', channel: 'Channel',
        duration: null, isLive: true, liveStatus: 'is_live', playbackType: 'live',
        provider: 'youtube', requestedBy: 'user'
    });

    const pipelines = await Promise.all(Array.from({ length: 4 }, () => (
        startLivePipeline(track, { binaryPath, volumePercent: 20 })
    )));
    const [first] = pipelines;
    assert.equal(calls.length, 8);
    assert.equal(calls[0].args.includes('--no-live-from-start'), true);
    assert.equal(calls[0].args.includes('-o'), true);
    assert.equal(calls[1].command, ffmpegPath);
    assert.equal(calls[1].args.includes('volume=0.2'), true);
    assert.equal(calls[1].args.includes('libopus'), true);

    const piped = new Promise(resolve => calls[1].handle.stdin.once('data', resolve));
    calls[0].handle.stdout.write('media-bytes');
    assert.equal((await piped).toString(), 'media-bytes');
    assert.equal(first.audioStream, calls[1].handle.stdout);

    await Promise.all(pipelines.map((pipeline, index) => pipeline.stop(new Error(`release ${index}`))));
    await Promise.allSettled(pipelines.map(pipeline => pipeline.completion));
});

test('YouTube 單片與搜尋只輸出曲目欄位，清單先限制展開再逐首解析', async t => {
    const calls = [];
    const binaryPath = installFakeYtDlp(t, async (_command, args) => {
        calls.push(args);
        if (args.includes('--flat-playlist')) {
            return { stdout: JSON.stringify({ entries: [{ id: 'ySV9CaDPTak' }, { id: 'u5Qzca0_6ks' }] }) };
        }
        const query = args.at(-1);
        if (query === 'ytsearch1:empty') return { stdout: '' };
        if (query === 'ytsearch1:broken') return { stdout: 'invalid' };
        const url = query.startsWith('ytsearch1:') ? 'https://youtu.be/ySV9CaDPTak' : query;
        return { stdout: JSON.stringify({ title: '測試', duration: 100, webpage_url: url }) + '\n' };
    });
    const options = { binaryPath, allowPlaylists: true, maxPlaylistTracks: 1 };
    for (const input of ['https://youtu.be/ySV9CaDPTak?si=test', 'https://youtu.be/u5Qzca0_6ks', '歌曲']) {
        const [track] = await extractTracks(input, 'user', options);
        assert.equal(track.title, '測試');
        const args = calls.at(-1);
        assert.ok(args.includes('--simulate') && args.includes('--print'));
        assert.ok(!args.includes('--dump-single-json'));
        const template = args[args.indexOf('--print') + 1];
        assert.match(template, /channel_id.*duration.*is_live.*live_status/);
        assert.doesNotMatch(template, /formats|subtitles|fragments/);
    }
    const tracks = await extractTracks('https://www.youtube.com/playlist?list=abc', 'user', options);
    assert.equal(tracks.length, 1);
    const flat = calls.find(args => args.includes('--flat-playlist'));
    assert.equal(flat[flat.indexOf('--playlist-items') + 1], '1:1');
    await assert.rejects(extractTracks('empty', 'user', options), { code: 'MUSIC_VALIDATION' });
    await assert.rejects(extractTracks('broken', 'user', options), SyntaxError);
});

test('下載 403 後只重試一次並檢查格式，清理殘檔且保留未知錯誤', async t => {
    const forbidden = new Error('ERROR: unable to download video data: HTTP Error 403: Forbidden');
    const track = { url: 'https://youtu.be/u5Qzca0_6ks', provider: 'youtube' };
    const calls = [];
    let failure;
    let partial;
    const binaryPath = installFakeYtDlp(t, async (_command, args) => {
        if (args.includes('-U')) {
            calls.push('update');
            return { stdout: '' };
        }
        calls.push(args.includes('--check-formats') ? 'check' : 'download');
        const file = args[args.indexOf('-o') + 1].replace('%(ext)s', 'webm');
        if (calls.length === 1) {
            partial = file + '.part';
            fs.writeFileSync(partial, 'incomplete');
            throw forbidden;
        }
        assert.equal(fs.existsSync(partial), false);
        if (failure) throw failure;
        fs.writeFileSync(file, 'audio');
        return { stdout: file };
    });
    const options = { binaryPath, maxCacheSizeBytes: Number.MAX_SAFE_INTEGER };
    const result = await downloadTrack(track, options);
    deleteTrackFile(result);
    assert.deepEqual(calls, ['download', 'update', 'check']);
    for (const [error, expected] of [
        [forbidden, { code: 'MUSIC_VALIDATION', message: /403/ }],
        [new Error('Requested format is not available'), { code: 'MUSIC_VALIDATION', message: /格式/ }],
        [new Error('unexpected failure'), /unexpected failure/]
    ]) {
        calls.length = 0;
        failure = error;
        await assert.rejects(downloadTrack(track, options), expected);
        assert.deepEqual(calls, ['download', 'update', 'check']);
    }
});

test('Bilibili 單片、多 P、指定分 P 與展開上限皆使用受控 yt-dlp 流程', async t => {
    const multiUrl = 'https://www.bilibili.com/video/BV1xx411c7mD';
    const singleUrl = 'https://www.bilibili.com/video/BV1ab411c7mD';
    const interactiveUrl = 'https://www.bilibili.com/video/BV1cd411c7mD';
    const calls = [];
    const binaryPath = installFakeYtDlp(t, async (_command, args) => {
        calls.push(args);
        const query = args.at(-1);
        if (args.includes('--flat-playlist')) {
            if (query === singleUrl) {
                return { code: 0, stderr: '', stdout: JSON.stringify({
                    id: 'single', title: 'Single', webpage_url: singleUrl,
                    uploader: 'Uploader', upload_date: '20250101', duration: 120
                }) };
            }
            if (query === interactiveUrl) {
                return { code: 0, stderr: '', stdout: JSON.stringify({ entries: [{ id: 'branch-1' }] }) };
            }
            return { code: 0, stderr: '', stdout: JSON.stringify({
                entries: [1, 2, 3].map(part => ({
                    id: `p${part}`, url: `${multiUrl}?p=${part}`
                }))
            }) };
        }
        const part = new URL(query).searchParams.get('p') || '1';
        return { code: 0, stderr: '', stdout: JSON.stringify({
            id: `part-${part}`, title: `Part ${part}`, webpage_url: query,
            uploader: 'Uploader', upload_date: '20250101', duration: 120
        }) };
    });
    const options = {
        binaryPath, updateHours: 24, allowPlaylists: true, maxPlaylistTracks: 2,
        maxDurationSeconds: 7200, minDurationSeconds: 0
    };

    const multi = await extractTracks(multiUrl, 'user', options);
    assert.deepEqual(multi.map(track => track.url), [`${multiUrl}?p=1`, `${multiUrl}?p=2`]);
    assert.equal(multi.every(track => track.requestedBy === 'user'), true);

    const single = await extractTracks(singleUrl, 'user', options);
    assert.equal(single.length, 1);
    assert.equal(single[0].url, singleUrl);

    const callsBeforeExplicitPart = calls.length;
    const explicitPart = await extractTracks(`${multiUrl}?p=3`, 'user', { ...options, allowPlaylists: false });
    assert.equal(explicitPart[0].url, `${multiUrl}?p=3`);
    assert.equal(calls.slice(callsBeforeExplicitPart).some(args => args.includes('--flat-playlist')), false);

    await assert.rejects(
        extractTracks(multiUrl, 'user', { ...options, allowPlaylists: false, maxPlaylistTracks: 1 }),
        /不允許點播 Bilibili 多 P/
    );
    assert.equal(calls.at(-1)[calls.at(-1).indexOf('--playlist-items') + 1], '1:2');
    await assert.rejects(extractTracks(interactiveUrl, 'user', options), /不是受支援的多 P/);
});

test('快照 writer 回收成功及失敗的閒置狀態並可重用同 guild', async () => {
    const { createMusicSnapshotWriter } = require('../util/musicSnapshotWriter');
    const writer = createMusicSnapshotWriter({
        async saveQueue() {},
        async deleteQueue() { throw new Error('delete failed'); }
    });
    for (let i = 0; i < 1000; i++) await writer.schedule(String(i), {}, { immediate: true });
    await writer.flushAll();
    assert.equal(writer.size, 0);
    await assert.rejects(writer.schedule('1', null, { immediate: true }), /delete failed/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writer.size, 0);
});
