const { MessageFlags } = require('discord.js');
const config = require('./config');
const embeds = require('./embeds');
const { checkUserPermissions } = require('./permissions');
const { commandPaths } = require('./commandPathAliases');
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

// The delegated command's own path, such as "bookmark manage delete". Aliases may leave out its group.
function delegatedPath(command, { subcommandGroup, subcommand }) {
    const suffix = ['', subcommandGroup, subcommand].filter(name => name != null).join(' ');
    return commandPaths(command).find(path => path.endsWith(suffix)) || command.data.name;
}

// The hub command may have deferred already, and a deferred interaction can only be answered with an edit.
function refuse(interaction, payload) {
    return interaction.deferred || interaction.replied
        ? interaction.editReply(payload)
        : interaction.reply({ ...payload, flags: [MessageFlags.Ephemeral] });
}

async function executeAliasCommand(interaction, client, alias) {
    const command = client.commands.get(alias.commandName);
    const aliasedInteraction = createCommandAliasInteraction(interaction, alias);

    if (command.devOnly && !config.developers.includes(interaction.user.id)) {
        return refuse(interaction, {
            embeds: [embeds.error('Access Denied', 'This command is restricted to bot developers.')]
        });
    }

    if (interaction.guild) {
        // Admins can also save rules on the delegated command's own path, so both paths must allow the user.
        const hub = await checkUserPermissions(interaction, command);
        const { allowed, error } = hub.allowed
            ? await checkUserPermissions(interaction, command, delegatedPath(command, alias))
            : hub;
        if (!allowed) {
            return refuse(interaction, {
                embeds: [error]
            });
        }
    }

    // The hub command's own cooldown already covers an alias that runs the same command.
    if (client.cooldowns && command.data.name !== interaction.commandName) {
        const seconds = command.cooldown ?? 3;
        const cooldownEnds = cooldownEnd(client.cooldowns, command.data.name, interaction.user.id, seconds);
        if (cooldownEnds) {
            return refuse(interaction, {
                embeds: [embeds.warn('Cooldown Active', `Please wait, you can use this command again <t:${cooldownEnds}:R>.`)]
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
