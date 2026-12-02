const { Events, ChannelType, PermissionFlagsBits } = require('discord.js');
const { db } = require('../database');
const { guilds, bytepods, bytepodUserSettings, bytepodActiveSessions, bytepodVoiceStats, bytepodSessionHistory } = require('../database/schema');
const { eq, and, or, isNull, isNotNull, ne, sql } = require('drizzle-orm');
const logger = require('../utils/logger');
const embeds = require('../utils/embeds');
const { checkBotPermissions } = require('../utils/permissionCheck');
const { getReclaimRow } = require('../components/bytepodControls');
const { transferPodPermissions } = require('../utils/voice/bytepodPermissions');
const {
    OWNERSHIP_TRANSFER_RETRY_DELAYS_MS, withPodLock, transfersInFlight, scheduleOwnerReconcile, reclaimReservationsSinceBoot
} = require('../utils/voice/bytepodOwnershipState');
const { dbLog } = require('../utils/dbLogger');
const { createSummaryEmbed } = require('../utils/bytepodSummaryUtil');
const { getRandomPodName } = require('../utils/podNameGenerator');
const { MAX_PRESETS, listPresets } = require('../utils/bytepodPresets');

// Helper to finalize a voice session and update stats
async function finalizeVoiceSession(session, client) {
    const durationSeconds = Math.floor((Date.now() - session.startTime) / 1000);

    // Delete active session
    await dbLog.delete('bytepodActiveSessions',
        () => db.delete(bytepodActiveSessions)
            .where(eq(bytepodActiveSessions.id, session.id)),
        { sessionId: session.id, userId: session.userId, guildId: session.guildId }
    );

    // Upsert aggregate stats
    const existing = await dbLog.select('bytepodVoiceStats',
        () => db.select().from(bytepodVoiceStats)
            .where(and(
                eq(bytepodVoiceStats.userId, session.userId),
                eq(bytepodVoiceStats.guildId, session.guildId)
            )).get(),
        { userId: session.userId, guildId: session.guildId }
    );

    if (existing) {
        await dbLog.update('bytepodVoiceStats',
            () => db.update(bytepodVoiceStats)
                .set({
                    totalSeconds: existing.totalSeconds + durationSeconds,
                    sessionCount: existing.sessionCount + 1
                })
                .where(eq(bytepodVoiceStats.id, existing.id)),
            { userId: session.userId, guildId: session.guildId, durationSeconds }
        );
    } else {
        await dbLog.insert('bytepodVoiceStats',
            () => db.insert(bytepodVoiceStats).values({
                userId: session.userId,
                guildId: session.guildId,
                totalSeconds: durationSeconds,
                sessionCount: 1
            }),
            { userId: session.userId, guildId: session.guildId, durationSeconds }
        );
    }

    // Track activity streak (convert seconds to minutes)
    const durationMinutes = Math.floor(durationSeconds / 60);
    if (durationMinutes > 0 && client.activityStreakService && !client.levelAnalyticsService) {
        try {
            await client.activityStreakService.recordActivity(
                session.userId,
                session.guildId,
                'voice',
                durationMinutes
            );
        } catch (error) {
            logger.error('Activity streak tracking error:', error);
            // Don't crash on tracking errors, just log
        }
    }

    return durationSeconds;
}

// --- OWNERSHIP TRANSFER SYSTEM ---
// In-memory map to track pending ownership transfers: channelId -> timeoutId
const pendingOwnershipTransfers = new Map();
const OWNERSHIP_TRANSFER_DELAY_MS = 5 * 60 * 1000; // 5 minutes

// In-memory guard to coalesce duplicate join-hub events while one pod is being created.
const pendingPodCreations = new Set();

// SQL condition: the pod's owner has left and a transfer is pending (0 counts as unset).
const ownerLeftSet = () => and(isNotNull(bytepods.ownerLeftAt), ne(bytepods.ownerLeftAt, 0));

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

