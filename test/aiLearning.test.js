'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { ChannelType, Events } = require('discord.js');
const { createLearning, ready, extract } = require('../util/aiChat/learning');
const { createService } = require('../util/aiChat/service');
const { createManifest } = require('../src/features/aiChat');

const day = 86400000;
const signal = new AbortController().signal;
const allow = () => true;
const settings = { enabled: true, memoryEnabled: true, learningEnabled: true,
    primaryModel: 'primary', fallbackModel: 'cheap', monthlyUsd: 8, contextLimit: 30,
    chatTrigger: 'auto', idleMinutes: 30, cleanupDays: 7 };
function fixture(t) {
    const data = { 'guild-1': { channels: ['2'], modes: {}, memories: [],
        learningOptions: { 2: { ...require('../util/aiChat/learningOptions').defaults } } } };
    const store = {
        async read(key) { return structuredClone(data[key]); },
        async update(key, fn) { return data[key] = fn(structuredClone(data[key])); }
    };
    let time = day, serial = 0;
    const now = () => time;
    const client = new EventEmitter();
    client.user = { id: '9' };
    const messages = new Map(), requests = [], fetched = [], tasks = [];
    const channel = { guildId: '1', id: '2', type: ChannelType.GuildText,
        guild: { members: { me: {} }, roles: { everyone: {} } }, permissionsFor: () => ({ has: allow }),
        messages: { fetch: async options => {
            assert.equal(options.cache, false);
            assert.equal(options.force, true);
            fetched.push(options.message);
            return messages.get(options.message);
        } } };
    client.channels = { cache: new Map([['2',channel]]) };
    const aiChat = { ...settings };
    const ctx = { client, signal, store: { aiChat: store }, config: { startup: { aiChat },
        commands: { about: { provider: '4' } }, emoji: {}, embed: { color: {} }, log: {} },
    scheduler: {
        register(job) { tasks.push(job); return { stop() { job.stopped = true; } }; },
        scheduleDeadline() { return { reschedule() {}, stop() {} }; }
    } };
    const price = { maximum: 100, input: 1, cached: 0, output: 1 };
    const live = { guilds: ['1'], now, group: true, prices: { primary: price, cheap: price }, maximum: 500,
        authorize: ({ author }) => ['4','5'].includes(author), estimate: () => ({ maximum: 500 }),
        request: async job => {
            requests.push(job);
            assert.equal(job.model, 'cheap');
            const calls = await f.respond(job);
            return { calls, usage: { input: 2, output: 1, cached: 0, reasoning: 0 } };
        } };
    const service = createService(ctx, live);
    t.after(() => service.stop());
    const make = () => createLearning({ settings: aiChat, guild: '1', client, store, service, ...live, usable: allow, excluded: [] });
    function message(author = '4', content = '週五舉行甜點大會') {
        const m = { id: String(++serial), author: { id: author }, guildId: '1', channelId: '2', content, channel };
        messages.set(m.id,m);
        return m;
    }
    const f = { data, service, live, ctx, make, requests, fetched, tasks, messages, channel, message, aiChat,
        advance: n => { time += n; }, state: () => data['guild-1'], batch: () => data['guild-1'].learning['2'],
        respond: () => [{ name: 'createMemory', id: 'a', args: { summary: '甜點大會在週五', source: 's0', category: 'culture' } }],
        async fill(n, author) {
            for (let i = 0; i < n; i++) await f.learn.collect(message(author), signal, () => false);
        } };
    f.learn = make();
    return f;
}

test('I 排程臨界值與表情、貼圖、敏感資料篩選', () => {
    for (const [count,time,ok] of [[99,0,false],[100,0,true],[19,day,false],[20,day-1,false],[20,day,true],[100,day,true]]) {
        assert.equal(ready({ items: Array(count), since: 0 },time),ok);
    }
    const msg = { author: {}, content: '<:pudding:1234567890>🍮' };
    assert.equal(extract(msg), ':pudding:🍮');
    assert.equal(extract({ author: {}, stickers: new Map([['1',{ name: '晚安' }]]) }), '晚安');
    for (const patch of [{ editedTimestamp: 1 }, { content: '密碼123' }, { author: { bot: true } },
        { content: 'https://example.org' },{ content: '我的名字是某某' }]) assert.equal(extract({ ...msg,...patch }),undefined);
});

