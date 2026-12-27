const path = require('node:path');
const { PROJECT_ROOT } = require('./config');
const { createJsonRepository } = require('./jsonRepository');

/** 建立 runtime 唯一的持久層入口；factory 本身不做 I/O，方便 deploy 離線建 catalog。 */
function createStoreRegistry({ gate, dataRoot = path.join(PROJECT_ROOT, 'runtime', 'data') } = {}) {
    function repository(options) {
        const source = createJsonRepository(options);
        if (!gate) return source;
        const wrapped = { ...source };
        for (const key of ['read', 'write', 'update', 'listKeys']) wrapped[key] = gate.track(source[key]);
        return Object.freeze(wrapped);
    }
    return Object.freeze({
        ...(gate && { snapshot: (signal, copy) => gate.snapshot(signal, () => copy(dataRoot)) }),
        aiContext: createJsonRepository({ directory: dataRoot === path.join(PROJECT_ROOT, 'runtime', 'data')
            ? path.join(PROJECT_ROOT, 'runtime', 'cache', 'ai-context') : path.join(dataRoot, '.ai-context') }),
        aiChat: repository({ directory: path.join(dataRoot, 'ai-chat'), schemaVersion: 1 }),
        packageTracking: repository({ directory: path.join(dataRoot, 'package-tracking'), schemaVersion: 1 }),
        gameCheckIn: repository({ directory: path.join(dataRoot, 'game-check-in'), schemaVersion: 1 }),
        dataCollection: repository({ directory: path.join(dataRoot, 'data-collection'), schemaVersion: 1 }),
        raffle: repository({ directory: path.join(dataRoot, 'raffle'), schemaVersion: 1 }),
        temporaryVoice: repository({ directory: path.join(dataRoot, 'temporary-voice'), schemaVersion: 1 }),
        twitchStream: repository({ directory: path.join(dataRoot, 'twitch'), schemaVersion: 1 }),
        musicQueue: repository({ directory: path.join(dataRoot, 'music', 'queues'), schemaVersion: 1 }),
        musicPanel: repository({ directory: path.join(dataRoot, 'music', 'panels'), schemaVersion: 1 })
    });
}

module.exports = { createStoreRegistry };
