const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { buildAvatarEmbed } = require('../../utils/avatarUtil');
const { shouldBeEphemeral } = require('../../utils/ephemeralHelper');

module.exports = {
    register: false,
    data: new SlashCommandBuilder()
        .setName('avatar')
        .setDescription('View a user\'s avatar'),

    cooldown: 2,

    async execute(interaction, client) {
        const user = interaction.options.getUser('user') || interaction.user;
        const member = interaction.guild ? await interaction.guild.members.fetch(user.id).catch(() => null) : null;

        const isEphemeral = await shouldBeEphemeral(interaction, {
            commandDefault: true, // Avatar viewing is personal by default
            userOverride: interaction.options.getBoolean('private'),
            targetUserId: user.id
        });

        const embed = buildAvatarEmbed(user, member);

        return interaction.reply({
            embeds: [embed],
            flags: isEphemeral ? [MessageFlags.Ephemeral] : []
        });
    }
};
