const { Events } = require('discord.js');
const handleReaction = require('../utils/moderation/messageReaction');

module.exports = {
    name: Events.MessageReactionAdd,
    execute: (reaction, user) => handleReaction(reaction, user, true)
};
