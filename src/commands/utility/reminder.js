const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const { db } = require('../../database');
const { reminders } = require('../../database/schema');
const { eq, and, count } = require('drizzle-orm');
const embeds = require('../../utils/embeds');
const { parseTime } = require('../../utils/timeParser');
const { handleCommandError } = require('../../utils/errorHandlerUtil');

const addSubcommands = require('../../utils/common/addSubcommands');

const MAX_REMINDERS_PER_USER = 25;

const reminderOptions = messageDescription => sub => sub
    .addStringOption(option => option.setName('time')
        .setDescription('Time until reminder (e.g., 10m, 2h, 3d, 2h 30m)').setRequired(true))
    .addStringOption(option => option.setName('message').setDescription(messageDescription).setRequired(true).setMaxLength(1000));
const idOption = description => sub => sub
    .addIntegerOption(option => option.setName('id').setDescription(description).setRequired(true).setMinValue(1));

module.exports = {
    register: false,
    data: new SlashCommandBuilder()
        .setName('reminder')
        .setDescription('Set and manage reminders')
        .addSubcommandGroup(group => addSubcommands(group.setName('create').setDescription('Create new reminders'), [
            ['me', 'Set a personal DM reminder', reminderOptions('What to remind you about')],
            ['here', 'Set a reminder in this channel', reminderOptions('What to remind about')]
        ]))
        .addSubcommandGroup(group => addSubcommands(group.setName('manage').setDescription('Review and cancel reminders'), [
            ['list', 'View your active reminders'],
            ['cancel', 'Cancel a reminder', idOption('Reminder ID (from /me reminder list)')],
            ['snooze', 'Snooze an active reminder', idOption('Reminder ID'), sub =>
                sub.addStringOption(option => option.setName('time').setDescription('New time until reminder').setRequired(true))]
        ])),

    longRunning: true,
    deferEphemeral: true,

    async execute(interaction, client) {
        const subcommand = interaction.options.getSubcommand();

        switch (subcommand) {
            case 'me':
            case 'here':
                await handleCreate(interaction, client, subcommand === 'here');
                break;
            case 'list':
                await handleList(interaction, client);
                break;
            case 'cancel':
                await handleCancel(interaction, client);
                break;
            case 'snooze':
                await handleSnooze(interaction, client);
                break;
        }
    }
};

async function handleCreate(interaction, client, inChannel) {
    const timeInput = interaction.options.getString('time');
    const message = interaction.options.getString('message');

    if (inChannel) {
        // Check if in guild
        if (!interaction.guild) {
            return interaction.editReply({
                embeds: [embeds.error('Guild Only', 'Channel reminders can only be set in servers. Use `/me reminder add delivery:dm` in a server for DM reminders.')]
            });
        }

        // Check bot permissions in channel
        const botMember = await interaction.guild.members.fetch(client.user.id);
        const permissions = interaction.channel.permissionsFor(botMember);

        if (!permissions.has(PermissionFlagsBits.SendMessages)) {
            return interaction.editReply({
                embeds: [embeds.error(
                    'Missing Permissions',
                    "I don't have permission to send messages in this channel."
                )]
            });
        }
    }

    // Parse time
    const parsedTime = parseTime(timeInput);
    if (!parsedTime.success) {
        return interaction.editReply({
            embeds: [embeds.error('Invalid Time', parsedTime.error)]
        });
    }

    // Check user reminder count
    const countResult = await db.select({ count: count() })
        .from(reminders)
        .where(and(
            eq(reminders.userId, interaction.user.id),
            eq(reminders.active, true)
        ))
        .get();

    if (countResult.count >= MAX_REMINDERS_PER_USER) {
        return interaction.editReply({
            embeds: [embeds.error(
                'Reminder Limit Reached',
                `You have reached the maximum of ${MAX_REMINDERS_PER_USER} active reminders. Use \`/me reminder list\` to manage them.`
            )]
        });
    }

    try {
        // Insert reminder
        const result = await db.insert(reminders).values({
            userId: interaction.user.id,
            guildId: inChannel ? interaction.guild.id : null,
            channelId: inChannel ? interaction.channel.id : null,
            message: message,
            triggerAt: new Date(parsedTime.timestamp),
            createdAt: new Date(),
            active: true
        }).returning().get();

        // Schedule reminder
        if (client.reminderService) {
            client.reminderService.scheduleReminder(result);
        }

        const timestamp = Math.floor(parsedTime.timestamp / 1000);
        const introduction = inChannel ? "I'll send a reminder in this channel" : "I'll remind you";
        const embed = embeds.success(
            '✅ Reminder Set',
            `${introduction} **<t:${timestamp}:R>** (<t:${timestamp}:F>)\n\n**Message:** ${message}`
        );
        embed.setFooter({ text: `Reminder ID: ${result.id} • Use /me reminder cancel id:${result.id} to cancel` });

        await interaction.editReply({ embeds: [embed] });

    } catch (error) {
        await handleCommandError(error, interaction, inChannel ? 'creating channel reminder' : 'creating reminder');
    }
}

