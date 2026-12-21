const { Events, ChannelType, OverwriteType, PermissionFlagsBits } = require('discord.js');
const { db } = require('../database');
const { guilds, bytepods, bytepodUserSettings, bytepodActiveSessions, bytepodSessionHistory } = require('../database/schema');
const { eq, and, or, isNull, sql } = require('drizzle-orm');
const logger = require('../utils/logger');
const embeds = require('../utils/embeds');
const { checkBotPermissions } = require('../utils/permissionCheck');
const { getReclaimRow } = require('../components/bytepodControls');
const { transferPodPermissions } = require('../utils/voice/bytepodPermissions');
const { finalizeVoiceSession } = require('../utils/voice/voiceSessionFinalize');
const {
    OWNERSHIP_TRANSFER_RETRY_DELAYS_MS, withPodLock, scheduleOwnerReconcile, reclaimReservationsSinceBoot
} = require('../utils/voice/bytepodOwnershipState');
const { dbLog } = require('../utils/dbLogger');
const { createSummaryEmbed } = require('../utils/bytepodSummaryUtil');
const { getRandomPodName } = require('../utils/podNameGenerator');
const { sendControlPanel, postPanelForNewOwner } = require('../utils/voice/bytepodPanel');
const { MAX_PRESETS, listPresets } = require('../utils/bytepodPresets');

// --- OWNERSHIP TRANSFER SYSTEM ---
// In-memory map to track pending ownership transfers: channelId -> timeoutId
const pendingOwnershipTransfers = new Map();
const OWNERSHIP_TRANSFER_DELAY_MS = 5 * 60 * 1000; // 5 minutes

// In-memory guard to coalesce duplicate join-hub events while one pod is being created.
const pendingPodCreations = new Set();

// --- SESSION STATS TRACKING ---
// Track pod statistics in memory for session summaries
// podId -> { peakUsers: number, currentUsers: number, visitors: Set<string> }
const podStatsTracker = new Map();

function selectPodSessions(podId, operation) {
    return dbLog.select('bytepodActiveSessions',
        () => db.select().from(bytepodActiveSessions).where(eq(bytepodActiveSessions.podId, podId)),
        { podId, operation }
    );
}

// Announce that the owner is back. Only settleOwnerPresence's caller that cleared ownerLeftAt
// sends it, so exactly one path announces each return. Never rejects.
async function announceOwnerReturned(channel, ownerId) {
    try {
        await channel.send({
            embeds: [embeds.success('Owner Returned', `<@${ownerId}> has returned. Ownership transfer cancelled.`)]
        });
    } catch (e) { }
}

function cancelOwnershipTransfer(channelId) {
    clearTimeout(pendingOwnershipTransfers.get(channelId));
    pendingOwnershipTransfers.delete(channelId);
}

/**
 * Make a hub pod's ownerLeftAt and transfer timer match who is in the channel right now. Fully
 * synchronous (better-sqlite3), so no other handler can interleave between the read and the writes.
 * Owner present with a pending departure: cancel it and return the owner's id (the caller announces).
 * Owner absent from an occupied pod: a new departure (none recorded, or leaverId is the owner) starts a
 * full grace period; a recorded departure with no timer is re-armed once a non-bot member can take over.
 */
function syncOwnerPresence(guild, channel, leaverId = null) {
    if (!channel) return null;
    // Indexed pod lookup first: channel.members scans every cached voice state in the guild.
    const pod = db.select().from(bytepods)
        .where(and(eq(bytepods.channelId, channel.id), isNull(bytepods.sourceChannelId))).get();
    if (!pod) return null;
    const members = channel.members;
    if (!members) return null;
    const samePod = eq(bytepods.channelId, channel.id);
    if (members.has(pod.ownerId)) {
        if (!pod.ownerLeftAt) return null;
        // Write before cancelling: if the write fails, the timer still settles this departure.
        db.update(bytepods).set({ ownerLeftAt: null }).where(samePod).run();
        cancelOwnershipTransfer(channel.id);
        logger.info(`BytePod owner ${pod.ownerId} is back in ${channel.id}, ownership transfer cancelled`);
        return pod.ownerId;
    }
    const ownerLeaving = leaverId === pod.ownerId;
    // Even into an empty pod: a guest joining before the cleanup must not inherit an older departure.
    if (members.size === 0 && !ownerLeaving) return null;
    let ownerLeftAt = pod.ownerLeftAt;
    if (!ownerLeftAt || ownerLeaving) {
        // The owner leaving is always a new departure, even over a marker a failed clear left behind.
        ownerLeftAt = Date.now();
        db.update(bytepods).set({ ownerLeftAt }).where(samePod).run();
        logger.info(`BytePod owner ${pod.ownerId} is absent from ${channel.id}, scheduling ownership transfer in 5 minutes`);
    } else if (pendingOwnershipTransfers.has(channel.id) || !members.find(m => !m.user.bot)) {
        return null;
    }
    // A re-armed departure keeps its time: the owner has been gone that long already.
    scheduleOwnershipTransfer(guild, channel.id, ownerLeftAt + OWNERSHIP_TRANSFER_DELAY_MS - Date.now(), 0,
        { ownerId: pod.ownerId, ownerLeftAt });
    return null;
}

// Departure marker to commit with a new owner: none while they are in the pod or the pod is empty.
function departureFor(channel, ownerId) {
    const members = channel.members;
    return members.has(ownerId) || members.size === 0 ? null : Date.now();
}

