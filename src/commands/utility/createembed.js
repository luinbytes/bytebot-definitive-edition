const { SlashCommandBuilder } = require('discord.js');
const { sendRichMessage } = require('../../utils/richMessageSend');

module.exports = {
    data: new SlashCommandBuilder().setName('createembed').setDescription('Send a rich-message script')
        .addStringOption(option => option.setName('script').setDescription('Message, embed, or Components V2 script').setRequired(true).setMaxLength(6000)),
    permissions: [], cooldown: 2, longRunning: true, deferEphemeral: true,
    async execute(interaction, client) {
        return sendRichMessage(interaction, client.richContentService.render(interaction.options.getString('script'), {
            user: interaction.user, member: interaction.member, guild: interaction.guild, channel: interaction.channel
        }));
    }
};
