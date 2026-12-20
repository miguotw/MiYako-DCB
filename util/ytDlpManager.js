const fs = require('fs');
/**
 * yt-dlp/ffmpeg 外部程序管理器。
 * 負責二進位下載與更新、metadata 抽取、播放清單展開、音訊下載及暫存清理。
 * extractor 類錯誤會強制更新 yt-dlp 後重試一次；私人影片、網路或輸入錯誤不重試。
 */
const path = require('path');
const { createProcessManager } = require('../core/processManager');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const ffmpegPath = require('ffmpeg-static');
const { http } = require('../core/http');
const { PROJECT_ROOT } = require('../core/config');
const {
    isBilibiliShortUrl, musicValidationError, toYtDlpQuery, normalizeTrack,
    validateBilibiliUrl, validateMusicUrl, validateTrack, validateYouTubeUrl
} = require('./musicHelpers');

const DOWNLOAD_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux';
const updates = new WeakMap();
let fallbackManager = null;
let activeYtDlpProcesses = 0;
const ytDlpWaiters = [];
const protectedCachePaths = new Set();
const activeDownloads = new Set();
const DEFAULT_MAX_YTDLP_PROCESSES = 3;
const MAX_BILIBILI_REDIRECTS = 3;
// 只輸出 normalizeTrack 需要的欄位，避免字幕、格式及分段清單占滿 stdout。
const TRACK_JSON = '%(.{id,title,webpage_url,original_url,url,channel,uploader,channel_id,upload_date,thumbnail,duration,is_live,live_status})j';
const DOWNLOAD_FORBIDDEN = /unable to download video data: http error 403\b/i;

function playlistLimit(options) {
    return Math.min(Math.max(Number(options.maxPlaylistTracks) || 25, 1), 100);
}

const BINARY_PATH = path.join(PROJECT_ROOT, 'runtime', 'bin', 'yt-dlp');
const CACHE_DIRECTORY = path.join(PROJECT_ROOT, 'runtime', 'cache', 'music');

// 保留給獨立測試注入 fake，runtime 透過 options 傳入。
function setProcessManager(manager) {
    if (manager == null) {
        fallbackManager = null;
        return;
    }
    if (!manager || typeof manager.run !== 'function') throw new TypeError('processManager 必須提供 run。');
    fallbackManager = manager;
}

/** 所有 yt-dlp 呼叫都忽略主機與使用者設定，避免部署環境偷偷擴大 extractor 或 proxy 行為。 */
function createYtDlpArgs(args) {
    return ['--ignore-config', ...args];
}

function resolveBinaryPath(overridePath) {
    return overridePath ? path.resolve(String(overridePath)) : BINARY_PATH;
}

function runProcess(command, args, { processManager = fallbackManager, ...options } = {}) {
    return (processManager ?? createProcessManager()).run(command, args, options);
}

function resolveYtDlpConcurrencyLimit(value) {
    return Math.min(Math.max(Number(value) || DEFAULT_MAX_YTDLP_PROCESSES, 1), 10);
}

async function acquireYtDlp(limit, signal) {
    if (signal?.aborted) throw signal.reason || new Error('yt-dlp 工作已取消。');
    const maximum = resolveYtDlpConcurrencyLimit(limit);
    if (activeYtDlpProcesses < maximum && ytDlpWaiters.length === 0) {
        activeYtDlpProcesses += 1;
        return;
    }
    await new Promise((resolve, reject) => {
        const waiter = { maximum, resolve, reject, signal, abort: null };
        waiter.abort = () => {
            const index = ytDlpWaiters.indexOf(waiter);
            if (index >= 0) ytDlpWaiters.splice(index, 1);
            reject(signal.reason || new Error('yt-dlp 工作已取消。'));
            drainYtDlpWaiters();
        };
        signal?.addEventListener('abort', waiter.abort, { once: true });
        ytDlpWaiters.push(waiter);
    });
}

function drainYtDlpWaiters() {
    while (ytDlpWaiters.length) {
        const waiter = ytDlpWaiters[0];
        if (activeYtDlpProcesses >= waiter.maximum) return;
        ytDlpWaiters.shift();
        waiter.signal?.removeEventListener('abort', waiter.abort);
        activeYtDlpProcesses += 1;
        waiter.resolve();
    }
}