test('I 第一輪僅保存定位，重新啟動保留，改為 active 不補學，清除排隊定位', async t => {
    const f = fixture(t);
    await f.learn.sync();
    await f.fill(100);
    await f.make().sync();
    assert.equal(f.batch().items.length,100);
    assert.equal(f.fetched.length,0);
    assert.equal(f.requests.length,0);
    assert.deepEqual(Object.keys(f.batch().items[0]).sort(), ['author','message','public']);
    assert.doesNotMatch(JSON.stringify(f.data), /甜點/);
    await f.service.access.mode('1','4','live');
    await f.fill(2);
    assert.equal(f.batch().items.length,0);
    await f.fill(1,'5');
    f.batch().mode = 'collect';
    await f.make().sync();
    assert.equal(f.batch().items.length,0);
    await f.service.access.channel('1','2',false);
    assert.equal(f.batch(),undefined);
});

test('I 首次依啟用時間，成功後清除定位，獨立來源強化、撤銷重算及向量失效', async t => {
    const f = fixture(t);
    await f.learn.sync();
    f.advance(day);
    await f.fill(20);
    f.messages.delete('2');
    await f.learn.tick({ signal });
    assert.equal(f.fetched.length,20);
    assert.equal(f.batch().items.length,0);
    const first = f.state().memories[0];
    assert.equal(first.confidence,1/3);
    assert.equal(first.shared,false);
    assert.equal(f.requests.length,1);
    first.vector = { revision: first.version };
    await f.fill(20,'5');
    await f.learn.tick({ signal });
    assert.equal(f.requests.length,1);
    f.advance(day);
    await f.learn.tick({ signal });
    assert.equal(f.state().memories.length,1);
    assert.equal(f.state().memories[0].confidence,2/3);
    assert.equal(f.state().memories[0].vector,undefined);
    await f.service.access.erase('1','4');
    assert.equal(f.state().memories[0].confidence,1/3);
    assert.ok(Object.values(f.data.ledger.entries).every(e => e.kind === 'learn' && e.count && !e.pending));
});

test('I 關閉、暫停、未授權、編輯及進行中撤銷不回寫', async t => {
    const f = fixture(t);
    await f.learn.sync();
    await f.fill(1,'8');
    await f.service.pause('kind-learn',true);
    await f.fill(1);
    assert.equal(f.batch().items.length,0);
    await f.service.pause('kind-learn',false);
    await f.fill(20);
    f.advance(day);
    f.respond = async () => {
        await f.learn.discard(null,new Set(['3']));
        return [{ name: 'createMemory', id: 'a', args: { source: 's0', summary: '不可復活' } }];
    };
    await f.learn.tick({ signal });
    assert.equal(f.state().memories.length,0);
    assert.equal(f.batch().items.length,19);
    f.aiChat.learningEnabled = false;
    await f.make().sync();
    assert.equal(f.batch(),undefined);
});

test('I 備援故障保留進度，退避後可續做，不向聊天頻道補送', async t => {
    const f = fixture(t);
    await f.fill(100);
    const respond = f.respond;
    f.respond = () => { throw Object.assign(Error('offline'), { code: 'unavailable' }); };
    await f.learn.tick({ signal });
    assert.equal(f.batch().items.length,100);
    assert.equal(f.requests.length,1);
    f.respond = respond;
    await f.make().tick({ signal });
    assert.equal(f.requests.length,1);
    f.advance(300001);
    await f.make().tick({ signal });
    assert.equal(f.requests.length,2);
    assert.equal(f.batch().items.length,0);
    assert.equal(Object.values(f.data.ledger.entries).filter(e => e.count).length,1);
});

