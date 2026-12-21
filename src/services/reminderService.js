const { db } = require('../database');
const { reminders } = require('../database/schema');
const { eq, and, lte } = require('drizzle-orm');
const embeds = require('../utils/embeds');
const logger = require('../utils/logger');
const { dbLog } = require('../utils/dbLogger');
const { fetchMember, fetchChannel, safeDMUser } = require('../utils/discordApiUtil');

// Max safe timeout for setTimeout (24.8 days in ms)
const MAX_SAFE_TIMEOUT = 2147483647;
// Overdue reminders are still delivered (marked late) for a week; a restart or short outage shouldn't eat them.
const GRACE_PERIOD = 7 * 24 * 60 * 60 * 1000;
// Undeliverable reminders back off and then give up instead of retrying every minute forever.
const RETRY_DELAYS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000];

/**
 * ReminderService - Handles scheduled user notifications
 *
 * Features:
 * - Personal DM reminders
 * - Channel reminders
 * - Restart resilience (loads active reminders on startup)
 * - Long delay handling (> 24.8 days)
 * - Automatic cleanup on guild leave
 */
class ReminderService {
    constructor(client) {
        this.client = client;
        this.activeTimers = new Map(); // reminderId -> timeoutId
        this.deliveryAttempts = new Map(); // reminderId -> failed deliveries since this process started
        this.longDelayChecks = new Map(); // reminderId -> intervalId

        // Cleanup on process exit
        process.on('SIGTERM', () => this.cleanup());
        process.on('SIGINT', () => this.cleanup());
    }

    /**
     * Load all active reminders on startup
     */
    async loadReminders() {
        try {
            const now = Date.now();

            // Get all active reminders
            const activeReminders = await dbLog.select('reminders',
                () => db.select()
                    .from(reminders)
                    .where(eq(reminders.active, true))
                    .all(),
                { active: true }
            );

            logger.info(`Loading ${activeReminders.length} active reminders`);

            for (const reminder of activeReminders) {
                if (reminder.triggerAt <= now) {
                    // Overdue reminder
                    if (now - reminder.triggerAt < GRACE_PERIOD) {
                        // Within grace period, fire immediately
                        logger.info(`Firing overdue reminder ${reminder.id} (${Math.round((now - reminder.triggerAt) / 1000)}s late)`);
                        await this.fireReminder(reminder.id);
                    } else {
                        // Too old, mark as missed
                        logger.warn(`Reminder ${reminder.id} missed by ${Math.round((now - reminder.triggerAt) / 60000)}min, marking inactive`);
                        await dbLog.update('reminders',
                            () => db.update(reminders)
                                .set({ active: false })
                                .where(eq(reminders.id, reminder.id)),
                            { reminderId: reminder.id, operation: 'markMissed' }
                        );
                    }
                } else {
                    // Future reminder, schedule it
                    this.scheduleReminder(reminder);
                }
            }

            logger.success(`Reminder service loaded ${activeReminders.length} reminders`);

        } catch (error) {
            logger.error('Failed to load reminders:', error);
        }
    }

    /**
     * Schedule a reminder
     */
    scheduleReminder(reminder) {
        if (this.activeTimers.has(reminder.id)) clearTimeout(this.activeTimers.get(reminder.id));
        this.activeTimers.delete(reminder.id);
        const delay = reminder.triggerAt - Date.now();

        if (delay <= 0) {
            // Immediate fire
            this.fireReminder(reminder.id);
            return;
        }

        const timeoutDelay = Math.min(delay, MAX_SAFE_TIMEOUT);
        logger.debug(`Scheduling reminder ${reminder.id} in ${Math.round(timeoutDelay / 1000)}s`);

        const timeoutId = setTimeout(async () => {
            this.activeTimers.delete(reminder.id);
            if (Date.now() < reminder.triggerAt) {
                this.scheduleReminder(reminder);
            } else {
                await this.fireReminder(reminder.id);
            }
        }, timeoutDelay);

        this.activeTimers.set(reminder.id, timeoutId);
    }

