const { Events } = require('discord.js');
const { handleMassMention } = require('../services/antiraidService');
const { handleMessage } = require('../services/automodService');
const logger = require('../utils/logger');

// A pin or embed update of an uncached message looks like an edit, but its edit time is missing or old.
const EDIT_AGE_LIMIT_MS = 5 * 60000;

module.exports = {
    name: Events.MessageUpdate,
    async execute(oldMessage, newMessage, client) {
        try {
            const captureSnipe = !oldMessage.partial && !newMessage.partial;
            if (newMessage.partial) newMessage = await newMessage.fetch();
            if (!newMessage.guild || newMessage.author?.bot || oldMessage.content === newMessage.content) return;
            if (oldMessage.partial && Date.now() - (newMessage.editedTimestamp || 0) > EDIT_AGE_LIMIT_MS) return;
            if (captureSnipe) client.funService?.captureEdited(oldMessage, newMessage);
            if ((await handleMassMention(newMessage))?.status === 'punished') return;
            await handleMessage(newMessage);
        } catch (error) {
            logger.error(`Security message-update handler failed for ${newMessage.id}: ${error.message}`);
        }
    }
};
