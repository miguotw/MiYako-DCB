'use strict';

// 一批全部結束才往下讀，取消或壞檔都不留下未等待的讀取。
async function* scanOwners(ids, read, signal) {
    const batchSize = 8;
    for (let i = 0; i < ids.length; i += batchSize) {
        signal?.throwIfAborted();
        const batch = ids.slice(i, i + batchSize);
        const results = await Promise.allSettled(batch.map(async id => read(id)));
        signal?.throwIfAborted();
        for (const [index, result] of results.entries()) {
            if (result.status === 'rejected') throw result.reason;
            yield [batch[index], result.value];
        }
    }
}

module.exports = { scanOwners };
