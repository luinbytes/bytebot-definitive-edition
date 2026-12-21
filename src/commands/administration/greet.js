const { SlashCommandBuilder } = require('discord.js');
const { addLifecycleGroups, executeLifecycle } = require('../../utils/lifecycleMessageCommand');

// Split out of /server to keep each command under Discord's 8000 character limit.
const greetBuilder = new SlashCommandBuilder()
    .setName('greet')
    .setDescription('Welcome, goodbye, boost, and system messages')
    .setDMPermission(false);

addLifecycleGroups(greetBuilder);

module.exports = {
    data: greetBuilder,

    async execute(interaction) {
        return executeLifecycle(interaction);
    }
};
