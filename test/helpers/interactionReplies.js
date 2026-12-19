'use strict';

function createInteractionReplies(calls) {
    return {
        calls,
        deferred: false,
        replied: false,
        async deferReply(payload) { this.deferred = true; calls.push(['deferReply', payload]); },
        async reply(payload) { this.replied = true; calls.push(['reply', payload]); return payload; },
        async editReply(payload) { this.replied = true; calls.push(['editReply', payload]); return payload; },
        async followUp(payload) { calls.push(['followUp', payload]); return payload; },
        async showModal(payload) { calls.push(['showModal', payload]); return payload; }
    };
}

// 音樂和物流的面板編輯只記錄呼叫，保留原本的回覆狀態。
function createPanelReplies(calls) {
    return {
        ...createInteractionReplies(calls),
        async editReply(payload) { calls.push(['editReply', payload]); return payload; },
        async update(payload) { calls.push(['update', payload]); return payload; }
    };
}

module.exports = { createInteractionReplies, createPanelReplies };
