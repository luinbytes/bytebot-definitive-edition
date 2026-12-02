const { ButtonStyle } = require('discord.js');
const { buttonRow, textModal } = require('../utils/voice/controlBuilders');
const embeds = require('../utils/embeds');

const ACTIONS = [
    ['lock', 'Lock', '🔒', ButtonStyle.Secondary],
    ['unlock', 'Unlock', '🔓', ButtonStyle.Success],
    ['hide', 'Ghost', '👻', ButtonStyle.Secondary],
    ['reveal', 'Reveal', '👁️', ButtonStyle.Success],
    ['rename', 'Rename', '✏️', ButtonStyle.Primary],
    ['claim', 'Claim', '👑', ButtonStyle.Primary],
    ['information', 'Information', 'ℹ️', ButtonStyle.Secondary],
    ['increase', 'Increase', '➕', ButtonStyle.Secondary],
    ['decrease', 'Decrease', '➖', ButtonStyle.Secondary],
    ['delete', 'Delete', '🗑️', ButtonStyle.Danger]
];

function voiceMasterInterface(channelId) {
    const rows = [ACTIONS.slice(0, 5), ACTIONS.slice(5)]
        .map(actions => buttonRow(`voicemaster:${channelId}:`, actions));
    return {
        embeds: [embeds.brand('VoiceMaster Interface', 'Manage your voice channel by using the buttons below.')],
        components: rows,
        allowedMentions: { parse: [] }
    };
}

function voiceMasterRenameModal(scopeId) {
    return textModal(`voicemaster:${scopeId}:rename-submit`, 'Rename Voice Channel', 'name', 'New channel name', 100, 1);
}

module.exports = { voiceMasterInterface, voiceMasterRenameModal };
