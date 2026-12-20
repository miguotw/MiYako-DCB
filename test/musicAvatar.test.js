'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ComponentType } = require('discord.js');
const { loadConfig } = require('../core/config');
const { normalizeTrack } = require('../util/musicHelpers');
const { prepareLiveTrack } = require('../util/ytDlpManager');
const { createMusicViews } = require('../util/musicViews');
const { createAvatarLoader, fetchMusicAvatar } = require('../util/musicAvatar');

const channelId = 'UC' + 'A'.repeat(22);
const face = 'https://yt3.googleusercontent.com/channel';
const cover = 'https://i.ytimg.com/vi/example/default.jpg';
const metadata = {
    id: 'example', title: 'Example', channel_id: channelId, channel: 'Artist',
    webpage_url: 'https://youtu.be/example', duration: 120, thumbnail: cover
};
const video = normalizeTrack(metadata, 'user', 'youtube');
const live = prepareLiveTrack(normalizeTrack({ ...metadata, is_live: true }, 'user', 'youtube'));
const bili = { ...video, provider: 'bilibili', url: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2' };

test('影片、直播及分 P 影片使用來源頭貼，保留獨立封面和控制按鈕', async () => {
    const { createPanelPayload } = createMusicViews(loadConfig());
    for (const track of [video, live, bili]) {
        const avatar = await fetchMusicAvatar(track, { async get(url, options) {
            assert.equal(options.maxRedirects, 0);
            if (track === bili) {
                assert.equal(url, 'https://api.bilibili.com/x/web-interface/view?bvid=BV1xx411c7mD');
                return { data: { code: 0, data: { owner: { face: 'http://i0.hdslb.com/avatar.jpg' } } } };
            }
            assert.equal(url, `https://www.youtube.com/channel/${channelId}`);
            return { data: `<meta content="${face}" property="og:image">` };
        } });
        assert.equal(avatar, track === bili ? 'https://i0.hdslb.com/avatar.jpg' : face);
        const state = { current: track, queue: [], liveStatus: 'playing' };
        const panel = createPanelPayload(state, null, avatar);
        const [section, ...rest] = panel.components[0].toJSON().components;
        const gallery = rest.at(-1);
        assert.equal(section.type, ComponentType.Section);
        assert.equal(section.components.length, 3);
        assert.match(section.components[0].content, /^### .*音樂 - 管理面板$/);
        const plain = createPanelPayload(state).components[0].toJSON().components;
        assert.deepEqual([...section.components, ...rest], plain);
        assert.equal(section.accessory.type, ComponentType.Thumbnail);
        assert.equal(section.accessory.media.url, avatar);
        assert.equal(gallery.items[0].media.url, cover);
        assert.equal(panel.components.length, 3);
        assert.equal(plain[0].type, ComponentType.TextDisplay);
    }
});

test('頭貼查詢不阻塞播放，切歌與關機後即使舊請求完成也不更新', async () => {
    const requests = [];
    const controller = new AbortController();
    const http = { get: (_url, { signal }) => new Promise(resolve => requests.push({ signal, resolve })) };
    let edits = 0;
    const loader = createAvatarLoader({ http, signal: controller.signal }, () => edits++);
    const state = { current: video };
    assert.equal(loader.load(state), undefined);
    state.current = live;
    loader.load(state);
    state.current = { ...live };
    assert.equal(requests[0].signal.aborted, true);
    const response = { data: `<meta property="og:image" content="${face}">` };
    requests[0].resolve(response);
    requests[1].resolve(response);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(edits, 1);
    assert.equal(loader.get(state), face);
    state.current = { ...live, queueID: 'different' };
    assert.equal(loader.get(state), undefined);
    state.current = video;
    loader.load(state);
    controller.abort();
    requests[2].resolve(response);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(edits, 1);
});

test('缺少頻道、非來源圖片及網路錯誤均隱藏頭貼', async () => {
    assert.equal(await fetchMusicAvatar({ ...video, channelId: null }, { get: assert.fail }), null);
    assert.equal(await fetchMusicAvatar(video, {
        get: async () => ({ data: '<meta property="og:image" content="https://yt3.ggpht.com.example.org/avatar">' })
    }), null);
    const loader = createAvatarLoader({ http: { async get() { throw new Error('offline'); } } }, assert.fail);
    const state = { current: bili };
    loader.load(state);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(loader.get(state), undefined);
});
