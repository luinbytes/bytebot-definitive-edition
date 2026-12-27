const { Events, PermissionFlagsBits, MessageFlags } = require('discord.js');
const logger = require('../utils/logger');
const embeds = require('../utils/embeds');
const config = require('../utils/config');
const { db } = require('../database/index');
const { users, customAchievements } = require('../database/schema');
const { sql, eq, and } = require('drizzle-orm');
const { dbLog } = require('../utils/dbLogger');
const { publicErrorMessage, safeReply } = require('../utils/errorHandlerUtil');
const { checkUserPermissions, getPermissionNames } = require('../utils/permissions');
const { cooldownEnd, startCooldown } = require('../utils/cooldown');

// Track processed interactions to prevent duplicates
const processedInteractions = new Set();
const cleanupInterval = setInterval(() => {
    processedInteractions.clear(); // Clear every minute to prevent memory leak
}, 60000);
// Allow Jest to exit cleanly
if (cleanupInterval.unref) cleanupInterval.unref();

const DEFAULT_COOLDOWN_SECONDS = 3;
const BUTTON = ['isButton'];
const BUTTON_OR_SELECT = ['isButton', 'isAnySelectMenu'];
const ANY_COMPONENT = ['isButton', 'isAnySelectMenu', 'isModalSubmit'];

const SERVICE_COMPONENTS = [
    { prefix: 'eventlogs:', accepts: BUTTON_OR_SELECT, service: 'eventLoggingService', label: 'Event Log', unavailable: { content: 'Event logging is temporarily unavailable.' } },
    { prefix: 'levels:', accepts: ANY_COMPONENT, command: 'levels', label: 'Levels', unavailable: { content: 'Level service is temporarily unavailable.' } },
    { prefix: 'community:', accepts: ['isButton', 'isStringSelectMenu', 'isModalSubmit'], service: 'communityUtilityService', label: 'Community', unavailable: { content: 'Community utilities are temporarily unavailable.' } },
    { prefix: 'fun:', accepts: BUTTON, service: 'funService', label: 'Fun', unavailable: { embeds: [embeds.error('Game Unavailable', 'Fun games are temporarily unavailable.')] } },
    { prefix: 'economy:', accepts: ['isButton', 'isStringSelectMenu'], service: 'economyService', label: 'Economy', unavailable: { embeds: [embeds.error('Economy Unavailable', 'Economy is temporarily unavailable.')] } },
    { prefix: 'giveaway:', accepts: BUTTON, service: 'giveawayService', label: 'Giveaway', unavailable: { content: 'Giveaway service is temporarily unavailable.' } },
    { prefix: 'ticket:', accepts: ANY_COMPONENT, service: 'ticketService', label: 'Ticket', unavailable: { content: 'Ticket service is temporarily unavailable.' } }
];

const COMMAND_COMPONENTS = [
    { prefix: 'bytepod_', accepts: ANY_COMPONENT, command: 'bytepod', label: 'BytePod Interaction Error', description: 'An error occurred while processing this action. The channel may have been deleted or the bot lacks permissions. Try `/pod panel` for a fresh control panel.' },
    { prefix: 'bookmark_', accepts: BUTTON, command: 'bookmark', label: 'Bookmark Interaction Error', description: 'An error occurred while processing this action.' },
    { prefix: 'help_page_', accepts: BUTTON, command: 'help', label: 'Help Interaction Error', description: 'An error occurred while loading this page.' },
    { prefix: 'mod_', accepts: BUTTON, menu: 'Moderate User', method: 'handleButton', label: 'Moderation Button Error', description: 'An error occurred while processing this moderation action.' },
    { prefix: 'modal_', accepts: ['isModalSubmit'], menu: 'Moderate User', method: 'handleModal', label: 'Moderation Modal Error', title: 'Action Failed', description: 'An error occurred while processing this moderation action.' }
];

function findRoute(routes, interaction) {
    return routes.find(route => interaction.customId?.startsWith(route.prefix)
        && route.accepts.some(check => interaction[check]?.()));
}

