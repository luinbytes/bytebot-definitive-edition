const { db } = require('../database');
const {
    activityStreaks,
    activityAchievements,
    activityLogs,
    achievementDefinitions,
    customAchievements,
    achievementRoleConfig,
    achievementRoles,
    guilds,
    users
} = require('../database/schema');
const { eq, and, or, lt, gte, isNull, desc, sql } = require('drizzle-orm');
const { PermissionFlagsBits, escapeMarkdown } = require('discord.js');
const { scheduleDailyUtc } = require('../utils/dailySchedule');
const logger = require('../utils/logger');
const embeds = require('../utils/embeds');
const { dbLog } = require('../utils/dbLogger');
const { fetchMember, RoleManager } = require('../utils/discordApiUtil');
const { AchievementStats, seasonStats, seasonWindow } = require('./achievementStats');
const { ACHIEVEMENT_CHAINS, ALL_ACHIEVEMENTS, CORE_ACHIEVEMENTS } = require('../data/achievementDefinitions');

const NO_STREAK_COVERAGE = '';

const activityRules = [];
const metaRules = [];
const seasonalRules = [];
for (const { id, category, criteria, seasonal, startDate, endDate } of ALL_ACHIEVEMENTS) {
    const rule = { id, thresholds: Object.entries(JSON.parse(criteria)) };
    if (seasonal) seasonalRules.push({ ...rule, startDate, endDate });
    else if (category === 'meta') metaRules.push(rule);
    else activityRules.push(rule);
}
const coreIds = new Set(CORE_ACHIEVEMENTS.map(achievement => achievement.id));

const MISSED_ACHIEVEMENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

class AchievementManager {
    constructor() {
        this.achievements = new Map(); // id -> achievement definition
        this.lastLoad = null;
        this.cacheExpiry = 3600000; // 1 hour in ms
    }

    async loadDefinitions() {
        try {
            const now = Date.now();

            if (this.lastLoad && (now - this.lastLoad) < this.cacheExpiry) {
                return;
            }

            logger.debug('Loading achievement definitions from database...');

            // Load core achievements from achievementDefinitions table
            let coreAchievements = await dbLog.select('achievementDefinitions',
                () => db.select()
                    .from(achievementDefinitions),
                {}
            );

            // Sync the shipped definitions once per process: new ones are inserted and edited ones
            // (thresholds, names, rewards) replace what older databases stored.
            if (!this.definitionsSynced) {
                await this.seedAchievements();
                this.definitionsSynced = true;
                coreAchievements = await dbLog.select('achievementDefinitions',
                    () => db.select()
                        .from(achievementDefinitions),
                    { operation: 'reload after sync' }
                );
            }

            this.achievements.clear();

            for (const achievement of coreAchievements) {
                let criteria = {};
                try {
                    criteria = JSON.parse(achievement.criteria);
                } catch (e) {
                    logger.warn(`Invalid criteria JSON for achievement ${achievement.id}`);
                }

                const achData = {
                    ...achievement,
                    criteria
                };

                this.achievements.set(achievement.id, achData);
            }

            this.lastLoad = now;
            logger.success(`Loaded ${this.achievements.size} achievement definitions`);

        } catch (error) {
            logger.error('Failed to load achievement definitions:', error);
        }
    }

    async seedAchievements() {
        try {
            logger.info(`Seeding ${ALL_ACHIEVEMENTS.length} achievements...`);

            let inserted = 0;

            for (const achievement of ALL_ACHIEVEMENTS) {
                try {
                    const achievementData = {
                        ...achievement,
                        createdAt: new Date()
                    };

                    // Convert startDate/endDate from strings to Date objects if present
                    if (achievement.startDate && typeof achievement.startDate === 'string') {
                        achievementData.startDate = new Date(achievement.startDate);
                    }
                    if (achievement.endDate && typeof achievement.endDate === 'string') {
                        achievementData.endDate = new Date(achievement.endDate);
                    }

                    const { id: _id, createdAt: _createdAt, ...changes } = achievementData;
                    await dbLog.insert('achievementDefinitions',
                        () => db.insert(achievementDefinitions).values(achievementData)
                            .onConflictDoUpdate({ target: achievementDefinitions.id, set: changes }),
                        { achievementId: achievement.id }
                    );
                    inserted++;
                } catch (error) {
                    logger.debug(`Skipped ${achievement.id}:`, error.message);
                }
            }

            logger.success(`Synced ${inserted} achievement definitions`);

        } catch (error) {
            logger.error('Failed to auto-seed achievements:', error);
        }
    }

    async getById(id, guildId) {
        await this.loadDefinitions();
        const core = this.achievements.get(id);
        if (core) return core;
        if (!guildId) return null;
        const custom = await this.getCustomAchievements(guildId);
        return custom.find(achievement => achievement.id === id) || null;
    }

    async getCustomAchievements(guildId) {
        try {
            const custom = await dbLog.select('customAchievements',
                () => db.select()
                    .from(customAchievements)
                    .where(and(
                        eq(customAchievements.guildId, guildId),
                        eq(customAchievements.enabled, true)
                    )),
                { guildId }
            );

            return custom.map(ach => {
                let criteria = {};
                try {
                    criteria = ach.criteria ? JSON.parse(ach.criteria) : {};
                } catch (e) {
                    logger.warn(`Invalid criteria JSON for custom achievement ${ach.achievementId}`);
                }

                return {
                    ...ach,
                    id: ach.achievementId,
                    criteria
                };
            });
        } catch (error) {
            logger.error(`Failed to load custom achievements for guild ${guildId}:`, error);
            return [];
        }
    }

    isSeasonalActive(achievement, checkDate = new Date()) {
        if (!achievement.seasonal) {
            return true;
        }

        if (!achievement.startDate || !achievement.endDate) {
            logger.warn(`Seasonal achievement ${achievement.id} missing date range`);
            return false;
        }

        return seasonWindow(achievement, new Date(checkDate).toISOString().slice(0, 10)) !== null;
    }
}

const DAILY_COUNTERS = {
    message: 'messageCount',
    voice: 'voiceMinutes',
    command: 'commandsRun',
    reaction: 'reactionsGiven',
    channelJoin: 'channelsJoined',
    bytepod: 'bytepodsCreated'
};

