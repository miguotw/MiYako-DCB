'use strict';

function imageURL(value, domains) {
    if (typeof value !== 'string' || value.length > 2048) return null;
    const url = new URL(value, 'https://invalid.local');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port
        || !domains.some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`))) return null;
    url.protocol = 'https:';
    return url.href;
}

async function fetchMusicAvatar(track, http, signal) {
    const options = { signal, maxRedirects: 0, maxContentLength: 2 * 1024 * 1024 };
    if (track.provider === 'youtube' && /^UC[\w-]{22}$/.test(track.channelId)) {
        const { data } = await http.get(`https://www.youtube.com/channel/${track.channelId}`, {
            ...options, responseType: 'text'
        });
        const tag = data.match(/<meta\b[^>]*\bproperty=["']og:image["'][^>]*>/i)?.[0];
        const url = tag?.match(/\bcontent=["']([^"']+)["']/i)?.[1].replaceAll('&amp;', '&');
        return imageURL(url, ['yt3.googleusercontent.com', 'yt3.ggpht.com']);
    }
    if (track.provider === 'bilibili') {
        const id = new URL(track.url).pathname.match(/^\/video\/(BV[a-z\d]{10}|av\d{1,20})\/?$/i)?.[1];
        if (!id) return null;
        const query = /^av/i.test(id) ? `aid=${id.slice(2)}` : `bvid=${id}`;
        const { data } = await http.get(`https://api.bilibili.com/x/web-interface/view?${query}`, options);
        if (data?.code === 0) return imageURL(data.data?.owner?.face, ['hdslb.com', 'biliimg.com']);
    }
    return null;
}

function createAvatarLoader({ http, signal }, refresh) {
    const requests = new WeakMap();
    const images = new WeakMap();

    // 直播重連時會換掉 Track 物件，但仍使用同一筆 queueID。
    function matches(current, track) {
        return current === track || (track.playbackType === 'live' && track.queueID
            && current?.queueID === track.queueID && current.channelId === track.channelId);
    }

    function get(state) {
        const image = images.get(state);
        return image && matches(state.current, image.track) ? image.url : undefined;
    }

    function load(state) {
        const track = state.current;
        requests.get(state)?.abort();
        if (get(state)) return;
        images.delete(state);
        if (!http || !track || state.shuttingDown || signal?.aborted) return;
        const controller = new AbortController();
        requests.set(state, controller);
        const request = AbortSignal.any([controller.signal, AbortSignal.timeout(5000), signal].filter(Boolean));
        // 圖片只屬於當前曲目，不寫入快照，也不讓圖片請求阻塞播放器。
        void fetchMusicAvatar(track, http, request).then(url => {
            if (!url || request.aborted || state.shuttingDown || !matches(state.current, track)) return;
            images.set(state, { track, url });
            return refresh(state);
        }).catch(() => {}).finally(() => {
            if (requests.get(state) === controller) requests.delete(state);
        });
    }
    return { load, get };
}

module.exports = { createAvatarLoader, fetchMusicAvatar };
