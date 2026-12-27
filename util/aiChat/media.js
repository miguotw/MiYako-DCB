'use strict';

const diag = require('./diagnostics');

function capture(message) {
    const files = [];
    for (const file of message.attachments?.values() ?? []) {
        const type = file.contentType?.split(';')[0] ?? '';
        if (/^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm|quicktime))$/.test(type)) {
            files.push({ image: true, url: file.proxyURL });
        } else if (/^(text\/|application\/(json|javascript|octet-stream)$)/.test(type)
            && /\.(txt|md|markdown|json|csv|js|ts|py|java|go|c|cpp|rs|css|html|xml|ya?ml|sh|sql)$/i.test(file.name)) {
            files.push({ image: false, url: file.url, size: file.size });
        }
    }
    const previews = (message.embeds ?? []).filter(e => e.url && message.content.includes(e.url))
        .slice(0, 3).map(e => [e.title, e.description].filter(Boolean).join(' ').slice(0, 500));
    return { files, previews };
}

function createReader({ http, settings, clean, guard }) {
    let remaining = settings.documentLimit, pictures = settings.imageLimit;
    const read = new Set();
    let truncated = false;
    async function download(file, signal) {
        const url = new URL(file.url);
        if (url.origin !== (file.image ? 'https://media.discordapp.net' : 'https://cdn.discordapp.com')
            || url.username || url.password || !/^\/attachments\/\d+\/\d+\/[^/]+$/.test(url.pathname)) throw Error('source');
        if (file.image) {
            for (const [key, value] of Object.entries({ format: 'png', width: '512', height: '512', animated: 'false' })) {
                url.searchParams.set(key, value);
            }
        }
        const maxContentLength = file.image ? 524288 : remaining * 4 + 4;
        const { data, headers } = await http.get(url.href, { signal, responseType: 'arraybuffer', maxRedirects: 0,
            maxContentLength, headers: { Range: 'bytes=0-' + (maxContentLength - 1) } });
        const buf = Buffer.from(data);
        if (buf.length > maxContentLength) throw Error('size');
        if (file.image) {
            if (headers['content-type'] !== 'image/png' || buf.length < 45 ||
                buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || buf.includes('acTL')
                || buf.readUInt32BE(16) > 512 || buf.readUInt32BE(20) > 512 || !buf.includes('IEND')) throw Error('preview');
            return buf;
        }
        const partial = file.size > buf.length;
        const text = new TextDecoder('utf-8', { fatal: true }).decode(buf, { stream: partial });
        if (/[\x00-\x08\x0e-\x1f]/.test(text)) throw Error('binary');
        const chars = Array.from(text);
        truncated ||= partial || chars.length > remaining;
        const part = chars.slice(0, remaining);
        remaining -= part.length;
        return clean(part.join(''));
    }
    return {
        truncated: () => truncated,
        async readFiles(item, image, signal) {
            const images = [], texts = [];
            let unavailable = false;
            for (const file of item.files) {
                if (file.image !== image || read.has(file)) continue;
                if (image ? !pictures : !remaining) {
                    if (!image) truncated = true;
                    break;
                }
                read.add(file);
                await guard(signal);
                try {
                    const value = await download(file, signal);
                    if (image) {
                        pictures--;
                        images.push(value);
                    } else texts.push(value);
                } catch (error) {
                    diag.warn('附件讀取失敗', error);
                    unavailable = true;
                }
                await guard(signal);
            }
            return { images, texts, truncated, unavailable };
        }
    };
}

module.exports = { capture, createReader };
