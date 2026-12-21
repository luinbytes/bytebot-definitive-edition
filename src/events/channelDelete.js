const { Events } = require('discord.js');
const logger = require('../utils/logger');
const { forgetDeletedPod } = require('./voiceStateUpdate');

module.exports = {
    name: Events.ChannelDelete,
    async execute(channel) {
        channel.client.voiceMasterService?.handleChannelDelete(channel);
        await forgetDeletedPod(channel).catch(error =>
            logger.error(`Failed to clean up deleted BytePod ${channel.id}: ${error.message}`));
    }
};