function releaseYtDlp() {
    activeYtDlpProcesses = Math.max(activeYtDlpProcesses - 1, 0);
    drainYtDlpWaiters();
}

async function runYtDlp(binaryPath, args, options = {}) {
    const { maxConcurrentYtDlpProcesses, ...processOptions } = options;
    await acquireYtDlp(maxConcurrentYtDlpProcesses, processOptions.signal);
    try { return await runProcess(binaryPath, args, processOptions); }
    finally { releaseYtDlp(); }
}

function getYtDlpConcurrencyStateForTests() {
    return { active: activeYtDlpProcesses, waiting: ytDlpWaiters.length };
}

/** 下載到 `.download` 後才原子 rename，避免未完成檔案被當成可執行檔。 */
async function downloadBinary(destination, signal, httpClient = http) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (process.platform !== 'win32') fs.chmodSync(path.dirname(destination), 0o700);
    const temporary = `${destination}.download`;
    try {
        const response = await httpClient.get(DOWNLOAD_URL, { responseType: 'stream', maxRedirects: 5, signal });
        await pipeline(response.data, fs.createWriteStream(temporary, { mode: 0o755 }), { signal });
        fs.chmodSync(temporary, 0o755);
        fs.renameSync(temporary, destination);
    } finally {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
}

function getMetadataPath(binaryPath) {
    return `${binaryPath}.update.json`;
}

function shouldCheckUpdate(binaryPath, intervalHours, now = Date.now()) {
    try {
        const metadata = JSON.parse(fs.readFileSync(getMetadataPath(binaryPath), 'utf8'));
        return now - Number(metadata.lastCheckedAt || 0) >= intervalHours * 3600000;
    } catch { return true; }
}

function waitForPromiseWithSignal(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(signal.reason || new Error('yt-dlp 工作已取消。'));
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason || new Error('yt-dlp 工作已取消。'));
        const settle = callback => value => {
            signal.removeEventListener('abort', abort);
            callback(value);
        };
        signal.addEventListener('abort', abort, { once: true });
        promise.then(settle(resolve), settle(reject));
    });
}

/**
 * 確保 yt-dlp 存在且未超過更新檢查間隔；updatePromise 合併同時發生的檢查，
 * 防止多個 guild 在啟動時一起下載或更新同一檔案。
 */
async function ensureYtDlp(options = {}, force = false) {
    const owner = options.processManager ?? fallbackManager ?? http;
    if (updates.has(owner)) return waitForPromiseWithSignal(updates.get(owner), options.signal);
    const updatePromise = (async () => {
        const binaryPath = resolveBinaryPath(options.binaryPath);
        if (!fs.existsSync(binaryPath)) await downloadBinary(binaryPath, options.signal, options.http);
        const intervalHours = Math.max(Number(options.updateHours) || 24, 1);
        if (force || shouldCheckUpdate(binaryPath, intervalHours)) {
            try { await runYtDlp(binaryPath, createYtDlpArgs(['-U']), {
                timeout: 120000,
                signal: options.signal,
                processManager: options.processManager, maxConcurrentYtDlpProcesses: options.maxConcurrentYtDlpProcesses
            }); }
            catch (error) {
                // 更新失敗時保留目前可執行版本；實際抽取仍會回報原始錯誤。
                if (!fs.existsSync(binaryPath)) throw error;
            }
            finally {
                fs.writeFileSync(getMetadataPath(binaryPath), JSON.stringify({ lastCheckedAt: Date.now() }, null, 2), { mode: 0o600 });
                if (process.platform !== 'win32') fs.chmodSync(getMetadataPath(binaryPath), 0o600);
            }
        }
        return binaryPath;
    })().finally(() => updates.delete(owner));
    updates.set(owner, updatePromise);
    return waitForPromiseWithSignal(updatePromise, options.signal);
}

/** 只辨識「更新 extractor 可能解決」的錯誤，避免對永久錯誤做無效重試。 */
function isExtractorFailure(error) {
    const message = `${error?.message || ''}\n${error?.stderr || ''}`.toLowerCase();
    if (/private video|video unavailable|members-only|sign in to confirm|unsupported url|timed out|network/.test(message)) return false;
    return DOWNLOAD_FORBIDDEN.test(message) || /extract|signature|nsig|cipher|youtube said|requested format/.test(message);
}

