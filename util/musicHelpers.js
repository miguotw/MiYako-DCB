const MAX_QUEUE_PAGE_SIZE = 10;
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);
const BILIBILI_HOSTS = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com']);
const BILIBILI_SHORT_HOST = 'b23.tv';
const BILIBILI_VIDEO_ID = /^(?:BV[a-z\d]{10}|av\d{1,20})$/i;
/**
 * 音樂資料的純函式集合，不持有 Discord 或播放器狀態，適合單獨測試。
 * yt-dlp 原始 metadata 會先 normalize、再 validate，通過後才可進入下載序列。
 */

/** 建立可安全顯示給點播者的音樂輸入／狀態錯誤。 */
function musicValidationError(message) {
    return Object.assign(new Error(message), { code: 'MUSIC_VALIDATION' });
}

/** 區分可公開的音樂驗證錯誤與必須隱藏細節的系統例外。 */
function isMusicValidationError(error) {
    return error?.code === 'MUSIC_VALIDATION';
}

/**
 * 驗證可交給 yt-dlp 的 YouTube URL。完整 host/path allowlist 可阻止 yt-dlp 被當成
 * 任意 URL 下載器，`URL` 解析後再比對也能拒絕 userinfo 與相似網域混淆。
 */
function validateYouTubeUrl(input) {
    let url;
    try { url = new URL(String(input || '').trim()); }
    catch { throw musicValidationError('只接受 YouTube 連結或歌曲標題。'); }

    if (url.protocol !== 'https:') throw musicValidationError('YouTube 連結必須使用 HTTPS。');
    if (url.username || url.password || url.port) throw musicValidationError('YouTube 連結不可包含帳密或自訂連接埠。');
    if (!YOUTUBE_HOSTS.has(url.hostname)) throw musicValidationError('只接受 YouTube 或 youtu.be 連結。');

    const pathSegments = url.pathname.split('/').filter(Boolean);
    if (url.hostname === 'youtu.be') {
        if (pathSegments.length !== 1) throw musicValidationError('youtu.be 連結必須直接指定一部影片。');
        return url.toString();
    }

    const isWatch = url.pathname === '/watch' && Boolean(url.searchParams.get('v'));
    const isPlaylist = url.pathname === '/playlist' && Boolean(url.searchParams.get('list'));
    const isDirectMedia = pathSegments.length === 2
        && ['shorts', 'live', 'embed'].includes(pathSegments[0])
        && Boolean(pathSegments[1]);
    if (!isWatch && !isPlaylist && !isDirectMedia) {
        throw musicValidationError('不支援這種 YouTube 連結格式。');
    }
    return url.toString();
}

/**
 * Bilibili 只接受一般影片頁與官方短網址；其他 extractor 路徑一律拒絕。
 * 一般影片網址會正規化至 www，並只保留代表指定分 P 的 `p` 參數。
 */
function validateBilibiliUrl(input, { allowShort = true } = {}) {
    let url;
    try { url = new URL(String(input || '').trim()); }
    catch { throw musicValidationError('Bilibili 連結格式不正確。'); }

    if (url.protocol !== 'https:') throw musicValidationError('Bilibili 連結必須使用 HTTPS。');
    if (url.username || url.password || url.port) throw musicValidationError('Bilibili 連結不可包含帳密或自訂連接埠。');

    const pathSegments = url.pathname.split('/').filter(Boolean);
    if (url.hostname === BILIBILI_SHORT_HOST) {
        if (!allowShort) throw musicValidationError('Bilibili 短網址尚未解析為影片網址。');
        if (pathSegments.length !== 1 || !/^[a-z\d_-]{1,128}$/i.test(pathSegments[0])) {
            throw musicValidationError('b23.tv 連結格式不正確。');
        }
        url.search = '';
        url.hash = '';
        return url.toString();
    }

    if (!BILIBILI_HOSTS.has(url.hostname)) throw musicValidationError('只接受 YouTube 或 Bilibili 連結。');
    if (pathSegments.length !== 2 || pathSegments[0] !== 'video' || !BILIBILI_VIDEO_ID.test(pathSegments[1])) {
        throw musicValidationError('只支援一般 Bilibili 影片或多 P 連結。');
    }

    const partValues = url.searchParams.getAll('p');
    if (partValues.length > 1 || (partValues.length === 1 && !/^[1-9]\d*$/.test(partValues[0]))) {
        throw musicValidationError('Bilibili 分 P 必須是正整數。');
    }
    const part = partValues[0];
    url.hostname = 'www.bilibili.com';
    url.pathname = `/video/${pathSegments[1]}`;
    url.search = '';
    if (part) url.searchParams.set('p', part);
    url.hash = '';
    return url.toString();
}

function isBilibiliShortUrl(input) {
    try { return new URL(String(input || '')).hostname === BILIBILI_SHORT_HOST; }
    catch { return false; }
}

/** 驗證可進入 yt-dlp 的媒體網址，避免把外部程序當成任意 URL 下載器。 */
function validateMusicUrl(input, options) {
    let url;
    try { url = new URL(String(input || '').trim()); }
    catch { throw musicValidationError('只接受 YouTube、Bilibili 連結或歌曲標題。'); }
    if (YOUTUBE_HOSTS.has(url.hostname)) return validateYouTubeUrl(url.toString());
    if (BILIBILI_HOSTS.has(url.hostname) || url.hostname === BILIBILI_SHORT_HOST) {
        return validateBilibiliUrl(url.toString(), options);
    }
    throw musicValidationError('只接受 YouTube 或 Bilibili 連結。');
}