const achievementManager = new AchievementManager();

class ActivityStreakService {
    constructor(client) {
        this.client = client;
        this.dailyCheck = null;
        this.achievementManager = achievementManager; // Expose achievement manager
        this.stats = new AchievementStats(client);
    }

    async isAchievementsEnabled(guildId) {
        try {
            const guild = await dbLog.select('guilds',
                () => db.select()
                    .from(guilds)
                    .where(eq(guilds.id, guildId))
                    .get(),
                { guildId, operation: 'checkAchievementsEnabled' }
            );

            return !guild || guild.achievementsEnabled !== false;

        } catch (error) {
            logger.error(`Error checking if achievements are enabled for guild ${guildId}:`, error);
            // On error, default to enabled to avoid breaking existing functionality
            return true;
        }
    }

    async isUserOptedOut(userId) {
        try {
            const user = await dbLog.select('users',
                () => db.select()
                    .from(users)
                    .where(eq(users.id, userId))
                    .get(),
                { userId, operation: 'checkUserOptOut' }
            );

            return user?.achievementsOptedOut === true;

        } catch (error) {
            logger.error(`Error checking user opt-out for ${userId}:`, error);
            // On error, default to NOT opted out (continue tracking)
            return false;
        }
    }

    startDailyCheck() {
        this.dailyCheck = scheduleDailyUtc(() => this.processDailyStreaks());
        logger.info(`Activity Streak system initialized. First check in ${Math.round(this.dailyCheck.msUntilMidnight / 60000)} minutes (at midnight UTC)`);

        this.checkMissedDays();
    }

    async checkMissedDays() {
        try {
            // A bot that was down on the 1st owes this month's freeze before any missed day is judged.
            await this.resetMonthlyFreezes();
            const processedCount = await this.reconcileAllStreaks('checkMissedDays');
            if (processedCount > 0) {
                logger.success(`Processed ${processedCount} missed streak check(s)`);
            }

            await this.processMissedAchievements();

        } catch (error) {
            logger.error('Error checking missed streak days:', error);
        }
    }

    async processMissedAchievements() {
        try {
            logger.info('Checking for achievements earned while bot was offline...');

            // Activity is only recorded while the bot runs, so only members active recently can have an
            // unchecked milestone. Checking everyone on every restart does not scale with old servers.
            const since = new Date(Date.now() - MISSED_ACHIEVEMENT_WINDOW_MS);
            const allStreaks = await dbLog.select('activityStreaks',
                () => db.select({ userId: activityStreaks.userId, guildId: activityStreaks.guildId })
                    .from(activityStreaks)
                    .where(gte(activityStreaks.updatedAt, since)),
                { operation: 'processMissedAchievements' }
            );
            let checkedUsers = 0;
            let awardsGranted = 0;

            for (const streak of allStreaks) {
                try {
                    awardsGranted += await this.checkAllAchievements(streak.userId, streak.guildId);
                    checkedUsers++;
                    // Let messages and interactions through between batches.
                    if (checkedUsers % 100 === 0) await new Promise(resolve => setImmediate(resolve));
                } catch (error) {
                    logger.debug(`Error checking achievements for user ${streak.userId}:`, error.message);
                }
            }

            if (checkedUsers > 0) {
                logger.success(`Checked achievements for ${checkedUsers} users on startup (${awardsGranted} new achievements awarded)`);
            }

        } catch (error) {
            logger.error('Error processing missed achievements:', error);
        }
    }

    /** Returns how many achievements were awarded. */
    async checkAllAchievements(userId, guildId) {
        try {
            const streakData = await dbLog.select('activityStreaks',
                () => db.select()
                    .from(activityStreaks)
                    .where(and(
                        eq(activityStreaks.userId, userId),
                        eq(activityStreaks.guildId, guildId)
                    ))
                    .get(),
                { userId, guildId }
            );

            if (!streakData) {
                logger.debug(`No streak data for user ${userId} in guild ${guildId}`);
                return 0;
            }

            const awarded = await this.awardEligibleAchievements(userId, guildId, streakData.currentStreak, streakData.totalActiveDays);
            if (awarded > 0) {
                logger.success(`Awarded ${awarded} achievements to user ${userId} in guild ${guildId}`);
            }
            return awarded;

        } catch (error) {
            logger.error(`Error checking all achievements for user ${userId}:`, error);
            return 0;
        }
    }

    async processDailyStreaks() {
        logger.info('Running daily activity streak check...');

        try {
            // Refill this month's freezes first, so a missed day in a new month can use the new freeze
            // and a freeze spent below is not handed straight back.
            await this.resetMonthlyFreezes();

            const updatedCount = await this.reconcileAllStreaks('processDailyStreaks');
            logger.success(`Daily streak check complete: ${updatedCount} streak(s) processed`);
        } catch (error) {
            logger.error('Error during daily streak check:', error);
        }
    }

    /** Returns how many streaks had missed days to settle. */
    async reconcileAllStreaks(operation) {
        const streaks = await dbLog.select('activityStreaks',
            // Only live streaks can miss a day; reconcileMissedStreakDays skips the rest anyway.
            () => db.select()
                .from(activityStreaks)
                .where(sql`${activityStreaks.currentStreak} > 0`),
            { operation }
        );
        const today = this.getTodayDateString();
        let count = 0;
        for (const streak of streaks) {
            if (await this.reconcileMissedStreakDays(streak, today)) count++;
        }
        return count;
    }

