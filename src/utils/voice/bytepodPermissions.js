const { OverwriteType, PermissionFlagsBits } = require('discord.js');
const logger = require('../logger');

const OWNER_PERMISSIONS = { Connect: true, ManageChannels: true, MoveMembers: true };

function getPodState(channel) {
    const cache = channel.permissionOverwrites.cache;
    const isLocked = cache.get(channel.guild.id)?.deny.has(PermissionFlagsBits.Connect);
    const whitelist = [];
    const coOwners = [];
    for (const overwrite of cache.values()) {
        if (overwrite.type !== OverwriteType.Member) continue;
        if (overwrite.allow.has(PermissionFlagsBits.ManageChannels)) coOwners.push(overwrite.id);
        else if (overwrite.allow.has(PermissionFlagsBits.Connect)) whitelist.push(overwrite.id);
    }
    return { isLocked, limit: channel.userLimit, whitelist, coOwners };
}

async function transferPodPermissions(channel, oldOwnerId, newOwnerId, updateOwner) {
    // Capture the pod configuration before changing ownership.
    const { isLocked, limit, whitelist, coOwners } = getPodState(channel);
    const overwrites = channel.permissionOverwrites;
    const oldOwnerHadConnect = overwrites.cache.get(oldOwnerId)?.allow.has(PermissionFlagsBits.Connect);

    // Fail closed: remove the old owner's management permissions (one retry) before the DB
    // owner changes or the new owner is granted anything, so two users never manage the pod.
    const revokeOldOwner = () => overwrites.edit(oldOwnerId, {
        // Keep the previous owner's whitelist access when removing their management permissions.
        ...(oldOwnerHadConnect && { Connect: true }),
        ManageChannels: null,
        MoveMembers: null
    });
    try {
        await revokeOldOwner();
    } catch (error) {
        logger.warn(`Old BytePod owner permission edit failed, retrying once: ${error.message}`);
        await revokeOldOwner();
    }
    try {
        await updateOwner();
    } catch (error) {
        // DB ownership is unchanged, so give the old owner their management permissions back.
        await overwrites.edit(oldOwnerId, OWNER_PERMISSIONS).catch(restoreError =>
            logger.warn(`Failed to restore BytePod owner permissions for ${oldOwnerId}: ${restoreError.message}`));
        throw error;
    }
    await overwrites.edit(newOwnerId, OWNER_PERMISSIONS);

    // Restore permissions only when the cache shows a change or an incomplete co-owner grant.
    for (const [ids, permissions] of [[whitelist, { Connect: true }], [coOwners, OWNER_PERMISSIONS]]) {
        const required = Object.keys(permissions).map(key => PermissionFlagsBits[key]);
        for (const id of ids) {
            if (id === oldOwnerId || id === newOwnerId) continue;
            const overwrite = overwrites.cache.get(id);
            if (overwrite && required.every(bit => overwrite.allow.has(bit) && !overwrite.deny.has(bit))) continue;
            try {
                await overwrites.edit(id, permissions);
            } catch (error) {
                logger.warn(`Failed to preserve BytePod permissions for ${id}: ${error.message}`);
            }
        }
    }

    const everyone = overwrites.cache.get(channel.guild.id);
    if (Boolean(everyone?.deny.has(PermissionFlagsBits.Connect)) !== Boolean(isLocked)
        || everyone?.allow.has(PermissionFlagsBits.Connect)) {
        try {
            await overwrites.edit(channel.guild.id, { Connect: isLocked ? false : null });
        } catch (error) {
            logger.warn(`Failed to preserve BytePod lock state: ${error.message}`);
        }
    }
    if (channel.userLimit !== limit) {
        try {
            await channel.setUserLimit(limit);
        } catch (error) {
            logger.warn(`Failed to preserve BytePod user limit: ${error.message}`);
        }
    }
}

module.exports = { getPodState, OWNER_PERMISSIONS, transferPodPermissions };
