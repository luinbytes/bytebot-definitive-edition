const logger = require('../logger');

module.exports = async function handleReaction(reaction, user, added) {
    // Get the actual client from the reaction object (more reliable than passed parameter)
    const client = reaction.client;

    try {
        const captureSnipe = !added && !reaction.partial && !reaction.message.partial;
        // Handle partials
        if (reaction.partial) {
            try {
                await reaction.fetch();
            } catch (error) {
                logger.error('Failed to fetch partial reaction:', error);
                return;
            }
        }

        const message = reaction.message;
        if (message.partial) {
            try {
                await message.fetch();
            } catch (error) {
                logger.error('Failed to fetch partial message:', error);
                return;
            }
        }

        // Ignore bots and DMs
        if (user.bot || !reaction.message.guild) return;

        if (added) {
            await recordReactionAddition(client, reaction, user);
        } else {
            if (client.levelAnalyticsService) await client.levelAnalyticsService.recordReactionChange(reaction, user, false);
            if (captureSnipe) client.funService?.captureReaction(reaction, user);
        }

        // Check starboard
        if (client.starboardService) {
            const method = added ? 'handleReactionAdd' : 'handleReactionRemove';
            await client.starboardService[method](reaction, user);
        }
        if (client.roleAutomationService) await client.roleAutomationService.handleReaction(reaction, user, added);
        if (added && client.richContentService && await client.richContentService.handlePaginationReaction(reaction, user)) return;

        // Check suggestion votes
        if (reaction.emoji.name !== '👍' && reaction.emoji.name !== '👎') return;
        const { getSuggestionByMessage, updateSuggestionVotes } = require('./suggestionVotes');
        const suggestion = await getSuggestionByMessage(reaction.message);
        if (suggestion?.status !== 'pending') return;
        const embed = await updateSuggestionVotes(reaction.message, suggestion, 'updateVotes');
        try {
            await reaction.message.edit({ embeds: [embed] });
        } catch (error) {
            logger.debug(`Failed to update suggestion embed: ${error.message}`);
        }
    } catch (error) {
        logger.error(added ? 'Error in messageReactionAdd:' : 'Error in messageReactionRemove:', error);
    }
};

async function recordReactionAddition(client, reaction, user) {
    let activity;
    let trackingFailed = false;
    if (client.levelAnalyticsService) {
        try {
            activity = await client.levelAnalyticsService.recordReactionChange(reaction, user, true);
        } catch (error) {
            trackingFailed = true;
            logger.debug('Failed to track reaction analytics:', error);
        }
    }

    // Track reaction for achievements
    if (client.activityStreakService) {
        try {
            if (activity?.counted) {
                await client.activityStreakService.recordCommittedActivity(user.id, reaction.message.guild.id);
            } else if (!client.levelAnalyticsService || trackingFailed) {
                await client.activityStreakService.recordReaction(user.id, reaction.message.guild.id);
            }
        } catch (error) {
            logger.debug('Failed to track reaction for achievements:', error);
        }
    }
}