    async reconcileMissedStreakDays(streak, today) {
        const coveredThrough = streak.streakCoveredThrough ?? streak.lastActivityDate;
        if (!coveredThrough || coveredThrough >= today || streak.currentStreak <= 0) return false;
        const missedDays = this.getDaysBetween(coveredThrough, today) - 1;
        if (missedDays <= 0) return false;

        const yesterday = new Date(`${today}T00:00:00Z`);
        yesterday.setUTCDate(yesterday.getUTCDate() - 1);
        const result = await dbLog.update('activityStreaks',
            () => db.update(activityStreaks)
                .set({
                    // Freezes only spend when they save the streak; a streak that is lost anyway keeps them.
                    currentStreak: missedDays <= streak.freezesAvailable ? streak.currentStreak : 0,
                    freezesAvailable: missedDays <= streak.freezesAvailable
                        ? streak.freezesAvailable - missedDays
                        : streak.freezesAvailable,
                    ...(missedDays <= streak.freezesAvailable
                        ? { freezesUsed: sql`${activityStreaks.freezesUsed} + ${missedDays}` } : {}),
                    streakCoveredThrough: yesterday.toISOString().slice(0, 10),
                    updatedAt: new Date()
                })
                .where(and(
                    eq(activityStreaks.userId, streak.userId),
                    eq(activityStreaks.guildId, streak.guildId),
                    sql`${activityStreaks.streakCoveredThrough} IS ${streak.streakCoveredThrough}`,
                    sql`${activityStreaks.lastActivityDate} IS ${streak.lastActivityDate}`,
                    eq(activityStreaks.currentStreak, streak.currentStreak),
                    eq(activityStreaks.freezesAvailable, streak.freezesAvailable)
                )),
            { userId: streak.userId, guildId: streak.guildId, operation: 'reconcile-missed-days' }
        );
        return result.changes > 0;
    }

    /** Adds value to one of the member's daily counters. value is 1 per event, and minutes for voice. */
    async recordActivity(userId, guildId, activityType, value = 1) {
        const field = DAILY_COUNTERS[activityType];
        if (!field) return;
        try {
            const today = this.getTodayDateString();
            await dbLog.insert('activityLogs',
                () => db.insert(activityLogs)
                    .values({
                        userId,
                        guildId,
                        activityDate: today,
                        [field]: value,
                        updatedAt: new Date()
                    })
                    .onConflictDoUpdate({
                        target: [activityLogs.userId, activityLogs.guildId, activityLogs.activityDate],
                        set: { [field]: sql`${activityLogs[field]} + ${value}`, updatedAt: new Date() }
                    }),
                { userId, guildId, activityDate: today, activityType }
            );
            await this.updateStreak(userId, guildId, today);
        } catch (error) {
            logger.error(`Error recording ${activityType} activity for user ${userId}:`, error);
        }
    }

    async recordCommittedActivity(userId, guildId) {
        await this.updateStreak(userId, guildId, this.getTodayDateString());
    }

    recordReaction(userId, guildId) {
        return this.recordActivity(userId, guildId, 'reaction');
    }

    recordChannelJoin(userId, guildId) {
        return this.recordActivity(userId, guildId, 'channelJoin');
    }

    recordBytepodCreation(userId, guildId) {
        return this.recordActivity(userId, guildId, 'bytepod');
    }

    /**
     * Record command usage (with unique command tracking)
     * @param {string} userId - User ID
     * @param {string} guildId - Guild ID
     * @param {string} commandName - Full command path, such as "fun dice"
     */
    async recordCommandUsage(userId, guildId, commandName) {
        try {
            const today = this.getTodayDateString();
            await dbLog.insert('activityLogs',
                () => db.insert(activityLogs)
                    .values({
                        userId,
                        guildId,
                        activityDate: today,
                        uniqueCommandsUsed: JSON.stringify([commandName]),
                        updatedAt: new Date()
                    })
                    .onConflictDoUpdate({
                        target: [activityLogs.userId, activityLogs.guildId, activityLogs.activityDate],
                        set: {
                            uniqueCommandsUsed: sql`
                                CASE
                                    WHEN EXISTS (
                                        SELECT 1
                                        FROM json_each(COALESCE(${activityLogs.uniqueCommandsUsed}, '[]'))
                                        WHERE value = ${commandName}
                                    ) THEN COALESCE(${activityLogs.uniqueCommandsUsed}, '[]')
                                    ELSE json_insert(
                                        COALESCE(${activityLogs.uniqueCommandsUsed}, '[]'),
                                        '$[#]',
                                        ${commandName}
                                    )
                                END
                            `,
                            updatedAt: new Date()
                        }
                    }),
                { userId, guildId, activityDate: today, commandName }
            );

            // Update streak
            await this.updateStreak(userId, guildId, today);

        } catch (error) {
            logger.error(`Error recording command usage for user ${userId}:`, error);
        }
    }

    /**
     * Record active hour (for time-based achievements)
     * @param {string} userId - User ID
     * @param {string} guildId - Guild ID
     * @param {Date} at - When the message was sent
     */
    async recordMessageTime(userId, guildId, at = new Date()) {
        const hour = at.getUTCHours();
        const minuteOfDay = hour * 60 + at.getUTCMinutes();
        const night = Number(hour < 6);
        const midnight = Number(minuteOfDay === 1439 || minuteOfDay === 0);
        try {
            const today = at.toISOString().slice(0, 10);
            const now = at.getTime();
            await dbLog.insert('activityLogs',
                () => db.insert(activityLogs)
                    .values({
                        userId,
                        guildId,
                        activityDate: today,
                        activeHours: JSON.stringify([hour]),
                        nightMessages: night,
                        midnightMessages: midnight,
                        firstActivityTime: now,
                        lastActivityTime: now,
                        updatedAt: new Date()
                    })
                    .onConflictDoUpdate({
                        target: [activityLogs.userId, activityLogs.guildId, activityLogs.activityDate],
                        set: {
                            activeHours: sql`
                                CASE
                                    WHEN EXISTS (
                                        SELECT 1
                                        FROM json_each(COALESCE(${activityLogs.activeHours}, '[]'))
                                        WHERE value = ${hour}
                                    ) THEN COALESCE(${activityLogs.activeHours}, '[]')
                                    ELSE json_insert(COALESCE(${activityLogs.activeHours}, '[]'), '$[#]', ${hour})
                                END
                            `,
                            nightMessages: sql`${activityLogs.nightMessages} + ${night}`,
                            midnightMessages: sql`${activityLogs.midnightMessages} + ${midnight}`,
                            firstActivityTime: sql`COALESCE(${activityLogs.firstActivityTime}, ${now})`,
                            lastActivityTime: now,
                            updatedAt: new Date()
                        }
                    }),
                { userId, guildId, activityDate: today, hour }
            );

        } catch (error) {
            logger.error(`Error recording message time for user ${userId}:`, error);
        }
    }

