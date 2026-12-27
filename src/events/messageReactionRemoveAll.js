const { Events } = require('discord.js');

module.exports = {
    name: Events.MessageReactionRemoveAll,
    async execute(message, reactions, client) {
        if (!message.guild) return;

        client.levelAnalyticsService?.clearReactionPlacements(message);

        if (client.starboardService) {
            await client.starboardService.handleReactionRemoveAll(message, reactions);
        }
    }
};
