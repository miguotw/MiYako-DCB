const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { resolveConfigDirectory, CONFIG_FILES } = require('../core/config');

const sha256 = value => createHash('sha256').update(value).digest('hex');
const hmac = (key, value) => createHmac('sha256', key).update(value).digest();

// R2 的單次 PutObject 使用 path-style URL。bucket、prefix 和產生的檔名只含 URI 安全字元。
function signPut(r2, filename, digest, now) {
    const host = r2.accountId + '.r2.cloudflarestorage.com';
    const uri = '/' + [r2.bucket, r2.prefix, filename].join('/');
    const timestamp = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const date = timestamp.slice(0, 8);
    const scope = date + '/auto/s3/aws4_request';
    const headers = { host, 'x-amz-content-sha256': digest, 'x-amz-date': timestamp };
    const names = Object.keys(headers).join(';');
    const canonical = Object.entries(headers).map(([key, value]) => key + ':' + value + '\n').join('');
    const request = ['PUT', uri, '', canonical, names, digest].join('\n');
    const message = ['AWS4-HMAC-SHA256', timestamp, scope, sha256(request)].join('\n');
    const key = [date, 'auto', 's3', 'aws4_request'].reduce(hmac, 'AWS4' + r2.secretAccessKey);
    const signature = hmac(key, message).toString('hex');
    headers.Authorization = 'AWS4-HMAC-SHA256 Credential=' + r2.accessKeyId + '/' + scope
        + ', SignedHeaders=' + names + ', Signature=' + signature;
    return { url: 'https://' + host + uri, headers };
}

async function copyTree(source, target, signal, allowedFiles) {
    const stat = await fs.lstat(source);
    if (!stat.isDirectory()) throw new Error('來源必須是目錄');
    await fs.mkdir(target, { recursive: true, mode: 0o700 });
    const entries = await fs.readdir(source, { withFileTypes: true });
    if (allowedFiles?.some(name => !entries.some(entry => entry.name === name))) {
        throw new Error('缺少必要設定檔');
    }
    for (const entry of entries) {
        if (allowedFiles && !allowedFiles.includes(entry.name)) continue;
        if (allowedFiles && !entry.isFile()) throw new Error('設定來源必須是一般檔案');
        signal.throwIfAborted();
        const from = path.join(source, entry.name);
        const to = path.join(target, entry.name);
        if (entry.isDirectory()) await copyTree(from, to, signal);
        else if (entry.isFile()) {
            await fs.copyFile(from, to, fs.constants.COPYFILE_FICLONE);
            await fs.chmod(to, 0o600);
        } else throw new Error('不支援連結或特殊檔案');
    }
}

async function upload(http, r2, archive, filename, signal) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(archive, { signal })) hash.update(chunk);
    const signed = signPut(r2, filename, hash.digest('hex'), new Date());
    const { size } = await fs.stat(archive);
    signal.throwIfAborted();
    const data = createReadStream(archive);
    try {
        const response = await http.request({
            method: 'PUT', url: signed.url, data, signal, maxRedirects: 0,
            headers: { ...signed.headers, 'Content-Type': 'application/gzip', 'Content-Length': size }
        });
        if (response.status !== 200) throw new Error('R2 未確認寫入');
    } finally {
        data.destroy();
    }
}

async function runBackup(context, signal, { configRoot = resolveConfigDirectory(), tempRoot = os.tmpdir() } = {}) {
    const filename = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID() + '.tar.gz';
    let stage = '建立快照';
    let root;
    try {
        signal.throwIfAborted();
        root = await fs.mkdtemp(path.join(tempRoot, 'miyako-backup-'));
        const archive = path.join(root, filename);
        const tempPath = await fs.realpath(root);
        const configPath = await fs.realpath(configRoot);
        if (tempPath.startsWith(configPath + path.sep)) throw new Error('設定目錄與暫存目錄重疊');
        await context.store.snapshot(signal, async dataRoot => {
            for (const source of [configRoot, dataRoot]) {
                if (path.resolve(source) === path.parse(source).root || root.startsWith(path.resolve(source) + path.sep)) throw new Error('備份目錄重疊');
            }
            await copyTree(configRoot, path.join(root, 'config'), signal, Object.values(CONFIG_FILES));
            const target = path.join(root, 'runtime/data');
            const exists = await fs.lstat(dataRoot).catch(error => {
                if (error.code !== 'ENOENT') throw error;
                return null;
            });
            if (exists) {
                const dataPath = await fs.realpath(dataRoot);
                if (configPath === dataPath || configPath.startsWith(dataPath + path.sep)) {
                    throw new Error('設定目錄不得位於資料目錄內');
                }
                await copyTree(dataRoot, target, signal);
            } else await fs.mkdir(target, { recursive: true, mode: 0o700 });
        });
        stage = '壓縮快照';
        await context.processManager.run('tar', ['-czf', filename, 'config', 'runtime/data'], {
            cwd: root, signal, timeout: 120000, maxStderrBytes: 4096,
            env: { PATH: '/usr/bin:/bin' }
        });
        stage = '上傳至 R2 ';
        await upload(context.http, context.config.startup.backup.r2, archive, filename, signal);
        return filename;
    } catch (error) {
        // HTTP 原始錯誤可能攜帶 Authorization、完整請求或設定檔路徑。
        const status = error.response?.status;
        const detail = Number.isInteger(status) ? ' HTTP ' + status : '';
        throw new Error(signal.aborted ? '備份已取消或逾時。' : stage + '失敗。' + detail);
    } finally {
        if (root) await fs.rm(root, { recursive: true, force: true }).catch(() => {
            throw new Error('備份暫存清理失敗，請檢查主機暫存目錄。');
        });
    }
}

module.exports = { runBackup, signPut };
