'use strict';

const test = require('node:test');

function muteConsole() {
    const mocks = [];
    test.before(() => {
        for (const method of ['log', 'error']) {
            mocks.push(test.mock.method(console, method, () => {}).mock);
        }
    });
    test.after(() => mocks.forEach(mock => mock.restore()));
}

module.exports = { muteConsole };
