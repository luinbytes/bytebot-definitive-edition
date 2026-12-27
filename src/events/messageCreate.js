const { Events } = require('discord.js');
const logger = require('../utils/logger');
const { handleHoneypotMessage } = require('../utils/honeypotUtil');
const { handleUwuLockMessage } = require('../utils/uwuLockUtil');
const { handleMassMention } = require('../services/antiraidService');
const { handleMessage: handleAutomodMessage } = require('../services/automodService');
const { clearAfk, handleAfkMessage } = require('../services/personalUtilityService');

module.exports = {
    name: Events.MessageCreate,
    async execute(message, client) {
        // DISBOARD is a bot, but successful bumps are the event source for the
        // configured bump-reminder workflow.
        if (message.author.id === '302050872383242240' && client.automationService) {
            await client.automationService.handleMessage(message).catch(error => logger.error('Bump reminder error:', error));
            return;
        }
        // Ignore bot messages (prevents infinite loops)
        if (message.author.bot) return;

        // Guild only (auto-responder doesn't work in DMs)
        if (!message.guild) return;

        // null, not undefined, if the clear fails, so a failure does not run the AFK handler for every message.
        let clearedAfk = null;
        try { clearedAfk = await clearAfk(message.author.id); }
        catch (error) { logger.error('AFK clear error:', error); }

        try {
            if (await handleHoneypotMessage(message)) return;
        } catch (error) {
            logger.error('Honeypot handler error:', error);
        }

        try {
            if (await handleMassMention(message)) return;
        } catch (error) {
            logger.error('AntiRaid message handler error:', error);
        }

        try {
            if (await handleAutomodMessage(message)) return;
        } catch (error) {
            logger.error('AutoMod message handler error:', error);
        }

        if (client.communityUtilityService) {
            try {
                if (await client.communityUtilityService.handleMessage(message)) return;
            } catch (error) {
                logger.error('Image-only handler error:', error);
            }
        }

        try {
            if (await handleUwuLockMessage(message)) return;
        } catch (error) {
            logger.error('UwU Lock handler error:', error);
        }

        if (clearedAfk !== null || message.mentions?.users?.size || message.mentions?.repliedUser) {
            try {
                await handleAfkMessage(message, clearedAfk);
            } catch (error) {
                logger.error('AFK handler error:', error);
            }
        }

        if (client.funService) {
            try {
                if (await client.funService.handleMessage(message)) return;
            } catch (error) {
                logger.error('Fun game message handler error:', error);
            }
        }

        // Auto-responder check
        if (client.autoResponderService) {
            try {
                await client.autoResponderService.checkMessage(message);
            } catch (error) {
                logger.error('Auto-responder error:', error);
                // Don't crash on auto-responder errors, just log
            }
        }

        if (client.automationService) {
            try {
                await client.automationService.handleMessage(message);
            } catch (error) {
                logger.error('Automation handler error:', error);
            }
        }

        if (client.ticketService) {
            try {
                await client.ticketService.handleMessage(message);
            } catch (error) {
                logger.error('Ticket activity handler error:', error);
            }
        }

        let levelActivity;
        let levelTrackingFailed = false;
        if (client.levelAnalyticsService) {
            try {
                levelActivity = await client.levelAnalyticsService.recordMessage(message);
            } catch (error) {
                levelTrackingFailed = true;
                logger.error('Level analytics tracking error:', error);
            }
            if (!levelTrackingFailed && levelActivity?.roleReconcile) {
                await client.levelAnalyticsService.reconcileMemberRoles(message.member)
                    .catch(error => logger.error('Level role reconciliation error:', error));
            }
            if (!levelTrackingFailed) {
                await client.levelAnalyticsService.announceLevel(message, levelActivity)
                    .catch(error => logger.error('Level-up message delivery error:', error));
            }
        }

        // Activity streak tracking
        if (client.activityStreakService) {
            try {
                // Record the hour first: the calls below check achievements, and Perfect Day needs this hour
                if (levelActivity?.accepted || !client.levelAnalyticsService || levelTrackingFailed) {
                    const hour = new Date().getUTCHours();
                    await client.activityStreakService.recordActiveHour(
                        message.author.id,
                        message.guild.id,
                        hour
                    );
                }

                if (levelActivity?.accepted) {
                    await client.activityStreakService.recordCommittedActivity(
                        message.author.id,
                        message.guild.id
                    );
                } else if (!client.levelAnalyticsService || levelTrackingFailed) {
                    await client.activityStreakService.recordActivity(
                        message.author.id,
                        message.guild.id,
                        'message',
                        1
                    );
                }
            } catch (error) {
                logger.error('Activity streak tracking error:', error);
                // Don't crash on tracking errors, just log
            }
        }
    }
};
