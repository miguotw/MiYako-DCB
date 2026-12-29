'use strict';

const { privacy } = require('./access');

// 只有管理員已啟用的頻道才加入 runtime 集合，舊資料不因升級而擴大範圍。
function includesMember(grant, channel, user, purpose = 'users') {
    if (!user || !channel) return false;
    if (grant?.managed instanceof Set && grant.managed.has(channel)) return true;
    return Boolean(Array.isArray(grant?.channels) && grant.channels.includes(channel)
        && Array.isArray(grant.users) && grant.users.includes(user)
        && Array.isArray(grant[purpose]) && grant[purpose].includes(user));
}

function hasToneMembers(state, grant, channel) {
    return Boolean(state.enabledAt?.[channel] || (Array.isArray(grant?.toneUsers) && grant.toneUsers.some(user =>
        includesMember(grant,channel,user,'toneUsers') && privacy(state,channel,user) === 'normal')));
}

module.exports = { includesMember, hasToneMembers };
