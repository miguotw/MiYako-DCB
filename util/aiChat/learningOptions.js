'use strict';

const defaults = Object.freeze({ enabled: true, text: true, tagged: true, untagged: false });
function optionsFor(state, channel) {
    // 舊頻道只有已啟用的文字批次可繼續，不因升級自動擴大附件或預覽範圍。
    return state.learningOptions?.[channel] ?? {
        enabled: state.learning?.[channel]?.mode === 'active', text: true, previews: false, tagged: false, untagged: false
    };
}

module.exports = { defaults, optionsFor };
