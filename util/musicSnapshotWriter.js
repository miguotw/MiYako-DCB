function createMusicSnapshotWriter(musicRepository) {
    const states = new Map();
    async function flush(guildID) {
        const entry = states.get(guildID);
        if (!entry || !entry.dirty) return entry?.flushPromise;
        if (entry.flushPromise) {
            // 前一版失敗只拒絕該版的等待者，後續版本仍須接續寫入。
            const resume = () => flush(guildID);
            return entry.flushPromise.then(resume, resume);
        }
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = null;
        entry.dirty = false;
        const revision = entry.revision;
        const snapshot = entry.snapshot;
        entry.flushPromise = (snapshot
            ? musicRepository.saveQueue(guildID, snapshot)
            : musicRepository.deleteQueue(guildID)
        ).then(() => {
            const settled = entry.waiters.filter(waiter => waiter.revision <= revision);
            entry.waiters = entry.waiters.filter(waiter => waiter.revision > revision);
            for (const waiter of settled) waiter.resolve();
        }).catch(error => {
            const settled = entry.waiters.filter(waiter => waiter.revision <= revision);
            entry.waiters = entry.waiters.filter(waiter => waiter.revision > revision);
            for (const waiter of settled) waiter.reject(error);
            throw error;
        }).finally(() => {
            entry.flushPromise = null;
            if (!entry.dirty && !entry.timer && !entry.waiters.length) states.delete(guildID);
        });
        return entry.flushPromise;
    }
    function schedule(guildID, snapshot, { immediate = false } = {}) {
        let entry = states.get(guildID);
        if (!entry) {
            entry = {
                snapshot: null,
                timer: null,
                dirty: false,
                revision: 0,
                flushPromise: null,
                waiters: []
            };
            states.set(guildID, entry);
        }
        entry.snapshot = snapshot;
        entry.dirty = true;
        entry.revision += 1;
        const completion = new Promise((resolve, reject) => {
            entry.waiters.push({ revision: entry.revision, resolve, reject });
        });
        if (immediate) void flush(guildID).catch(() => {});
        else if (!entry.timer) {
            entry.timer = setTimeout(() => {
                entry.timer = null;
                void flush(guildID).catch(() => {});
            }, 250);
            entry.timer.unref?.();
        }
        return completion;
    }
    return { schedule, get size() { return states.size; }, flushAll: () => Promise.all([...states.keys()].map(flush)) };
}

module.exports = { createMusicSnapshotWriter };