// Announce that the owner is back. Callers send it only when their own update cleared ownerLeftAt,
// so exactly one path announces each return.
async function announceOwnerReturned(channel, ownerId) {
    try {
        await channel.send({
            embeds: [embeds.success('Owner Returned', `<@${ownerId}> has returned. Ownership transfer cancelled.`)]
        });
    } catch (e) { }
}

// Settle a pod whose transfer did not commit because the owner is back or the row changed.
// Every write is an exact compare-and-set on the transfer's pin, so a newer row is never touched.
async function settleAbortedTransfer(guild, channel, podData, flight) {
    const oldOwnerId = podData.ownerId;
    const pinned = and(eq(bytepods.channelId, channel.id), eq(bytepods.ownerId, oldOwnerId),
        eq(bytepods.ownerLeftAt, podData.ownerLeftAt));
    if (channel.members.has(oldOwnerId)) {
        const returned = await dbLog.update('bytepods',
            () => db.update(bytepods).set({ ownerLeftAt: null }).where(pinned).run(),
            { podId: channel.id, userId: oldOwnerId, operation: 'transferAbortedOwnerReturned' }
        );
        if (returned.changes) await announceOwnerReturned(channel, oldOwnerId);
    } else if (flight.returned) {
        // The owner came back and left again while the transfer ran: start a fresh grace period.
        const ownerLeftAt = Date.now();
        const left = await dbLog.update('bytepods',
            () => db.update(bytepods).set({ ownerLeftAt }).where(pinned).run(),
            { podId: channel.id, userId: oldOwnerId, operation: 'transferAbortedOwnerLeftAgain' }
        );
        if (left.changes) scheduleOwnershipTransfer(guild, channel.id, undefined, 0, { ownerId: oldOwnerId, ownerLeftAt });
    }
}

/**
 * Transfer ownership of a BytePod to a new member.
 * Resolves true when done or nothing is left to do, false when the transfer failed and may be retried.
 */
async function transferOwnership(guild, channel, podData, newOwnerId) {
    const oldOwnerId = podData.ownerId;
    const flight = { ownerId: oldOwnerId, returned: false };
    transfersInFlight.set(channel.id, flight);
    let newOwnerLeft = false;

    try {
        // Decide at the last moment: no await between these checks and the compare-and-set write.
        const committed = await transferPodPermissions(channel, oldOwnerId, newOwnerId, async () => {
            if (flight.returned || channel.members.has(oldOwnerId)) return false;
            if (!channel.members.has(newOwnerId)) {
                newOwnerLeft = true;
                return false;
            }
            return (await dbLog.update('bytepods',
                // Keep originalOwnerId so the creator can still reclaim.
                () => db.update(bytepods)
                    .set({ ownerId: newOwnerId, ownerLeftAt: null, reclaimRequestPending: false })
                    .where(and(eq(bytepods.channelId, channel.id), eq(bytepods.ownerId, oldOwnerId),
                        eq(bytepods.ownerLeftAt, podData.ownerLeftAt)))
                    .run(),
                { podId: channel.id, oldOwnerId, newOwnerId, operation: 'transferOwnership' }
            )).changes > 0;
        }, () => scheduleOwnerReconcile(channel));
        if (!committed) {
            if (newOwnerLeft) return false;
            logger.info(`BytePod ${channel.id} ownership changed during transfer from ${oldOwnerId}; transfer aborted`);
            await settleAbortedTransfer(guild, channel, podData, flight);
            return true;
        }

        const embed = embeds.info('Ownership Transferred',
            `<@${oldOwnerId}> left the channel. <@${newOwnerId}> is now the owner of this BytePod.`
        );

        await channel.send({
            embeds: [embed],
            content: `<@${newOwnerId}>, you are now the owner! Run \`/pod panel\` to access controls.`
        });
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
    } finally {
        transfersInFlight.delete(channel.id);
    }
}

