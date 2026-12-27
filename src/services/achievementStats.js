const { db } = require('../database');
const {
    activityAchievements, activityLogs, activityStreaks, birthdays, bookmarks, bytepodTemplates, suggestions
} = require('../database/schema');
const { and, eq, gt, gte, or, sql } = require('drizzle-orm');
const { dbLog } = require('../utils/dbLogger');

const DAY_MS = 86400000;
// Covers a 30-day break plus the comeback after it, and five weeks for the weekend rule.
const LOOKBACK_DAYS = 60;
const COMEBACK_BREAK_DAYS = 30;

const dateString = time => new Date(time).toISOString().slice(0, 10);
const addDays = (day, count) => dateString(Date.parse(day) + count * DAY_MS);

/** The run of a yearly season that contains today, or null. Both end dates are included, and a season may cross New Year. */
function seasonWindow({ startDate, endDate }, today) {
    const start = dateString(startDate).slice(5);
    const end = dateString(endDate).slice(5);
    const year = Number(today.slice(0, 4));
    const day = today.slice(5);
    if (start <= end) return day >= start && day <= end ? { start: `${year}-${start}`, end: `${year}-${end}` } : null;
    if (day >= start) return { start: `${year}-${start}`, end: `${year + 1}-${end}` };
    return day <= end ? { start: `${year - 1}-${start}`, end: `${year}-${end}` } : null;
}

function seasonStats(days, window) {
    const inSeason = days.filter(day => day.date >= window.start && day.date <= window.end);
    const total = field => inSeason.reduce((sum, day) => sum + day[field], 0);
    return {
        activeDays: inSeason.length,
        messages: total('messages'),
        reactions: total('reactions'),
        channelJoins: total('channelJoins'),
        voiceHours: Math.floor(total('voiceMinutes') / 60)
    };
}

/** Days active in a row up to today, if they follow a break of at least 30 days; otherwise 0. */
function comebackDays(activeDates, today, cutoff, totalDays) {
    // The check after a restart can run before today's first activity.
    if (!activeDates.has(today)) return 0;
    let start = today;
    while (activeDates.has(addDays(start, -1))) start = addDays(start, -1);
    const breakStart = addDays(start, -COMEBACK_BREAK_DAYS);
    if (breakStart < cutoff || [...activeDates].some(date => date >= breakStart && date < start)) return 0;
    const run = (Date.parse(today) - Date.parse(start)) / DAY_MS + 1;
    // Without an earlier active day this is a new member, not a returning one.
    return totalDays > run ? run : 0;
}

/** Monday to Sunday weeks in a row, up to now, where the average weekend day beat the average weekday. */
function weekendWeeks(days, today) {
    const score = new Map(days.map(day => [day.date, day.messages + day.voiceMinutes + day.commands + day.reactions]));
    const beatsWeekdays = monday => {
        const sum = (from, to) => {
            let total = 0;
            for (let i = from; i <= to; i++) total += score.get(addDays(monday, i)) || 0;
            return total;
        };
        return sum(5, 6) / 2 > sum(0, 4) / 5;
    };
    let monday = addDays(today, -((new Date(today).getUTCDay() + 6) % 7));
    // This week only counts once its weekend is under way, and never breaks the run before that.
    let weeks = beatsWeekdays(monday) ? 1 : 0;
    for (monday = addDays(monday, -7); weeks < 4 && beatsWeekdays(monday); monday = addDays(monday, -7)) weeks++;
    return weeks;
}

class AchievementStats {
    constructor(client) {
        this.client = client;
        // guildId -> userId. The first member never changes, so each server is looked up once.
        this.firstMessage = new Map();
        this.firstVoice = new Map();
    }

