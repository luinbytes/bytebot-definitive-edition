const { Events } = require('discord.js');
const logger = require('../utils/logger');
const bookmarkUtil = require('../utils/bookmarkUtil');

module.exports = {
    name: Events.MessageDelete,
    async execute(message, client) {
        try {
            client.funService?.captureDeleted(message);
        } catch (error) {
            logger.error(`Failed to capture deleted message ${message.id}: ${error.message}`);
        }

        const markedCount = await bookmarkUtil.markDeleted(message.id);

        if (markedCount > 0) {
            logger.debug(`Marked ${markedCount} bookmark(s) as deleted for message ${message.id}`);
        }

        if (client.starboardService && message.guild) {
            await client.starboardService.handleMessageDelete(message);
        }
    }
};
