const { db } = require('../../database');
const { bytepodActiveSessions, bytepodVoiceStats } = require('../../database/schema');
const { eq, and, sql } = require('drizzle-orm');
const logger = require('../logger');

// Finalize a voice session and update stats. Callers may omit client (ready recovery).
async function finalizeVoiceSession(session, client) {
    const durationSeconds = Math.floor((Date.now() - session.startTime) / 1000);

    // One transaction: whoever deletes the session row credits it, so a racing second finalize adds nothing.
    const credited = db.transaction(tx => {
        const removed = tx.delete(bytepodActiveSessions).where(eq(bytepodActiveSessions.id, session.id)).run();
        if (!removed.changes) return false;
        const forUser = and(eq(bytepodVoiceStats.userId, session.userId), eq(bytepodVoiceStats.guildId, session.guildId));
        const existing = tx.select({ id: bytepodVoiceStats.id }).from(bytepodVoiceStats)
            .where(forUser).orderBy(bytepodVoiceStats.id).get();
        if (existing) {
            tx.update(bytepodVoiceStats).set({
                totalSeconds: sql`coalesce(${bytepodVoiceStats.totalSeconds}, 0) + ${durationSeconds}`,
                sessionCount: sql`coalesce(${bytepodVoiceStats.sessionCount}, 0) + 1`
            }).where(eq(bytepodVoiceStats.id, existing.id)).run();
        } else {
            tx.insert(bytepodVoiceStats).values({
                userId: session.userId, guildId: session.guildId, totalSeconds: durationSeconds, sessionCount: 1
            }).run();
        }
        return true;
    }, { behavior: 'immediate' });
    if (!credited) return 0;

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
