const { eq } = require('drizzle-orm');
const { db } = require('../../database');
const { bytepods } = require('../../database/schema');
const { getControlPanel } = require('../../components/bytepodControls');
const { getPodState } = require('./bytepodPermissions');
const logger = require('../logger');

/** The panel for the channel's current overwrites, with the owner left out of the whitelist and co-owner lists. */
function panelPayload(channel, ownerId, isLocked) {
    const state = getPodState(channel);
    return getControlPanel(
        isLocked ?? state.isLocked,
        state.limit,
        state.whitelist.filter(id => id !== ownerId),
        state.coOwners.filter(id => id !== ownerId)
    );
}

/**
 * Post the BytePod control panel in the pod's own text chat. `extra` is merged into the message, so callers can add a greeting; its embeds go before the panel's.
 */
function sendControlPanel(channel, ownerId, extra = {}) {
    const { embeds, components } = panelPayload(channel, ownerId);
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

module.exports = { panelPayload, sendControlPanel, replaceControlPanel, postPanelForNewOwner };