/** URL 通過精確 allowlist 後交給 yt-dlp；其餘文字轉為只取第一筆的 YouTube 搜尋語法。 */
function toYtDlpQuery(input) {
    const value = String(input || '').trim();
    if (!value) throw musicValidationError('請輸入 YouTube、Bilibili 連結或歌曲標題。');
    try {
        new URL(value);
        const query = validateMusicUrl(value);
        const source = YOUTUBE_HOSTS.has(new URL(query).hostname) ? 'youtube' : 'bilibili';
        return { query, isUrl: true, source };
    } catch (error) {
        if (/^[a-z][a-z\d+.-]*:/i.test(value)) throw error;
        return { query: `ytsearch1:${value}`, isUrl: false, source: 'youtube' };
    }
}

/** 將 yt-dlp 多種 extractor 回應收斂成播放器使用的固定 Track shape。 */
function normalizeTrack(data, requestedBy = null, provider = null) {
    const rawDuration = Number(data?.duration);
    const liveStatus = typeof data?.live_status === 'string' ? data.live_status : null;
    const isLive = data?.is_live === true || liveStatus === 'is_live';
    const duration = isLive ? null : Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;
    return {
        id: String(data?.id || ''),
        title: String(data?.title || '未知標題'),
        url: String(data?.webpage_url || data?.original_url || data?.url || ''),
        channel: String(data?.channel || data?.uploader || '未知藝人'),
        channelId: provider === 'youtube' && typeof data?.channel_id === 'string'
            && /^UC[\w-]{22}$/.test(data.channel_id) ? data.channel_id : null,
        uploadDate: /^\d{8}$/.test(String(data?.upload_date || '')) ? String(data.upload_date) : null,
        thumbnail: data?.thumbnail || data?.thumbnails?.at?.(-1)?.url || null,
        duration,
        isLive,
        liveStatus,
        playbackType: isLive ? 'live' : 'file',
        provider,
        requestedBy
    };
}

/** 驗證直播狀態、URL 及一般媒體的長度範圍。直播只允許直接公開 URL。 */
function validateTrack(track, maxDurationSeconds = 7200, minDurationSeconds = 0, options = {}) {
    if (!track.url) throw musicValidationError('無法取得此媒體的播放網址。');
    track.url = validateMusicUrl(track.url, { allowShort: false });
    if (track.isLive) {
        if (!options.allowLiveStreams) throw musicValidationError('目前設定不允許播放直播內容。');
        if (!options.directInput) throw musicValidationError('直播必須直接貼上公開直播連結，不能透過搜尋或播放清單加入。');
        if (track.provider !== 'youtube') throw musicValidationError('目前只支援 YouTube 公開直播。');
        track.duration = null;
        track.playbackType = 'live';
        return track;
    }
    if (track.liveStatus === 'is_upcoming') throw musicValidationError('此直播尚未開始，目前不會等待預定直播。');
    if (track.liveStatus === 'post_live') throw musicValidationError('此直播剛結束且仍在轉檔中，請稍後再試。');
    if (!(Number(track.duration) > 0)) throw musicValidationError('無法取得此媒體的有效播放長度。');
    track.playbackType = 'file';
    if (maxDurationSeconds > 0 && track.duration > maxDurationSeconds) {
        throw musicValidationError(`歌曲長度不可超過 ${formatDuration(maxDurationSeconds)}。`);
    }
    if (minDurationSeconds > 0 && track.duration < minDurationSeconds) {
        throw musicValidationError(`歌曲長度不可短於 ${formatDuration(minDurationSeconds)}。`);
    }
    return track;
}

function formatDuration(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}` : `${minutes}:${String(secs).padStart(2, '0')}`;
}

function getUploadYear(uploadDate) {
    return uploadDate ? uploadDate.slice(0, 4) : '未知年份';
}

/** 回傳固定字元寬度的文字進度條；● 代表目前播放位置。 */
function createProgressBar(elapsedSeconds, durationSeconds, width = 16) {
    const ratio = durationSeconds > 0 ? Math.min(Math.max(elapsedSeconds / durationSeconds, 0), 1) : 0;
    const position = Math.min(Math.floor(ratio * width), width - 1);
    return Array.from({ length: width }, (_, index) => index === position ? '●' : index < position ? '━' : '─').join('');
}

function paginateQueue(tracks, page = 0, pageSize = MAX_QUEUE_PAGE_SIZE) {
    const totalPages = Math.max(1, Math.ceil(tracks.length / pageSize));
    const safePage = Math.min(Math.max(Number(page) || 0, 0), totalPages - 1);
    return { items: tracks.slice(safePage * pageSize, (safePage + 1) * pageSize), page: safePage, totalPages };
}

module.exports = {
    MAX_QUEUE_PAGE_SIZE,
    formatDuration,
    getUploadYear,
    isMusicValidationError,
    isBilibiliShortUrl,
    musicValidationError,
    normalizeTrack,
    paginateQueue,
    createProgressBar,
    toYtDlpQuery,
    validateTrack,
    validateBilibiliUrl,
    validateMusicUrl,
    validateYouTubeUrl
};