    async updateStreak(userId, guildId, today) {
        try {
            if (!await this.isAchievementsEnabled(guildId) || await this.isUserOptedOut(userId)) {
                await dbLog.insert('activityStreaks',
                    () => db.insert(activityStreaks).values({
                        userId,
                        guildId,
                        lastActivityDate: today,
                        streakCoveredThrough: NO_STREAK_COVERAGE,
                        lastFreezeReset: new Date(),
                        createdAt: new Date(),
                        updatedAt: new Date()
                    }).onConflictDoUpdate({
                        target: [activityStreaks.userId, activityStreaks.guildId],
                        set: {
                            streakCoveredThrough: sql`coalesce(${activityStreaks.streakCoveredThrough}, ${activityStreaks.lastActivityDate}, ${NO_STREAK_COVERAGE})`,
                            lastActivityDate: sql`max(coalesce(${activityStreaks.lastActivityDate}, ''), ${today})`,
                            updatedAt: new Date()
                        }
                    }),
                    { userId, guildId, operation: 'lastActualActivity' }
                );
                return;
            }

            const existing = await dbLog.select('activityStreaks',
                () => db.select()
                    .from(activityStreaks)
                    .where(and(
                        eq(activityStreaks.userId, userId),
                        eq(activityStreaks.guildId, guildId)
                    ))
                    .get(),
                { userId, guildId }
            );

            if (!existing) {
                const insertResult = await dbLog.insert('activityStreaks',
                    () => db.insert(activityStreaks).values({
                        userId,
                        guildId,
                        currentStreak: 1,
                        longestStreak: 1,
                        lastActivityDate: today,
                        streakCoveredThrough: today,
                        totalActiveDays: 1,
                        freezesAvailable: 1,
                        lastFreezeReset: new Date(),
                        createdAt: new Date(),
                        updatedAt: new Date()
                    }).onConflictDoNothing(),
                    { userId, guildId, operation: 'newStreak' }
                );

                if (insertResult.changes === 0) {
                    return this.updateStreak(userId, guildId, today);
                }

                await this.awardEligibleAchievements(userId, guildId, 1, 1);
                return;
            }

            if ((existing.streakCoveredThrough ?? existing.lastActivityDate) === today) {
                // Streak and total days haven't changed, but cumulative values (messages, voice, commands)
                // may have increased, so check for achievements that depend on cumulative totals
                await this.awardEligibleAchievements(
                    userId,
                    guildId,
                    existing.currentStreak,
                    existing.totalActiveDays
                );
                return;
            }

            if (await this.reconcileMissedStreakDays(existing, today)) {
                return this.updateStreak(userId, guildId, today);
            }

            // Derive yesterday from the day being recorded, not the clock, so a write that lands just
            // after UTC midnight still continues the streak it belongs to.
            const previous = new Date(`${today}T00:00:00Z`);
            previous.setUTCDate(previous.getUTCDate() - 1);
            const yesterday = previous.toISOString().slice(0, 10);
            let newStreak = existing.currentStreak;
            let newTotalDays = existing.totalActiveDays + 1;

            if ((existing.streakCoveredThrough ?? existing.lastActivityDate) === yesterday) {
                newStreak += 1;
            } else {
                newStreak = 1;
            }

            const newLongest = Math.max(existing.longestStreak, newStreak);

            const updateResult = await dbLog.update('activityStreaks',
                () => db.update(activityStreaks)
                    .set({
                        currentStreak: newStreak,
                        longestStreak: newLongest,
                        lastActivityDate: today,
                        streakCoveredThrough: today,
                        totalActiveDays: newTotalDays,
                        updatedAt: new Date()
                    })
                    .where(and(
                        eq(activityStreaks.userId, userId),
                        eq(activityStreaks.guildId, guildId),
                        sql`${activityStreaks.streakCoveredThrough} IS ${existing.streakCoveredThrough}`,
                        sql`${activityStreaks.lastActivityDate} IS ${existing.lastActivityDate}`,
                        eq(activityStreaks.currentStreak, existing.currentStreak),
                        eq(activityStreaks.totalActiveDays, existing.totalActiveDays)
                    )),
                { userId, guildId, newStreak, newTotalDays }
            );

            if (updateResult.changes === 0) {
                return this.updateStreak(userId, guildId, today);
            }

            await this.awardEligibleAchievements(userId, guildId, newStreak, newTotalDays);

        } catch (error) {
            logger.error(`Error updating streak for user ${userId}:`, error);
        }
    }

    async awardEligibleAchievements(userId, guildId, streak, totalDays) {
        const totals = await this.getUserTotals(userId, guildId, false);
        const today = this.getTodayDateString();
        const seasons = seasonalRules.map(rule => ({ ...rule, window: seasonWindow(rule, today) })).filter(rule => rule.window);
        // Without these numbers the rules that need them don't match, and the rest still do.
        const stats = await this.stats.load(userId, guildId, today, totals, totalDays, seasons.map(rule => rule.window))
            .catch(error => {
                logger.error(`Error loading achievement stats for user ${userId}:`, error);
                return { days: [] };
            });
        const activity = {
            ...stats,
            streak,
            totalDays,
            messageCount: totals.totalMessages,
            messages: totals.totalMessages,
            voiceHours: Math.floor(totals.totalVoiceMinutes / 60),
            commandCount: totals.totalCommands,
            commands: totals.totalCommands,
            uniqueCommands: totals.uniqueCommandCount,
            activeHoursInDay: totals.mostActiveHoursInDay,
            bytepodsCreated: totals.totalBytepods
        };

        const earned = await dbLog.select('activityAchievements',
            () => db.select({ id: activityAchievements.achievementId })
                .from(activityAchievements)
                .where(and(eq(activityAchievements.userId, userId), eq(activityAchievements.guildId, guildId))),
            { userId, guildId, operation: 'metaCheck' }
        );
        const earnedIds = new Set(earned.map(row => row.id));

        const toAward = [];
        const check = ({ id, thresholds }, values) => {
            if (!earnedIds.has(id) && thresholds.every(([stat, threshold]) => values[stat] >= threshold)) toAward.push(id);
        };
        for (const rule of activityRules) check(rule, activity);
        for (const rule of seasons) check(rule, seasonStats(stats.days, rule.window));
        const counted = [...earnedIds, ...toAward];
        const counts = {
            achievementCount: counted.length,
            coreAchievementCount: counted.filter(id => coreIds.has(id)).length
        };
        for (const rule of metaRules) check(rule, counts);

        const awarded = [];
        for (const id of toAward) {
            const definition = await this._awardAchievementWithoutNotify(userId, guildId, id);
            if (definition) awarded.push(definition);
        }
        if (awarded.length) await this.notifyAchievementsBatch(userId, guildId, awarded);
        return awarded.length;
    }

