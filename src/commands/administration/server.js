const { SlashCommandBuilder, ChannelType, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { executeAliasCommand } = require('../../utils/commandAlias');
const { sqlite } = require('../../database');
const embeds = require('../../utils/embeds');
const { addBackupGroup, executeBackup } = require('../../utils/serverBackupCommand');
const { addPresentationGroups, executeCustomize, executeDiscovery } = require('../../utils/serverPresentationCommand');
const { executeServerLookup } = require('../../utils/informationCommand');
const { executeCommunityUtilityAdmin } = require('../../utils/communityUtilityCommand');

const LOG_MODULE_CHOICES = [
    'messages', 'members', 'moderation', 'server', 'voice', 'channels',
    'roles', 'invites', 'emojis', 'stickers', 'integrations', 'soundboard'
].map(value => ({ name: value, value }));

const TARGETS = {
    info: { commandName: 'serverinfo', requirePath: 'src/commands/utility/serverinfo.js' },
    stats: { commandName: 'stats', requirePath: 'src/commands/utility/stats.js', subcommand: 'server' },
    config: { commandName: 'config', requirePath: 'src/commands/administration/config.js' },
    logs: { commandName: 'config', requirePath: 'src/commands/administration/config.js', map: { set: 'logs', modlog: 'logs' } },
    starboard: { commandName: 'starboard', requirePath: 'src/commands/administration/starboard.js', map: { view: 'config' } },
    suggestion: { commandName: 'suggestion', requirePath: 'src/commands/administration/suggestion.js', map: { top: 'leaderboard' } },
    birthday: { commandName: 'birthday', requirePath: 'src/commands/utility/birthday.js' },
    permissions: { commandName: 'perm', requirePath: 'src/commands/administration/perm.js' },
    achievement: { commandName: 'achievement', requirePath: 'src/commands/administration/achievement.js', map: { roles: 'list_roles' } },
    streak: { commandName: 'streak', requirePath: 'src/commands/utility/streak.js', map: { top: 'leaderboard' } },
    community: { commandName: 'community-status', requirePath: 'src/commands/administration/community-status.js' }
};

function aliasFor(interaction) {
    const group = interaction.options.getSubcommandGroup(false);
    const subcommand = interaction.options.getSubcommand(false);

    if (!group) {
        return {
            ...TARGETS[subcommand],
            subcommand: TARGETS[subcommand].subcommand || null,
            subcommandGroup: null
        };
    }

    const target = TARGETS[group];
    const legacySubcommand = target.map?.[subcommand] || subcommand;
    const optionValues = {};

    return {
        ...target,
        subcommand: legacySubcommand,
        subcommandGroup: null,
        optionValues
    };
}

function addCommandScope(subcommand) {
    return subcommand
        .addStringOption(opt => opt.setName('command').setDescription('Command path').setRequired(true).setAutocomplete(true))
        .addChannelOption(opt => opt.setName('channel').setDescription('Only in this channel'))
        .addRoleOption(opt => opt.setName('role').setDescription('Only for this role'))
        .addUserOption(opt => opt.setName('member').setDescription('Only for this member'));
}

const serverBuilder = new SlashCommandBuilder()
        .setName('server')
        .setDescription('Server info, setup, and community')
        .setDMPermission(false)
        .addSubcommand(sub => sub.setName('info').setDescription('View server information')
            .addStringOption(opt => opt.setName('server').setDescription('Server ID, invite, or vanity URL').setMaxLength(2048)))
        .addSubcommand(sub => sub
            .setName('stats')
            .setDescription('View server statistics')
            .addBooleanOption(opt => opt.setName('private').setDescription('Show only to you'))
            .addIntegerOption(opt => opt.setName('days').setDescription('Analytics range in days').setMinValue(1).setMaxValue(1095))
            .addStringOption(opt => opt.setName('metric').setDescription('Activity metric').addChoices(
                { name: 'All activity', value: 'all' },
                { name: 'Messages', value: 'messages' },
                { name: 'Reactions', value: 'reactions' },
                { name: 'Voice', value: 'voice' },
                { name: 'Membership', value: 'membership' }
            )))
        .addSubcommandGroup(group => group.setName('role').setDescription('Role information')
            .addSubcommand(sub => sub.setName('info').setDescription('View role details')
                .addRoleOption(opt => opt.setName('role').setDescription('Role to view')))
            .addSubcommand(sub => sub.setName('members').setDescription('List members in a role')
                .addRoleOption(opt => opt.setName('role').setDescription('Role to view'))))
        .addSubcommandGroup(group => group.setName('invite').setDescription('Bot and server invite information')
            .addSubcommand(sub => sub.setName('bot').setDescription('Invite ByteBot to a server'))
            .addSubcommand(sub => sub.setName('info').setDescription('View Discord invite information')
                .addStringOption(opt => opt.setName('invite').setDescription('Invite code or URL').setRequired(true).setMaxLength(2048))))
        .addSubcommandGroup(group => group.setName('asset').setDescription('Server image assets')
            .addSubcommand(sub => sub.setName('icon').setDescription('View a server icon')
                .addStringOption(opt => opt.setName('server').setDescription('Server ID, invite, or vanity URL').setMaxLength(2048)))
            .addSubcommand(sub => sub.setName('banner').setDescription('View a server banner')
                .addStringOption(opt => opt.setName('server').setDescription('Server ID, invite, or vanity URL').setMaxLength(2048))))
        .addSubcommandGroup(group => group
            .setName('config')
            .setDescription('Server configuration')
            .addSubcommand(sub => sub.setName('view').setDescription('View server configuration')))
        .addSubcommandGroup(group => group
            .setName('logs')
            .setDescription('Server event and moderation logs')
            .addSubcommand(sub => sub
                .setName('add')
                .setDescription('Add an event log destination')
                .addChannelOption(opt => opt.setName('channel').setDescription('Log channel').addChannelTypes(ChannelType.GuildText))
                .addStringOption(opt => opt.setName('module').setDescription('Event module').addChoices(...LOG_MODULE_CHOICES)))
            .addSubcommand(sub => sub
                .setName('view')
                .setDescription('View event log destinations')
                .addBooleanOption(opt => opt.setName('private').setDescription('Show only to you')))
            .addSubcommand(sub => sub
                .setName('remove')
                .setDescription('Remove an event log destination')
                .addChannelOption(opt => opt.setName('channel').setDescription('Log channel').addChannelTypes(ChannelType.GuildText))
                .addStringOption(opt => opt.setName('module').setDescription('Event module').addChoices(...LOG_MODULE_CHOICES)))
            .addSubcommand(sub => sub
                .setName('color')
                .setDescription('Set an event log color')
                .addChannelOption(opt => opt.setName('channel').setDescription('Log channel').addChannelTypes(ChannelType.GuildText).setRequired(true))
                .addStringOption(opt => opt.setName('module').setDescription('Event module').addChoices(...LOG_MODULE_CHOICES).setRequired(true))
                .addStringOption(opt => opt.setName('hex').setDescription('Six-digit hex color').setMinLength(6).setMaxLength(7).setRequired(true)))
            .addSubcommand(sub => sub
                .setName('ignore')
                .setDescription('Toggle a member or channel log exclusion')
                .addUserOption(opt => opt.setName('member').setDescription('Member to ignore'))
                .addChannelOption(opt => opt.setName('channel').setDescription('Channel to ignore')))
            .addSubcommand(sub => sub
                .setName('recover')
                .setDescription('Resolve an uncertain event-log delivery')
                .addStringOption(opt => opt.setName('action').setDescription('Recovery action').setRequired(true).addChoices(
                    { name: 'List uncertain deliveries', value: 'list' },
                    { name: 'Retry a delivery', value: 'retry' },
                    { name: 'Abandon a delivery', value: 'abandon' }
                ))
                .addIntegerOption(opt => opt.setName('id').setDescription('Delivery ID').setMinValue(1))
                .addBooleanOption(opt => opt.setName('confirm').setDescription('Confirm retry or abandon')))
            .addSubcommand(sub => sub
                .setName('modlog')
                .setDescription('Set the moderation log channel')
                .addChannelOption(opt => opt
                    .setName('channel')
                    .setDescription('Log channel')
                    .addChannelTypes(ChannelType.GuildText)))
            .addSubcommand(sub => sub
                .setName('set')
                .setDescription('Set the moderation log channel')
                .addChannelOption(opt => opt
                    .setName('channel')
                    .setDescription('Log channel')
                    .addChannelTypes(ChannelType.GuildText))))
        .addSubcommandGroup(group => group
            .setName('starboard')
            .setDescription('Starboard system')
            .addSubcommand(sub => sub
                .setName('setup')
                .setDescription('Set up starboard')
                .addChannelOption(opt => opt.setName('channel').setDescription('Starboard channel').addChannelTypes(ChannelType.GuildText).setRequired(true))
                .addIntegerOption(opt => opt.setName('threshold').setDescription('Stars required').setMinValue(1).setMaxValue(50))
                .addStringOption(opt => opt.setName('emoji').setDescription('Emoji to track')))
            .addSubcommand(sub => sub.setName('view').setDescription('View starboard settings'))
            .addSubcommand(sub => sub.setName('enable').setDescription('Enable starboard'))
            .addSubcommand(sub => sub.setName('disable').setDescription('Disable starboard'))
            .addSubcommand(sub => sub
                .setName('top')
                .setDescription('View top starred messages')
                .addIntegerOption(opt => opt.setName('limit').setDescription('Messages to show').setMinValue(1).setMaxValue(25))))
        .addSubcommandGroup(group => group
            .setName('suggestion')
            .setDescription('Suggestion system')
            .addSubcommand(sub => sub
                .setName('submit')
                .setDescription('Submit a suggestion')
                .addStringOption(opt => opt.setName('idea').setDescription('Suggestion idea').setRequired(true).setMaxLength(2000))
                .addBooleanOption(opt => opt.setName('anonymous').setDescription('Submit anonymously')))
            .addSubcommand(sub => sub
                .setName('view')
                .setDescription('View a suggestion')
                .addIntegerOption(opt => opt.setName('id').setDescription('Suggestion ID').setRequired(true)))
            .addSubcommand(sub => sub
                .setName('list')
                .setDescription('List suggestions')
                .addStringOption(opt => opt.setName('status').setDescription('Filter by status'))
                .addIntegerOption(opt => opt.setName('limit').setDescription('Suggestions to show').setMinValue(1).setMaxValue(25)))
            .addSubcommand(sub => sub
                .setName('top')
                .setDescription('View top suggestions')
                .addIntegerOption(opt => opt.setName('limit').setDescription('Suggestions to show').setMinValue(1).setMaxValue(25)))
            .addSubcommand(sub => sub
                .setName('setup')
                .setDescription('Configure suggestions')
                .addChannelOption(opt => opt.setName('channel').setDescription('Suggestion channel').addChannelTypes(ChannelType.GuildText).setRequired(true))
                .addRoleOption(opt => opt.setName('review_role').setDescription('Review role'))
                .addBooleanOption(opt => opt.setName('allow_anonymous').setDescription('Allow anonymous suggestions')))
            .addSubcommand(sub => sub
                .setName('approve')
                .setDescription('Approve a suggestion')
                .addIntegerOption(opt => opt.setName('id').setDescription('Suggestion ID').setRequired(true))
                .addStringOption(opt => opt.setName('reason').setDescription('Reason').setMaxLength(500)))
            .addSubcommand(sub => sub
                .setName('deny')
                .setDescription('Deny a suggestion')
                .addIntegerOption(opt => opt.setName('id').setDescription('Suggestion ID').setRequired(true))
                .addStringOption(opt => opt.setName('reason').setDescription('Reason').setMaxLength(500)))
            .addSubcommand(sub => sub
                .setName('implement')
                .setDescription('Mark a suggestion implemented')
                .addIntegerOption(opt => opt.setName('id').setDescription('Suggestion ID').setRequired(true))
                .addStringOption(opt => opt.setName('note').setDescription('Implementation note').setMaxLength(500))))
        .addSubcommandGroup(group => group
            .setName('birthday')
            .setDescription('Server birthday system')
            .addSubcommand(sub => sub
                .setName('upcoming')
                .setDescription('View upcoming birthdays')
                .addIntegerOption(opt => opt.setName('days').setDescription('Days ahead').setMinValue(1).setMaxValue(30)))
            .addSubcommand(sub => sub
                .setName('setup')
                .setDescription('Set birthday announcement channel')
                .addChannelOption(opt => opt.setName('channel').setDescription('Announcement channel').addChannelTypes(ChannelType.GuildText).setRequired(true)))
            .addSubcommand(sub => sub
                .setName('role')
                .setDescription('Set birthday role')
                .addRoleOption(opt => opt.setName('role').setDescription('Birthday role'))))
        .addSubcommandGroup(group => group
            .setName('permissions')
            .setDescription('Command access and protected targets')
            .addSubcommand(sub => sub.setName('view').setDescription('View a member Discord permissions')
                .addUserOption(opt => opt.setName('user').setDescription('Member to view')))
            .addSubcommand(sub => sub.setName('add').setDescription('Allow a role to use a command').addStringOption(opt => opt.setName('command').setDescription('Command path').setRequired(true).setAutocomplete(true)).addRoleOption(opt => opt.setName('role').setDescription('Allowed role').setRequired(true)))
            .addSubcommand(sub => sub.setName('remove').setDescription('Remove a command role').addStringOption(opt => opt.setName('command').setDescription('Command path').setRequired(true).setAutocomplete(true)).addRoleOption(opt => opt.setName('role').setDescription('Allowed role').setRequired(true)))
            .addSubcommand(sub => sub.setName('list').setDescription('List command role permissions'))
            .addSubcommand(sub => sub.setName('reset').setDescription('Reset command role permissions').addStringOption(opt => opt.setName('command').setDescription('Command path').setRequired(true).setAutocomplete(true)))
            .addSubcommand(sub => addCommandScope(sub.setName('disable').setDescription('Disable a command in a scope')))
            .addSubcommand(sub => addCommandScope(sub.setName('enable').setDescription('Enable a command in a scope')))
            .addSubcommand(sub => addCommandScope(sub.setName('allow').setDescription('Allow a command only in a scope')))
            .addSubcommand(sub => addCommandScope(sub.setName('deny').setDescription('Deny a command in a scope')))
            .addSubcommand(sub => addCommandScope(sub.setName('unrestrict').setDescription('Clear allow/deny rules in a scope')))
            .addSubcommand(sub => sub
                .setName('fake')
                .setDescription('Manage virtual permission labels')
                .addStringOption(opt => opt.setName('action').setDescription('Action').setRequired(true).addChoices(
                    { name: 'Add', value: 'add' },
                    { name: 'Remove', value: 'remove' },
                    { name: 'List', value: 'list' },
                    { name: 'Reset', value: 'reset' }
                ))
                .addRoleOption(opt => opt.setName('role').setDescription('Role'))
                .addStringOption(opt => opt.setName('permissions').setDescription('Comma-separated permissions')))
            .addSubcommand(sub => sub
                .setName('denyperm')
                .setDescription('Block dangerous role permissions')
                .addStringOption(opt => opt.setName('action').setDescription('Action').setRequired(true).addChoices(
                    { name: 'Add', value: 'add' },
                    { name: 'Remove', value: 'remove' },
                    { name: 'List blocked', value: 'list' },
                    { name: 'List available', value: 'available' },
                    { name: 'Clear', value: 'clear' }
                ))
                .addStringOption(opt => opt.setName('permission').setDescription('Discord permission name')))
            .addSubcommand(sub => sub
                .setName('protect')
                .setDescription('Shield members/roles from moderation')
                .addStringOption(opt => opt.setName('action').setDescription('Action').setRequired(true).addChoices(
                    { name: 'Add', value: 'add' },
                    { name: 'Remove', value: 'remove' },
                    { name: 'List', value: 'list' }
                ))
                .addUserOption(opt => opt.setName('member').setDescription('Member'))
                .addRoleOption(opt => opt.setName('role').setDescription('Role'))))
        .addSubcommandGroup(group => group
            .setName('achievement')
            .setDescription('Server achievement administration')
            .addSubcommand(sub => sub
                .setName('setup')
                .setDescription('Configure achievement roles')
                .addBooleanOption(opt => opt.setName('enabled').setDescription('Enable or disable role rewards'))
                .addStringOption(opt => opt.setName('prefix').setDescription('Role name prefix').setMaxLength(10))
                .addBooleanOption(opt => opt.setName('use_rarity_colors').setDescription('Use rarity-based colors'))
                .addBooleanOption(opt => opt.setName('cleanup_orphaned').setDescription('Delete roles with no members'))
                .addBooleanOption(opt => opt.setName('notify_on_earn').setDescription('DM members on earn')))
            .addSubcommand(sub => sub.setName('view').setDescription('View achievement settings'))
            .addSubcommand(sub => sub.setName('cleanup').setDescription('Clean up achievement roles'))
            .addSubcommand(sub => sub.setName('roles').setDescription('List achievement roles'))
            .addSubcommand(sub => sub.setName('create').setDescription('Create a custom achievement'))
            .addSubcommand(sub => sub.setName('award').setDescription('Award an achievement').addUserOption(opt => opt.setName('user').setDescription('Target user').setRequired(true)).addStringOption(opt => opt.setName('achievement').setDescription('Achievement ID').setRequired(true)))
            .addSubcommand(sub => sub.setName('remove').setDescription('Remove an achievement').addUserOption(opt => opt.setName('user').setDescription('Target user').setRequired(true)).addStringOption(opt => opt.setName('achievement').setDescription('Achievement ID').setRequired(true)))
            .addSubcommand(sub => sub.setName('enable').setDescription('Enable the achievement system'))
            .addSubcommand(sub => sub.setName('disable').setDescription('Disable the achievement system')))
        .addSubcommandGroup(group => group
            .setName('streak')
            .setDescription('Server streak rankings')
            .addSubcommand(sub => sub
                .setName('top')
                .setDescription('View streak leaderboard')
                .addStringOption(opt => opt.setName('type').setDescription('Leaderboard type'))))
        .addSubcommandGroup(group => group
            .setName('community')
            .setDescription('Community feature controls')
            .addSubcommand(sub => sub
                .setName('view')
                .setDescription('View community settings'))
            .addSubcommand(sub => sub.setName('image-only').setDescription('Attachment-only channel mode')
                .addStringOption(opt => opt.setName('action').setDescription('Action').setRequired(true).addChoices(
                    { name: 'Enable', value: 'enable' }, { name: 'Disable', value: 'disable' }, { name: 'View', value: 'view' }
                )).addChannelOption(opt => opt.setName('channel').setDescription('Channel (default: this one)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
            .addSubcommand(sub => sub.setName('pin').setDescription('Pin a same-server message')
                .addStringOption(opt => opt.setName('message').setDescription('Message link or ID').setRequired(true)))
            .addSubcommand(sub => sub.setName('unpin').setDescription('Unpin a same-server message')
                .addStringOption(opt => opt.setName('message').setDescription('Message link or ID').setRequired(true))))
        .addSubcommandGroup(group => group.setName('confessions').setDescription('Moderated anonymous confessions')
            .addSubcommand(sub => sub.setName('view').setDescription('View confession configuration'))
            .addSubcommand(sub => sub.setName('setup').setDescription('Enable confessions and publish a panel')
                .addChannelOption(opt => opt.setName('channel').setDescription('Default confession channel').addChannelTypes(ChannelType.GuildText).setRequired(true)))
            .addSubcommand(sub => sub.setName('remove').setDescription('Disable confession submissions')
                .addBooleanOption(opt => opt.setName('confirm').setDescription('Confirm disabling confessions').setRequired(true)))
            .addSubcommand(sub => sub.setName('category').setDescription('Manage confession category routing')
                .addStringOption(opt => opt.setName('action').setDescription('Action').setRequired(true).addChoices(
                    { name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' }, { name: 'List', value: 'list' }
                )).addStringOption(opt => opt.setName('name').setDescription('Category name').setMaxLength(50))
                .addChannelOption(opt => opt.setName('channel').setDescription('Category channel').addChannelTypes(ChannelType.GuildText)))
            .addSubcommand(sub => sub.setName('blacklist').setDescription('Manage blocked confession phrases')
                .addStringOption(opt => opt.setName('action').setDescription('Action').setRequired(true).addChoices(
                    { name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' }, { name: 'List', value: 'list' }, { name: 'Clear', value: 'clear' }
                )).addStringOption(opt => opt.setName('phrase').setDescription('Blocked phrase').setMaxLength(100)))
            .addSubcommand(sub => sub.setName('emojis').setDescription('Manage confession vote emojis')
                .addStringOption(opt => opt.setName('action').setDescription('Action').setRequired(true).addChoices(
                    { name: 'Set', value: 'set' }, { name: 'Reset', value: 'reset' }, { name: 'View', value: 'view' }
                )).addStringOption(opt => opt.setName('up').setDescription('Up emoji or none').setMaxLength(64))
                .addStringOption(opt => opt.setName('down').setDescription('Down emoji or none').setMaxLength(64)))
            .addSubcommand(sub => sub.setName('mute').setDescription('Mute the author of a confession')
                .addIntegerOption(opt => opt.setName('number').setDescription('Confession number').setMinValue(1).setRequired(true))
                .addStringOption(opt => opt.setName('reason').setDescription('Moderator reason').setMaxLength(500)))
            .addSubcommand(sub => sub.setName('unmute').setDescription('Unmute confession authors')
                .addIntegerOption(opt => opt.setName('number').setDescription('Confession number').setMinValue(1))
                .addBooleanOption(opt => opt.setName('all').setDescription('Clear every confession mute')))
            .addSubcommand(sub => sub.setName('report').setDescription('Reveal an author for moderation')
                .addIntegerOption(opt => opt.setName('number').setDescription('Confession number').setMinValue(1).setRequired(true))
                .addStringOption(opt => opt.setName('reason').setDescription('Lookup reason').setMinLength(1).setMaxLength(500).setRequired(true))));

addBackupGroup(serverBuilder);
addPresentationGroups(serverBuilder);

module.exports = {
    data: serverBuilder,

    async autocomplete(interaction, client) {
        if (interaction.options.getSubcommandGroup(false) === 'permissions') {
            return require('./perm').autocomplete(interaction, client);
        }
        return interaction.respond([]);
    },

    async execute(interaction, client) {
        if (['role', 'invite', 'asset'].includes(interaction.options.getSubcommandGroup(false))
            || (interaction.options.getSubcommandGroup(false) === 'permissions'
                && interaction.options.getSubcommand(false) === 'view')) {
            return executeServerLookup(interaction, client);
        }
        if (interaction.options.getSubcommandGroup(false) === 'logs'
            && ['set', 'modlog'].includes(interaction.options.getSubcommand())) {
            if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
                throw new Error('You need Manage Server to configure moderation logs.');
            }
            const channel = interaction.options.getChannel('channel');
            if (channel && !interaction.guild.members.me.permissionsIn(channel).has([
                PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks
            ])) throw new Error('I need View Channel, Send Messages, and Embed Links in that moderation log channel.');
            if (channel) {
                // Honeypot alerts read guilds.log_channel, moderation cases read moderation_config.
                sqlite.prepare(`UPDATE guilds SET log_channel = ? WHERE id = ?`).run(channel.id, interaction.guildId);
                sqlite.prepare(`INSERT INTO moderation_config (guild_id, log_channel_id) VALUES (?, ?)
                    ON CONFLICT (guild_id) DO UPDATE SET log_channel_id = excluded.log_channel_id`).run(interaction.guildId, channel.id);
            }
            const current = channel?.id
                || sqlite.prepare(`SELECT log_channel_id FROM moderation_config WHERE guild_id = ?`).get(interaction.guildId)?.log_channel_id;
            return interaction.reply({
                embeds: [embeds.brand('Moderation Logs', current
                    ? `Moderation log channel has been set to <#${current}>`
                    : 'A moderation log channel has not been configured.')],
                flags: [MessageFlags.Ephemeral], allowedMentions: { parse: [] }
            });
        }
        if (interaction.options.getSubcommandGroup(false) === 'logs'
            && !['set', 'modlog'].includes(interaction.options.getSubcommand())) {
            if (!client.eventLoggingService) throw new Error('Event logging service is unavailable');
            return client.eventLoggingService.execute(interaction);
        }
        if (interaction.options.getSubcommandGroup(false) === 'backup') return executeBackup(interaction);
        if (interaction.options.getSubcommandGroup(false) === 'customize') return executeCustomize(interaction);
        if (interaction.options.getSubcommandGroup(false) === 'discovery') return executeDiscovery(interaction);
        if (interaction.options.getSubcommandGroup(false) === 'confessions'
            || (interaction.options.getSubcommandGroup(false) === 'community' && interaction.options.getSubcommand() !== 'view')) {
            return executeCommunityUtilityAdmin(interaction, client);
        }
        return executeAliasCommand(interaction, client, aliasFor(interaction));
    },

    async handleInteraction(interaction, client) {
        if (!client.eventLoggingService) throw new Error('Event logging service is unavailable');
        return client.eventLoggingService.handleInteraction(interaction);
    }
};