// After committing ownerId with departureFor's marker: time that departure, or drop the old owner's timer.
function armOwnerDeparture(guild, channelId, ownerId, ownerLeftAt) {
    if (ownerLeftAt) scheduleOwnershipTransfer(guild, channelId, undefined, 0, { ownerId, ownerLeftAt });
    else cancelOwnershipTransfer(channelId);
}

// syncOwnerPresence plus the "Owner Returned" announcement when this call cancelled a departure.
async function settleOwnerPresence(guild, channel) {
    const ownerId = syncOwnerPresence(guild, channel);
    if (ownerId) await announceOwnerReturned(channel, ownerId);
}

// Startup: settle presence, then make sure a recorded departure has its timer, using the fresh row.
async function resumeOwnershipTransfer(guild, channel) {
    await settleOwnerPresence(guild, channel);
    // No await between this read and the schedule, so a voice event cannot slip in between.
    const pod = db.select().from(bytepods)
        .where(and(eq(bytepods.channelId, channel.id), isNull(bytepods.sourceChannelId))).get();
    if (!pod?.ownerLeftAt || pendingOwnershipTransfers.has(channel.id)) return;
    scheduleOwnershipTransfer(guild, channel.id, pod.ownerLeftAt + OWNERSHIP_TRANSFER_DELAY_MS - Date.now(), 0,
        { ownerId: pod.ownerId, ownerLeftAt: pod.ownerLeftAt });
}

/**
 * Transfer ownership of a BytePod to a new member.
 * Resolves true when done or nothing is left to do, false when the transfer failed and may be retried.
 */
async function transferOwnership(guild, channel, podData, newOwnerId) {
    const oldOwnerId = podData.ownerId;
    let newOwnerLeft = false;

    try {
        // Decide at the last moment: no await between these checks and the compare-and-set write.
        const committed = await transferPodPermissions(channel, oldOwnerId, newOwnerId, async () => {
            if (channel.members.has(oldOwnerId)) return false;
            if (!channel.members.has(newOwnerId)) {
                newOwnerLeft = true;
                return false;
            }
            return (await dbLog.update('bytepods',
                // Keep originalOwnerId so the creator can still reclaim; a legacy pod's outgoing owner is its creator.
                () => db.update(bytepods)
                    .set({
                        ownerId: newOwnerId, ownerLeftAt: null, reclaimRequestPending: false,
                        originalOwnerId: sql`coalesce(${bytepods.originalOwnerId}, ${oldOwnerId})`
                    })
                    .where(and(eq(bytepods.channelId, channel.id), eq(bytepods.ownerId, oldOwnerId),
                        eq(bytepods.ownerLeftAt, podData.ownerLeftAt)))
                    .run(),
                { podId: channel.id, oldOwnerId, newOwnerId, operation: 'transferOwnership' }
            )).changes > 0;
        }, () => scheduleOwnerReconcile(channel));
        if (!committed) {
            if (newOwnerLeft) return false;
            logger.info(`BytePod ${channel.id} ownership changed during transfer from ${oldOwnerId}; transfer aborted`);
            await settleOwnerPresence(guild, channel);
            return true;
        }

        const embed = embeds.info('Ownership Transferred',
            `<@${oldOwnerId}> left the channel. <@${newOwnerId}> is now the owner of this BytePod.`
        );

        await channel.send({
            embeds: [embed],
            content: `<@${newOwnerId}>, you are now the owner! Your controls are below.`
        });
        await postPanelForNewOwner(channel, newOwnerId);
        logger.info(`BytePod ownership transferred: ${channel.id} from ${oldOwnerId} to ${newOwnerId}`);
        return true;
    } catch (error) {
        // Handle channel deletion race condition
        if (error.code === 10003) {
            logger.info(`Channel ${channel.id} was deleted during ownership transfer, skipping`);
            return true;
        }

        logger.errorContext('Failed to transfer BytePod ownership', error, {
            channelId: channel.id,
            oldOwnerId,
            newOwnerId
        });
        return false;
    }
}

// `attempt` counts retries already made. `pin` ({ ownerId, ownerLeftAt }) ties the timer to one
// departure; a tick acts only while the row still matches it. Without a pin the row at fire time is adopted.
function scheduleOwnershipTransfer(guild, channelId, delayMs = OWNERSHIP_TRANSFER_DELAY_MS, attempt = 0, pin = null) {
    const existingTimeout = pendingOwnershipTransfers.get(channelId);
    if (existingTimeout) clearTimeout(existingTimeout);

    // The entry stays while the attempt runs, so joins see it as pending instead of re-arming it.
    const timeoutId = setTimeout(async () => {
        let retryPin = pin;
        let done = false;
        try {
            // One transfer per pod at a time, shared with the reclaim accept button.
            done = await withPodLock(channelId, async () => {
                logger.debug(`[Transfer Timeout] Checking pod ${channelId} for transfer`);
                const currentPodData = await dbLog.select('bytepods',
                    () => db.select().from(bytepods).where(eq(bytepods.channelId, channelId)).get(),
                    { podId: channelId, operation: 'transferTimeoutCheck' }
                );
                if (!currentPodData?.ownerLeftAt) return true;
                if (pin && (currentPodData.ownerId !== pin.ownerId || currentPodData.ownerLeftAt !== pin.ownerLeftAt)) return true;
                retryPin = { ownerId: currentPodData.ownerId, ownerLeftAt: currentPodData.ownerLeftAt };

                let currentChannel;
                try {
                    currentChannel = await guild.channels.fetch(channelId);
                } catch (error) {
                    // Only Unknown Channel is final; anything else is retried.
                    if (error.code === 10003) return true;
                    throw error;
                }
                if (!currentChannel) return true;
                // Voice events may have settled this departure while the fetch was pending.
                const fresh = db.select().from(bytepods).where(eq(bytepods.channelId, channelId)).get();
                if (fresh?.ownerId !== retryPin.ownerId || fresh.ownerLeftAt !== retryPin.ownerLeftAt) return true;

                if (currentChannel.members.has(currentPodData.ownerId)) {
                    await settleOwnerPresence(guild, currentChannel);
                    return true;
                }

                const newOwner = currentChannel.members.find(member => !member.user.bot);
                if (newOwner) return transferOwnership(guild, currentChannel, currentPodData, newOwner.id);
                // Nobody eligible: keep the departure so the next non-bot join re-arms it (syncOwnerPresence).
                return true;
            });
        } catch (error) {
            logger.errorContext('Ownership transfer timeout failed', error, { channelId });
        }
        // Cancelled or superseded by a newer departure while running: that one owns the pod now.
        if (pendingOwnershipTransfers.get(channelId) !== timeoutId) return;
        const retryDelay = done ? undefined : OWNERSHIP_TRANSFER_RETRY_DELAYS_MS[attempt];
        if (retryDelay === undefined) {
            pendingOwnershipTransfers.delete(channelId);
            if (!done) logger.warn(`BytePod ${channelId} ownership transfer failed after ${attempt + 1} attempts, giving up`);
        } else {
            logger.info(`BytePod ${channelId} ownership transfer failed, retrying in ${retryDelay}ms (retry ${attempt + 1}/${OWNERSHIP_TRANSFER_RETRY_DELAYS_MS.length})`);
            scheduleOwnershipTransfer(guild, channelId, retryDelay, attempt + 1, retryPin);
        }
    }, Math.max(0, delayMs));

    pendingOwnershipTransfers.set(channelId, timeoutId);
    return timeoutId;
}

