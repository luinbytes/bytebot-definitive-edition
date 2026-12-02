const { ActionRowBuilder, ButtonBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');

function buttonRow(prefix, actions) {
    return new ActionRowBuilder().addComponents(actions.map(([action, label, emoji, style]) =>
        new ButtonBuilder().setCustomId(`${prefix}${action}`).setLabel(label).setEmoji(emoji).setStyle(style)
    ));
}

function textModal(id, title, inputId, label, maxLength, minLength) {
    const input = new TextInputBuilder().setCustomId(inputId).setLabel(label)
        .setStyle(TextInputStyle.Short).setMaxLength(maxLength).setRequired(true);
    if (minLength !== undefined) input.setMinLength(minLength);
    return new ModalBuilder().setCustomId(id).setTitle(title)
        .addComponents(new ActionRowBuilder().addComponents(input));
}

module.exports = { buttonRow, textModal };
