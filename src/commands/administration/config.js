const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const { db } = require('../../database/index');
const { guilds } = require('../../database/schema');
const { eq } = require('drizzle-orm');
const embeds = require('../../utils/embeds');
const { dbLog } = require('../../utils/dbLogger');
const { getConfig } = require('../../services/lifecycleMessageService');

module.exports = {
    register: false,
    data: new SlashCommandBuilder()
        .setName('config')
        .setDescription('Manage server configuration.')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addSubcommand(subcommand =>
            subcommand
                .setName('view')
                .setDescription('View current server configuration.')),

    async execute(interaction) {
        const [config] = await dbLog.select('guilds',
            () => db.select().from(guilds).where(eq(guilds.id, interaction.guild.id)),
            { guildId: interaction.guild.id }
        );

        if (!config) {
            return interaction.editReply({
                embeds: [embeds.error('Error', 'Configuration not found for this server.')]
            });
        }

        const welcome = getConfig(interaction.guild.id, 'welcome');
        const embed = embeds.brand(`${interaction.guild.name} Configuration`, null)
            .addFields(
                { name: 'Prefix', value: `\`${config.prefix}\``, inline: true },
                { name: 'Log Channel', value: config.logChannel ? `<#${config.logChannel}>` : 'Not set', inline: true },
                { name: 'Welcome Channel', value: welcome?.channel_id ? `<#${welcome.channel_id}>` : 'Not set', inline: true },
                { name: 'Welcome Messages', value: welcome?.enabled ? '✅ Enabled' : '❌ Disabled', inline: true }
            );

        return interaction.editReply({
            embeds: [embed]
        });
    },

    permissions: [PermissionFlagsBits.Administrator],
    longRunning: true,
    deferEphemeral: true
};