// Bots (the music bot) never keep a pod alive.
function hasHumans(channel) {
    return [...channel.members.values()].some(member => !member.user.bot);
}

/**
 * Delete a BytePod nobody is in. Serialized per pod and rechecked under the lock, so two last leavers
 * delete it once and someone who joined while it waited is not kicked by the delete.
 */
async function deleteEmptyPod(guild, podId, channel, leavingUserDuration, client) {
    await withPodLock(podId, async () => {
        const podData = await dbLog.select('bytepods',
            () => db.select().from(bytepods).where(and(eq(bytepods.channelId, podId), isNull(bytepods.sourceChannelId))).get(),
            { podId, guildId: guild.id, operation: 'emptyPodRecheck' }
        );
        if (!podData || hasHumans(channel)) return;

        if (pendingOwnershipTransfers.has(podId)) {
            clearTimeout(pendingOwnershipTransfers.get(podId));
            pendingOwnershipTransfers.delete(podId);
        }

        // Read stats before the sessions are finalized; the restart fallback rebuilds them from those rows.
        const sessions = await selectPodSessions(podId, 'finalCleanup');
        const tracked = podStatsTracker.get(podId);
        const stats = tracked ? withOpenSessions(tracked, sessions) : fallbackPodStats(sessions, leavingUserDuration);
        const podName = channel.name;

        try {
            await channel.delete();
        } catch (error) {
            // 10003: already deleted (manually or by Discord); anything else keeps the pod for a later leave.
            if (error.code !== 10003) {
                logger.error(`Failed to cleanup BytePod ${podId}: ${error}`);
                return;
            }
            logger.info(`BytePod ${podId} already deleted during cleanup, reconciling DB`);
        }
        podStatsTracker.delete(podId);
        await dbLog.delete('bytepods',
            () => db.delete(bytepods).where(eq(bytepods.channelId, podId)),
            { podId, guildId: guild.id, operation: 'deletePod' }
        );
        for (const session of sessions) {
            await finalizeVoiceSession(session, client).catch(error => {
                logger.error(`Failed to finalize voice session ${session.id}:`, error);
            });
        }

        try {
            await archivePodSummary(guild, podId, podData, podName, stats, client);
        } catch (error) {
            logger.error('Failed to generate BytePod summary:', error);
        }
    });
}

/**
 * A hub pod's channel was deleted. Pods with people in them are settled by their members' leave events,
 * which finalize the sessions; an empty one gets no such event, so drop its row and timers here.
 */
async function forgetDeletedPod(channel) {
    await withPodLock(channel.id, async () => {
        const podData = db.select().from(bytepods)
            .where(and(eq(bytepods.channelId, channel.id), isNull(bytepods.sourceChannelId))).get();
        if (!podData) return;
        const sessions = await selectPodSessions(channel.id, 'channelDeleted');
        if (sessions.length) return;
        cancelOwnershipTransfer(channel.id);
        podStatsTracker.delete(channel.id);
        await dbLog.delete('bytepods',
            () => db.delete(bytepods).where(eq(bytepods.channelId, channel.id)),
            { podId: channel.id, guildId: channel.guildId, operation: 'channelDeleted' }
        );
    });
}

// The pod row is written before the owner is moved in; if creation then falls through, drop it with the channel.
async function forgetUnusedPod(channelId) {
    await dbLog.delete('bytepods',
        () => db.delete(bytepods).where(eq(bytepods.channelId, channelId)),
        { podId: channelId, operation: 'forgetUnusedPod' }
    ).catch(error => logger.error(`Failed to remove unused BytePod row ${channelId}: ${error.message}`));
}

