const { MessageFlags } = require('discord.js');
const config = require('./config');
const embeds = require('./embeds');
const { checkUserPermissions } = require('./permissions');
const { cooldownEnd, startCooldown } = require('./cooldown');

function createCommandAliasInteraction(interaction, alias = {}) {
    const optionValues = alias.optionValues || {};
    const optionNames = new Set(Object.keys(optionValues));

    const options = new Proxy(interaction.options, {
        get(target, prop) {
            if (prop === 'getSubcommand') {
                return () => alias.subcommand ?? target.getSubcommand(false);
            }

            if (prop === 'getSubcommandGroup') {
                return () => alias.subcommandGroup ?? null;
            }

            if (typeof prop === 'string' && prop.startsWith('get')) {
                return (name, required) => {
                    if (optionNames.has(name)) {
                        return optionValues[name];
                    }

                    return target[prop](name, required);
                };
            }

            const value = target[prop];
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });

    return new Proxy(interaction, {
        get(target, prop) {
            if (prop === 'commandName') return alias.commandName ?? target.commandName;
            if (prop === 'options') return options;

            const value = target[prop];
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
}

async function executeAliasCommand(interaction, client, alias) {
    const command = client.commands.get(alias.commandName);
    const aliasedInteraction = createCommandAliasInteraction(interaction, alias);

    if (command.devOnly && !config.developers.includes(interaction.user.id)) {
        return interaction.reply({
            embeds: [embeds.error('Access Denied', 'This command is restricted to bot developers.')],
            flags: [MessageFlags.Ephemeral]
        });
    }

    if (interaction.guild) {
        const { allowed, error } = await checkUserPermissions(interaction, command);
        if (!allowed) {
            return interaction.reply({
                embeds: [error],
                flags: [MessageFlags.Ephemeral]
            });
        }
    }

    // The hub command's own cooldown already covers an alias that runs the same command.
    if (client.cooldowns && command.data.name !== interaction.commandName) {
        const seconds = command.cooldown ?? 3;
        const cooldownEnds = cooldownEnd(client.cooldowns, command.data.name, interaction.user.id, seconds);
        if (cooldownEnds) {
            return interaction.reply({
                embeds: [embeds.warn('Cooldown Active', `Please wait, you can use this command again <t:${cooldownEnds}:R>.`)],
                flags: [MessageFlags.Ephemeral]
            });
        }
        startCooldown(client.cooldowns, command.data.name, interaction.user.id, seconds);
    }

    if (command.longRunning && !interaction.deferred && !interaction.replied) {
        await interaction.deferReply({
            flags: (command.deferEphemeral || command.devOnly) ? [MessageFlags.Ephemeral] : []
        });
    }

    return command.execute(aliasedInteraction, client);
}

module.exports = {
    createCommandAliasInteraction,
    executeAliasCommand
};