    /** Every number the achievement rules compare against, beyond the lifetime totals. */
    async load(userId, guildId, today, totals, totalDays, windows) {
        const lookback = addDays(today, -LOOKBACK_DAYS);
        const cutoff = windows.reduce((earliest, window) => window.start < earliest ? window.start : earliest, lookback);
        const days = await this.recentDays(userId, guildId, cutoff);
        const activeDates = new Set(days.map(day => day.date));
        const guild = this.client?.guilds?.cache?.get(guildId);
        const saved = await this.savedCounts(userId, guildId, guild, today);
        const joinedVoice = totals.totalVoiceMinutes > 0 || days.some(day => day.channelJoins > 0);
        const member = guild?.members?.cache?.get(userId);
        const last = count => days.filter(day => day.date > addDays(today, -count) && day.date <= today);

        return {
            days,
            ...saved,
            nightMessages: totals.nightMessages,
            midnightMessages: totals.midnightMessages,
            morningVoiceHours: Math.floor(totals.morningVoiceSeconds / 3600),
            longestVoiceHours: Math.floor(totals.longestVoiceSeconds / 3600),
            activeDaysLast30: last(30).length,
            perfectDaysLast7: last(7).filter(day => day.activeHours === 24).length,
            comebackDays: comebackDays(activeDates, today, cutoff, totalDays),
            weekendWeeks: weekendWeeks(days, today),
            joinedFirstWeek: Number(Boolean(member?.joinedTimestamp) && member.joinedTimestamp - guild.createdTimestamp <= 7 * DAY_MS),
            firstMessage: Number(totals.totalMessages > 0 && await this.isFirst(
                this.firstMessage, userId, guildId, 'special_first_message', gt(activityLogs.messageCount, 0),
                // Only messages set this time. Old rows may not have it, and sort last.
                sql`${activityLogs.firstActivityTime} IS NULL`, activityLogs.firstActivityTime)),
            firstVoice: Number(joinedVoice && await this.isFirst(
                this.firstVoice, userId, guildId, 'special_first_voice',
                or(gt(activityLogs.voiceMinutes, 0), gt(activityLogs.voiceSeconds, 0), gt(activityLogs.channelsJoined, 0))))
        };
    }

    recentDays(userId, guildId, since) {
        return dbLog.select('activityLogs',
            () => db.select({
                date: activityLogs.activityDate,
                messages: activityLogs.messageCount,
                voiceMinutes: activityLogs.voiceMinutes,
                commands: activityLogs.commandsRun,
                reactions: activityLogs.reactionsGiven,
                channelJoins: activityLogs.channelsJoined,
                activeHours: sql`CASE WHEN json_valid(${activityLogs.activeHours})
                    THEN json_array_length(${activityLogs.activeHours}) ELSE 0 END`
            }).from(activityLogs).where(and(
                eq(activityLogs.userId, userId),
                eq(activityLogs.guildId, guildId),
                gte(activityLogs.activityDate, since)
            )).all(),
            { userId, guildId, operation: 'recentDays' }
        );
    }

    async savedCounts(userId, guildId, guild, today) {
        const mine = table => sql`${table.userId} = ${userId} AND ${table.guildId} = ${guildId}`;
        const count = (table, where) => sql`(SELECT count(*) FROM ${table} WHERE ${where})`;
        const activeOnAnniversary = years => {
            if (!guild?.createdTimestamp) return sql`0`;
            const date = new Date(guild.createdTimestamp);
            date.setUTCFullYear(date.getUTCFullYear() + years);
            const day = dateString(date);
            return day > today ? sql`0`
                : sql`EXISTS (SELECT 1 FROM ${activityLogs} WHERE ${mine(activityLogs)} AND ${activityLogs.activityDate} = ${day})`;
        };
        return dbLog.select('activityStreaks',
            () => db.select({
                freezesUsed: activityStreaks.freezesUsed,
                // The 100 bookmark limit is shared by all of a member's servers, so all of them count.
                bookmarks: count(bookmarks, sql`${bookmarks.userId} = ${userId}`),
                suggestions: count(suggestions, mine(suggestions)),
                birthdaySet: count(birthdays, mine(birthdays)),
                bytepodTemplates: count(bytepodTemplates, mine(bytepodTemplates)),
                activeOnAnniversary1: activeOnAnniversary(1),
                activeOnAnniversary2: activeOnAnniversary(2)
            }).from(activityStreaks).where(and(eq(activityStreaks.userId, userId), eq(activityStreaks.guildId, guildId))).get(),
            { userId, guildId, operation: 'savedCounts' }
        );
    }

    /** One member per server can be first. Once anyone holds the achievement, nobody else can get it. */
    async isFirst(cache, userId, guildId, achievementId, condition, ...sameDayOrder) {
        if (!cache.has(guildId)) {
            const holder = await dbLog.select('activityAchievements',
                () => db.select({ userId: activityAchievements.userId }).from(activityAchievements).where(and(
                    eq(activityAchievements.achievementId, achievementId), eq(activityAchievements.guildId, guildId)
                )).get(),
                { guildId, achievementId }
            );
            const first = holder || await dbLog.select('activityLogs',
                () => db.select({ userId: activityLogs.userId }).from(activityLogs)
                    .where(and(eq(activityLogs.guildId, guildId), condition))
                    .orderBy(activityLogs.activityDate, ...sameDayOrder, activityLogs.id).limit(1).get(),
                { guildId, achievementId }
            );
            if (!first) return false;
            cache.set(guildId, first.userId);
        }
        return cache.get(guildId) === userId;
    }
}

module.exports = { AchievementStats, seasonStats, seasonWindow };