    /**
     * Fire a reminder (send to user/channel and mark as inactive)
     */
    async fireReminder(reminderId) {
        try {
            // Atomic check-and-mark (prevents duplicate fires in sharded environments)
            const result = await dbLog.update('reminders',
                () => db.update(reminders)
                    .set({ active: false })
                    .where(and(
                        eq(reminders.id, reminderId),
                        eq(reminders.active, true),
                        lte(reminders.triggerAt, new Date())
                    ))
                    .returning()
                    .all(),
                { reminderId, operation: 'fire' }
            );

            if (result.length === 0) {
                // Already fired by another instance or cancelled
                logger.debug(`Reminder ${reminderId} already fired or cancelled`);
                return;
            }

            const reminder = result[0];
            const lateMs = Date.now() - new Date(reminder.triggerAt).getTime();

            // Build embed
            const embed = embeds.brand('⏰ Reminder', reminder.message);
            embed.setFooter({ text: `Set ${this.getRelativeTime(reminder.createdAt)}${lateMs > 5 * 60 * 1000 ? ' • Delivered late' : ''}` });
            embed.setTimestamp(reminder.createdAt);

            // Determine where to send
            let delivered;
            if (reminder.channelId) {
                // Channel reminder
                delivered = await this.sendChannelReminder(reminder, embed);
            } else {
                // DM reminder
                delivered = await this.sendDMReminder(reminder, embed);
            }

            if (!delivered) {
                const attempt = this.deliveryAttempts.get(reminderId) || 0;
                if (attempt >= RETRY_DELAYS.length) {
                    this.deliveryAttempts.delete(reminderId);
                    logger.warn(`Reminder ${reminderId} could not be delivered after ${attempt + 1} attempts; giving up`);
                    return false;
                }
                this.deliveryAttempts.set(reminderId, attempt + 1);
                const retryAt = new Date(Date.now() + RETRY_DELAYS[attempt]);
                await dbLog.update('reminders',
                    () => db.update(reminders)
                        .set({ active: true, triggerAt: retryAt })
                        .where(eq(reminders.id, reminderId)),
                    { reminderId, operation: 'retryDelivery' }
                );
                this.scheduleReminder({ ...reminder, active: true, triggerAt: retryAt });
                logger.warn(`Reminder ${reminderId} delivery failed; retrying in ${Math.round(RETRY_DELAYS[attempt] / 1000)}s`);
                return false;
            }

            logger.info(`Fired reminder ${reminderId} for user ${reminder.userId}`);

            // Clear from active timers
            this.deliveryAttempts.delete(reminderId);
            this.activeTimers.delete(reminderId);
            this.longDelayChecks.delete(reminderId);
            return true;

        } catch (error) {
            logger.error(`Failed to fire reminder ${reminderId}:`, error);
        }
    }

    /**
     * Send a channel reminder
     */
    async sendChannelReminder(reminder, embed) {
        try {
            const channel = await fetchChannel(this.client, reminder.channelId, { logContext: 'reminder-channel' });

            if (!channel) {
                // Channel deleted, send DM instead
                logger.warn(`Channel ${reminder.channelId} deleted, sending reminder to user DM`);
                return this.sendDMReminder(reminder, embed);
            }

            // Check if bot has permissions
            const botMember = await fetchMember(channel.guild, this.client.user.id, { logContext: 'reminder-bot-perms' });
            if (!botMember || !channel.permissionsFor(botMember).has('SendMessages')) {
                // Lost permissions, send DM instead
                logger.warn(`Lost permissions in channel ${reminder.channelId}, sending reminder to user DM`);
                return this.sendDMReminder(reminder, embed);
            }

            // Fetch user to mention
            const user = await this.client.users.fetch(reminder.userId).catch(() => null);
            const mention = user ? `${user}` : `<@${reminder.userId}>`;

            await channel.send({
                content: mention,
                embeds: [embed]
            });
            return true;

        } catch (error) {
            logger.error(`Failed to send channel reminder:`, error);
            return this.sendDMReminder(reminder, embed);
        }
    }

