const { FileBuilder, TextDisplayBuilder } = require('discord.js');

const MAX_MESSAGE_TEXT_LENGTH = 4000;

function addTextDisplaysWithOverflow(card, texts, reservedLength, fileName) {
    const totalLength = texts.reduce((length, text) => length + text.length, reservedLength);
    if (totalLength <= MAX_MESSAGE_TEXT_LENGTH) {
        card.addTextDisplayComponents(...texts.map(text => new TextDisplayBuilder().setContent(text)));
        return [];
    }

    // 同一則訊息的所有 Text Display 共用 4,000 字元上限。
    card.addFileComponents(new FileBuilder().setURL(`attachment://${fileName}`));
    return [{ name: fileName, attachment: Buffer.from(texts.join('\n\n'), 'utf8') }];
}

module.exports = { MAX_MESSAGE_TEXT_LENGTH, addTextDisplaysWithOverflow };
