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

// Grant the BytePod owner's management permissions. Always issues the edit; callers decide when.
function ensureOwnerPermissions(channel, ownerId) {
    // An explicit type lets discord.js edit members that are no longer cached.
    return channel.permissionOverwrites.edit(ownerId, OWNER_PERMISSIONS, MEMBER_OVERWRITE);
}

/**
 * Move BytePod management from oldOwnerId to newOwnerId. The DB owner is the truth: the old owner is
 * revoked, updateOwner commits the DB (resolving false when a compare-and-set finds the pod changed),
 * and only then whoever the DB now names is granted. A failed grant is drift, reported through
 * onDrift for reconciliation, never rolled back. updateOwner must commit in one statement and must not
 * throw after committing, so its result is the committed owner: true names newOwnerId, false or a throw
 * leaves oldOwnerId. Resolves true when the transfer committed, false when it did not; throws when
 * the revoke or the DB update fails.
 */
async function transferPodPermissions(channel, oldOwnerId, newOwnerId, updateOwner, onDrift = () => {}) {
    // Capture the pod configuration before changing ownership.
    const { isLocked, limit, whitelist, coOwners } = getPodState(channel);
    const overwrites = channel.permissionOverwrites;
    const oldOwnerHadConnect = overwrites.cache.get(oldOwnerId)?.allow.has(PermissionFlagsBits.Connect);
    const editMember = (id, permissions) => overwrites.edit(id, permissions, MEMBER_OVERWRITE);

    // Fail closed: remove the old owner's management permissions (one retry) before the DB owner
    // changes or anyone is granted, so two users never manage the pod. A throw here leaves the DB unchanged.
    const revokeOldOwner = () => editMember(oldOwnerId, {
        // Keep the previous owner's whitelist access when removing their management permissions.
        ...(oldOwnerHadConnect && { Connect: true }),
        ManageChannels: null,
        MoveMembers: null
    });
    const grantOwner = async ownerId => {
        try {
            await ensureOwnerPermissions(channel, ownerId);
        } catch (error) {
            logger.warn(`Failed to grant BytePod owner permissions to ${ownerId}: ${error.message}`);
            if (error.code !== 10003) onDrift();
        }
    };
    try {
        await revokeOldOwner();
    } catch (error) {
        logger.warn(`Old BytePod owner permission edit failed, retrying once: ${error.message}`);
        try {
            await revokeOldOwner();
        } catch (retryError) {
            // A revoke may have applied even though its response was lost: re-grant the unchanged DB owner.
            await grantOwner(oldOwnerId);
            throw retryError;
        }
    }

    // Grant whoever the DB names after the commit attempt, even when updateOwner throws.
    let committed = false;
    try {
        committed = await updateOwner();
    } finally {
        await grantOwner(committed ? newOwnerId : oldOwnerId);
    }
    if (!committed) return false;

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

module.exports = { getPodState, OWNER_PERMISSIONS, ensureOwnerPermissions, transferPodPermissions };