// `attempt` counts retries already made. `pin` ({ ownerId, ownerLeftAt }) ties the timer to one
// departure; a tick acts only while the row still matches it. Without a pin the row at fire time is adopted.
function scheduleOwnershipTransfer(guild, channelId, delayMs = OWNERSHIP_TRANSFER_DELAY_MS, attempt = 0, pin = null) {
    const existingTimeout = pendingOwnershipTransfers.get(channelId);
    if (existingTimeout) clearTimeout(existingTimeout);

    const timeoutId = setTimeout(async () => {
        pendingOwnershipTransfers.delete(channelId);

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
                // Cancel writes only touch the departure this timer was scheduled for.
                const samePod = and(eq(bytepods.channelId, channelId), eq(bytepods.ownerId, currentPodData.ownerId),
                    eq(bytepods.ownerLeftAt, currentPodData.ownerLeftAt));

                let currentChannel;
                try {
                    currentChannel = await guild.channels.fetch(channelId);
                } catch (error) {
                    // Only Unknown Channel is final; anything else is retried.
                    if (error.code === 10003) return true;
                    throw error;
                }
                if (!currentChannel || currentChannel.members.size === 0) return true;

                if (currentChannel.members.has(currentPodData.ownerId)) {
                    await dbLog.update('bytepods',
                        () => db.update(bytepods)
                            .set({ ownerLeftAt: null })
                            .where(samePod),
                        { podId: channelId, operation: 'cancelTransferOwnerReturned' }
                    );
                    return true;
                }

                const newOwner = currentChannel.members.find(member => !member.user.bot);
                if (newOwner) return transferOwnership(guild, currentChannel, currentPodData, newOwner.id);

                await dbLog.update('bytepods',
                    () => db.update(bytepods)
                        .set({ ownerLeftAt: null })
                        .where(samePod),
                    { podId: channelId, operation: 'cancelTransferNoEligibleOwner' }
                );
                return true;
            });
        } catch (error) {
            logger.errorContext('Ownership transfer timeout failed', error, { channelId });
        }
        if (done) return;

        const retryDelay = OWNERSHIP_TRANSFER_RETRY_DELAYS_MS[attempt];
        if (retryDelay === undefined) {
            logger.warn(`BytePod ${channelId} ownership transfer failed after ${attempt + 1} attempts, giving up`);
        } else if (!pendingOwnershipTransfers.has(channelId)) {
            logger.info(`BytePod ${channelId} ownership transfer failed, retrying in ${retryDelay}ms (retry ${attempt + 1}/${OWNERSHIP_TRANSFER_RETRY_DELAYS_MS.length})`);
            scheduleOwnershipTransfer(guild, channelId, retryDelay, attempt + 1, retryPin);
        }
    }, Math.max(0, delayMs));

    pendingOwnershipTransfers.set(channelId, timeoutId);
    return timeoutId;
}