function sendError(interaction, payload) {
    const reply = interaction.replied || interaction.deferred ? 'followUp' : 'reply';
    return interaction[reply]({ ...payload, flags: [MessageFlags.Ephemeral] });
}

async function trackCommandUsage(interaction, client, commandPath) {
    const service = client.activityStreakService;
    if (!service || !interaction.guild) return;
    try {
        await service.recordActivity(interaction.user.id, interaction.guild.id, 'command', 1);
        // Command Explorer counts each subcommand: there are too few top-level commands to reach 50
        await service.recordCommandUsage(interaction.user.id, interaction.guild.id, commandPath);
    } catch (error) {
        logger.error('Activity streak tracking error:', error);
    }
}

async function runGuardedComponent(interaction, { label, title = 'Interaction Failed', description, context = {} }, work) {
    try {
        await work();
    } catch (error) {
        logger.errorContext(label, error, {
            customId: interaction.customId, userId: interaction.user?.id, guildId: interaction.guildId, ...context
        });
        try {
            await sendError(interaction, { embeds: [embeds.error(title, description)] });
        } catch (deliveryError) {
            logger.error('Failed to send error response to user:', deliveryError);
        }
    }
}

async function runCommandComponent(route, interaction, client) {
    const handler = route.menu ? client.contextMenus.get(route.menu) : client.commands.get(route.command);
    const method = route.method || 'handleInteraction';
    if (!handler?.[method]) return;
    await runGuardedComponent(interaction, {
        label: route.label,
        title: route.title,
        description: route.description,
        context: route.command === 'bytepod' ? { channelId: interaction.channelId } : {}
    }, () => handler[method](interaction, client));
}

async function runServiceComponent(route, interaction, client) {
    const handler = route.command ? client.commands.get(route.command) : client[route.service];
    if (!handler?.handleInteraction) {
        await interaction.reply({ ...route.unavailable, flags: [MessageFlags.Ephemeral], allowedMentions: { parse: [] } }).catch(() => null);
        return;
    }
    await runGuardedComponent(interaction, {
        label: `${route.label} Interaction Error`, description: 'An error occurred while processing this action.'
    }, () => handler.handleInteraction(interaction, client));
}