// One channel edit for the whole preset instead of one API call per user. If Discord rejects the batch
// (an id that is no longer valid, say), fall back to adding them one by one so the good ones still land.
async function applyPresetWhitelist(channel, userIds) {
    if (!userIds.length) return;
    const existing = [...channel.permissionOverwrites.cache.values()].map(overwrite => ({
        id: overwrite.id, type: overwrite.type, allow: overwrite.allow, deny: overwrite.deny
    }));
    const presets = userIds.filter(id => !channel.permissionOverwrites.cache.has(id))
        .map(id => ({ id, type: OverwriteType.Member, allow: [PermissionFlagsBits.Connect] }));
    try {
        await channel.permissionOverwrites.set([...existing, ...presets], 'BytePod whitelist preset');
        return;
    } catch (error) {
        logger.warn(`Bulk whitelist preset failed for ${channel.id}, applying one by one: ${error.message}`);
    }
    for (const id of userIds) {
        await channel.permissionOverwrites.edit(id, { Connect: true }, { type: OverwriteType.Member })
            .catch(error => logger.warn(`Failed to apply whitelist preset for ${id}: ${error.message}`));
    }
}

// The tracker only holds durations of leaves already processed; sessions still open here (a leave this
// cleanup overtook) are added so the summary keeps them.
function withOpenSessions(stats, sessions) {
    const durations = new Map(stats.userDurations || []);
    const visitors = new Set(stats.visitors);
    for (const session of sessions) {
        const seconds = Math.floor((Date.now() - session.startTime) / 1000);
        durations.set(session.userId, (durations.get(session.userId) || 0) + seconds);
        visitors.add(session.userId);
    }
    return { ...stats, visitors, userDurations: durations };
}

// Bot restart fallback: past durations are gone, so use the sessions still open plus the final leaver.
function fallbackPodStats(sessions, leavingUserDuration) {
    const durations = new Map();
    for (const session of sessions) {
        const seconds = Math.floor((Date.now() - session.startTime) / 1000);
        durations.set(session.userId, (durations.get(session.userId) || 0) + seconds);
    }
    if (leavingUserDuration) {
        durations.set(leavingUserDuration.userId,
            (durations.get(leavingUserDuration.userId) || 0) + leavingUserDuration.durationSeconds);
    }
    return {
        peakUsers: durations.size || 1,
        currentUsers: sessions.length,
        visitors: new Set(durations.keys()),
        userDurations: durations
    };
}

async function archivePodSummary(guild, podId, podData, podName, stats, client) {
    const userDurations = new Map(stats.userDurations || []);
    const summaryData = {
        podName,
        ownerId: podData.ownerId,
        guildId: guild.id,
        startedAt: podData.createdAt,
        endedAt: new Date(),
        peakUsers: stats.peakUsers,
        uniqueVisitors: stats.visitors.size,
        userDurations: Array.from(userDurations.entries())
            .map(([userId, durationSeconds]) => ({ userId, durationSeconds }))
    };

    // Owners opt in to summary DMs (default off).
    const ownerSettings = await dbLog.select('bytepodUserSettings',
        () => db.select().from(bytepodUserSettings)
            .where(and(
                eq(bytepodUserSettings.userId, podData.ownerId),
                eq(bytepodUserSettings.guildId, guild.id)
            )).get(),
        { userId: podData.ownerId, guildId: guild.id }
    );
    if (ownerSettings?.summaryEnabled) {
        const owner = await client.users.fetch(podData.ownerId).catch(() => null);
        if (owner) {
            await owner.send({ embeds: [createSummaryEmbed(summaryData)] }).catch(() => {
                logger.debug(`Could not DM BytePod summary to ${podData.ownerId}`);
            });
        }
    }

    const totalSeconds = [...userDurations.values()].reduce((a, b) => a + b, 0);
    await dbLog.insert('bytepodSessionHistory',
        () => db.insert(bytepodSessionHistory).values({
            podId,
            guildId: guild.id,
            ownerId: podData.ownerId,
            podName: summaryData.podName,
            startedAt: summaryData.startedAt,
            endedAt: summaryData.endedAt,
            peakUsers: summaryData.peakUsers,
            uniqueVisitors: summaryData.uniqueVisitors,
            totalVoiceMinutes: Math.floor(totalSeconds / 60),
            visitorData: JSON.stringify(summaryData.userDurations)
        }),
        { podId, guildId: guild.id }
    );
}