/** 平台拒絕存取時保留使用者提示，另附後台診斷。 */
function normalizeMediaError(error, source, stage = '媒體處理') {
    if (error?.code === 'MUSIC_VALIDATION') return error;
    const message = `${error?.message || ''}\n${error?.stderr || ''}`.toLowerCase();
    const isBilibili = source === 'bilibili' || /\bbilibili\b/.test(message);
    // stderr 和原始錯誤首行可能含簽名網址、搜尋詞或憑證，只保留已知原因及程式位置。
    function accessFailure(publicMessage, reason, status) {
        const provider = isBilibili ? 'Bilibili' : source === 'youtube' ? 'YouTube' : '未知來源';
        const details = [provider, stage, reason];
        if (status) details.push('HTTP ' + status);
        if (Number.isInteger(error?.exitCode)) details.push('exitCode=' + error.exitCode);
        const diagnostic = new Error(details.join(' | '));
        diagnostic.name = 'YtDlpAccessError';
        const frames = String(error?.stack || '').split('\n').filter(line =>
            /^ {4}at [\w.<> ]*\(?[\w/:.-]+:\d+:\d+\)?$/.test(line)
        ).slice(0, 6);
        if (frames.length) diagnostic.stack = [diagnostic.toString(), ...frames].join('\n');
        const validation = musicValidationError(publicMessage);
        validation.accessDiagnostic = diagnostic;
        return validation;
    }
    if (isBilibili && /http(?:\s+error)?\s*412\b|precondition failed/.test(message)) {
        return accessFailure('伺服器連線遭到 Bilibili 拒絕，請稍後再試或改用其他來源。', '連線遭拒（Precondition Failed）', 412);
    }
    if (/upcoming|premieres? in|will begin|scheduled/.test(message)) {
        return musicValidationError('此直播尚未開始。');
    }
    if (/private|members.only|premium members|supporter.only|registered users|login required|log in|sign in|geo.?restrict|not available in your country|video unavailable|has been removed|does not exist/.test(message)) {
        const reason = [
            [/confirm.*(?:not a bot|not a robot)|captcha/, '要求機器人驗證'],
            [/geo.?restrict|not available in your country/, '地區限制'],
            [/members.only|premium members|supporter.only/, '會員限定'],
            [/private/, '私人媒體'],
            [/registered users|login required|log in|sign in/, '要求登入'],
            [/has been removed|does not exist/, '已移除或不存在']
        ].find(([pattern]) => pattern.test(message))?.[1] ?? '影片無法使用（Video unavailable）';
        const status = message.match(/http(?: error)?[: ]+(\d{3})\b/)?.[1];
        return accessFailure('此媒體無法公開存取，可能已失效、受地區限制或需要登入。', reason, status);
    }
    return error;
}

function getResponseHeader(headers, name) {
    if (!headers) return undefined;
    if (typeof headers.get === 'function') return headers.get(name);
    return headers[name] ?? headers[name.toLowerCase()];
}

/**
 * b23.tv 必須先在應用層逐跳解析；遇到非官方目的地時，在送出下一個請求前拒絕，
 * 避免短網址或開放轉址繞過媒體 URL allowlist。
 */