    /**
     * Send a DM reminder
     */
    async sendDMReminder(reminder, embed) {
        try {
            const user = await this.client.users.fetch(reminder.userId);

            // Add context if reminder was from a guild
            if (reminder.guildId) {
                const guild = await this.client.guilds.fetch(reminder.guildId).catch(() => null);
                const guildName = guild ? guild.name : 'Unknown Server';

                // Check if user is still in guild
                const member = guild ? await fetchMember(guild, reminder.userId, { logContext: 'reminder-user-guild-check' }) : null;
                if (!member) {
                    embed.setDescription(`📍 From **${guildName}** (you are no longer a member)\n\n${reminder.message}`);
                } else {
                    embed.setDescription(`📍 From **${guildName}**\n\n${reminder.message}`);
                }
            }

            const dmResult = await safeDMUser(user, { embeds: [embed] }, { logError: true, logContext: 'reminder-dm' });

            if (!dmResult) {
                logger.warn(`Failed to send DM reminder to user ${reminder.userId} (DMs disabled or blocked)`);
            }
            return Boolean(dmResult);

        } catch (error) {
            logger.error(`Failed to send DM reminder to user ${reminder.userId}:`, error);
            return false;
        }
    }

    /**
     * Cancel a reminder
     */
    async cancelReminder(reminderId, userId) {
        try {
            // Atomic check and update
            const result = await dbLog.update('reminders',
                () => db.update(reminders)
                    .set({ active: false })
                    .where(and(
                        eq(reminders.id, reminderId),
                        eq(reminders.userId, userId),
                        eq(reminders.active, true)
                    ))
                    .returning()
                    .all(),
                { reminderId, userId, operation: 'cancel' }
            );

            if (result.length === 0) {
                throw new Error('Reminder not found or already inactive');
            }

            // Clear timeout/interval
            this.clearReminderTimers(reminderId);

            logger.debug(`Cancelled reminder ${reminderId}`);
            return result[0];

        } catch (error) {
            logger.error(`Failed to cancel reminder ${reminderId}:`, error);
            throw error;
        }
    }

    async snoozeReminder(reminderId, userId, triggerAt) {
        const result = await dbLog.update('reminders',
            () => db.update(reminders)
                .set({ triggerAt })
                .where(and(
                    eq(reminders.id, reminderId),
                    eq(reminders.userId, userId),
                    eq(reminders.active, true)
                ))
                .returning()
                .all(),
            { reminderId, userId, operation: 'snooze' }
        );
        if (!result.length) throw new Error('Reminder not found or already inactive');
        this.clearReminderTimers(reminderId);
        this.scheduleReminder(result[0]);
        return result[0];
    }

    clearReminderTimers(reminderId) {
        if (this.activeTimers.has(reminderId)) clearTimeout(this.activeTimers.get(reminderId));
        if (this.longDelayChecks.has(reminderId)) clearInterval(this.longDelayChecks.get(reminderId));
        this.activeTimers.delete(reminderId);
        this.longDelayChecks.delete(reminderId);
    }

    /**
     * Cleanup all timers
     */
    cleanup() {
        logger.info('Cleaning up reminder service...');

        this.activeTimers.forEach(timeoutId => clearTimeout(timeoutId));
        this.longDelayChecks.forEach(intervalId => clearInterval(intervalId));

        this.activeTimers.clear();
        this.longDelayChecks.clear();
    }

    /**
     * Get relative time string
     */
    getRelativeTime(timestamp) {
        const diff = Date.now() - timestamp;
        const seconds = Math.floor(diff / 1000);
        const minutes = Math.floor(seconds / 60);
        const hours = Math.floor(minutes / 60);
        const days = Math.floor(hours / 24);

        if (days > 0) return `${days} day${days > 1 ? 's' : ''} ago`;
        if (hours > 0) return `${hours} hour${hours > 1 ? 's' : ''} ago`;
        if (minutes > 0) return `${minutes} minute${minutes > 1 ? 's' : ''} ago`;
        return `${seconds} second${seconds > 1 ? 's' : ''} ago`;
    }
}

module.exports = ReminderService;
