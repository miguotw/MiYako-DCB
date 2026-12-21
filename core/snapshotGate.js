const { setTimeout: delay } = require('node:timers/promises');

// 等到完整操作結束才進入快照，等待期間仍允許既有操作發出下一筆 repository 請求。
function createSnapshotGate() {
    let active = 0;
    let barrier;

    function track(operation) {
        return async (...args) => {
            while (barrier) await barrier;
            active++;
            try { return await operation(...args); }
            finally { active--; }
        };
    }

    async function snapshot(signal, copy) {
        while (active || barrier) await delay(25, undefined, { signal });
        signal.throwIfAborted();
        const { promise, resolve } = Promise.withResolvers();
        barrier = promise;
        try { return await copy(); }
        finally {
            barrier = undefined;
            resolve();
        }
    }

    return { track, snapshot };
}

function trackScheduler(scheduler, gate) {
    const wrap = register => options => register({
        ...options,
        run: options.name === 'backup.r2' || typeof options.run !== 'function' ? options.run : gate.track(options.run)
    });
    return { ...scheduler, register: wrap(scheduler.register), scheduleDeadline: wrap(scheduler.scheduleDeadline) };
}

module.exports = { createSnapshotGate, trackScheduler };