    /**
     * Get aggregated activity totals for a user
     * @param {string} userId - User ID
     * @param {string} guildId - Guild ID
     * @param {boolean} includeDetails - Include social counts
     * @returns {Object} - Aggregated totals
     */
    async getUserTotals(userId, guildId, includeDetails = true) {
        try {
            const totals = await dbLog.select('activityLogs',
                () => db.select({
                    totalMessages: sql`coalesce(sum(${activityLogs.messageCount}), 0)`,
                    totalVoiceMinutes: sql`coalesce(sum(${activityLogs.voiceMinutes}), 0)`,
                    totalCommands: sql`coalesce(sum(${activityLogs.commandsRun}), 0)`,
                    ...(includeDetails ? {
                        totalReactions: sql`coalesce(sum(${activityLogs.reactionsGiven}), 0)`,
                        totalChannelsJoined: sql`coalesce(sum(${activityLogs.channelsJoined}), 0)`
                    } : {}),
                    totalBytepods: sql`coalesce(sum(${activityLogs.bytepodsCreated}), 0)`,
                    nightMessages: sql`coalesce(sum(${activityLogs.nightMessages}), 0)`,
                    midnightMessages: sql`coalesce(sum(${activityLogs.midnightMessages}), 0)`,
                    morningVoiceSeconds: sql`coalesce(sum(${activityLogs.morningVoiceSeconds}), 0)`,
                    longestVoiceSeconds: sql`coalesce(max(${activityLogs.longestVoiceSeconds}), 0)`,
                    mostActiveHoursInDay: sql`coalesce(max(CASE WHEN json_valid(${activityLogs.activeHours})
                        THEN json_array_length(${activityLogs.activeHours}) END), 0)`,
                    uniqueCommands: sql`(
                        SELECT json_group_array(DISTINCT command.value)
                        FROM ${activityLogs} AS command_logs,
                            json_each(CASE WHEN json_valid(command_logs.unique_commands_used)
                                THEN CASE WHEN json_type(command_logs.unique_commands_used) = 'array'
                                    THEN command_logs.unique_commands_used ELSE '[]' END
                                ELSE '[]' END) AS command
                        WHERE command_logs.user_id = ${userId} AND command_logs.guild_id = ${guildId}
                    )`
                })
                    .from(activityLogs)
                    .where(and(
                        eq(activityLogs.userId, userId),
                        eq(activityLogs.guildId, guildId)
                    ))
                    .get(),
                { userId, guildId }
            );
            const uniqueCommands = new Set(JSON.parse(totals.uniqueCommands));
            return { ...totals, uniqueCommands, uniqueCommandCount: uniqueCommands.size };

        } catch (error) {
            logger.error(`Error getting user totals for ${userId}:`, error);
            return {
                totalMessages: 0,
                totalVoiceMinutes: 0,
                totalCommands: 0,
                totalReactions: 0,
                totalChannelsJoined: 0,
                totalBytepods: 0,
                nightMessages: 0,
                midnightMessages: 0,
                morningVoiceSeconds: 0,
                longestVoiceSeconds: 0,
                mostActiveHoursInDay: 0,
                uniqueCommandCount: 0
            };
        }
    }

    /**
     * Get ordered achievement-chain progress from durable achievement awards.
     * This is read-only: chains are definition views, not a second unlock ledger.
     */
    async getAchievementChainProgress(userId, guildId, chainDefinitions = ACHIEVEMENT_CHAINS) {
        try {
            const earned = await dbLog.select('activityAchievements',
                () => db.select()
                    .from(activityAchievements)
                    .where(and(
                        eq(activityAchievements.userId, userId),
                        eq(activityAchievements.guildId, guildId)
                    )),
                { userId, guildId, operation: 'getAchievementChainProgress' }
            );
            const earnedIds = new Set((earned || []).map(achievement => achievement.achievementId));
            const progress = [];

            for (const chain of chainDefinitions) {
                const steps = [];
                for (const step of chain.steps) {
                    const definition = await this.achievementManager.getById(step.achievementId);
                    const available = !!definition;
                    steps.push({
                        achievementId: step.achievementId,
                        title: definition?.title || 'Unavailable achievement',
                        emoji: definition?.emoji || '❓',
                        available,
                        complete: available && earnedIds.has(step.achievementId)
                    });
                }

                const completedSteps = steps.filter(step => step.complete).length;
                progress.push({
                    id: chain.id,
                    title: chain.title,
                    description: chain.description || '',
                    emoji: chain.emoji || '🏆',
                    steps,
                    completedSteps,
                    totalSteps: steps.length,
                    complete: completedSteps === steps.length,
                    nextStep: steps.find(step => !step.complete) || null
                });
            }

            return progress;
        } catch (error) {
            logger.error(`Error getting achievement chain progress for user ${userId}:`, error);
            return [];
        }
    }

    async hasAchievement(userId, guildId, achievementId) {
        try {
            const existing = await dbLog.select('activityAchievements',
                () => db.select()
                    .from(activityAchievements)
                    .where(and(
                        eq(activityAchievements.userId, userId),
                        eq(activityAchievements.guildId, guildId),
                        eq(activityAchievements.achievementId, achievementId)
                    ))
                    .get(),
                { userId, guildId, achievementId }
            );

            return !!existing;
        } catch (error) {
            logger.error(`Error checking achievement ${achievementId} for user ${userId}:`, error);
            return false;
        }
    }

