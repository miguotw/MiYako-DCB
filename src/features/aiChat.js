'use strict';

const { createFeature } = require('./factory');
const { createService } = require('../../util/aiChat/service');

function createManifest(config) {
    return createFeature({
        name: 'aiChat',
        enabled: config.startup?.aiChat?.enabled === true,
        // 正式資料入口與 Discord 事件留待後續批次。
        initializer: (_client, context) => createService(context)
    });
}

module.exports = { createManifest };
