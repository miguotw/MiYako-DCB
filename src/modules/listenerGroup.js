'use strict';

function createListenerGroup(client) {
    const listeners = [];
    function stop() {
        for (const [event, listener] of listeners.splice(0)) client.off(event, listener);
    }
    function on(event, listener) {
        listeners.push([event, listener]);
        try {
            client.on(event, listener);
        } catch (error) {
            stop();
            throw error;
        }
    }
    return { on, stop };
}

module.exports = { createListenerGroup };