module.exports = {
    name: Events.InteractionCreate,
    async execute(interaction, client) {
        if (processedInteractions.has(interaction.id)) {
            logger.debug(`Skipping duplicate interaction: ${interaction.id}`);
            return;
        }
        processedInteractions.add(interaction.id);
        if (interaction.customId?.startsWith('join_dm:info:') && interaction.isButton()) {
            const [, , guildId, recipientId] = interaction.customId.split(':');
            if (interaction.user.id !== recipientId) {
                return interaction.reply({ content: 'That Server Info button belongs to another member.', flags: [MessageFlags.Ephemeral] });
            }
            const guild = client.guilds.cache.get(guildId);
            return interaction.reply({
                embeds: [embeds.brand('Server Info', guild
                    ? `**${guild.name}**\nServer ID: \`${guild.id}\`\nMembers: **${guild.memberCount.toLocaleString('en-US')}**`
                    : 'That server is no longer available to ByteBot.')],
                flags: [MessageFlags.Ephemeral], allowedMentions: { parse: [] }
            });
        }
        const serviceRoute = findRoute(SERVICE_COMPONENTS, interaction);
        if (serviceRoute) {
            await runServiceComponent(serviceRoute, interaction, client);
            return;
        }
        if (interaction.customId?.startsWith('rich:custom:') && interaction.isButton()) {
            if (!client.richContentService) return interaction.reply({ content: 'Custom responses are temporarily unavailable.', flags: [MessageFlags.Ephemeral] });
            try {
                await client.richContentService.handleCustomButton(interaction);
            } catch (error) {
                logger.errorContext('Custom Response Error', error, { customId: interaction.customId, userId: interaction.user?.id, guildId: interaction.guildId });
                if (!interaction.replied && !interaction.deferred) await interaction.reply({ content: 'That custom response could not be sent.', flags: [MessageFlags.Ephemeral] }).catch(() => null);
            }
            return;
        }
        if (interaction.customId?.startsWith('rolebtn:') && interaction.isButton()) {
            if (!client.roleAutomationService) return interaction.reply({ content: 'Role buttons are temporarily unavailable.', flags: [MessageFlags.Ephemeral] });
            try {
                await client.roleAutomationService.handleButton(interaction);
            } catch (error) {
                logger.errorContext('Role Button Error', error, { customId: interaction.customId, userId: interaction.user?.id, guildId: interaction.guildId });
                if (!interaction.replied && !interaction.deferred) await interaction.reply({ content: 'That role could not be updated.', flags: [MessageFlags.Ephemeral] }).catch(() => null);
            }
            return;
        }
        if (interaction.isAutocomplete()) {
            const command = client.commands.get(interaction.commandName);
            if (!command) return;

            try {
                await command.autocomplete(interaction, client);
            } catch (error) {
                logger.error(`Autocomplete Error: ${error}`);
            }
            return;
        }

        // Old VoiceMaster interfaces are still posted in servers that used it.
        if (interaction.customId?.startsWith('voicemaster:')) {
            return interaction.reply({
                content: 'VoiceMaster has been replaced by BytePods. A server administrator can turn them on with `/pod setup`.',
                flags: [MessageFlags.Ephemeral]
            }).catch(() => null);
        }

        const commandRoute = findRoute(COMMAND_COMPONENTS, interaction);
        if (commandRoute) {
            await runCommandComponent(commandRoute, interaction, client);
            return;
        }

        if (interaction.customId?.startsWith('community_page_') && interaction.isButton()) {
            await runGuardedComponent(interaction, {
                label: 'Community Hub Interaction Error',
                title: 'Community Unavailable',
                description: 'This community action is temporarily unavailable. Open `/community` again later.'
            }, () => client.commands.get('community').handleInteraction(interaction, client));
            return;
        }

        if (interaction.customId === 'achievement_create_modal' && interaction.isModalSubmit()) {
            try {
                await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });

                const title = interaction.fields.getTextInputValue('achievement_title').trim();
                const description = interaction.fields.getTextInputValue('achievement_description').trim();
                const emoji = interaction.fields.getTextInputValue('achievement_emoji').trim();
                const rarity = interaction.fields.getTextInputValue('achievement_rarity').trim().toLowerCase();
                const pointsStr = interaction.fields.getTextInputValue('achievement_points').trim();

                const validRarities = ['common', 'uncommon', 'rare', 'epic', 'legendary', 'mythic'];
                if (!validRarities.includes(rarity)) {
                    return interaction.editReply({
                        embeds: [embeds.error(
                            'Invalid Rarity',
                            `Rarity must be one of: ${validRarities.join(', ')}\n\nYou entered: **${rarity}**`
                        )]
                    });
                }

                const points = parseInt(pointsStr);
                if (isNaN(points) || points < 1 || points > 1000) {
                    return interaction.editReply({
                        embeds: [embeds.error('Invalid Points', 'Points must be a number between 1 and 1000.')]
                    });
                }

                const achievementId = `custom_${interaction.guild.id}_${title.toLowerCase().replace(/[^a-z0-9]/g, '_').substring(0, 50)}`;

                const existing = await dbLog.select('customAchievements',
                    () => db.select()
                        .from(customAchievements)
                        .where(and(
                            eq(customAchievements.guildId, interaction.guild.id),
                            eq(customAchievements.achievementId, achievementId)
                        ))
                        .get(),
                    { guildId: interaction.guild.id, achievementId }
                );

                if (existing) {
                    return interaction.editReply({
                        embeds: [embeds.error(
                            'Already Exists',
                            `An achievement with a similar title already exists.\n\n**ID:** \`${achievementId}\`\n\nPlease use a different title.`
                        )]
                    });
                }

                await dbLog.insert('customAchievements',
                    () => db.insert(customAchievements).values({
                        guildId: interaction.guild.id,
                        achievementId,
                        title,
                        description,
                        emoji,
                        category: 'special',  // Custom achievements are in special category
                        rarity,
                        points,
                        checkType: 'manual',
                        criteria: JSON.stringify({ type: 'manual' }),  // Manual-only by default
                        grantRole: false,  // No role by default
                        enabled: true,
                        createdBy: interaction.user.id,
                        createdAt: new Date()
                    }),
                    { guildId: interaction.guild.id, achievementId, createdBy: interaction.user.id }
                );

                const embed = embeds.success(
                    '✨ Custom Achievement Created!',
                    `**${emoji} ${title}** has been created for this server!`
                );

                embed.addFields(
                    { name: 'ID', value: `\`${achievementId}\``, inline: false },
                    { name: 'Description', value: description, inline: false },
                    { name: 'Rarity', value: rarity, inline: true },
                    { name: 'Points', value: `${points}`, inline: true },
                    { name: 'Award Method', value: 'Manual only', inline: true }
                );

                embed.setFooter({ text: 'Use /achievement award to give this achievement to users' });

                await interaction.editReply({ embeds: [embed] });

                logger.success(`Custom achievement "${title}" created in ${interaction.guild.name} by ${interaction.user.tag}`);

            } catch (error) {
                logger.error('Error creating custom achievement:', error);
                await safeReply(interaction, {
                    embeds: [embeds.error('Creation Failed', 'An error occurred while creating the achievement.')], flags: [MessageFlags.Ephemeral]
                });
            }
            return;
        }

        if (interaction.isUserContextMenuCommand() || interaction.isMessageContextMenuCommand()) {
            const menu = client.contextMenus.get(interaction.commandName);

            if (!menu) {
                logger.error(`No context menu matching ${interaction.commandName} was found.`);
                return;
            }

            const isDM = !interaction.guild;
            const dmAllowed = menu.data.dm_permission !== false;

            if (isDM && !dmAllowed) {
                return interaction.reply({
                    embeds: [embeds.error('Server Only', 'This action can only be used within a server.')],
                    flags: [MessageFlags.Ephemeral]
                });
            }

            if (interaction.guild && menu.permissions) {
                const { allowed, error } = await checkUserPermissions(interaction, menu);

                if (!allowed) {
                    return interaction.reply({
                        embeds: [error],
                        flags: [MessageFlags.Ephemeral]
                    });
                }
            }

            if (menu.cooldown) {
                const cooldownEnds = cooldownEnd(client.cooldowns, menu.data.name, interaction.user.id, menu.cooldown);
                if (cooldownEnds) {
                    return interaction.reply({
                        embeds: [embeds.warn('Cooldown Active', `Please wait, you can use this again <t:${cooldownEnds}:R>.`)],
                        flags: [MessageFlags.Ephemeral]
                    });
                }
                startCooldown(client.cooldowns, menu.data.name, interaction.user.id, menu.cooldown);
            }

            if (menu.longRunning) {
                await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
            }

            try {
                await menu.execute(interaction, client);

                await trackCommandUsage(interaction, client, interaction.commandName);
            } catch (error) {
                logger.errorContext(`Error executing context menu: ${interaction.commandName}`, error, {
                    menuName: interaction.commandName,
                    userId: interaction.user.id,
                    guildId: interaction.guildId,
                    targetType: interaction.targetType
                });

                try {
                    await sendError(interaction, { embeds: [embeds.error('Error', 'An unexpected error occurred while processing this action.')] });
                } catch (replyError) {
                    // Interaction expired or already handled - log but don't crash
                    logger.debug(`Could not send error response: ${replyError.message}`);
                }
            }

            return;
        }

        if (!interaction.isChatInputCommand()) return;

        const command = client.commands.get(interaction.commandName);

        if (!command) {
            logger.error(`No command matching ${interaction.commandName} was found.`);
            return;
        }

        const isDM = !interaction.guild;
        const dmAllowed = command.data.dm_permission !== false;

        if (isDM && !dmAllowed) {
            return interaction.reply({
                embeds: [embeds.error('Guild Only', 'This command can only be used within a server.')],
                flags: [MessageFlags.Ephemeral]
            });
        }

        if (interaction.guild) {
            const botMember = interaction.guild.members.me;
            const commandPermissions = typeof command.botPermissions === 'function'
                ? command.botPermissions(interaction)
                : (command.botPermissions || []);
            const required = [PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, ...commandPermissions];
            const permissions = botMember.permissionsIn(interaction.channel);
            const missing = required.filter(permission => !permissions.has(permission));
            if (missing.length) {
                try {
                    return await interaction.reply({
                        content: `❌ I need ${getPermissionNames(missing).map(name => `"${name.replace(/([a-z])([A-Z])/g, '$1 $2')}"`).join(', ')} in this channel.`,
                        flags: [MessageFlags.Ephemeral]
                    });
                } catch (e) {
                    logger.error(`Failed to notify about missing permissions in ${interaction.guild.id}: ${e}`);
                    return;
                }
            }
        }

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

        const cooldownSeconds = command.cooldown ?? DEFAULT_COOLDOWN_SECONDS;
        const cooldownEnds = cooldownEnd(client.cooldowns, command.data.name, interaction.user.id, cooldownSeconds);
        if (cooldownEnds) {
            return interaction.reply({
                embeds: [embeds.warn('Cooldown Active', `Please wait, you can use this command again <t:${cooldownEnds}:R>.`)],
                flags: [MessageFlags.Ephemeral]
            });
        }

        const throughput = client.commandRateLimiter?.consume(interaction.user.id, interaction.guildId);
        if (throughput && !throughput.allowed) {
            return interaction.reply({
                embeds: [embeds.warn('Rate Limit', `The highest public command allowance was reached. Try again <t:${Math.ceil(throughput.retryAt / 1000)}:R>.`)],
                flags: [MessageFlags.Ephemeral]
            });
        }

        // Defer before non-critical writes so slow SQLite/disk I/O cannot expire
        // the Discord interaction token for long-running commands.
        if (command.longRunning) {
            await interaction.deferReply({ flags: (command.deferEphemeral || command.devOnly) ? [MessageFlags.Ephemeral] : [] });
        }

        // Update database tracking
        try {
            await dbLog.insert('users',
                () => db.insert(users).values({
                    id: interaction.user.id,
                    guildId: interaction.guild?.id ?? 'DM',
                    commandsRun: 1,
                    lastSeen: new Date(),
                }).onConflictDoUpdate({
                    target: users.id,
                    set: {
                        commandsRun: sql`${users.commandsRun} + 1`,
                        lastSeen: new Date(),
                    },
                }),
                { userId: interaction.user.id, commandName: command.data.name }
            );
        } catch (error) {
            logger.error(`Failed to update user stats: ${error}`);
        }

        startCooldown(client.cooldowns, command.data.name, interaction.user.id, cooldownSeconds);

        const commandPath = [
            interaction.commandName,
            interaction.options.getSubcommandGroup(false),
            interaction.options.getSubcommand(false)
        ].filter(Boolean).join(' ');
        try {
            await command.execute(interaction, client);

            await trackCommandUsage(interaction, client, commandPath);
        } catch (error) {
            const leaves = option => option.options
                ? option.options.flatMap(leaves)
                : option.value === undefined ? [] : [[option.name, option.value]];
            const options = Object.fromEntries((interaction.options.data ?? []).flatMap(leaves));

            logger.errorContext(`Error executing command: ${commandPath}`, error, {
                command: commandPath,
                options: Object.keys(options).length > 0 ? options : undefined,
                userId: interaction.user?.id,
                guildId: interaction.guildId,
                channelId: interaction.channelId
            });

            const diagnostic = publicErrorMessage(error);
            const errorMessage = diagnostic
                ? embeds.error('Unable to Complete Request', diagnostic)
                : embeds.error('Critical Error', 'An unexpected error occurred while executing this command. The developers have been notified.');

            try {
                await sendError(interaction, { embeds: [errorMessage], allowedMentions: { parse: [] } });
            } catch (replyError) {
                // Interaction expired or already handled - log but don't crash
                logger.debug(`Could not send error response: ${replyError.message}`);
            }
        }
    },
};
