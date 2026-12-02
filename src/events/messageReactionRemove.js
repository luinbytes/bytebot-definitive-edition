const { Events } = require('discord.js');
const handleReaction = require('../utils/moderation/messageReaction');

module.exports = {
    name: Events.MessageReactionRemove,
    execute: (reaction, user) => handleReaction(reaction, user, false)
};
