const { Events, ActivityType, PermissionFlagsBits } = require('discord.js');
const logger = require('../utils/logger');
const { db, sqlite } = require('../database');
const { bytepodActiveSessions, bytepodVoiceStats, bytepods } = require('../database/schema');
const { eq, and, isNull } = require('drizzle-orm');
const { dbLog } = require('../utils/dbLogger');
const { resumeOwnershipTransfer } = require('./voiceStateUpdate');
const {
    reclaimReservationsSinceBoot, endReclaimRecovery, scheduleOwnerReconcile, withPodLock
} = require('../utils/voice/bytepodOwnershipState');
const { OWNER_PERMISSIONS, ensureOwnerPermissions } = require('../utils/voice/bytepodPermissions');
const { reconcileForcedNicknamesWithRetry } = require('../services/roleModerationService');
const { recoverPendingIncidents } = require('../services/antinukeService');
const { recoverLockdowns, recoverPendingIncidents: recoverPendingAntiraidIncidents } = require('../services/antiraidService');
const { reconcileNativeRules, recoverPendingIncidents: recoverPendingAutomodIncidents } = require('../services/automodService');

const readyTasks = new WeakMap();

function scheduleReadyTask(client, callback, delay, repeating = false) {
    const state = readyTasks.get(client);
    if (!state || state.closed) return;
    const timer = (repeating ? setInterval : setTimeout)(() => {
        if (!repeating) state.timers.delete(timer);
        if (!state.closed) callback();
    }, delay);
    timer.unref?.();
    state.timers.add(timer);
}

async function fetchDiscordResource(fetch, unknownCode) {
    try {
        return { resource: await fetch(), missing: false };
    } catch (error) {
        if (error?.code === unknownCode || error?.rawError?.code === unknownCode) {
            return { resource: null, missing: true };
        }
        throw error;
    }
}

async function recoverAntinuke(client) {
    try {
        const result = await recoverPendingIncidents(client);
        if (result.recovered) logger.info(`AntiNuke incidents recovered: ${result.recovered}`);
        result.failures.forEach(failure => logger.error(`AntiNuke recovery failed for ${failure}`));
        if (result.remaining) {
            logger.warn(`AntiNuke incidents still pending: ${result.remaining}`);
            scheduleReadyTask(client, () => recoverAntinuke(client), Math.max(30000, result.retryAfterMs || 0));
        }
    } catch (error) {
        logger.error(`Failed to recover AntiNuke incidents on startup: ${error.message}`);
    }
}

async function reconcileAutomod(client) {
    try {
        const result = await reconcileNativeRules(client);
        result.failures.forEach(failure => logger.error(`AutoMod migration reconciliation failed for ${failure}`));
        if (result.failures.length) {
            scheduleReadyTask(client, () => reconcileAutomod(client), 30000);
        }
    } catch (error) {
        logger.error(`Failed to reconcile AutoMod migration: ${error.message}`);
        scheduleReadyTask(client, () => reconcileAutomod(client), 30000);
    }
}

