const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const embeds = require('../../utils/embeds');
const { handleCommandError } = require('../../utils/errorHandlerUtil');
const { executeRecordedAction } = require('../../services/moderationService');

module.exports = {
    register: false,
    data: new SlashCommandBuilder()
        .setName('clear')
        .setDescription('Deletes a specified amount of messages.')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

    permissions: [PermissionFlagsBits.ManageMessages],
    longRunning: true,

    async execute(interaction) {
        const amount = interaction.options.getInteger('amount');

        try {
            const deleted = await executeRecordedAction({
                guildId: interaction.guild.id,
                targetId: interaction.channel.id,
                executorId: interaction.user.id,
                action: 'CLEAR',
                reason: `Delete up to ${amount} messages`,
                perform: async () => {
                    // Our own "thinking" reply is already in the channel, so only take messages sent before it.
                    const reply = await interaction.fetchReply();
                    const messages = await interaction.channel.messages.fetch({ limit: amount, before: reply.id });
                    return interaction.channel.bulkDelete(messages, true);
                }
            });

            await interaction.editReply({
                embeds: [embeds.success('Messages Cleared', `Successfully deleted **${deleted.size}** messages.`)]
            });
        } catch (error) {
            await handleCommandError(error, interaction, 'clearing messages');
        }
    },
};
