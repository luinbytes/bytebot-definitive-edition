const { Events, ActivityType, PermissionFlagsBits } = require('discord.js');
const logger = require('../utils/logger');
const { db, sqlite } = require('../database');
const { bytepodActiveSessions, bytepods } = require('../database/schema');
const { eq, and, isNull } = require('drizzle-orm');
const { dbLog } = require('../utils/dbLogger');
const { settleOwnerPresence } = require('./voiceStateUpdate');
const { finalizeVoiceSession, touchActiveSessions, recoveredSessionEnd, SESSION_SEEN_INTERVAL_MS } = require('../utils/voice/voiceSessionFinalize');
const {
    reclaimReservationsSinceBoot, endReclaimRecovery, scheduleOwnerReconcile, withPodLock
} = require('../utils/voice/bytepodOwnershipState');
const { OWNER_PERMISSIONS, ensureOwnerPermissions } = require('../utils/voice/bytepodPermissions');
const { reconcileForcedNicknamesWithRetry } = require('../services/roleModerationService');
const { recoverPendingIncidents } = require('../services/antinukeService');
const { recoverLockdowns, recoverPendingIncidents: recoverPendingAntiraidIncidents } = require('../services/antiraidService');
const { reconcileNativeRules, recoverPendingIncidents: recoverPendingAutomodIncidents } = require('../services/automodService');
const { sweep } = require('../services/voiceMasterRetirement');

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

module.exports = {
    name: Events.ClientReady,
    once: true,
    async execute(client) {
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

        const sweepVoiceMaster = () => sweep(client)
            .catch(error => logger.error(`VoiceMaster retirement sweep failed: ${error.message}`));
        // Awaited so giveaway draws below never count a join role that is due to be taken back.
        await sweepVoiceMaster();
        if (state.closed) return;
        scheduleReadyTask(client, sweepVoiceMaster, 10 * 60 * 1000, true);

        await recoverAntinuke(client);
        if (state.closed) return;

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
            scheduleReadyTask(client, () => client.activityStreakService.cleanupOrphanedRoles(), 86400000, true);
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
            const refreshBoards = async verb => {
                const boards = await analytics.refreshLiveBoards();
                boards.failures.forEach(failure => logger.error(
                    `Live level board ${verb} failed for ${failure.guildId}/${failure.channelId}/${failure.metric}: ${failure.error}`
                ));
            };
            await refreshBoards('recovery');
            analytics.scheduleInterval(() => refreshBoards('refresh')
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

        try {
            const activeSessions = await dbLog.select('bytepodActiveSessions',
                () => db.select().from(bytepodActiveSessions),
                { operation: 'startupValidation' }
            );
            let finalized = 0;
            let continued = 0;

            for (const session of activeSessions) {
                try {
                    const { resource: guild } = await fetchDiscordResource(
                        () => client.guilds.fetch(session.guildId),
                        10004
                    );
                    const { resource: channel } = guild
                        ? await fetchDiscordResource(() => guild.channels.fetch(session.podId), 10003)
                        : { resource: null };
                    if (channel?.members.get(session.userId)) {
                        continued++;
                    } else {
                        await finalizeVoiceSession(session, client, recoveredSessionEnd(session));
                        finalized++;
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

        // Mark open sessions as seen from now on, so the next restart credits only time the bot was up.
        // Started after recovery so it cannot overwrite the marks recovery reads.
        const markSessionsSeen = () => {
            try {
                touchActiveSessions();
            } catch (error) {
                logger.error('Failed to mark BytePod sessions as seen:', error);
            }
        };
        markSessionsSeen();
        scheduleReadyTask(client, markSessionsSeen, SESSION_SEEN_INTERVAL_MS, true);

        try {
            const allPods = await dbLog.select('bytepods',
                () => db.select().from(bytepods).where(isNull(bytepods.sourceChannelId)),
                { operation: 'startupCleanup' }
            );
            const removePod = (pod, operation) => dbLog.delete('bytepods',
                () => db.delete(bytepods).where(eq(bytepods.channelId, pod.channelId)),
                { podId: pod.channelId, guildId: pod.guildId, operation }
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
                        await removePod(pod, 'orphanedGuild');
                        orphaned++;
                        continue;
                    }
                    const guild = guildResult.resource;

                    const channelResult = await fetchDiscordResource(
                        () => guild.channels.fetch(pod.channelId),
                        10003
                    );
                    if (channelResult.missing) {
                        await removePod(pod, 'orphanedChannel');
                        orphaned++;
                        continue;
                    }
                    const channel = channelResult.resource;

                    if (channel.members.size === 0) {
                        await channel.delete('BytePod cleanup: Empty on bot restart');
                        await removePod(pod, 'emptyPod');
                        deleted++;
                    } else {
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
                                await settleOwnerPresence(guild, channel);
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

        try {
            const BirthdayService = require('../services/birthdayService');
            client.birthdayService = new BirthdayService(client);
            client.birthdayService.startDailyCheck();
            logger.success('Birthday service initialized');
        } catch (e) {
            logger.error(`Failed to initialize birthday service: ${e}`);
        }

        try {
            const AutoResponderService = require('../services/autoResponderService');
            client.autoResponderService = new AutoResponderService(client);
            logger.success('Auto-responder service initialized');
        } catch (e) {
            logger.error(`Failed to initialize auto-responder service: ${e}`);
        }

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

        try {
            const StarboardService = require('../services/starboardService');
            client.starboardService = new StarboardService(client);
            logger.success('Starboard service initialized');
        } catch (e) {
            logger.error(`Failed to initialize starboard service: ${e}`);
        }

        try {
            const ReminderService = require('../services/reminderService');
            client.reminderService = new ReminderService(client);
            await client.reminderService.loadReminders();
            logger.success('Reminder service initialized');
        } catch (e) {
            logger.error(`Failed to initialize reminder service: ${e}`);
        }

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
