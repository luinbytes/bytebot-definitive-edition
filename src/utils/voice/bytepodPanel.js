const { eq } = require('drizzle-orm');
const { db } = require('../../database');
const { bytepods } = require('../../database/schema');
const { getControlPanel } = require('../../components/bytepodControls');
const { getPodState } = require('./bytepodPermissions');
const logger = require('../logger');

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

/**
 * Post a fresh control panel for ownerId, delete the pod's previous panel so only one stays live,
 * and record the new panel's id. Resolves to the new panel message.
 */
async function replaceControlPanel(channel, ownerId, extra = {}) {
    const pod = await db.select().from(bytepods).where(eq(bytepods.channelId, channel.id)).get();
    if (pod?.panelMessageId) {
        const oldPanel = await channel.messages.fetch(pod.panelMessageId).catch(() => null);
        await oldPanel?.delete().catch(() => {});
    }
    const panelMessage = await sendControlPanel(channel, ownerId, extra);
    await db.update(bytepods)
        .set({ panelMessageId: panelMessage.id })
        .where(eq(bytepods.channelId, channel.id))
        .run();
    return panelMessage;
}

/** replaceControlPanel for after an ownership change: a failure is logged, never thrown. */
async function postPanelForNewOwner(channel, ownerId) {
    try {
        await replaceControlPanel(channel, ownerId);
    } catch (error) {
        logger.warn(`Failed to post BytePod panel for new owner in ${channel.id}: ${error.message}`);
    }
}

module.exports = { sendControlPanel, replaceControlPanel, postPanelForNewOwner };
