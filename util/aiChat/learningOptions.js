'use strict';

const defaults = Object.freeze({ text: true, tagged: true, untagged: false });

function optionsFor(state, channel) {
    const old = state.learningOptions?.[channel];
    // 舊總開關停用時不可因仍保留的來源偏好重新開始收集。
    if (old?.enabled === false) return { text: false, tagged: false, untagged: false };
    if (!old) return { text: state.learning?.[channel]?.mode === 'active', previews: false, tagged: false, untagged: false };
    const { text, tagged, untagged, previews } = old;
    return { text: !!text, tagged: !!tagged, untagged: !!untagged, ...(previews === false ? { previews } : {}) };
}

function active(state, channel) {
    const { text, tagged, untagged } = optionsFor(state, channel);
    return text || tagged || untagged;
}

function triggerFor(state, channel) {
    return state?.chatTriggers?.[channel] ?? state?.chatTrigger ?? 'auto';
}

module.exports = { defaults, optionsFor, active, triggerFor };