async function resolveBilibiliShortUrl(input, options = {}) {
    const client = options.http;
    if (!client || typeof client.get !== 'function') throw new Error('解析 b23.tv 需要 HTTP client。');
    let current = validateBilibiliUrl(input);
    const visited = new Set();

    for (let redirects = 0; redirects < MAX_BILIBILI_REDIRECTS; redirects++) {
        if (visited.has(current)) throw musicValidationError('b23.tv 連結包含循環跳轉。');
        visited.add(current);
        let response;
        try {
            response = await client.get(current, {
                signal: options.signal,
                maxRedirects: 0,
                maxContentLength: 64 * 1024,
                maxBodyLength: 64 * 1024,
                validateStatus: status => status >= 200 && status < 400
            });
        } catch (error) {
            const status = Number(error?.response?.status);
            if (status >= 400 && status < 500) throw musicValidationError('b23.tv 連結已失效或無法存取。');
            throw error;
        }
        const status = Number(response?.status);
        const location = getResponseHeader(response?.headers, 'location');
        if ((status && (status < 300 || status >= 400)) || !location) {
            throw musicValidationError('b23.tv 未回傳有效的影片跳轉網址。');
        }

        let next;
        try { next = new URL(String(location), current).toString(); }
        catch { throw musicValidationError('b23.tv 回傳的跳轉網址格式不正確。'); }
        if (isBilibiliShortUrl(next)) {
            current = validateBilibiliUrl(next);
            continue;
        }
        return validateBilibiliUrl(next, { allowShort: false });
    }
    throw musicValidationError(`b23.tv 跳轉不可超過 ${MAX_BILIBILI_REDIRECTS} 次。`);
}

async function resolveMusicQuery(input, options = {}) {
    const descriptor = toYtDlpQuery(input);
    if (descriptor.source === 'bilibili' && isBilibiliShortUrl(descriptor.query)) {
        return { ...descriptor, query: await resolveBilibiliShortUrl(descriptor.query, options) };
    }
    return descriptor;
}

async function extractResolvedTrack(query, requestedBy, options = {}, trackOptions = {}, retried = false) {
    const binaryPath = await ensureYtDlp(options);
    try {
        const result = await runYtDlp(binaryPath, createYtDlpArgs([
            '--simulate', '--print', TRACK_JSON, '--no-playlist', '--playlist-items', '1',
            '--no-warnings', '--socket-timeout', '15', query
        ]), {
            timeout: 45000,
            signal: options.signal,
            processManager: options.processManager, maxConcurrentYtDlpProcesses: options.maxConcurrentYtDlpProcesses
        });
        if (!result.stdout.trim()) throw musicValidationError('找不到可播放的曲目。');
        const item = JSON.parse(result.stdout);
        return validateTrack(
            normalizeTrack(item, requestedBy, trackOptions.provider),
            options.maxDurationSeconds,
            options.minDurationSeconds,
            { allowLiveStreams: options.allowLiveStreams === true, directInput: trackOptions.directInput === true }
        );
    } catch (error) {
        if (!retried && isExtractorFailure(error)) {
            await ensureYtDlp(options, true);
            return extractResolvedTrack(query, requestedBy, options, trackOptions, true);
        }
        throw normalizeMediaError(error, trackOptions.provider, '單曲解析');
    }
}

async function extractTrack(input, requestedBy, options = {}) {
    const descriptor = await resolveMusicQuery(input, options);
    return extractResolvedTrack(descriptor.query, requestedBy, options, {
        provider: descriptor.source,
        directInput: descriptor.isUrl
    });
}

function isYouTubePlaylist(input) {
    try {
        const url = new URL(validateYouTubeUrl(input));
        return url.pathname.includes('/playlist') || url.searchParams.has('list');
    } catch { return false; }
}