async function handleList(interaction, client) {
    try {
        const userReminders = await db.select()
            .from(reminders)
            .where(and(
                eq(reminders.userId, interaction.user.id),
                eq(reminders.active, true)
            ))
            .orderBy(reminders.triggerAt)
            .all();

        if (userReminders.length === 0) {
            return interaction.editReply({
                embeds: [embeds.warn(
                    'No Active Reminders',
                    'You have no active reminders. Use `/me reminder add delivery:dm` or `/me reminder add delivery:channel` to create one.'
                )]
            });
        }

        const embed = embeds.brand('📋 Your Active Reminders', null);

        const lines = await Promise.all(userReminders.map(async (reminder) => {
            const messagePreview = reminder.message.length > 50
                ? reminder.message.substring(0, 50) + '...'
                : reminder.message;

            let type = 'DM';
            if (reminder.channelId) {
                const channel = await client.channels.fetch(reminder.channelId).catch(() => null);
                type = channel ? `#${channel.name}` : 'deleted-channel';
            }

            return `**ID ${reminder.id}** • <t:${Math.floor(reminder.triggerAt / 1000)}:R>\n📍 ${type} • ${messagePreview}`;
        }));

        embed.setDescription(lines.join('\n\n'));
        embed.setFooter({ text: `${userReminders.length}/${MAX_REMINDERS_PER_USER} active reminders • Use /me reminder cancel id:<id> to remove` });

        await interaction.editReply({ embeds: [embed] });

    } catch (error) {
        await handleCommandError(error, interaction, 'fetching reminders');
    }
}

/**
 * Handle /reminder cancel
 */
async function handleCancel(interaction, client) {
    const reminderId = interaction.options.getInteger('id');

    try {
        if (!client.reminderService) {
            return interaction.editReply({
                embeds: [embeds.error('Service Unavailable', 'Reminder service is not available.')]
            });
        }

        const cancelled = await client.reminderService.cancelReminder(reminderId, interaction.user.id);

        const embed = embeds.success(
            '✅ Reminder Cancelled',
            `Reminder #${reminderId} has been cancelled.\n\n**Was:** ${cancelled.message}`
        );

        await interaction.editReply({ embeds: [embed] });

    } catch (error) {
        await handleCommandError(error, interaction, 'cancelling reminder');
    }
}

async function handleSnooze(interaction, client) {
    const reminderId = interaction.options.getInteger('id');
    const parsedTime = parseTime(interaction.options.getString('time'));
    if (!parsedTime.success) {
        return interaction.editReply({ embeds: [embeds.error('Invalid Time', parsedTime.error)] });
    }
    try {
        if (!client.reminderService) {
            return interaction.editReply({ embeds: [embeds.error('Service Unavailable', 'Reminder service is not available.')] });
        }
        await client.reminderService.snoozeReminder(reminderId, interaction.user.id, new Date(parsedTime.timestamp));
        return interaction.editReply({
            embeds: [embeds.success('⏰ Reminder Snoozed', `Reminder #${reminderId} will run <t:${Math.floor(parsedTime.timestamp / 1000)}:R>.`)]
        });
    } catch (error) {
        return handleCommandError(error, interaction, 'snoozing reminder');
    }
}
