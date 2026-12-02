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

const MEMBER_OVERWRITE = { type: OverwriteType.Member };

// The managed keys of a member overwrite as edit options, or null when there is no overwrite.
function snapshotOverwrite(overwrite) {
    if (!overwrite) return null;
    return Object.fromEntries(Object.keys(OWNER_PERMISSIONS).map(key => {
        const bit = PermissionFlagsBits[key];
        return [key, overwrite.allow.has(bit) ? true : overwrite.deny.has(bit) ? false : null];
    }));
}

/**
 * Move BytePod management from oldOwnerId to newOwnerId. updateOwner commits the DB owner and
 * resolves true, or false when a compare-and-set finds the pod changed. Resolves true when the
 * transfer committed, false when it was rolled back to match the unchanged DB; throws after
 * rolling back when a Discord edit or the DB update fails.
 */
async function transferPodPermissions(channel, oldOwnerId, newOwnerId, updateOwner) {
    // Capture the pod configuration before changing ownership.
    const { isLocked, limit, whitelist, coOwners } = getPodState(channel);
    const overwrites = channel.permissionOverwrites;
    const oldOwnerHadConnect = overwrites.cache.get(oldOwnerId)?.allow.has(PermissionFlagsBits.Connect);
    const newOwnerBefore = snapshotOverwrite(overwrites.cache.get(newOwnerId));
    // An explicit type lets discord.js edit members that are no longer cached.
    const editMember = (id, permissions) => overwrites.edit(id, permissions, MEMBER_OVERWRITE);

    // Fail closed: remove the old owner's management permissions (one retry) before the new
    // owner is granted anything or the DB owner changes, so two users never manage the pod.
    const revokeOldOwner = () => editMember(oldOwnerId, {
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

    // DB ownership is unchanged: take the new owner's grant back, then return the old owner's.
    const rollBack = async () => {
        await (newOwnerBefore ? editMember(newOwnerId, newOwnerBefore) : overwrites.delete(newOwnerId))
            .catch(error => logger.warn(`Failed to roll back BytePod permissions for ${newOwnerId}: ${error.message}`));
        await editMember(oldOwnerId, OWNER_PERMISSIONS).catch(error =>
            logger.warn(`Failed to restore BytePod owner permissions for ${oldOwnerId}: ${error.message}`));
    };

    // Grant before committing, so a failed grant leaves the DB on the old owner and the transfer retryable.
    let committed;
    try {
        await editMember(newOwnerId, OWNER_PERMISSIONS);
        committed = await updateOwner();
    } catch (error) {
        await rollBack();
        throw error;
    }
    if (!committed) {
        await rollBack();
        return false;
    }

    // Restore permissions only when the cache shows a change or an incomplete co-owner grant.
    for (const [ids, permissions] of [[whitelist, { Connect: true }], [coOwners, OWNER_PERMISSIONS]]) {
        const required = Object.keys(permissions).map(key => PermissionFlagsBits[key]);
        for (const id of ids) {
            if (id === oldOwnerId || id === newOwnerId) continue;
            const overwrite = overwrites.cache.get(id);
            if (overwrite && required.every(bit => overwrite.allow.has(bit) && !overwrite.deny.has(bit))) continue;
            try {
                await editMember(id, permissions);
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
    return true;
}

module.exports = { getPodState, OWNER_PERMISSIONS, transferPodPermissions };
