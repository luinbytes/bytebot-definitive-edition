const { ButtonStyle } = require('discord.js');
const { buttonRow, textModal } = require('../utils/voice/controlBuilders');
const embeds = require('../utils/embeds');

const FIELD_LIMIT = 1024;

// Mentions joined for an embed field, cut short with a "+N more" count to stay inside Discord's field limit.
function mentionList(ids) {
    if (!ids.length) return 'None';
    let value = '';
    for (let i = 0; i < ids.length; i++) {
        const next = (value ? `${value}, ` : '') + `<@${ids[i]}>`;
        const rest = ids.length - i - 1;
        const suffix = rest ? `, +${rest} more` : '';
        if (next.length + suffix.length > FIELD_LIMIT) return `${value} +${ids.length - i} more`;
        value = next;
    }
    return value;
}

function getControlPanel(channelId, isLocked = false, userLimit = 0, whitelist = [], coOwners = []) {
    const embed = embeds.success(
        'BytePod Controls',
        'Manage your voice channel using the buttons below.\n\n' +
        '🔒 **Lock/Unlock**: Prevent others from joining.\n' +
        '👋 **Un/Whitelist**: Allow specific users to join (bypasses lock).\n' +
        '👥 **Co-Owner**: Grant another user control over this Pod.\n' +
        '🔢 **Limit**: Set a user limit.\n' +
        '🚫 **Kick**: Remove a user from the channel.\n'
    )
        .addFields(
            { name: 'Status', value: isLocked ? '🔒 **Locked**' : '🔓 **Open**', inline: true },
            { name: 'Limit', value: userLimit === 0 ? '∞' : `${userLimit}`, inline: true },
            { name: 'Whitelisted', value: mentionList(whitelist), inline: false },
            { name: 'Co-Owners', value: mentionList(coOwners), inline: false }
        );

    const row1 = buttonRow('bytepod_', [
        ['toggle_lock', isLocked ? 'Unlock' : 'Lock', isLocked ? '🔓' : '🔒',
            isLocked ? ButtonStyle.Success : ButtonStyle.Secondary],
        ['whitelist_menu_open', 'Whitelist', '👋', ButtonStyle.Primary],
        ['coowner_menu_open', 'Co-Owner', '👥', ButtonStyle.Secondary]
    ]);
    const row2 = buttonRow('bytepod_', [
        ['rename', 'Rename', '✏️', ButtonStyle.Secondary],
        ['limit', 'Limit', '🔢', ButtonStyle.Secondary],
        ['kick_menu_open', 'Kick', '🚫', ButtonStyle.Danger]
    ]);

    return { embeds: [embed], components: [row1, row2] };
}

function getRenameModal() {
    return textModal('bytepod_rename_modal', 'Rename BytePod', 'bytepod_rename_input', 'New Channel Name', 100);
}

function getLimitModal() {
    return textModal('bytepod_limit_modal', 'Set User Limit', 'bytepod_limit_input', 'User Limit (0 = Unlimited)', 2);
}

function getReclaimRow(channelId, requesterId, decision = false) {
    const suffix = `_${channelId}_${requesterId}`;
    return buttonRow('bytepod_reclaim_', decision ? [
        [`accept${suffix}`, 'Accept', '✅', ButtonStyle.Success],
        [`deny${suffix}`, 'Deny', '❌', ButtonStyle.Danger]
    ] : [[`request${suffix}`, 'Request Ownership Back', '👑', ButtonStyle.Primary]]);
}

module.exports = { getControlPanel, getRenameModal, getLimitModal, getReclaimRow };