function getYouTubePlaylistEntryURL(entry) {
    const value = entry?.webpage_url || entry?.original_url || entry?.url || entry?.id;
    if (!value) return null;
    if (/^https?:\/\//i.test(value)) return value;
    return `https://www.youtube.com/watch?v=${encodeURIComponent(value)}`;
}

async function extractYouTubePlaylist(input, requestedBy, options = {}, retried = false) {
    const binaryPath = await ensureYtDlp(options);
    const limit = playlistLimit(options);
    try {
        const result = await runYtDlp(binaryPath, createYtDlpArgs([
            '--dump-single-json', '--flat-playlist', '--yes-playlist', '--playlist-items', `1:${limit}`,
            '--no-warnings', '--socket-timeout', '15', validateYouTubeUrl(input)
        ]), {
            timeout: 60000,
            signal: options.signal,
            processManager: options.processManager, maxConcurrentYtDlpProcesses: options.maxConcurrentYtDlpProcesses
        });
        const data = JSON.parse(result.stdout);
        const entries = Array.isArray(data.entries) ? data.entries : [];
        if (!entries.length) throw musicValidationError('播放清單中沒有可加入的曲目。');
        const tracks = [];
        for (const entry of entries.slice(0, limit)) {
            const url = getYouTubePlaylistEntryURL(entry);
            if (!url) throw musicValidationError('播放清單包含無法解析的曲目。');
            tracks.push(await extractResolvedTrack(validateYouTubeUrl(url), requestedBy, options, {
                provider: 'youtube', directInput: false
            }));
        }
        return tracks;
    } catch (error) {
        if (!retried && isExtractorFailure(error)) {
            await ensureYtDlp(options, true);
            return extractYouTubePlaylist(input, requestedBy, options, true);
        }
        throw normalizeMediaError(error, 'youtube', '清單解析');
    }
}

function getBilibiliEntryURL(entry, input) {
    const inputUrl = new URL(validateBilibiliUrl(input, { allowShort: false }));
    const candidates = [entry?.webpage_url, entry?.original_url, entry?.url];
    for (const value of candidates) {
        if (!/^https?:\/\//i.test(String(value || ''))) continue;
        try {
            const candidate = new URL(validateBilibiliUrl(value, { allowShort: false }));
            if (candidate.pathname === inputUrl.pathname && candidate.searchParams.has('p')) return candidate.toString();
        }
        catch {}
    }
    throw musicValidationError('Bilibili 播放項目不是受支援的多 P 內容。');
}

async function extractBilibiliTracks(input, requestedBy, options = {}, retried = false) {
    const binaryPath = await ensureYtDlp(options);
    const limit = playlistLimit(options);
    // 禁止多 P 時仍須讀取第二項，否則會將多 P 誤判為單片。
    const probeLimit = options.allowPlaylists ? limit : 2;
    try {
        const result = await runYtDlp(binaryPath, createYtDlpArgs([
            '--dump-single-json', '--flat-playlist', '--yes-playlist', '--playlist-items', `1:${probeLimit}`,
            '--no-warnings', '--socket-timeout', '15', input
        ]), {
            timeout: 60000,
            signal: options.signal,
            processManager: options.processManager, maxConcurrentYtDlpProcesses: options.maxConcurrentYtDlpProcesses
        });
        const data = JSON.parse(result.stdout);
        if (!Array.isArray(data.entries)) {
            return [validateTrack(
                normalizeTrack(data, requestedBy, 'bilibili'),
                options.maxDurationSeconds,
                options.minDurationSeconds,
                { allowLiveStreams: false, directInput: true }
            )];
        }
        if (!data.entries.length) throw musicValidationError('Bilibili 多 P 影片中沒有可加入的內容。');
        if (data.entries.length > 1 && !options.allowPlaylists) {
            throw musicValidationError('目前設定不允許點播 Bilibili 多 P 影片。');
        }

        const tracks = [];
        for (const entry of data.entries.slice(0, limit)) {
            const url = getBilibiliEntryURL(entry, input);
            tracks.push(await extractResolvedTrack(url, requestedBy, options, {
                provider: 'bilibili', directInput: false
            }));
        }
        return tracks;
    } catch (error) {
        if (!retried && isExtractorFailure(error)) {
            await ensureYtDlp(options, true);
            return extractBilibiliTracks(input, requestedBy, options, true);
        }
        throw normalizeMediaError(error, 'bilibili', '分集解析');
    }
}

/** 單曲直接抽取；YouTube 播放清單與 Bilibili 多 P 先 flat 展開。 */
async function extractTracks(input, requestedBy, options = {}) {
    const descriptor = await resolveMusicQuery(input, options);
    if (descriptor.source === 'youtube') {
        const playlistInput = descriptor.isUrl && isYouTubePlaylist(descriptor.query);
        if (playlistInput && !options.allowPlaylists) throw musicValidationError('目前設定不允許點播 YouTube 播放清單。');
        return playlistInput
            ? extractYouTubePlaylist(descriptor.query, requestedBy, options)
            : [await extractResolvedTrack(descriptor.query, requestedBy, options, {
                provider: 'youtube', directInput: descriptor.isUrl
            })];
    }
    const url = new URL(validateBilibiliUrl(descriptor.query, { allowShort: false }));
    if (url.searchParams.has('p')) return [await extractResolvedTrack(url.toString(), requestedBy, options, {
        provider: 'bilibili', directInput: true
    })];
    return extractBilibiliTracks(url.toString(), requestedBy, options);
}

/** 播放或重連前重新確認 canonical YouTube 頁面仍是公開直播。 */
async function refreshLiveTrack(track, options = {}) {
    if (track?.playbackType !== 'live' || track.provider !== 'youtube') {
        throw new TypeError('refreshLiveTrack() 只接受 YouTube live track。');
    }
    const query = validateYouTubeUrl(track.url);
    return extractResolvedTrack(query, track.requestedBy, options, {
        provider: track.provider,
        directInput: true
    });
}

/**
 * 將 yt-dlp stdout 直接 pipe 至 FFmpeg，再輸出 Discord 可直接 demux 的 Ogg Opus。
 * 直播長駐程序不使用短期 yt-dlp semaphore，也不設全域播放路數上限。
 */
async function startLivePipeline(track, options = {}) {
    const processManager = options.processManager ?? fallbackManager;
    if (track?.playbackType !== 'live') throw new TypeError('startLivePipeline() 只接受 live track。');
    if (!processManager || typeof processManager.spawnStreaming !== 'function') {
        throw new Error('直播播放需要 processManager.spawnStreaming()。');
    }

    let ytDlpProcess = null;
    let ffmpegProcess = null;
    let stoppingPromise = null;
    const stopChildren = reason => {
        if (stoppingPromise) return stoppingPromise;
        try { ytDlpProcess?.stdout?.unpipe?.(ffmpegProcess?.stdin); } catch {}
        try { ffmpegProcess?.stdin?.end?.(); } catch {}
        stoppingPromise = Promise.allSettled([
            ytDlpProcess?.stop?.(reason),
            ffmpegProcess?.stop?.(reason)
        ]).then(() => undefined);
        return stoppingPromise;
    };

    try {
        if (options.signal?.aborted) throw options.signal.reason || new Error('直播播放已取消。');
        const preparedTrack = typeof options.prepareTrack === 'function'
            ? await options.prepareTrack(track)
            : track;
        const binaryPath = await ensureYtDlp(options);
        if (options.signal?.aborted) throw options.signal.reason || new Error('直播播放已取消。');
        const sourceUrl = validateYouTubeUrl(preparedTrack.url);
        ytDlpProcess = processManager.spawnStreaming(binaryPath, createYtDlpArgs([
            '--no-playlist', '--no-warnings', '--no-live-from-start', '--socket-timeout', '15',
            '-f', 'ba/b', '-o', '-', sourceUrl
        ]), { signal: options.signal });
        ytDlpProcess.completion.catch(() => {});

        const volume = Math.min(Math.max(Number(options.volumePercent) || 0, 0), 100) / 100;
        ffmpegProcess = processManager.spawnStreaming(ffmpegPath, [
            '-hide_banner', '-loglevel', 'warning', '-i', 'pipe:0', '-map', '0:a:0', '-vn',
            '-ac', '2', '-ar', '48000', '-filter:a', `volume=${volume}`,
            '-c:a', 'libopus', '-application', 'audio', '-b:a', '128k', '-f', 'ogg', 'pipe:1'
        ], { signal: options.signal });
        ffmpegProcess.completion.catch(() => {});

        // stop／來源 EOF 可能讓 pipe 產生 EPIPE；child completion 才是唯一終態來源。
        ytDlpProcess.stdout?.on?.('error', () => {});
        ffmpegProcess.stdin?.on?.('error', () => {});
        ytDlpProcess.stdout.pipe(ffmpegProcess.stdin);

        const taggedCompletion = (source, handle) => handle.completion.then(
            result => ({ source, result }),
            error => Promise.reject(Object.assign(error, { livePipelineSource: source }))
        );
        const completion = Promise.race([
            taggedCompletion('yt-dlp', ytDlpProcess),
            taggedCompletion('ffmpeg', ffmpegProcess)
        ]).then(async result => {
            await stopChildren(new Error(`直播 ${result.source} 已結束。`));
            return result;
        }, async error => {
            await stopChildren(error);
            throw error;
        });

        // 即使呼叫端只監聽 AudioPlayer，completion 也不能形成未處理 rejection。
        completion.catch(() => {});
        return {
            audioStream: ffmpegProcess.stdout,
            completion,
            async stop(reason) {
                await stopChildren(reason);
            }
        };
    } catch (error) {
        await stopChildren(error);
        throw error;
    }
}

/** 直播不建立 cache，只補上穩定 queue ID 並移除任何 extractor 短效欄位。 */
function prepareLiveTrack(track) {
    if (track?.playbackType !== 'live') throw new TypeError('prepareLiveTrack() 只接受 live track。');
    return {
        id: track.id,
        title: track.title,
        url: track.url,
        channel: track.channel,
        channelId: track.channelId,
        uploadDate: track.uploadDate,
        thumbnail: track.thumbnail,
        duration: null,
        isLive: true,
        liveStatus: 'is_live',
        playbackType: 'live',
        provider: track.provider,
        requestedBy: track.requestedBy,
        queueID: crypto.randomUUID()
    };
}

function ensureCacheDirectory() {
    fs.mkdirSync(CACHE_DIRECTORY, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(CACHE_DIRECTORY, 0o700);
}

function cacheFiles() {
    ensureCacheDirectory();
    return fs.readdirSync(CACHE_DIRECTORY, { withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => {
            const filePath = path.join(CACHE_DIRECTORY, entry.name);
            const stat = fs.statSync(filePath, { throwIfNoEntry: false });
            if (!stat) return null;
            return { path: filePath, size: stat.size, mtimeMs: stat.mtimeMs };
        }).filter(Boolean);
}

// yt-dlp 在回報最終路徑前會建立及改名暫存檔，其他下載不得回收同一 UUID 的檔案。
function protectedFile(filePath) {
    return protectedCachePaths.has(filePath) || activeDownloads.has(path.basename(filePath).split('.')[0]);
}

function setProtectedCachePaths(paths = []) {
    protectedCachePaths.clear();
    for (const value of paths) {
        if (!value) continue;
        const resolved = path.resolve(value);
        if (resolved.startsWith(`${CACHE_DIRECTORY}${path.sep}`)) protectedCachePaths.add(resolved);
    }
}

function cleanupOrphanedCache(referencedPaths = []) {
    setProtectedCachePaths(referencedPaths);
    for (const file of cacheFiles()) {
        if (!protectedFile(file.path)) fs.rmSync(file.path, { force: true });
    }
}

function ensureCacheCapacity(options = {}, requiredBytes = 0) {
    const maximum = Math.max(Number(options.maxCacheSizeBytes) || 2 * 1024 ** 3, 1);
    const files = cacheFiles();
    let used = files.reduce((sum, item) => sum + item.size, 0);
    for (const file of files.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
        if (used + requiredBytes <= maximum) break;
        if (protectedFile(file.path)) continue;
        fs.rmSync(file.path, { force: true });
        used -= file.size;
    }
    if (used + requiredBytes > maximum) throw musicValidationError('音樂快取空間已達上限，且現有檔案仍被播放序列使用。');
}

/**
 * 下載最佳音訊到唯一 cache 路徑；進度從 stderr 解析。
 * 失敗時會清除同 UUID 的殘檔，成功後由播放器在不再需要時呼叫 deleteTrackFile。
 */
async function downloadTrack(track, options = {}, onProgress = null, retried = false) {
    if (track?.playbackType === 'live') throw new TypeError('直播 track 不可進入檔案下載流程。');
    track.url = validateMusicUrl(track?.url, { allowShort: false });
    const binaryPath = await ensureYtDlp(options);
    ensureCacheDirectory();
    const maximumFileBytes = Math.max(Number(options.maxFileSizeBytes) || 256 * 1024 ** 2, 1);
    ensureCacheCapacity(options, maximumFileBytes);
    const downloadID = crypto.randomUUID();
    const outputTemplate = path.join(CACHE_DIRECTORY, `${downloadID}.%(ext)s`);
    activeDownloads.add(downloadID);
    try {
        const result = await runYtDlp(binaryPath, createYtDlpArgs([
            '--no-playlist', '--no-warnings', '--newline', '--progress', '--socket-timeout', '15',
            ...(retried ? ['--check-formats'] : []),
            '--max-filesize', String(maximumFileBytes),
            '--ffmpeg-location', ffmpegPath, '-f', 'bestaudio/best',
            '--print', 'after_move:filepath', '-o', outputTemplate, track.url
        ]), {
            timeout: 15 * 60 * 1000,
            signal: options.signal,
            processManager: options.processManager, maxConcurrentYtDlpProcesses: options.maxConcurrentYtDlpProcesses,
            onStderr: output => {
                const matches = [...output.matchAll(/\[download\]\s+([\d.]+)%/g)];
                if (matches.length) onProgress?.(Math.min(Number(matches.at(-1)[1]) || 0, 100));
            }
        });
        const localPath = result.stdout.trim().split(/\r?\n/).at(-1);
        if (!localPath || !fs.existsSync(localPath)) throw new Error('yt-dlp 未產生可播放的音訊檔案。');
        const stat = fs.statSync(localPath);
        if (stat.size > maximumFileBytes) throw musicValidationError('下載的音訊檔案超過設定上限。');
        if (process.platform !== 'win32') fs.chmodSync(localPath, 0o600);
        protectedCachePaths.add(path.resolve(localPath));
        ensureCacheCapacity(options, 0);
        return { ...track, localPath, queueID: crypto.randomUUID() };
    } catch (error) {
        for (const file of fs.readdirSync(CACHE_DIRECTORY)) {
            if (!file.startsWith(`${downloadID}.`)) continue;
            const failedPath = path.join(CACHE_DIRECTORY, file);
            protectedCachePaths.delete(failedPath);
            fs.rmSync(failedPath, { force: true });
        }
        options.signal?.throwIfAborted();
        if (!retried && isExtractorFailure(error)) {
            await ensureYtDlp(options, true);
            return downloadTrack(track, options, onProgress, true);
        }
        const diagnostic = `${error.message}\n${error.stderr || ''}`;
        if (DOWNLOAD_FORBIDDEN.test(diagnostic)) {
            throw musicValidationError('影音來源拒絕下載（HTTP 403），請稍後再試或改用其他公開來源。');
        }
        if (retried && /requested format is not available/i.test(diagnostic)) {
            throw musicValidationError('找不到可下載的影音格式，請稍後再試或改用其他公開來源。');
        }
        throw normalizeMediaError(error, track.provider, '音訊下載');
    } finally {
        activeDownloads.delete(downloadID);
    }
}

function deleteTrackFile(track) {
    if (!track?.localPath) return;
    protectedCachePaths.delete(path.resolve(track.localPath));
    try { fs.rmSync(track.localPath, { force: true }); } catch {}
    track.localPath = null;
}

async function checkFfmpeg({ processManager, signal } = {}) {
    if (!ffmpegPath) throw new Error('ffmpeg-static 不支援目前的平台或架構。');
    if (!fs.existsSync(ffmpegPath)) throw new Error(`找不到 ffmpeg-static 執行檔：${ffmpegPath}`);
    try {
        fs.accessSync(ffmpegPath, fs.constants.X_OK);
    } catch {
        throw new Error(`ffmpeg-static 執行檔不可執行：${ffmpegPath}`);
    }
    const version = await runProcess(ffmpegPath, ['-version'], { timeout: 10000, processManager, signal });
    const encoders = await runProcess(ffmpegPath, ['-hide_banner', '-encoders'], { timeout: 10000, processManager, signal });
    if (!/\blibopus\b/.test(encoders.stdout)) throw new Error('ffmpeg-static 缺少直播所需的 libopus encoder。');
    return version;
}

module.exports = {
    ffmpegPath, CACHE_DIRECTORY, createYtDlpArgs, resolveBinaryPath, runProcess, runYtDlp,
    setProcessManager, shouldCheckUpdate, ensureYtDlp, isExtractorFailure, normalizeMediaError,
    resolveBilibiliShortUrl, extractTrack,
    extractTracks, refreshLiveTrack, startLivePipeline, prepareLiveTrack, downloadTrack, deleteTrackFile, checkFfmpeg,
    setProtectedCachePaths, cleanupOrphanedCache, ensureCacheCapacity,
    getYtDlpConcurrencyStateForTests
};
