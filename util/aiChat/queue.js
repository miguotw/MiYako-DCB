'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');

function createQueue({ now = Date.now, parallel = 2, capacity = 20, rpm = 30 } = {}) {
    const pending = [];
    const active = new Set();
    const starts = [];
    let closed = false;

    function pump() {
        while (!closed && active.size < parallel && pending.length) {
            const index = pending.findIndex(job => !job.background || ![...active].some(a => a.background));
            if (index < 0) return;
            const [job] = pending.splice(index, 1);
            active.add(job);
            job.done = Promise.resolve().then(() => {
                job.signal.throwIfAborted();
                return job.work(job.signal);
            }).then(job.resolve, job.reject).finally(() => {
                job.dispose();
                active.delete(job);
                pump();
            });
        }
    }
    function enqueue({ signal, background = false, scopes }, work) {
        return new Promise((resolve, reject) => {
            if (closed || pending.length >= capacity) throw new Error('busy');
            const controller = new AbortController();
            const combined = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(60000)]);
            combined.throwIfAborted();
            const job = { background, scopes, work: AsyncLocalStorage.bind(work), resolve, reject, signal: combined, controller };
            function abort() {
                const index = pending.indexOf(job);
                if (index >= 0) {
                    pending.splice(index, 1);
                    reject(combined.reason);
                }
            }
            job.dispose = () => combined.removeEventListener('abort', abort);
            combined.addEventListener('abort', abort, { once: true });
            pending.push(job);
            pending.sort((a, b) => Number(a.background) - Number(b.background));
            pump();
        });
    }
    function permit() {
        const time = now();
        while (starts.length && starts[0] <= time - 60000) starts.shift();
        if (starts.length >= rpm) throw new Error('rate');
        starts.push(time);
    }
    function cancel(scope) {
        for (const job of [...pending, ...active]) if (job.scopes.includes(scope)) job.controller.abort();
    }
    async function stop() {
        closed = true;
        for (const job of [...pending, ...active]) job.controller.abort();
        await Promise.all([...active].map(job => job.done));
    }
    return { enqueue, cancel, stop, permit, status: () => ({ active: active.size, pending: pending.length }) };
}

module.exports = { createQueue };