test('I manifest 接收、編輯、成員離開、頻道刪除及停止清理', async t => {
    const f = fixture(t);
    const manifest = createManifest(f.ctx.config,{ live: f.live });
    await manifest.start(f.ctx);
    const task = f.tasks.find(job => job.name === 'aiChat.learning');
    assert.ok(task);
    const event = (name,...args) => f.ctx.client.listeners(name)[0](...args);
    const msg = f.message();
    await event(Events.MessageCreate,msg);
    assert.equal(f.batch().items.length,1);
    await event(Events.MessageUpdate,msg,msg);
    assert.equal(f.batch().items.length,0);
    await event(Events.MessageCreate,f.message('5'));
    await event(Events.GuildMemberRemove,{ id: '5', guild: { id: '1' } });
    assert.equal(f.batch().items.length,0);
    await event(Events.ChannelDelete,f.channel);
    assert.equal(f.batch(),undefined);
    await manifest.stop(f.ctx);
    assert.ok(task.stopped);
    assert.deepEqual(f.ctx.client.eventNames(),[]);
});

test('I 受限頻道不可升級共用、獨立提及及保護衝突不覆寫', async t => {
    const f = fixture(t);
    f.channel.permissionsFor = () => ({ has: () => false });
    await f.fill(20);
    f.channel.permissionsFor = () => ({ has: allow });
    f.advance(day);
    await f.learn.tick({ signal });
    const row = f.state().memories[0];
    assert.equal(row.shared,false);
    row.pinned = true;
    await f.fill(20);
    f.advance(day);
    f.respond = () => [{ id: 'a', name: 'updateMemory', args: { source: 's0', target: row.key, summary: '衝突摘要' } }];
    await f.learn.tick({ signal });
    assert.equal(f.state().memories[0].summary,row.summary);
    assert.equal(f.state().memories[0].version,1);
    await f.service.access.channel('1','2',false);
    f.advance(31*day);
    await f.service.memory.sweep('1',allow);
    assert.equal(f.state().memories.length,0);
});

test('I 本機進度寫入暫時失敗僅重試寫入，未結支出防重送', async t => {
    const f = fixture(t);
    await f.fill(20);
    f.advance(day);
    const store = f.ctx.store.aiChat;
    const update = store.update;
    let failed = false;
    store.update = (key,fn) => {
        if (!failed && key === 'guild-1') {
            failed = true;
            throw Error('disk');
        }
        return update(key,fn);
    };
    await f.learn.tick({ signal });
    assert.equal(failed,true);
    assert.equal(f.requests.length,1);
    assert.equal(f.batch().items.length,0);
    assert.equal(f.state().memories.length,1);
    await f.fill(20);
    f.advance(day);
    Object.values(f.data.ledger.entries)[0].pending = true;
    await f.learn.tick({ signal });
    assert.equal(f.requests.length,1);
    assert.equal(f.batch().items.length,20);
});

test('I 同作者洗頻不加分，合格糾正保留版本，低價值自然淡忘', async t => {
    const f = fixture(t);
    for (let i = 0; i < 2; i++) {
        await f.fill(20);
        f.advance(day);
        await f.learn.tick({ signal });
    }
    const first = f.state().memories[0];
    assert.equal(first.confidence,1/3);
    assert.equal(first.version,1);
    f.respond = () => [{ id: 'a', name: 'updateMemory', args: { source: 's0', target: first.key, summary: '改為週二', category: 'culture' } }];
    await f.fill(20);
    f.advance(day);
    await f.learn.tick({ signal });
    assert.equal(f.state().memories[0].summary,'改為週二');
    assert.equal(f.state().memories[0].version,2);
    f.advance(300*day);
    await f.service.memory.sweep('1',allow);
    assert.equal(f.state().memories.length,0);
});

test('I 媒體須另開啟且明確標記才提供附件工具，預覽不傳網址，定位不含原檔', async t => {
    const f = fixture(t);
    await f.learn.sync();
    const attachment = { contentType: 'text/plain', name: 'a.txt', url: 'https://cdn.discordapp.com/attachments/1/2/a.txt', size: 3 };
    const upload = async tagged => {
        const msg = f.message('4', tagged ? '<@9>' : '');
        msg.attachments = new Map([['1',attachment]]);
        msg.mentions = { users: new Set(['9']) };
        await f.learn.collect(msg,signal,() => false);
    };
    f.state().learningOptions[2].tagged = false;
    await upload(true);
    f.state().learningOptions[2].tagged = true;
    await upload(false);
    assert.equal(f.batch().items.length,0);
    await upload(true);
    const link = f.message('4','https://example.org');
    link.embeds = [{ url: link.content, title: '群組活動' }];
    await f.learn.collect(link,signal,() => false);
    await f.fill(18);
    assert.equal(f.batch().items.length,20);
    assert.doesNotMatch(JSON.stringify(f.batch()),/https|群組活動|txt/);
    f.advance(day);
    await f.learn.tick({ signal });
    const req = f.requests[0];
    assert.match(req.messages[1].content,/群組活動/);
    assert.doesNotMatch(req.messages[1].content,/https|txt/);
    assert.ok(req.tools.some(tool => tool.function.name === 'readAttachment'));
});