module.exports = {
    name: Events.VoiceStateUpdate,
    scheduleOwnershipTransfer,
    syncOwnerPresence,
    settleOwnerPresence,
    departureFor,
    armOwnerDeparture,
    resumeOwnershipTransfer,
    forgetDeletedPod,
    async execute(oldState, newState) {
        const member = newState.member;
        const guild = newState.guild;

        // Record owner presence for both channels before any await, so transfers see it at once.
        if (oldState.channelId !== newState.channelId) {
            for (const [channel, leaverId] of [[oldState.channel, member?.id], [newState.channel, null]]) {
                try {
                    const ownerId = syncOwnerPresence(guild, channel, leaverId);
                    if (ownerId) announceOwnerReturned(channel, ownerId);
                } catch (error) {
                    logger.errorContext('BytePod owner presence sync failed', error, { channelId: channel?.id });
                }
            }
        }

        newState.client.musicService?.handleVoiceStateUpdate(oldState, newState);
        await newState.client.voiceMasterService?.handleVoiceState(oldState, newState).catch(error => {
            logger.errorContext('VoiceMaster voice-state failure', error, {
                guildId: guild?.id, userId: member?.id,
                oldChannelId: oldState.channelId, newChannelId: newState.channelId
            });
        });

        if (member.user.bot) {
            // The last one out of a pod may be the music bot; humans run this from the leave branch below.
            const leftId = oldState.channelId;
            if (leftId && leftId !== newState.channelId && oldState.channel && !hasHumans(oldState.channel)) {
                await deleteEmptyPod(guild, leftId, oldState.channel, null, newState.client).catch(error => {
                    logger.errorContext('BytePod empty cleanup failed', error, { channelId: leftId });
                });
            }
            return;
        }

        try {
            const activity = await newState.client.levelAnalyticsService?.reconcileVoiceState(oldState, newState);
            for (const userId of activity?.roleReconcileUserIds || []) {
                const roleMember = userId === member.id ? member : (
                    guild.members.cache.get(userId) || await guild.members.fetch(userId).catch(() => null)
                );
                if (roleMember) await newState.client.levelAnalyticsService.reconcileMemberRoles(roleMember);
            }
            if (activity?.settledSeconds > 0) {
                await newState.client.activityStreakService?.recordCommittedActivity(member.id, guild.id);
            }
        } catch (error) {
            logger.error(`Level voice analytics failed for ${member.id}: ${error.message}`);
        }

        // DB Fetch
        const guildData = await dbLog.select('guilds',
            () => db.select().from(guilds).where(eq(guilds.id, guild.id)).get(),
            { guildId: guild.id }
        );
        if (!guildData || !guildData.voiceHubChannelId) {
            return;
        }

        const hubId = guildData.voiceHubChannelId;
        const joinedChannelId = newState.channelId;
        const leftChannelId = oldState.channelId;

        // Validate hub channel still exists (auto-clear stale config if manually deleted)
        let hubGone = false;
        const hubChannel = guild.channels.cache.get(hubId) || await guild.channels.fetch(hubId).catch(error => {
            hubGone = error?.code === 10003;
            return null;
        });
        // A 5xx or rate limit is not a deleted hub; keep the config and try again on the next event.
        if (!hubChannel && !hubGone) return;
        if (!hubChannel) {
            // Hub channel was deleted, clear the stale configuration
            logger.warn(`BytePod hub channel ${hubId} was deleted in guild ${guild.id}, auto-clearing configuration`);
            await dbLog.update('guilds',
                () => db.update(guilds)
                    .set({ voiceHubChannelId: null, voiceHubCategoryId: null })
                    .where(eq(guilds.id, guild.id)),
                { guildId: guild.id, operation: 'clearStaleHubConfig' }
            );
            return; // No hub to process
        }

        // --- JOIN HUB TRIGGER ---
        if (joinedChannelId === hubId) {
            const creationKey = `${guild.id}:${member.id}`;
            if (pendingPodCreations.has(creationKey)) {
                logger.debug(`Ignoring duplicate BytePod creation event for ${member.user.tag} in guild ${guild.id}`);
                return;
            }
            pendingPodCreations.add(creationKey);

            let newChannel = null;
            let userMoved = false;
            try {
                // Check Permissions
                const hasPerms = await checkBotPermissions(guild, member);
                if (!hasPerms) {
                    // Kick user from hub to prevent camping? Or just let them sit.
                    // Better to disconnect them so they know something failed if DM failed.
                    try { await member.voice.disconnect(); } catch (e) { }
                    return;
                }

                // Late duplicate join-hub events can arrive after the user was moved
                // by an earlier create flow. Re-check before creating anything.
                const currentVoice = guild.voiceStates.cache.get(member.id);
                if (!currentVoice || currentVoice.channelId !== hubId) {
                    logger.debug(`BytePod creation skipped for ${member.user.tag}: no longer in hub before channel create`);
                    return;
                }

                const existingOwnedPod = await dbLog.select('bytepods',
                    () => db.select().from(bytepods).where(and(
                        eq(bytepods.ownerId, member.id),
                        eq(bytepods.guildId, guild.id),
                        isNull(bytepods.sourceChannelId)
                    )).get(),
                    { userId: member.id, guildId: guild.id, operation: 'existingOwnedPodCheck' }
                );

                if (existingOwnedPod) {
                    const existingChannel = guild.channels.cache.get(existingOwnedPod.channelId) ||
                        await guild.channels.fetch(existingOwnedPod.channelId).catch(() => null);

                    if (existingChannel) {
                        logger.info(`BytePod creation skipped for ${member.user.tag}: moving to existing pod ${existingOwnedPod.channelId}`);
                        await member.voice.setChannel(existingChannel);
                        userMoved = true;
                        return;
                    }

                    logger.info(`Cleaning up stale BytePod row ${existingOwnedPod.channelId} for ${member.user.tag} before creating a new pod`);
                    cancelOwnershipTransfer(existingOwnedPod.channelId);
                    podStatsTracker.delete(existingOwnedPod.channelId);
                    await dbLog.delete('bytepodActiveSessions',
                        () => db.delete(bytepodActiveSessions).where(eq(bytepodActiveSessions.podId, existingOwnedPod.channelId)),
                        { podId: existingOwnedPod.channelId, operation: 'existingOwnedPodCleanup' }
                    );
                    await dbLog.delete('bytepods',
                        () => db.delete(bytepods).where(eq(bytepods.channelId, existingOwnedPod.channelId)),
                        { podId: existingOwnedPod.channelId, operation: 'existingOwnedPodCleanup' }
                    );
                }

                // Fetch User Settings
                const userSettings = await dbLog.select('bytepodUserSettings',
                    () => db.select().from(bytepodUserSettings).where(and(
                        eq(bytepodUserSettings.userId, member.id),
                        eq(bytepodUserSettings.guildId, guild.id)
                    )).get(),
                    { userId: member.id, guildId: guild.id }
                );
                const autoLock = userSettings?.autoLock || false;

                // Create Channel
                if (guild.voiceStates.cache.get(member.id)?.channelId !== hubId) {
                    logger.debug(`BytePod creation skipped for ${member.user.tag}: no longer in hub after settings lookup`);
                    return;
                }
                const categoryId = guildData.voiceHubCategoryId || newState.channel.parentId;
                const nameStyle = userSettings?.podNameStyle || 'username';
                const channelName = (nameStyle === 'random'
                    ? getRandomPodName()
                    : `${member.user.username}'s Pod`).slice(0, 100);
                newChannel = await guild.channels.create({
                    name: channelName,
                    type: ChannelType.GuildVoice,
                    parent: categoryId,
                    permissionOverwrites: [
                        {
                            id: guild.id,
                            allow: [PermissionFlagsBits.ViewChannel],
                            deny: autoLock ? [PermissionFlagsBits.Connect] : [], // Apply Auto-Lock
                        },
                        {
                            id: member.id,
                            allow: [PermissionFlagsBits.Connect, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.MoveMembers],
                        },
                        // Keep ByteBot able to join and manage the pod even after the owner locks or hides it (music, cleanup).
                        {
                            id: guild.members.me.id,
                            allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak,
                                PermissionFlagsBits.ManageChannels, PermissionFlagsBits.MoveMembers],
                        }
                    ]
                });

                // Race guard: user may have left the hub during the async work above.
                // Calling setChannel() on a disconnected user throws DiscordAPIError[40032].
                // Voice state lives in guild.voiceStates.cache (kept fresh by gateway
                // VOICE_STATE_UPDATE events) — members.fetch() does NOT refresh it.
                // Note: if they moved to a different voice channel, setChannel() would
                // succeed, but we intentionally bail anyway — they chose to leave the hub.
                const freshVoice = guild.voiceStates.cache.get(member.id);
                if (!freshVoice || freshVoice.channelId !== hubId) {
                    logger.info(`BytePod creation aborted for ${member.user.tag}: left voice before move. Cleaning up orphan channel ${newChannel.id}`);
                    await newChannel.delete('BytePod creator disconnected before move').catch(() => {});
                    return;
                }

                // DB Insert - BytePod record. Written before the move so a pod with people in it is always tracked;
                // if the move fails, the catch below deletes both the channel and this row.
                await dbLog.insert('bytepods',
                    () => db.insert(bytepods).values({
                        channelId: newChannel.id,
                        guildId: guild.id,
                        ownerId: member.id,
                        originalOwnerId: member.id, // Track original creator for reclaim eligibility
                        createdAt: new Date(), // Explicit timestamp — schema default is evaluated once at load time
                    }),
                    { podId: newChannel.id, guildId: guild.id, userId: member.id }
                );

                // Move Member
                await member.voice.setChannel(newChannel);
                userMoved = true;

                // Track BytePod creation for achievements
                if (newState.client.activityStreakService) {
                    try {
                        await newState.client.activityStreakService.recordBytepodCreation(member.id, guild.id);
                    } catch (error) {
                        logger.debug('Failed to track BytePod creation:', error);
                    }
                }

                // Start voice session tracking (persisted to DB)
                await dbLog.insert('bytepodActiveSessions',
                    () => db.insert(bytepodActiveSessions).values({
                        podId: newChannel.id,
                        userId: member.id,
                        guildId: guild.id,
                        startTime: Date.now(),
                        lastSeenAt: Date.now()
                    }),
                    { podId: newChannel.id, userId: member.id, guildId: guild.id }
                );

                // Initialize stats tracker for new pod
                podStatsTracker.set(newChannel.id, {
                    peakUsers: 1,
                    currentUsers: 1,
                    visitors: new Set([member.id]),
                    userDurations: new Map()  // accumulated per-user voice time (seconds)
                });

                // Apply Auto-Whitelist Presets after the latency-sensitive move and state setup.
                const presets = await dbLog.select('bytepodAutoWhitelist',
                    () => listPresets(member.id, guild.id, MAX_PRESETS + 1),
                    { userId: member.id, guildId: guild.id }
                );
                const presetIds = presets.slice(0, MAX_PRESETS).map(preset => preset.targetUserId);
                await applyPresetWhitelist(newChannel, presetIds);

                // Welcome the owner with the control panel itself, so they don't need /pod panel.
                const panelMessage = await sendControlPanel(newChannel, member.id, {
                    content: `Welcome to your BytePod, ${member}! 🎉${presets.length > MAX_PRESETS ? ` Your saved preset exceeds the ${MAX_PRESETS}-user limit, so only the first ${MAX_PRESETS} entries were applied. Use /pod preset list and /pod preset remove to update it.` : ''}`
                });
                // Record it so /pod panel replaces this panel instead of leaving a stale one.
                await dbLog.update('bytepods',
                    () => db.update(bytepods)
                        .set({ panelMessageId: panelMessage.id })
                        .where(eq(bytepods.channelId, newChannel.id)),
                    { podId: newChannel.id, operation: 'storePanelMessage' }
                );

            } catch (error) {
                // 40032: target user not connected to voice — they disconnected between
                // joining the hub and the bot's move attempt. Benign race, not a permission
                // problem; don't DM the user a misleading error. Just clean up the orphan.
                if (error.code === 40032) {
                    logger.info(`BytePod move aborted for ${member.user.tag}: user disconnected from voice before move (40032), channel ${newChannel?.id}`);
                    if (newChannel) {
                        await newChannel.delete('BytePod creator disconnected before move').catch(() => {});
                        await forgetUnusedPod(newChannel.id);
                    }
                    return;
                }

                logger.error(`Failed to create BytePod for ${member.user.tag}: ${error}`);

                // Only clean up the channel if we never successfully moved the user into it.
                // If setChannel succeeded, the user is in the pod; deleting here would yank
                // them out with no explanation for a downstream DB/welcome-message failure.
                if (newChannel && !userMoved) {
                    await newChannel.delete('BytePod creation failed').catch(() => {});
                    await forgetUnusedPod(newChannel.id);
                }

                // Alert User
                try {
                    await member.send({
                        embeds: [embeds.error('BytePod Creation Failed', `I couldn't create your pod or move you. Please ensure I have the **Administrator** or **Manage Channels** permission and that my role is **above** yours.\n\nError: \`${error.message}\``)]
                    });
                } catch (dmError) {
                    // DMs closed
                }

                // Don't attempt to disconnect a user who is already out of voice
                // (would just throw another 40032) or one who is successfully in the pod.
                if (!userMoved && member.voice.channelId) {
                    try { await member.voice.disconnect(); } catch (e) { }
                }
            } finally {
                pendingPodCreations.delete(creationKey);
            }
        }

        // --- JOIN POD TRIGGER (Existing BytePod) ---
        // Handle ownership return / reclaim when someone joins an existing pod
        // IMPORTANT: Only trigger if user actually moved channels (not just voice state change like mute/screenshare)
        if (joinedChannelId && joinedChannelId !== hubId && oldState.channelId !== newState.channelId) {
            // Track channel join for achievements
            if (newState.client.activityStreakService) {
                try {
                    await newState.client.activityStreakService.recordChannelJoin(member.id, member.guild.id);
                    await newState.client.activityStreakService.startVoiceSession(member.id, member.guild.id, joinedChannelId);
                } catch (error) {
                    logger.debug('Failed to track channel join:', error);
                }
            }

            const podData = await dbLog.select('bytepods',
                () => db.select().from(bytepods).where(and(
                    eq(bytepods.channelId, joinedChannelId),
                    isNull(bytepods.sourceChannelId)
                )).get(),
                { podId: joinedChannelId, guildId: guild.id }
            );

            if (podData) {
                logger.debug(`[Voice State] User ${member.id} joined BytePod ${joinedChannelId} (owner: ${podData.ownerId}, originalOwner: ${podData.originalOwnerId})`);
                const channel = newState.channel;

                // Case 2: Original owner rejoins AFTER ownership was transferred
                // (They are originalOwnerId but NOT ownerId, and transfer already happened)
                if (
                    podData.originalOwnerId === member.id &&
                    podData.ownerId !== member.id &&
                    !podData.ownerLeftAt && // Transfer already completed (not in grace period)
                    !podData.reclaimRequestPending // No pending request already
                ) {
                    // Reserve the prompt before sending so concurrent joins can only send one.
                    const eligible = and(
                        eq(bytepods.channelId, joinedChannelId),
                        eq(bytepods.originalOwnerId, member.id),
                        eq(bytepods.ownerId, podData.ownerId),
                        or(isNull(bytepods.ownerLeftAt), eq(bytepods.ownerLeftAt, 0))
                    );
                    try {
                        const claimed = await dbLog.update('bytepods',
                            () => db.update(bytepods).set({ reclaimRequestPending: true })
                                .where(and(eligible, or(isNull(bytepods.reclaimRequestPending),
                                    eq(bytepods.reclaimRequestPending, false)))).run(),
                            { podId: joinedChannelId, userId: member.id, operation: 'reclaimRequest' }
                        );
                        if (claimed.changes) {
                            reclaimReservationsSinceBoot.add(joinedChannelId);
                            try {
                                await channel.send({
                                    content: `<@${member.id}>`,
                                    embeds: [embeds.info('Welcome Back!', `You originally created this BytePod. Would you like to request ownership back from <@${podData.ownerId}>?`)],
                                    components: [getReclaimRow(joinedChannelId, member.id)]
                                });
                            } catch (error) {
                                // Release our undelivered reservation even if the owner has since left or returned.
                                await dbLog.update('bytepods',
                                    () => db.update(bytepods).set({ reclaimRequestPending: false }).where(and(
                                        eq(bytepods.channelId, joinedChannelId),
                                        eq(bytepods.originalOwnerId, member.id),
                                        eq(bytepods.ownerId, podData.ownerId),
                                        eq(bytepods.reclaimRequestPending, true)
                                    )),
                                    { podId: joinedChannelId, userId: member.id, operation: 'reclaimPromptFailed' }
                                );
                                reclaimReservationsSinceBoot.delete(joinedChannelId);
                                throw error;
                            }
                            logger.info(`Sent ownership reclaim prompt to ${member.id} for pod ${joinedChannelId}`);
                        }
                    } catch (error) {
                        logger.error(`Failed to send reclaim prompt: ${error.message}`);
                    }
                }
                // Case 3: Backfill originalOwnerId for old pods that don't have it set
                else if (!podData.originalOwnerId && podData.ownerId === member.id) {
                    // Current owner joining their own pod but originalOwnerId is null - backfill it
                    await dbLog.update('bytepods',
                        () => db.update(bytepods)
                            .set({ originalOwnerId: member.id })
                            .where(and(eq(bytepods.channelId, joinedChannelId), isNull(bytepods.originalOwnerId))),
                        { podId: joinedChannelId, userId: member.id, operation: 'backfillOriginalOwner' }
                    );
                    logger.info(`Backfilled originalOwnerId for pod ${joinedChannelId}`);
                }

                // Start a session only if one does not already exist for this user and pod.
                await dbLog.insert('bytepodActiveSessions',
                    () => db.run(sql`INSERT INTO ${bytepodActiveSessions} (pod_id, user_id, guild_id, start_time, last_seen_at)
                        SELECT ${joinedChannelId}, ${member.id}, ${guild.id}, ${Date.now()}, ${Date.now()}
                        WHERE NOT EXISTS (SELECT 1 FROM ${bytepodActiveSessions}
                            WHERE ${bytepodActiveSessions.podId} = ${joinedChannelId}
                            AND ${bytepodActiveSessions.userId} = ${member.id})`),
                    { podId: joinedChannelId, userId: member.id, guildId: guild.id }
                );

                // Update stats tracker
                let stats = podStatsTracker.get(joinedChannelId);
                if (!stats) {
                    // Reconstruct from channel state (bot restart case)
                    stats = {
                        peakUsers: channel.members.size,
                        currentUsers: channel.members.size,
                        visitors: new Set(Array.from(channel.members.keys()).filter(id => {
                            const m = channel.members.get(id);
                            return m && !m.user.bot;
                        })),
                        userDurations: new Map()  // can't recover past durations after restart
                    };
                    podStatsTracker.set(joinedChannelId, stats);
                } else {
                    stats.currentUsers++;
                    if (stats.currentUsers > stats.peakUsers) {
                        stats.peakUsers = stats.currentUsers;
                    }
                    if (!member.user.bot) {
                        stats.visitors.add(member.id);
                    }
                }
            }
        }

        // --- LEAVE POD TRIGGER ---
        // IMPORTANT: Only trigger if user actually moved channels (not just voice state change like mute/screenshare)
        if (leftChannelId && leftChannelId !== hubId && oldState.channelId !== newState.channelId) {
            logger.debug(`[Voice State] User ${member.id} left channel ${leftChannelId} (joined: ${joinedChannelId || 'none'})`);

            // Track voice session end for achievements
            if (newState.client.activityStreakService) {
                try {
                    await newState.client.activityStreakService.endVoiceSession(member.id, member.guild.id, leftChannelId);
                } catch (error) {
                    logger.debug('Failed to track voice session end:', error);
                }
            }

            // Finalize voice session for the leaving user
            const session = await dbLog.select('bytepodActiveSessions',
                () => db.select().from(bytepodActiveSessions)
                    .where(and(
                        eq(bytepodActiveSessions.podId, leftChannelId),
                        eq(bytepodActiveSessions.userId, member.id)
                    )).get(),
                { podId: leftChannelId, userId: member.id }
            );

            // Capture leaving user's duration BEFORE finalizing (which deletes the session).
            // This is needed so their time is included in the pod summary if the pod becomes empty.
            const leavingUserDuration = session
                ? { userId: session.userId, durationSeconds: Math.floor((Date.now() - session.startTime) / 1000) }
                : null;

            if (session) {
                try {
                    await finalizeVoiceSession(session, newState.client);
                } catch (e) {
                    logger.error(`Failed to finalize voice session: ${e}`);
                }
            }

            // Decrement stats tracker and accumulate this user's duration
            const leaveStats = podStatsTracker.get(leftChannelId);
            if (leaveStats) {
                leaveStats.currentUsers = Math.max(0, leaveStats.currentUsers - 1);
                if (leavingUserDuration) {
                    const prev = leaveStats.userDurations.get(leavingUserDuration.userId) || 0;
                    leaveStats.userDurations.set(leavingUserDuration.userId, prev + leavingUserDuration.durationSeconds);
                }
            }

            // Check if it's a BytePod
            const podData = await dbLog.select('bytepods',
                () => db.select().from(bytepods).where(and(
                    eq(bytepods.channelId, leftChannelId),
                    isNull(bytepods.sourceChannelId)
                )).get(),
                { podId: leftChannelId, guildId: guild.id }
            );

            if (podData) {
                const channel = oldState.channel || await guild.channels.fetch(leftChannelId).catch(() => null);

                // --- CHANNEL ALREADY DELETED: CLEANUP DB IMMEDIATELY ---
                if (!channel) {
                    logger.info(`BytePod channel ${leftChannelId} was manually deleted, cleaning up database`);

                    // Cancel any pending ownership transfer
                    if (pendingOwnershipTransfers.has(leftChannelId)) {
                        clearTimeout(pendingOwnershipTransfers.get(leftChannelId));
                        pendingOwnershipTransfers.delete(leftChannelId);
                    }

                    // Clean up stats tracker
                    podStatsTracker.delete(leftChannelId);

                    // Finalize any remaining sessions and clean up
                    for (const s of await selectPodSessions(leftChannelId, 'orphanCleanup')) {
                        await finalizeVoiceSession(s, newState.client);
                    }

                    // Delete orphaned pod record
                    await dbLog.delete('bytepods',
                        () => db.delete(bytepods).where(eq(bytepods.channelId, leftChannelId)),
                        { podId: leftChannelId, guildId: guild.id, operation: 'orphanedChannelCleanup' }
                    );
                } else if (!hasHumans(channel)) {
                    await deleteEmptyPod(guild, leftChannelId, channel, leavingUserDuration, newState.client);
                } else if (podData.reclaimRequestPending && podData.originalOwnerId === member.id && podData.ownerId !== member.id) {
                    // The original owner walked away from an unanswered prompt; let them get a fresh one next time.
                    await dbLog.update('bytepods',
                        () => db.update(bytepods).set({ reclaimRequestPending: false }).where(and(
                            eq(bytepods.channelId, leftChannelId),
                            eq(bytepods.originalOwnerId, member.id),
                            eq(bytepods.reclaimRequestPending, true)
                        )),
                        { podId: leftChannelId, userId: member.id, operation: 'reclaimPromptAbandoned' }
                    );
                    reclaimReservationsSinceBoot.delete(leftChannelId);
                }
            }
        }
    }
};
