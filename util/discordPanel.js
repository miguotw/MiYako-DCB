'use strict';

const { MessageFlags } = require('discord.js');

function isV2Panel(message) {
    return message?.flags?.has(MessageFlags.IsComponentsV2) === true;
}

module.exports = { isV2Panel };