// Helper to finalize a stale voice session
async function finalizeStaleSession(session, client) {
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
    if (durationMinutes > 0 && client?.activityStreakService && !client.levelAnalyticsService) {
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

module.exports = {
    name: Events.ClientReady,
    once: true,
    async execute(client) {
        client.stopReadyTasks?.();
        const state = { closed: false, timers: new Set() };
        readyTasks.set(client, state);
        client.stopReadyTasks = () => {
            state.closed = true;
            for (const timer of state.timers) clearTimeout(timer);
            state.timers.clear();
        };
        logger.success(`Ready! Logged in as ${client.user.tag}`);
        logger.info(`Bot is active in ${client.guilds.cache.size} guilds.`);

        const ticketReady = (async () => {
            try {
                const { TicketService } = require('../services/ticketService');
                const service = client.ticketService = new TicketService(client);
                await service.reconcile();
                if (state.closed) return;
                service.start();
                logger.success('Ticket service initialized');
            } catch (e) {
                logger.error(`Failed to initialize ticket service: ${e}`);
            }
        })();

        try {
            const { VoiceMasterService } = require('../services/voiceMasterService');
            const service = client.voiceMasterService = new VoiceMasterService({ client, sqlite });
            const recovery = await service.reconcile();
            if (state.closed) return;
            service.startCleanup();
            if (recovery.active || recovery.deleted || recovery.lost || recovery.ambiguous) {
                logger.info(`VoiceMaster recovery: ${recovery.active} active, ${recovery.deleted} deleted, ${recovery.lost} lost, ${recovery.ambiguous} ambiguous`);
            }
            recovery.failures.forEach(failure => logger.warn(`VoiceMaster recovery failed for ${failure.channelId}: ${failure.error}`));
            logger.success('VoiceMaster service initialized');
        } catch (error) {
            logger.error(`Failed to initialize VoiceMaster service: ${error.message}`);
        }
        if (state.closed) return;

        await recoverAntinuke(client);

        const interruptedSecurityIncidents = recoverPendingAntiraidIncidents() + recoverPendingAutomodIncidents();
        if (interruptedSecurityIncidents) logger.warn(`Marked ${interruptedSecurityIncidents} interrupted security incidents as failed.`);

        recoverLockdowns(client).then(result => {
            result.failures.forEach(failure => logger.error(`AntiRaid lockdown recovery failed for ${failure}`));
        }).catch(error => logger.error(`Failed to recover AntiRaid lockdowns: ${error.message}`));
        reconcileAutomod(client);

        reconcileForcedNicknamesWithRetry(client).then(result => {
            if (result.reconciled) logger.info(`Forced nicknames reconciled: ${result.reconciled}`);
            result.failures.forEach(failure => logger.error(`Forced nickname reconciliation failed for ${failure}`));
        }).catch(error => {
            logger.error(`Failed to reconcile forced nicknames on startup: ${error.message}`);
        });

        // Voice-session recovery below records activity, so this service must exist first.
        try {
            const ActivityStreakService = require('../services/activityStreakService');
            client.activityStreakService = new ActivityStreakService(client);
            client.activityStreakService.startDailyCheck();
            logger.success('Activity streak service initialized');

            await client.activityStreakService.cleanupOrphanedRoles();
            scheduleReadyTask(client, () => {
                client.activityStreakService.cleanupOrphanedRoles().catch((error) => {
                    logger.error('Scheduled role cleanup failed:', error);
                });
            }, 86400000, true);
            logger.success('Achievement role cleanup scheduled');
        } catch (e) {
            logger.error(`Failed to initialize activity streak service: ${e}`);
        }

        try {
            const LevelAnalyticsService = require('../services/levelAnalyticsService');
            client.levelAnalyticsService = new LevelAnalyticsService({
                sqlite, client, imageQueue: client.imageProcessingQueue
            });
            const analytics = client.levelAnalyticsService;
            const recovery = await analytics.reconcileStartup(client);
            recovery.failures.forEach(failure => logger.error(
                `Level analytics baseline failed for ${failure.guildId}: ${failure.error}`
            ));
            const boards = await analytics.refreshLiveBoards();
            boards.failures.forEach(failure => logger.error(
                `Live level board recovery failed for ${failure.guildId}/${failure.channelId}/${failure.metric}: ${failure.error}`
            ));
            analytics.scheduleInterval(() => analytics.refreshLiveBoards()
                .then(result => result.failures.forEach(failure => logger.error(
                    `Live level board refresh failed for ${failure.guildId}/${failure.channelId}/${failure.metric}: ${failure.error}`
                )))
                .catch(error => logger.error(`Live level board refresh failed: ${error.message}`)), 5 * 60 * 1000);
            await analytics.processRoleJobs();
            analytics.scheduleInterval(() => analytics.processRoleJobs()
                .catch(error => logger.error(`Level role reconciliation retry failed: ${error.message}`)), 30 * 1000);
            const prune = () => analytics.drainAnalytics().then(removed => {
                if (removed.daily || removed.activity || removed.dedupe || removed.reactions) logger.info(
                    `Analytics retention pruned ${removed.daily} daily, ${removed.activity} member, ${removed.dedupe} dedupe, and ${removed.reactions} reaction rows`
                );
            }).catch(error => logger.error(`Analytics retention prune failed: ${error.message}`));
            prune();
            analytics.scheduleInterval(prune, 24 * 60 * 60 * 1000);
            logger.success('Level analytics service initialized');
        } catch (e) {
            logger.error(`Failed to initialize level analytics service: ${e}`);
        }

        try {
            const EventLoggingService = require('../services/eventLoggingService');
            client.eventLoggingService = new EventLoggingService({ sqlite, client });
            await client.eventLoggingService.processOutbox();
            scheduleReadyTask(client, () => client.eventLoggingService.processOutbox()
                .catch(error => logger.error(`Event log delivery retry failed: ${error.message}`)), 1000, true);
            logger.success('Event logging service initialized');
        } catch (e) {
            logger.error(`Failed to initialize event logging service: ${e}`);
        }

        // --- Validate Active BytePod Sessions (Restart Resilience) ---
        try {
            const activeSessions = await dbLog.select('bytepodActiveSessions',
                () => db.select().from(bytepodActiveSessions),
                { operation: 'startupValidation' }
            );
            let finalized = 0;
            let continued = 0;

            for (const session of activeSessions) {
                try {
                    const guildResult = await fetchDiscordResource(
                        () => client.guilds.fetch(session.guildId),
                        10004
                    );
                    if (guildResult.missing) {
                        // Guild no longer accessible, cleanup session
                        await finalizeStaleSession(session, client);
                        finalized++;
                        continue;
                    }
                    const guild = guildResult.resource;

                    const channelResult = await fetchDiscordResource(
                        () => guild.channels.fetch(session.podId),
                        10003
                    );
                    if (channelResult.missing) {
                        // Channel deleted while bot was offline, finalize session
                        await finalizeStaleSession(session, client);
                        finalized++;
                        continue;
                    }
                    const channel = channelResult.resource;

                    const member = channel.members.get(session.userId);
                    if (!member) {
                        // User left while bot was offline, finalize session
                        await finalizeStaleSession(session, client);
                        finalized++;
                    } else {
                        // User is still in channel, session continues
                        continued++;
                    }
                } catch (e) {
                    logger.error(`Session validation error for session ${session.id}: ${e}`);
                }
            }

            if (activeSessions.length > 0) {
                logger.info(`BytePod sessions: ${finalized} finalized, ${continued} continuing`);
            }
        } catch (e) {
            logger.error(`Failed to validate BytePod sessions on startup: ${e}`);
        }

        // --- Validate BytePod Channels (Cleanup orphans & empty pods) ---
        try {
            const allPods = await dbLog.select('bytepods',
                () => db.select().from(bytepods).where(isNull(bytepods.sourceChannelId)),
                { operation: 'startupCleanup' }
            );
            let deleted = 0;
            let orphaned = 0;
            let active = 0;

            for (const pod of allPods) {
                try {
                    const guildResult = await fetchDiscordResource(
                        () => client.guilds.fetch(pod.guildId),
                        10004
                    );
                    if (guildResult.missing) {
                        // Guild no longer accessible, remove DB record
                        await dbLog.delete('bytepods',
                            () => db.delete(bytepods).where(eq(bytepods.channelId, pod.channelId)),
                            { podId: pod.channelId, guildId: pod.guildId, operation: 'orphanedGuild' }
                        );
                        orphaned++;
                        continue;
                    }
                    const guild = guildResult.resource;

                    const channelResult = await fetchDiscordResource(
                        () => guild.channels.fetch(pod.channelId),
                        10003
                    );
                    if (channelResult.missing) {
                        // Channel was deleted while bot was offline, cleanup DB
                        await dbLog.delete('bytepods',
                            () => db.delete(bytepods).where(eq(bytepods.channelId, pod.channelId)),
                            { podId: pod.channelId, guildId: pod.guildId, operation: 'orphanedChannel' }
                        );
                        orphaned++;
                        continue;
                    }
                    const channel = channelResult.resource;

                    // Channel exists - check if empty
                    if (channel.members.size === 0) {
                        // Empty pod, delete it
                        await channel.delete('BytePod cleanup: Empty on bot restart');
                        await dbLog.delete('bytepods',
                            () => db.delete(bytepods).where(eq(bytepods.channelId, pod.channelId)),
                            { podId: pod.channelId, guildId: pod.guildId, operation: 'emptyPod' }
                        );
                        deleted++;
                    } else {
                        // Pod has members, keep it
                        active++;
                        // A reservation survives a restart even if its prompt never reached Discord.
                        // Release it unless a reclaim prompt from this bot is still in the channel.
                        if (pod.reclaimRequestPending) {
                            try {
                                const prefix = new RegExp(`^bytepod_reclaim_(request|accept|deny)_${pod.channelId}_`);
                                const recent = await channel.messages.fetch({ limit: 100 });
                                const delivered = recent.some(m => m.author?.id === client.user.id
                                    && m.components?.some(row => row.components?.some(c => prefix.test(c.customId ?? ''))));
                                // A short page we were allowed to read proves absence; a full or unreadable one does not.
                                const absent = !delivered && recent.size < 100 && channel.permissionsFor(client.user)
                                    ?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]);
                                // Reservations made by this process may still have their prompt in flight.
                                if (absent && !reclaimReservationsSinceBoot.has(pod.channelId)) {
                                    await dbLog.update('bytepods',
                                        () => db.update(bytepods).set({ reclaimRequestPending: false }).where(and(
                                            eq(bytepods.channelId, pod.channelId),
                                            eq(bytepods.reclaimRequestPending, true),
                                            eq(bytepods.ownerId, pod.ownerId),
                                            pod.originalOwnerId == null ? isNull(bytepods.originalOwnerId) : eq(bytepods.originalOwnerId, pod.originalOwnerId)
                                        )),
                                        { podId: pod.channelId, guildId: pod.guildId, operation: 'staleReclaimReservation' }
                                    );
                                }
                            } catch (e) {
                                logger.warn(`Could not verify reclaim prompt for pod ${pod.channelId}: ${e.message}`);
                            }
                        }
                        // Under the pod lock and from a fresh row: a reclaim or voice event may have changed
                        // ownership or the departure while this loop awaited Discord.
                        try {
                            await withPodLock(pod.channelId, async () => {
                                await resumeOwnershipTransfer(guild, channel);
                                const current = db.select().from(bytepods).where(eq(bytepods.channelId, pod.channelId)).get();
                                if (!current) return;
                                // The DB owner must hold the owner grant; a crash or given-up reconcile may have left it missing.
                                const grant = channel.permissionOverwrites.cache.get(current.ownerId);
                                if (!Object.keys(OWNER_PERMISSIONS).every(key => grant?.allow.has(PermissionFlagsBits[key]))) {
                                    await ensureOwnerPermissions(channel, current.ownerId);
                                }
                            });
                        } catch (e) {
                            logger.warn(`Could not reconcile BytePod owner permissions for ${pod.channelId}: ${e.message}`);
                            scheduleOwnerReconcile(channel);
                        }
                    }
                } catch (e) {
                    logger.error(`BytePod cleanup error for ${pod.channelId}: ${e.message}`);
                }
            }

            if (allPods.length > 0) {
                logger.info(`BytePod cleanup: ${deleted} empty deleted, ${orphaned} orphaned removed, ${active} active`);
            }
        } catch (e) {
            logger.error(`Failed to validate BytePod channels on startup: ${e}`);
        } finally {
            endReclaimRecovery();
        }

        // --- Initialize Birthday Service ---
        try {
            const BirthdayService = require('../services/birthdayService');
            client.birthdayService = new BirthdayService(client);
            client.birthdayService.startDailyCheck();
            logger.success('Birthday service initialized');
        } catch (e) {
            logger.error(`Failed to initialize birthday service: ${e}`);
        }

        // --- Initialize Auto-Responder Service ---
        try {
            const AutoResponderService = require('../services/autoResponderService');
            client.autoResponderService = new AutoResponderService(client);
            logger.success('Auto-responder service initialized');
        } catch (e) {
            logger.error(`Failed to initialize auto-responder service: ${e}`);
        }

        // --- Initialize message/member automation ---
        try {
            const AutomationService = require('../services/automationService');
            client.automationService = new AutomationService(client);
            const RoleAutomationService = require('../services/roleAutomationService');
            client.roleAutomationService = new RoleAutomationService(client, client.automationService);
            const RichContentService = require('../services/richContentService');
            client.richContentService = new RichContentService(client, client.automationService);
            await client.automationService.start();
            logger.success('Automation service initialized');
        } catch (e) {
            logger.error(`Failed to initialize automation service: ${e}`);
        }

        try {
            const { GiveawayService } = require('../services/giveawayService');
            const service = client.giveawayService = new GiveawayService(client);
            await service.reconcile();
            if (state.closed) return;
            service.start();
            logger.success('Giveaway service initialized');
        } catch (e) {
            logger.error(`Failed to initialize giveaway service: ${e}`);
        }
        if (state.closed) return;

        try {
            const { CommunityUtilityService } = require('../services/communityUtilityService');
            client.communityUtilityService = new CommunityUtilityService(client);
            await client.communityUtilityService.reconcile();
            client.communityUtilityService.start();
            logger.success('Community utility service initialized');
        } catch (e) {
            logger.error(`Failed to initialize community utility service: ${e}`);
        }

        try {
            const { EconomyService } = require('../services/economyService');
            client.economyService = new EconomyService({ client, sqlite });
            const recovery = await client.economyService.reconcile();
            if (recovery.reconciled || recovery.pending || recovery.refundedGames) {
                logger.info(`Economy recovery: ${recovery.reconciled} shops reconciled, ${recovery.pending} pending, ${recovery.refundedGames} games refunded`);
            }
            logger.success('Economy service initialized');
        } catch (e) {
            logger.error(`Failed to initialize economy service: ${e}`);
        }

        if (process.env.MUSIC_LIBRARY_PATH) {
            try {
                const { MusicLibrary, MusicService } = require('../services/musicService');
                MusicService.checkRuntime();
                client.musicService = new MusicService({
                    library: new MusicLibrary(process.env.MUSIC_LIBRARY_PATH), db
                });
                logger.success('Music service initialized');
            } catch (e) {
                client.musicUnavailableReason = e.message;
                logger.error(`Failed to initialize music service: ${e.message}`);
            }
        } else {
            logger.info('Music service disabled: MUSIC_LIBRARY_PATH is not configured');
        }

        try {
            const { FunService } = require('../services/funService');
            client.funService = new FunService({ sqlite });
            logger.success('Fun service initialized');
        } catch (e) {
            logger.error(`Failed to initialize fun service: ${e}`);
        }

        try {
            const { LastfmService } = require('../services/lastfmService');
            const { LastfmOAuthServer } = require('../services/lastfmOAuthServer');
            client.lastfmService = new LastfmService({ sqlite, queue: client.imageProcessingQueue });
            client.lastfmOAuthServer = new LastfmOAuthServer(client.lastfmService);
            const oauth = await client.lastfmOAuthServer.start();
            logger.success(`Last.fm service initialized${oauth ? ' with OAuth callback' : ' in read-only mode'}`);
        } catch (e) {
            logger.error(`Failed to initialize Last.fm service: ${e}`);
        }

        await ticketReady;
        if (state.closed) return;

        // --- Initialize Starboard Service ---
        try {
            const StarboardService = require('../services/starboardService');
            client.starboardService = new StarboardService(client);
            logger.success('Starboard service initialized');
        } catch (e) {
            logger.error(`Failed to initialize starboard service: ${e}`);
        }

        // --- Initialize Reminder Service ---
        try {
            const ReminderService = require('../services/reminderService');
            client.reminderService = new ReminderService(client);
            await client.reminderService.loadReminders();
            logger.success('Reminder service initialized');
        } catch (e) {
            logger.error(`Failed to initialize reminder service: ${e}`);
        }

        // --- Rich Presence Rotation ---
        let i = 0;
        scheduleReadyTask(client, () => {
            const activities = [
                { name: 'Doomscrolling (Ranked) 🟣', type: ActivityType.Playing },
                { name: 'Touch Grass (Any%) 🟣', type: ActivityType.Playing },
                { name: 'Existential Dread (Hard Mode) 🟣', type: ActivityType.Playing },
            ];

            client.user.setPresence({
                activities: [activities[i]],
                status: 'online',
            });
            i = ++i % activities.length;
        }, 3_600_000, true);
    },
};