module.exports = {
    name: Events.VoiceStateUpdate,
    scheduleOwnershipTransfer,
    async execute(oldState, newState) {
        const member = newState.member;
        const guild = newState.guild;

        // Flag a returning owner synchronously, before any await, so an in-flight transfer sees it.
        if (newState.channelId && newState.channelId !== oldState.channelId) {
            const flight = transfersInFlight.get(newState.channelId);
            if (flight?.ownerId === member?.id) flight.returned = true;
        }

        newState.client.musicService?.handleVoiceStateUpdate(oldState, newState);
        await newState.client.voiceMasterService?.handleVoiceState(oldState, newState).catch(error => {
            logger.errorContext('VoiceMaster voice-state failure', error, {
                guildId: guild?.id, userId: member?.id,
                oldChannelId: oldState.channelId, newChannelId: newState.channelId
            });
        });

        if (member.user.bot) return;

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
        const hubChannel = guild.channels.cache.get(hubId) || await guild.channels.fetch(hubId).catch(() => null);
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
                    pendingOwnershipTransfers.delete(existingOwnedPod.channelId);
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

                // Move Member
                await member.voice.setChannel(newChannel);
                userMoved = true;

                // DB Insert - BytePod record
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
                        startTime: Date.now()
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
                // Resolve members concurrently in bounded batches and apply overwrites in preset order.
                const batchSize = 10;
                for (let start = 0; start < presetIds.length; start += batchSize) {
                    const targets = presetIds.slice(start, start + batchSize).map(async id => {
                        try {
                            const target = guild.members.cache.get(id)
                                || await guild.members.fetch(id).catch(() => null);
                            const user = target?.user || await guild.client.users.fetch(id).catch(() => null);
                            if (!user) logger.warn(`Could not find user ${id} for whitelist preset.`);
                            return { id, user };
                        } catch (error) {
                            logger.error(`Failed to resolve whitelist preset for ${id}: ${error}`);
                            return { id, user: null };
                        }
                    });
                    for (const target of targets) {
                        const { id, user } = await target;
                        if (!user) continue;
                        try {
                            await newChannel.permissionOverwrites.edit(user, { Connect: true });
                        } catch (error) {
                            logger.error(`Failed to apply whitelist preset for ${id}: ${error}`);
                        }
                    }
                }

                // Send Welcome Message
                await newChannel.send({
                    embeds: [embeds.brand('Welcome to Your BytePod!', `Your personal voice channel has been created! 🎉\n\n**To manage your pod:** Run \`/pod panel\` to access controls (lock/unlock, whitelist, co-owners, etc.)`)],
                    content: `Welcome, ${member}!${presets.length > MAX_PRESETS ? ` Your saved preset exceeds the ${MAX_PRESETS}-user limit, so only the first ${MAX_PRESETS} entries were applied. Use /pod preset list and /pod preset remove to update it.` : ''}`
                });

            } catch (error) {
                // 40032: target user not connected to voice — they disconnected between
                // joining the hub and the bot's move attempt. Benign race, not a permission
                // problem; don't DM the user a misleading error. Just clean up the orphan.
                if (error.code === 40032) {
                    logger.info(`BytePod move aborted for ${member.user.tag}: user disconnected from voice before move (40032), channel ${newChannel?.id}`);
                    if (newChannel) {
                        await newChannel.delete('BytePod creator disconnected before move').catch(() => {});
                    }
                    return;
                }

                logger.error(`Failed to create BytePod for ${member.user.tag}: ${error}`);

                // Only clean up the channel if we never successfully moved the user into it.
                // If setChannel succeeded, the user is in the pod; deleting here would yank
                // them out with no explanation for a downstream DB/welcome-message failure.
                if (newChannel && !userMoved) {
                    await newChannel.delete('BytePod creation failed').catch(() => {});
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

                // Case 1: Owner returned during grace period - cancel transfer
                if (podData.ownerId === member.id && podData.ownerLeftAt && channel.members.has(member.id)) {
                    logger.info(`BytePod owner ${member.id} returned to ${joinedChannelId}, cancelling ownership transfer`);

                    // Cancel pending timeout
                    if (pendingOwnershipTransfers.has(joinedChannelId)) {
                        clearTimeout(pendingOwnershipTransfers.get(joinedChannelId));
                        pendingOwnershipTransfers.delete(joinedChannelId);
                    }

                    // Clear ownerLeftAt only if this member still owns the pod; a transfer may have just committed.
                    const returned = await dbLog.update('bytepods',
                        () => db.update(bytepods)
                            .set({ ownerLeftAt: null })
                            .where(and(eq(bytepods.channelId, joinedChannelId), eq(bytepods.ownerId, member.id), ownerLeftSet()))
                            .run(),
                        { podId: joinedChannelId, userId: member.id, operation: 'ownerReturned' }
                    );

                    // Notify channel
                    if (returned.changes) await announceOwnerReturned(channel, member.id);
                }

                // Case 2: Original owner rejoins AFTER ownership was transferred
                // (They are originalOwnerId but NOT ownerId, and transfer already happened)
                else if (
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
                            .where(eq(bytepods.channelId, joinedChannelId)),
                        { podId: joinedChannelId, userId: member.id, operation: 'backfillOriginalOwner' }
                    );
                    logger.info(`Backfilled originalOwnerId for pod ${joinedChannelId}`);
                }

                // Start a session only if one does not already exist for this user and pod.
                await dbLog.insert('bytepodActiveSessions',
                    () => db.run(sql`INSERT INTO ${bytepodActiveSessions} (pod_id, user_id, guild_id, start_time)
                        SELECT ${joinedChannelId}, ${member.id}, ${guild.id}, ${Date.now()}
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
                } else if (channel.members.size === 0) {
                    // --- CHANNEL EMPTY: DELETE POD ---
                    // Cancel any pending ownership transfer
                    if (pendingOwnershipTransfers.has(leftChannelId)) {
                        clearTimeout(pendingOwnershipTransfers.get(leftChannelId));
                        pendingOwnershipTransfers.delete(leftChannelId);
                    }

                    // --- GENERATE SESSION SUMMARY ---
                    try {
                        // Get stats from tracker or reconstruct
                        let stats = podStatsTracker.get(leftChannelId);
                        if (!stats) {
                            // Bot restart fallback: can't recover past durations, use active sessions for what's left
                            const sessions = await selectPodSessions(leftChannelId, 'summaryFallback');
                            const activeDurations = new Map();
                            const visitorIds = new Set();
                            for (const s of sessions) {
                                const d = Math.floor((Date.now() - s.startTime) / 1000);
                                activeDurations.set(s.userId, (activeDurations.get(s.userId) || 0) + d);
                                visitorIds.add(s.userId);
                            }
                            if (leavingUserDuration) {
                                activeDurations.set(
                                    leavingUserDuration.userId,
                                    (activeDurations.get(leavingUserDuration.userId) || 0) + leavingUserDuration.durationSeconds
                                );
                                visitorIds.add(leavingUserDuration.userId);
                            }
                            stats = {
                                peakUsers: visitorIds.size || 1,
                                currentUsers: sessions.length || 0,
                                visitors: visitorIds,
                                userDurations: activeDurations
                            };
                        }

                        // Use durations accumulated in podStatsTracker as users left throughout the session.
                        // sessions[] is empty here because each user's row is deleted from bytepodActiveSessions
                        // when they leave — so we can't recalculate from DB at this point.
                        const userDurations = new Map(stats.userDurations || []);

                        // Build summary data
                        const summaryData = {
                            podName: channel.name,
                            ownerId: podData.ownerId,
                            guildId: guild.id,
                            startedAt: podData.createdAt,
                            endedAt: new Date(),
                            peakUsers: stats.peakUsers,
                            uniqueVisitors: stats.visitors.size,
                            userDurations: Array.from(userDurations.entries())
                                .map(([userId, durationSeconds]) => ({ userId, durationSeconds }))
                        };

                        // Check if owner wants summaries (default: off)
                        const ownerSettings = await dbLog.select('bytepodUserSettings',
                            () => db.select().from(bytepodUserSettings)
                                .where(and(
                                    eq(bytepodUserSettings.userId, podData.ownerId),
                                    eq(bytepodUserSettings.guildId, guild.id)
                                )).get(),
                            { userId: podData.ownerId, guildId: guild.id }
                        );

                        // Only DM if explicitly enabled
                        if (ownerSettings?.summaryEnabled) {
                            const owner = await newState.client.users.fetch(podData.ownerId).catch(() => null);
                            if (owner) {
                                const summaryEmbed = createSummaryEmbed(summaryData);
                                await owner.send({ embeds: [summaryEmbed] }).catch(() => {
                                    logger.debug(`Could not DM BytePod summary to ${podData.ownerId}`);
                                });
                            }
                        }

                        // Archive to history table
                        const totalSeconds = [...userDurations.values()].reduce((a, b) => a + b, 0);
                        await dbLog.insert('bytepodSessionHistory',
                            () => db.insert(bytepodSessionHistory).values({
                                podId: leftChannelId,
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
                            { podId: leftChannelId, guildId: guild.id }
                        );

                        // Clean up tracker
                        podStatsTracker.delete(leftChannelId);

                    } catch (error) {
                        logger.error(`Failed to generate BytePod summary:`, error);
                        // Continue with deletion regardless
                    }

                    try {
                        // Finalize any remaining sessions
                        for (const s of await selectPodSessions(leftChannelId, 'finalCleanup')) {
                            await finalizeVoiceSession(s, newState.client);
                        }

                        // Delete channel and pod record
                        await channel.delete();
                        await dbLog.delete('bytepods',
                            () => db.delete(bytepods).where(eq(bytepods.channelId, leftChannelId)),
                            { podId: leftChannelId, guildId: guild.id, operation: 'deletePod' }
                        );
                    } catch (error) {
                        // 10003: channel was already deleted (manually, or by a racing cleanup).
                        // Benign — just reconcile the DB. Don't log at error level.
                        if (error.code === 10003) {
                            logger.info(`BytePod ${leftChannelId} already deleted during cleanup, reconciling DB`);
                            await dbLog.delete('bytepods',
                                () => db.delete(bytepods).where(eq(bytepods.channelId, leftChannelId)),
                                { podId: leftChannelId, operation: 'cleanupError' }
                            );
                            await dbLog.delete('bytepodActiveSessions',
                                () => db.delete(bytepodActiveSessions).where(eq(bytepodActiveSessions.podId, leftChannelId)),
                                { podId: leftChannelId, operation: 'cleanupError' }
                            );
                        } else {
                            logger.error(`Failed to cleanup BytePod ${leftChannelId}: ${error}`);
                        }
                    }
                } else if (channel && channel.members.size > 0 && podData.ownerId === member.id) {
                    // --- OWNER LEFT BUT OTHERS REMAIN: SCHEDULE TRANSFER ---

                    // Defensive check: Verify owner is actually absent (Discord sometimes sends false leave events)
                    const freshChannel = guild.channels.cache.get(leftChannelId)
                        || await guild.channels.fetch(leftChannelId).catch(() => null);
                    if (!freshChannel) {
                        logger.debug(`Channel ${leftChannelId} no longer exists, skipping transfer logic`);
                        return;
                    }

                    if (freshChannel.members.has(member.id)) {
                        logger.warn(`[FALSE LEAVE] Owner ${member.id} appears to still be in channel ${leftChannelId} despite leave event. Skipping transfer.`);
                        logger.debug(`[FALSE LEAVE] Channel members: ${Array.from(freshChannel.members.keys()).join(', ')}`);
                        return;
                    }

                    logger.info(`BytePod owner ${member.id} left channel ${leftChannelId} (verified absent), scheduling ownership transfer in 5 minutes`);
                    logger.debug(`Remaining members: ${Array.from(freshChannel.members.keys()).join(', ')}`);

                    // Mark owner as left in DB, only while this member still owns the pod.
                    const leftAt = Date.now();
                    const left = await dbLog.update('bytepods',
                        () => db.update(bytepods)
                            .set({ ownerLeftAt: leftAt })
                            .where(and(eq(bytepods.channelId, leftChannelId), eq(bytepods.ownerId, member.id)))
                            .run(),
                        { podId: leftChannelId, userId: member.id, operation: 'ownerLeft' }
                    );

                    if (left.changes) {
                        scheduleOwnershipTransfer(guild, leftChannelId, undefined, 0, { ownerId: member.id, ownerLeftAt: leftAt });
                    }
                }
            }
        }
    }
};
