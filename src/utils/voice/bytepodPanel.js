const { getControlPanel } = require('../../components/bytepodControls');
const { getPodState } = require('./bytepodPermissions');

/**
 * Post the BytePod control panel in the pod's own text chat, reflecting the channel's current
 * overwrites. The owner is left out of the whitelist and co-owner lists. `extra` is merged into
 * the message, so callers can add a greeting; its embeds go before the panel's.
 */
function sendControlPanel(channel, ownerId, extra = {}) {
    const { isLocked, limit, whitelist, coOwners } = getPodState(channel);
    const { embeds, components } = getControlPanel(
        channel.id,
        isLocked,
        limit,
        whitelist.filter(id => id !== ownerId),
        coOwners.filter(id => id !== ownerId)
    );
    return channel.send({ ...extra, embeds: [...(extra.embeds || []), ...embeds], components });
}

module.exports = { sendControlPanel };
