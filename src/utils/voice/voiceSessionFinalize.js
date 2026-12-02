const { db } = require('../../database');
const { bytepodActiveSessions, bytepodVoiceStats } = require('../../database/schema');
const { eq, and } = require('drizzle-orm');
const { dbLog } = require('../dbLogger');
const logger = require('../logger');

// Finalize a voice session and update stats. Callers may omit client (ready recovery).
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

module.exports = { finalizeVoiceSession };