    /**
     * Insert achievement + grant role without sending a DM.
     * Returns the achievement definition object on a real award, or null when
     * skipped (disabled guild, already earned, unknown id, seasonal-inactive,
     * or DB error). Callers can collect non-null results to drive batched
     * notifications.
     * @param {string} userId
     * @param {string} guildId
     * @param {string} achievementId
     * @param {string|null} awardedBy - null = auto-tracked, userId = manual
     * @returns {Promise<Object|null>} achievement definition or null
     */
    async _awardAchievementWithoutNotify(userId, guildId, achievementId, awardedBy = null) {
        try {
            // Automatic awards must respect both guild enablement and the
            // user's global opt-out; explicit manual admin awards remain allowed.
            if (!awardedBy) {
                if (await this.isUserOptedOut(userId)) {
                    return null;
                }
                const achievementsEnabled = await this.isAchievementsEnabled(guildId);
                if (!achievementsEnabled) {
                    return null;
                }
            }

            if (await this.hasAchievement(userId, guildId, achievementId)) {
                return null;
            }

            const achievement = await this.achievementManager.getById(achievementId, guildId);
            if (!achievement) {
                logger.warn(`Achievement ${achievementId} not found in definitions`);
                return null;
            }

            if (achievement.seasonal && !this.achievementManager.isSeasonalActive(achievement)) {
                logger.debug(`Seasonal achievement ${achievementId} not currently active, skipping award`);
                return null;
            }

            const insertResult = await dbLog.insert('activityAchievements',
                () => db.insert(activityAchievements).values({
                    userId,
                    guildId,
                    achievementId,
                    points: achievement.points,
                    awardedBy,
                    notified: false,
                    earnedAt: new Date()
                }).onConflictDoNothing(),
                { userId, guildId, achievementId, points: achievement.points }
            );

            // The schema uniqueness constraint is the atomic duplicate guard.
            // A conflicting insert must not trigger notification or role side effects.
            if (insertResult?.changes === 0) {
                return null;
            }

            if (achievement.grantRole) await this.grantAchievementRole(userId, guildId, achievement);

            logger.success(`🏆 Awarded ${achievement.title} to user ${userId}`);
            return achievement;

        } catch (error) {
            logger.error(`Error awarding achievement ${achievementId} to user ${userId}:`, error);
            return null;
        }
    }

    /**
     * Award an achievement to a user and send a single-item DM.
     */
    async awardAchievement(userId, guildId, achievementId, awardedBy = null) {
        const achievement = await this._awardAchievementWithoutNotify(userId, guildId, achievementId, awardedBy);
        if (!achievement) return;
        await this.notifyAchievementsBatch(userId, guildId, [achievement]);
    }

    /**
     * Notify user of new achievement(s).
     * Takes resolved achievement definitions: one gets its own embed, two or more share one.
     */
    async notifyAchievementsBatch(userId, guildId, achievements) {
        try {
            if (!Array.isArray(achievements) || achievements.length === 0) return;

            const config = await dbLog.select('achievementRoleConfig',
                () => db.select({ notifyOnEarn: achievementRoleConfig.notifyOnEarn })
                    .from(achievementRoleConfig)
                    .where(eq(achievementRoleConfig.guildId, guildId))
                    .get(),
                { guildId, operation: 'achievement-notification-preference' }
            );
            if (config?.notifyOnEarn === false) return;

            const user = await this.client.users.fetch(userId).catch(() => null);
            if (!user) return;

            const guild = await this.client.guilds.fetch(guildId).catch(() => null);
            const guildName = guild ? guild.name : 'Unknown Server';

            // Custom achievements accept admin-supplied title/description from a modal.
            // Escape markdown to prevent injection (fake bullets, bold breakouts,
            // spoofed link syntax). Strip newlines from descriptions first —
            // escapeMarkdown won't touch them and a stray \n breaks the bullet layout.
            const safeTitle = (t) => escapeMarkdown(String(t ?? ''));
            const safeDesc = (d) => escapeMarkdown(String(d ?? '').replace(/\n+/g, ' ').trim());

            let embed;
            if (achievements.length === 1) {
                const achievement = achievements[0];
                embed = embeds.success(
                    `${achievement.emoji} Achievement Unlocked!`,
                    `**${safeTitle(achievement.title)}**\n${safeDesc(achievement.description)}\n\nEarned in: **${guildName}**\n\nKeep up the great work!`
                );
            } else {
                const lines = achievements.map(a => `${a.emoji} **${safeTitle(a.title)}** — ${safeDesc(a.description)}`);
                embed = embeds.success(
                    `🏆 Achievements Unlocked! (×${achievements.length})`,
                    `${lines.join('\n')}\n\nEarned in: **${guildName}**\n\nKeep up the great work!`
                );
            }

            await user.send({ embeds: [embed] }).catch(() => {
                logger.debug(`Could not DM achievement to user ${userId}`);
            });

            if (achievements.length === 1) {
                logger.success(`🏆 Achievement unlocked: ${achievements[0].title} for user ${userId}`);
            } else {
                logger.success(`🏆 ${achievements.length} achievements unlocked for user ${userId}: ${achievements.map(a => a.title).join(', ')}`);
            }
        } catch (error) {
            const ids = achievements.map(a => a.id).join(',');
            logger.error(`Error notifying achievements for user ${userId} [ids=${ids}]:`, error);
        }
    }

    async removeAchievement(userId, guildId, achievementId) {
        try {
            const achievement = await this.achievementManager.getById(achievementId, guildId);
            if (!achievement) {
                logger.warn(`Achievement ${achievementId} not found in definitions`);
                return;
            }

            const result = await dbLog.delete('activityAchievements',
                () => db.delete(activityAchievements)
                    .where(and(
                        eq(activityAchievements.userId, userId),
                        eq(activityAchievements.guildId, guildId),
                        eq(activityAchievements.achievementId, achievementId)
                    )),
                { userId, guildId, achievementId }
            );
            if (!result.changes) {
                logger.warn(`No achievement ${achievementId} found for user ${userId}`);
                return;
            }

            if (achievement.grantRole) {
                await this.removeAchievementRole(userId, guildId, achievement);
            }

            logger.success(`🗑️ Removed ${achievement.title} from user ${userId}`);

        } catch (error) {
            logger.error(`Error removing achievement ${achievementId} from user ${userId}:`, error);
            throw error;
        }
    }

