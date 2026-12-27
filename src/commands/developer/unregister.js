const { rm } = require('node:fs/promises');
const { REST, Routes, SlashCommandBuilder } = require('discord.js');
const embeds = require('../../utils/embeds');
const logger = require('../../utils/logger');
const { COMMAND_CACHE_FILE } = require('../../utils/commandRegistration');
const { confirmThen } = require('../../utils/confirmPrompt');

module.exports = {
    register: false,
    data: new SlashCommandBuilder()
        .setName('unregister')
        .setDescription('Clear slash command registrations (Bot Owner only)')
        .addStringOption(opt => opt
            .setName('scope')
            .setDescription('What to clear')
            .setRequired(true)
            .addChoices(
                { name: 'Global Commands', value: 'global' },
                { name: 'Guild Commands (Current Server)', value: 'guild' },
                { name: 'Both Global & Guild', value: 'both' }
            )),

    devOnly: true,
    cooldown: 10,
    longRunning: true,

    async execute(interaction) {
        const scope = interaction.options.getString('scope');
        const rest = new REST().setToken(process.env.DISCORD_TOKEN);

        const confirmEmbed = embeds.warn(
            'Clear Command Registrations',
            `⚠️ **Warning:** You are about to clear **${scope}** command registrations.\n\n` +
            '**This will:**\n' +
            `• Remove all slash commands from Discord\n` +
            `• Commands will disappear from the UI\n` +
            `• Restarting ByteBot registers them again\n\n` +
            '**To fix duplicates:**\n' +
            '1. Clear both global and guild commands\n' +
            '2. Restart ByteBot ONE way:\n' +
            '   • Global: with `--deploy-global` (production)\n' +
            '   • Guild: with `--deploy` (development)\n\n' +
            'Are you sure you want to proceed?'
        );

        const targets = [
            ['global', 'global commands', Routes.applicationCommands(process.env.CLIENT_ID), ''],
            ['guild', 'guild commands', Routes.applicationGuildCommands(process.env.CLIENT_ID, interaction.guild.id), interaction.guild.name]
        ].filter(([name]) => scope === name || scope === 'both');

        await confirmThen(interaction, {
            prefix: 'clear',
            embed: confirmEmbed,
            confirmLabel: 'Clear Commands',
            cancelled: embeds.info('Operation Cancelled', 'Command clearing was cancelled.'),
            timedOut: embeds.warn('Operation Timed Out', 'Command clearing confirmation timed out after 30 seconds.'),
            onConfirm: async button => {
                await button.update({
                    embeds: [embeds.info('Clearing...', 'Clearing command registrations. This may take a moment...')],
                    components: []
                });

                const results = [];
                let hasErrors = false;
                for (const [, label, route, guildName] of targets) {
                    try {
                        const before = await rest.get(route);
                        await rest.put(route, { body: [] });
                        results.push(`✅ Cleared **${before.length}** ${label}${guildName && ` from **${guildName}**`}`);
                        logger.success(`Cleared ${before.length} ${label}${guildName && ` from ${guildName}`}`);
                    } catch (error) {
                        results.push(`❌ Failed to clear ${label}: ${error.message}`);
                        logger.error(`Failed to clear ${label}: ${error.message}`);
                        hasErrors = true;
                    }
                }

                // The saved hash says Discord already has these commands, so a restart would skip registering them.
                await rm(COMMAND_CACHE_FILE, { force: true });

                await button.editReply({
                    embeds: [hasErrors
                        ? embeds.warn('Partially Completed', results.join('\n\n'))
                        : embeds.success('Commands Cleared', results.join('\n\n') + '\n\n**Next Step:** Restart ByteBot with `--deploy-global` or `--deploy` to register them again.')]
                });
            }
        });
    }
};
