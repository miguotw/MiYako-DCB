'use strict';

// 只有 Discord 明確回報頻道或訊息已不存在，才可繼續重建或清除本機紀錄。
function missingDiscordResource(error) {
    if ([10003, 10008].includes(Number(error?.code))) return null;
    throw error;
}

module.exports = { missingDiscordResource };