    async removeAchievementRole(userId, guildId, achievementDef) {
        try {
            const guild = await this.client.guilds.fetch(guildId).catch(() => null);
            if (!guild) return;

            const member = await fetchMember(guild, userId, { logContext: 'achievement-remove-role' });
            if (!member) return;

            const config = await dbLog.select('achievementRoleConfig',
                () => db.select()
                    .from(achievementRoleConfig)
                    .where(eq(achievementRoleConfig.guildId, guildId))
                    .get(),
                { guildId }
            );
            if (config?.enabled === false) return;

            const roleRecord = await dbLog.select('achievementRoles',
                () => db.select()
                    .from(achievementRoles)
                    .where(and(
                        eq(achievementRoles.guildId, guildId),
                        eq(achievementRoles.achievementId, achievementDef.id)
                    ))
                    .get(),
                { guildId, achievementId: achievementDef.id }
            );

            if (!roleRecord) return;

            const role = await guild.roles.fetch(roleRecord.roleId).catch(() => null);
            if (!role) return;

            const removeResult = await RoleManager.removeRole(member, role, {
                reason: `Achievement removed: ${achievementDef.title}`,
                logContext: 'achievement-remove-role'
            });

            if (removeResult.success) {
                logger.success(`Removed role ${role.name} from ${member.user.tag} in ${guild.name}`);
            }

        } catch (error) {
            logger.error(`Error removing achievement role for user ${userId}:`, error);
        }
    }

    async resetMonthlyFreezes() {
        try {
            // Idempotent: anyone not yet reset this UTC month is topped back up to one freeze (extras are kept), so a run on any day
            // (startup catch up included) covers a bot that was down on the 1st.
            const now = new Date();
            const firstOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
            const result = await dbLog.update('activityStreaks',
                () => db.update(activityStreaks)
                    .set({ freezesAvailable: sql`max(${activityStreaks.freezesAvailable}, 1)`, lastFreezeReset: now, updatedAt: now })
                    .where(or(isNull(activityStreaks.lastFreezeReset), lt(activityStreaks.lastFreezeReset, firstOfMonth))),
                { operation: 'resetMonthlyFreezes' }
            );
            if (result.changes > 0) {
                logger.success(`Reset monthly freezes for ${result.changes} user(s)`);
            }
        } catch (error) {
            logger.error('Error resetting monthly freezes:', error);
        }
    }

    async getUserStreak(userId, guildId) {
        try {
            const streak = await dbLog.select('activityStreaks',
                () => db.select()
                    .from(activityStreaks)
                    .where(and(
                        eq(activityStreaks.userId, userId),
                        eq(activityStreaks.guildId, guildId)
                    ))
                    .get(),
                { userId, guildId }
            );

            if (!streak) {
                return null;
            }

            const achievements = await dbLog.select('activityAchievements',
                () => db.select()
                    .from(activityAchievements)
                    .where(and(
                        eq(activityAchievements.userId, userId),
                        eq(activityAchievements.guildId, guildId)
                    )),
                { userId, guildId }
            );

            const achievementDefs = [];
            for (const ach of achievements) {
                const def = await this.achievementManager.getById(ach.achievementId, guildId);
                if (def) {
                    achievementDefs.push({
                        ...def,
                        earnedAt: ach.earnedAt,
                        points: ach.points || def.points, // Fallback to definition if DB value is null
                        awardedBy: ach.awardedBy // Track manual awards
                    });
                }
            }

            return {
                ...streak,
                achievements: achievementDefs
            };
        } catch (error) {
            logger.error(`Error getting user streak for ${userId}:`, error);
            return null;
        }
    }

    async getLeaderboard(guildId, type = 'current', limit = 10) {
        try {
            const orderColumn = type === 'longest' ? activityStreaks.longestStreak : activityStreaks.currentStreak;

            const results = await dbLog.select('activityStreaks',
                () => db.select()
                    .from(activityStreaks)
                    .where(eq(activityStreaks.guildId, guildId))
                    .orderBy(desc(orderColumn))
                    .limit(limit),
                { guildId, type, limit }
            );

            return results.filter(r => (type === 'longest' ? r.longestStreak : r.currentStreak) > 0);
        } catch (error) {
            logger.error(`Error getting leaderboard for guild ${guildId}:`, error);
            return [];
        }
    }

    getTodayDateString() {
        const now = new Date();
        return now.toISOString().split('T')[0];
    }

    getDaysBetween(date1, date2) {
        const d1 = new Date(date1);
        const d2 = new Date(date2);
        const diffTime = Math.abs(d2 - d1);
        return Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    }

    getRarityColor(rarity) {
        const colors = {
            common: 0x95A5A6,      // Gray
            uncommon: 0x2ECC71,    // Green
            rare: 0x3498DB,        // Blue
            epic: 0x9B59B6,        // Purple
            legendary: 0xF39C12,   // Orange
            mythic: 0xE74C3C       // Red
        };
        return colors[rarity] || 0x8A2BE2; // Default to brand purple
    }

    async getOrCreateAchievementRole(guild, achievementDef, config) {
        try {
            const existingRole = await dbLog.select('achievementRoles',
                () => db.select()
                    .from(achievementRoles)
                    .where(and(
                        eq(achievementRoles.achievementId, achievementDef.id),
                        eq(achievementRoles.guildId, guild.id)
                    ))
                    .get(),
                { achievementId: achievementDef.id, guildId: guild.id }
            );

            if (existingRole) {
                const role = guild.roles.cache.get(existingRole.roleId);
                if (role) {
                    return role;
                } else {
                    await dbLog.delete('achievementRoles',
                        () => db.delete(achievementRoles)
                            .where(eq(achievementRoles.id, existingRole.id)),
                        { id: existingRole.id, achievementId: achievementDef.id }
                    );
                    logger.debug(`Cleaned up orphaned role record for achievement ${achievementDef.id}`);
                }
            }

            const roleName = `${config.rolePrefix} ${achievementDef.title}`;
            const roleColor = config.useRarityColors
                ? this.getRarityColor(achievementDef.rarity)
                : 0x8A2BE2; // Brand purple

            const newRole = await guild.roles.create({
                name: roleName,
                color: roleColor,
                reason: `Achievement: ${achievementDef.description}`,
                mentionable: false,
                hoist: false
            });

            await dbLog.insert('achievementRoles',
                () => db.insert(achievementRoles).values({
                    achievementId: achievementDef.id,
                    guildId: guild.id,
                    roleId: newRole.id,
                    createdAt: new Date()
                }),
                { achievementId: achievementDef.id, guildId: guild.id, roleId: newRole.id }
            );

            logger.success(`Created achievement role: ${roleName} in ${guild.name}`);
            return newRole;

        } catch (error) {
            logger.error(`Failed to get or create achievement role for ${achievementDef.id}:`, error);
            return null;
        }
    }