test('I 自訂 3 則或 10 分鐘至少 1 則，保留起點、成功重置且空批次不送判', async t => {
    const f = fixture(t);
    await f.learn.sync();
    await f.fill(2);
    f.advance(599999);
    Object.assign(f.aiChat, { learningMessageCount: 3, learningIntervalMinutes: 10, learningMinMessages: 1 });
    const restarted = f.make();
    await restarted.tick({ signal });
    assert.equal(f.requests.length, 0);
    f.advance(1);
    await restarted.tick({ signal });
    assert.equal(f.requests.length, 1);
    await f.fill(1);
    await restarted.tick({ signal });
    assert.equal(f.requests.length, 1);
    await f.fill(2);
    await restarted.tick({ signal });
    assert.equal(f.requests.length, 2);
    f.advance(600000);
    await restarted.tick({ signal });
    assert.equal(f.requests.length, 2);
});

test('J.1 還原隔離保留指令，不啟動排程或監聽。排程註冊中斷回滾', async t => {
    const f = fixture(t);
    const create = () => createManifest(f.ctx.config, { live: f.live });
    const normal = create();
    f.ctx.config.startup.aiChat.recoveryHold = true;
    const held = create();
    assert.equal(held.commands.length, normal.commands.length);
    assert.deepEqual(held.intents, [require('discord.js').GatewayIntentBits.Guilds]);
    const before = f.ctx.client.eventNames();
    await held.start(f.ctx);
    assert.equal(f.tasks.length, 0);
    assert.deepEqual(f.ctx.client.eventNames(), before);
    await held.stop(f.ctx);
    f.ctx.config.startup.aiChat.recoveryHold = false;
    const register = f.ctx.scheduler.register;
    f.ctx.scheduler.register = job => {
        if (job.name === 'aiChat.learning') throw Error('registration');
        return register(job);
    };
    await assert.rejects(normal.start(f.ctx), /registration/);
    assert.ok(f.tasks[0].stopped);
    assert.deepEqual(f.ctx.client.eventNames(), before);
    await normal.stop(f.ctx);
});

test('面板允許未提及的附件時可單獨學習檔案，不帶入已關閉的文字類別', async t => {
    const f = fixture(t);
    Object.assign(f.state().learningOptions[2], { text: false, tagged: false, untagged: true });
    f.aiChat.learningMessageCount = 1;
    await f.learn.sync();
    await f.fill(1);
    const msg = f.message('4','不應傳給模型');
    msg.attachments = new Map([['1',{ contentType: 'image/png', proxyURL: 'https://example.org/file' }]]);
    await f.learn.collect(msg,signal,() => false);
    assert.equal(f.batch().items.length,1);
    await f.learn.tick({ signal });
    assert.doesNotMatch(JSON.stringify(f.requests[0].messages), /不應傳給模型|example\.org/);
    assert.ok(f.requests[0].tools.some(tool => tool.function.name === 'analyzeImage'));
});

test('舊頻道不自動擴大範圍，停用後不再建立批次', async t => {
    const f = fixture(t);
    delete f.state().learningOptions;
    await f.learn.sync();
    await f.fill(1);
    assert.equal(f.state().learning?.[2],undefined);
    f.state().learning = { 2: { mode: 'active', since: 0, items: [] } };
    const link = f.message('4','https://example.org');
    link.embeds = [{ url: link.content, title: '群組活動' }];
    await f.learn.collect(link,signal,() => false);
    await f.fill(1);
    assert.equal(f.batch().items.length,1);
    f.state().learningOptions = { 2: { enabled: false } };
    await f.learn.sync();
    await f.fill(1);
    assert.equal(f.batch(), undefined);
});

