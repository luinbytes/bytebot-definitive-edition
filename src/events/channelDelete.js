const { Events } = require('discord.js');
const logger = require('../utils/logger');
const { forgetDeletedPod } = require('./voiceStateUpdate');

module.exports = {
    name: Events.ChannelDelete,
    async execute(channel) {
        await forgetDeletedPod(channel).catch(error =>
            logger.error(`Failed to clean up deleted BytePod ${channel.id}: ${error.message}`));
        try {
            channel.client.ticketService?.handleChannelDelete(channel);
        } catch (error) {
            logger.error(`Failed to release ticket for deleted channel ${channel.id}: ${error.message}`);
        }
    }
};