    async grantAchievementRole(userId, guildId, achievementDef) {
        try {
            if (!achievementDef.grantRole) {
                return;
            }

            const config = await dbLog.select('achievementRoleConfig',
                () => db.select()
                    .from(achievementRoleConfig)
                    .where(eq(achievementRoleConfig.guildId, guildId))
                    .get(),
                { guildId }
            );

            const roleConfig = config || {
                enabled: true,
                rolePrefix: '🏆',
                useRarityColors: true,
            };

            if (!roleConfig.enabled) {
                logger.debug(`Role rewards disabled for guild ${guildId}`);
                return;
            }

            const guild = await this.client.guilds.fetch(guildId);

            const member = await fetchMember(guild, userId, { logContext: 'achievement-grant-role' });
            if (!member) {
                logger.warn(`Member ${userId} not found in guild ${guildId}`);
                return;
            }

            if (!guild.members.me.permissions.has(PermissionFlagsBits.ManageRoles)) {
                logger.warn(`Missing ManageRoles permission in guild ${guild.name}`);
                return;
            }

            const role = await this.getOrCreateAchievementRole(guild, achievementDef, roleConfig);
            if (!role) {
                logger.warn(`Failed to get role for achievement ${achievementDef.id}`);
                return;
            }

            // Assign role (RoleManager handles hierarchy validation and duplicate check)
            const addResult = await RoleManager.addRole(member, role, {
                reason: `Achievement earned: ${achievementDef.title}`,
                logContext: 'achievement-grant-role'
            });

            if (addResult.success) {
                logger.success(`Granted role ${role.name} to ${member.user.tag} in ${guild.name}`);
            } else if (addResult.error) {
                logger.warn(`Failed to grant role ${role.name}: ${addResult.error}`);
            }

        } catch (error) {
            logger.error(`Failed to grant achievement role for ${achievementDef.id}:`, error);
            // Don't crash - role rewards are optional
        }
    }

    /** Cleans one guild when asked to by hand, otherwise every guild that has not turned cleanup off. */
    async cleanupOrphanedRoles(onlyGuildId = null) {
        let totalCleaned = 0;
        let totalDeleted = 0;
        try {
            logger.info('Starting orphaned achievement role cleanup...');

            // Cleanup is on by default, so a guild that never saved role settings has no config row but still counts.
            const guildIds = onlyGuildId ? [onlyGuildId] : (await dbLog.select('achievementRoles',
                () => db.selectDistinct({ guildId: achievementRoles.guildId })
                    .from(achievementRoles)
                    .leftJoin(achievementRoleConfig, eq(achievementRoleConfig.guildId, achievementRoles.guildId))
                    .where(or(isNull(achievementRoleConfig.cleanupOrphaned), eq(achievementRoleConfig.cleanupOrphaned, true))),
                { operation: 'cleanupOrphanedRoles' }
            )).map(row => row.guildId);

            for (const guildId of guildIds) {
                try {
                    const guild = await this.client.guilds.fetch(guildId).catch(() => null);
                    if (!guild) {
                        logger.debug(`Guild ${guildId} not found, skipping cleanup`);
                        continue;
                    }

                    const guildRoles = await dbLog.select('achievementRoles',
                        () => db.select()
                            .from(achievementRoles)
                            .where(eq(achievementRoles.guildId, guild.id)),
                        { guildId: guild.id }
                    );

                    // Role#members only sees cached members, and offline ones are not cached after a restart.
                    if (guildRoles.length) await guild.members.fetch();

                    for (const roleRecord of guildRoles) {
                        const discordRole = guild.roles.cache.get(roleRecord.roleId);

                        if (!discordRole) {
                            await dbLog.delete('achievementRoles',
                                () => db.delete(achievementRoles)
                                    .where(eq(achievementRoles.id, roleRecord.id)),
                                { id: roleRecord.id, achievementId: roleRecord.achievementId }
                            );

                            logger.debug(`Cleaned up orphaned role record for ${roleRecord.achievementId} in ${guild.name}`);
                            totalCleaned++;
                            continue;
                        }

                        if (discordRole.members.size === 0) {
                            await discordRole.delete('Achievement role cleanup: 0 members').catch((err) => {
                                logger.debug(`Failed to delete role ${discordRole.name}: ${err.message}`);
                            });

                            await dbLog.delete('achievementRoles',
                                () => db.delete(achievementRoles)
                                    .where(eq(achievementRoles.id, roleRecord.id)),
                                { id: roleRecord.id, achievementId: roleRecord.achievementId, operation: '0members' }
                            );

                            logger.debug(`Deleted unused role ${discordRole.name} in ${guild.name}`);
                            totalDeleted++;
                        }
                    }

                } catch (guildError) {
                    logger.error(`Error cleaning up roles for guild ${guildId}:`, guildError);
                }
            }

            logger.success(`Orphaned role cleanup complete: ${totalCleaned} records cleaned, ${totalDeleted} roles deleted`);

        } catch (error) {
            logger.error('Error during orphaned role cleanup:', error);
        }
        return { cleaned: totalCleaned, deleted: totalDeleted };
    }

    cleanup() {
        logger.info('Cleaning up activity streak service...');

        this.dailyCheck?.stop();
    }
}

module.exports = ActivityStreakService;