test('J.1.7 三來源全關或舊版總開關停用時不累積，其他頻道的僅提及不影響本頻道', async t => {
    const f = fixture(t);
    for (const options of [{ text: false, tagged: false, untagged: false }, { enabled: false, text: true, tagged: true }]) {
        f.state().learningOptions[2] = options;
        await f.learn.sync();
        await f.fill(1);
        assert.equal(f.state().learning?.[2],undefined);
    }
    f.state().chatTriggers = { 3: 'mention', 2: 'auto' };
    f.state().learningOptions[2] = { text: true, tagged: false, untagged: false };
    await f.learn.sync();
    await f.fill(1);
    assert.equal(f.batch().items.length,1);
});

const tone = require('../util/aiChat/tone');
test('J.1.11 只學授權後正文，跨批重啟、語意區分、撤銷與淡忘', async t => {
    const f = fixture(t);
    f.aiChat.learningMessageCount = 1;
    const post = async () => f.learn.collect(f.message('4','確實好看！'),signal,() => false);
    await post();
    f.data['grant-1'] = { channels: ['2'], users: ['4'], toneUsers: ['4'] };
    await f.learn.tick({ signal });
    assert.equal(f.state().tones,undefined);
    f.respond = () => [{ name: 'observeTone', id: 't', args: { terms: [
        { word: '確實', sense: '認同', sources: ['s0','s0','s2'] },
        { word: '亂寫', sense: '認同', sources: ['s0'] }
    ] } }];
    for (let i = 0; i < 3; i++) {
        f.advance(day);
        await post();
        await f.make().tick({ signal });
        assert.equal(f.batch().items.length,0);
        assert.equal(!!tone.hint(f.state(),'2',f.live.now()),i === 2);
    }
    const state = f.state(), at = f.live.now();
    assert.equal(f.requests.length,4);
    assert.deepEqual(tone.summary(state,'2',at).phrases,['認同「確實」']);
    assert.doesNotMatch(JSON.stringify(state.tones),/確實好看|亂寫/);
    assert.equal(tone.hint(state,'3',at),'');
    const row = state.tones[2].rows[0];
    assert.equal(tone.weight(row,at + 90*day),1);
    assert.equal(tone.weight(row,at + 135*day),0.5);
    assert.equal(tone.hint(state,'2',at + 180*day),'');
    await f.learn.discard(null,new Set(['4']));
    assert.equal(tone.hint(f.state(),'2',at),'');
    await f.service.access.mode('1','4','live');
    assert.deepEqual(f.state().tones[2].rows,[]);
});

test('J.1.11 語氣重置不干擾在途知識收錄，停用期間不補學', async t => {
    const f = fixture(t);
    f.data['grant-1'] = { channels: ['2'], users: ['4'], toneUsers: ['4'] };
    f.aiChat.learningMessageCount = 1;
    await f.fill(1);
    const original = f.respond;
    f.respond = () => {
        tone.configure(f.state(),'2',true);
        return original();
    };
    await f.learn.tick({ signal });
    assert.equal(f.state().memories.length,1);
    assert.deepEqual(f.state().tones[2].rows,[]);
    tone.configure(f.state(),'2',false);
    await f.fill(1);
    tone.configure(f.state(),'2',false);
    f.respond = original;
    await f.learn.tick({ signal });
    assert.equal(f.requests[1].tools.some(t => t.function.name === 'observeTone'),false);
});

test('J.1.11 去重、洗頻、過濾攻擊與同詞不同義', () => {
    const state = { channels: ['2'], learningOptions: { 2: { text: true } } };
    const add = (time,message,sense) => tone.merge(state,'2',new Map([['s0',{
        author: '4', message, time, body: '好喔去死', tone: true
    }]]),['好喔','去死'].map(word => ({ word,sense,sources: ['s0'] })),time);
    add(day,'1','認同');
    add(day+1,'2','認同');
    add(day+60000,'1','認同');
    add(day+120000,'3','認同');
    add(day+240000,'4','開玩笑');
    assert.deepEqual(state.tones[2].rows.filter(r => r.word).map(r => [r.word,r.sources.length]),[['好喔',2],['好喔',1]]);
});
