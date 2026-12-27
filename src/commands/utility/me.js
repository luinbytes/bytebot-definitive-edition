const { SlashCommandBuilder } = require('discord.js');
const { executeAliasCommand } = require('../../utils/commandAlias');
const { executeMemberLookup } = require('../../utils/informationCommand');
const { executePersonalUtility } = require('../../utils/personalUtilityCommand');

const PERSONAL_GROUPS = new Set(['afk', 'timezone', 'diary']);

const TARGETS = {
    avatar: { commandName: 'avatar' },
    info: { commandName: 'userinfo' },
    settings: { commandName: 'settings', map: { 'pod-summaries': 'summaries' } },
    reminder: { commandName: 'reminder' },
    bookmark: { commandName: 'bookmark', map: { remove: 'delete' } },
    birthday: { commandName: 'birthday' },
    streak: { commandName: 'streak' },
    achievement: { commandName: 'streak', map: { browse: 'achievements' } }
};

function aliasFor(interaction) {
    const currentGroup = interaction.options.getSubcommandGroup(false);
    const currentSubcommand = interaction.options.getSubcommand(false);

    if (!currentGroup) {
        if (currentSubcommand === 'info') {
            return {
                ...TARGETS.info,
                optionValues: {
                    target: interaction.options.getUser('user')
                }
            };
        }

        return TARGETS[currentSubcommand];
    }

    const target = TARGETS[currentGroup];
    let legacySubcommand = target.map?.[currentSubcommand] || currentSubcommand;

    if (currentGroup === 'reminder' && currentSubcommand === 'add') {
        legacySubcommand = interaction.options.getString('delivery') === 'channel' ? 'here' : 'me';
    }

    return {
        ...target,
        subcommand: legacySubcommand
    };
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('me')
        .setDescription('Personal ByteBot actions and preferences')
        .setDMPermission(false)
        .addSubcommand(sub => sub
            .setName('avatar')
            .setDescription('View your avatar or another user avatar')
            .addUserOption(opt => opt.setName('user').setDescription('User to view')))
        .addSubcommand(sub => sub
            .setName('info')
            .setDescription('View your profile or another user profile')
            .addUserOption(opt => opt.setName('user').setDescription('User to view')))
        .addSubcommand(sub => sub.setName('banner').setDescription('View your banner or another user banner')
            .addUserOption(opt => opt.setName('user').setDescription('User to view')))
        .addSubcommand(sub => sub.setName('server-avatar').setDescription('View a member server avatar')
            .addUserOption(opt => opt.setName('user').setDescription('Member to view')))
        .addSubcommand(sub => sub.setName('server-banner').setDescription('View a member server banner')
            .addUserOption(opt => opt.setName('user').setDescription('Member to view')))
        .addSubcommandGroup(group => group.setName('name').setDescription('Recorded username history')
            .addSubcommand(sub => sub.setName('history').setDescription('View recorded username history')
                .addUserOption(opt => opt.setName('user').setDescription('User to view'))))
        .addSubcommandGroup(group => group
            .setName('settings')
            .setDescription('Manage personal settings')
            .addSubcommand(sub => sub.setName('view').setDescription('View your current settings'))
            .addSubcommand(sub => sub
                .setName('privacy')
                .setDescription('Set response privacy')
                .addStringOption(opt => opt
                    .setName('preference')
                    .setDescription('Privacy preference')
                    .setRequired(true)
                    .addChoices(
                        { name: 'Default (Smart)', value: 'default' },
                        { name: 'Always Private', value: 'always' },
                        { name: 'Always Public', value: 'public' }
                    )))
            .addSubcommand(sub => sub
                .setName('achievements')
                .setDescription('Enable or disable achievement tracking')
                .addBooleanOption(opt => opt.setName('enabled').setDescription('Track achievements?').setRequired(true)))
            .addSubcommand(sub => sub
                .setName('pod-summaries')
                .setDescription('Enable or disable BytePod session summary DMs')
                .addBooleanOption(opt => opt.setName('enabled').setDescription('Receive session summaries?').setRequired(true))))
        .addSubcommandGroup(group => group
            .setName('reminder')
            .setDescription('Manage reminders')
            .addSubcommand(sub => sub
                .setName('add')
                .setDescription('Add a reminder')
                .addStringOption(opt => opt
                    .setName('delivery')
                    .setDescription('Where to send the reminder')
                    .setRequired(true)
                    .addChoices(
                        { name: 'DM', value: 'dm' },
                        { name: 'This Channel', value: 'channel' }
                    ))
                .addStringOption(opt => opt.setName('time').setDescription('Time until reminder').setRequired(true))
                .addStringOption(opt => opt.setName('message').setDescription('Reminder message').setRequired(true).setMaxLength(1000)))
            .addSubcommand(sub => sub.setName('list').setDescription('List your active reminders'))
            .addSubcommand(sub => sub
                .setName('cancel')
                .setDescription('Cancel a reminder')
                .addIntegerOption(opt => opt.setName('id').setDescription('Reminder ID').setRequired(true).setMinValue(1)))
            .addSubcommand(sub => sub
                .setName('snooze')
                .setDescription('Snooze an active reminder')
                .addIntegerOption(opt => opt.setName('id').setDescription('Reminder ID').setRequired(true).setMinValue(1))
                .addStringOption(opt => opt.setName('time').setDescription('New time until reminder').setRequired(true))))
        .addSubcommandGroup(group => group
            .setName('afk')
            .setDescription('Manage your AFK status')
            .addSubcommand(sub => sub
                .setName('set')
                .setDescription('Set your AFK status')
                .addStringOption(opt => opt.setName('status').setDescription('Optional status').setMaxLength(25)))
            .addSubcommand(sub => sub
                .setName('embed')
                .setDescription('Set a custom AFK response script')
                .addStringOption(opt => opt.setName('script').setDescription('ByteBot embed or content script').setRequired(true).setMaxLength(2000)))
            .addSubcommand(sub => sub.setName('reset').setDescription('Reset your custom AFK response')))
        .addSubcommandGroup(group => group
            .setName('timezone')
            .setDescription('Manage your time zone')
            .addSubcommand(sub => sub
                .setName('view')
                .setDescription('View a saved time zone')
                .addUserOption(opt => opt.setName('user').setDescription('User to view')))
            .addSubcommand(sub => sub
                .setName('set')
                .setDescription('Set your time zone')
                .addStringOption(opt => opt.setName('timezone').setDescription('IANA zone, abbreviation, or supported city').setRequired(true).setMaxLength(100)))
            .addSubcommand(sub => sub.setName('remove').setDescription('Remove your saved time zone')))
        .addSubcommandGroup(group => group
            .setName('diary')
            .setDescription('Manage private diary entries')
            .addSubcommand(sub => sub
                .setName('create')
                .setDescription('Create today\'s diary entry')
                .addStringOption(opt => opt.setName('content').setDescription('Private diary content').setRequired(true).setMaxLength(2000)))
            .addSubcommand(sub => sub
                .setName('view')
                .setDescription('View one diary entry page')
                .addIntegerOption(opt => opt.setName('page').setDescription('Page number').setMinValue(1)))
            .addSubcommand(sub => sub
                .setName('delete')
                .setDescription('Delete one diary entry')
                .addIntegerOption(opt => opt.setName('id').setDescription('Diary entry ID').setRequired(true).setMinValue(1))))
        .addSubcommandGroup(group => group
            .setName('bookmark')
            .setDescription('Manage saved message bookmarks')
            .addSubcommand(sub => sub
                .setName('list')
                .setDescription('List your bookmarks')
                .addIntegerOption(opt => opt.setName('page').setDescription('Page number').setMinValue(1)))
            .addSubcommand(sub => sub
                .setName('search')
                .setDescription('Search bookmarks')
                .addStringOption(opt => opt.setName('query').setDescription('Search query').setRequired(true).setMinLength(2).setMaxLength(100)))
            .addSubcommand(sub => sub
                .setName('view')
                .setDescription('View a bookmark')
                .addIntegerOption(opt => opt.setName('id').setDescription('Bookmark ID').setRequired(true).setMinValue(1)))
            .addSubcommand(sub => sub
                .setName('remove')
                .setDescription('Remove a bookmark')
                .addIntegerOption(opt => opt.setName('id').setDescription('Bookmark ID').setRequired(true).setMinValue(1)))
            .addSubcommand(sub => sub.setName('clear').setDescription('Clear all bookmarks')))
        .addSubcommandGroup(group => group
            .setName('birthday')
            .setDescription('Manage your birthday')
            .addSubcommand(sub => sub
                .setName('set')
                .setDescription('Set your birthday')
                .addStringOption(opt => opt.setName('date').setDescription('Birthday date').setRequired(true)))
            .addSubcommand(sub => sub.setName('remove').setDescription('Remove your birthday'))
            .addSubcommand(sub => sub
                .setName('view')
                .setDescription('View a birthday')
                .addUserOption(opt => opt.setName('user').setDescription('User to view'))
                .addBooleanOption(opt => opt.setName('private').setDescription('Show only to you'))))
        .addSubcommandGroup(group => group
            .setName('streak')
            .setDescription('View activity streaks')
            .addSubcommand(sub => sub
                .setName('view')
                .setDescription('View streak progress')
                .addUserOption(opt => opt.setName('user').setDescription('User to view'))
                .addBooleanOption(opt => opt.setName('private').setDescription('Show only to you'))))
        .addSubcommandGroup(group => group
            .setName('achievement')
            .setDescription('Browse achievement progress')
            .addSubcommand(sub => sub
                .setName('browse')
                .setDescription('Browse achievements')
                .addStringOption(opt => opt.setName('category').setDescription('Achievement category').addChoices(
                    { name: 'All', value: 'all' }, { name: 'Streak', value: 'streak' }, { name: 'Total Days', value: 'total' },
                    { name: 'Messages', value: 'message' }, { name: 'Voice', value: 'voice' }, { name: 'Commands', value: 'command' },
                    { name: 'Special', value: 'special' }, { name: 'Social', value: 'social' }, { name: 'Combo', value: 'combo' },
                    { name: 'Meta', value: 'meta' }))
                .addStringOption(opt => opt.setName('rarity').setDescription('Achievement rarity').addChoices(
                    { name: 'All', value: 'all' }, { name: 'Common', value: 'common' }, { name: 'Uncommon', value: 'uncommon' },
                    { name: 'Rare', value: 'rare' }, { name: 'Epic', value: 'epic' }, { name: 'Legendary', value: 'legendary' },
                    { name: 'Mythic', value: 'mythic' }))
                .addStringOption(opt => opt.setName('filter').setDescription('Completion filter').addChoices(
                    { name: 'All', value: 'all' }, { name: 'Earned', value: 'earned' }, { name: 'Not Earned', value: 'not_earned' },
                    { name: 'With Roles', value: 'with_roles' })))
            .addSubcommand(sub => sub
                .setName('progress')
                .setDescription('View achievement progress')
                .addUserOption(opt => opt.setName('user').setDescription('User to view'))
                .addBooleanOption(opt => opt.setName('private').setDescription('Show only to you')))),

    async execute(interaction, client) {
        const currentGroup = interaction.options.getSubcommandGroup(false);
        const action = interaction.options.getSubcommand(false);
        if (currentGroup === 'name' || ['banner', 'server-avatar', 'server-banner'].includes(action)) {
            return executeMemberLookup(interaction, client);
        }
        if (PERSONAL_GROUPS.has(currentGroup)) return executePersonalUtility(interaction);
        return executeAliasCommand(interaction, client, aliasFor(interaction));
    }
};
