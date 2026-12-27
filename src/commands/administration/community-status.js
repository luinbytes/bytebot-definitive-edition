const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags, ChannelType } = require('discord.js');
const { db } = require('../../database');
const { guilds, lifecycleMessages, birthdayConfig, starboardConfig, suggestionConfig, achievementRoleConfig, achievementRoles } = require('../../database/schema');
const { eq } = require('drizzle-orm');
const embeds = require('../../utils/embeds');
const { getPermissionNames } = require('../../utils/permissions');
const { POD_PERMISSIONS } = require('../../utils/permissionCheck');
const boundedList = require('../../utils/boundedList');

const CHANNEL_REQUIREMENTS = {
    welcome: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks],
    birthday: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks],
    starboard: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks],
    suggestions: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AddReactions]
};

async function getGuildConfiguration(guildId) {
    const [guildRows, lifecycleRows, birthdayRows, starboardRows, suggestionRows, achievementRoleRows, achievementRoleResourceRows] = await Promise.all([
        db.select().from(guilds).where(eq(guilds.id, guildId)),
        db.select().from(lifecycleMessages).where(eq(lifecycleMessages.guildId, guildId)),
        db.select().from(birthdayConfig).where(eq(birthdayConfig.guildId, guildId)),
        db.select().from(starboardConfig).where(eq(starboardConfig.guildId, guildId)),
        db.select().from(suggestionConfig).where(eq(suggestionConfig.guildId, guildId)),
        db.select().from(achievementRoleConfig).where(eq(achievementRoleConfig.guildId, guildId)),
        db.select().from(achievementRoles).where(eq(achievementRoles.guildId, guildId))
    ]);

    return {
        guild: guildRows[0],
        welcome: lifecycleRows.find(row => row.type === 'welcome') || (guildRows[0] && {
            enabled: guildRows[0].welcomeEnabled,
            channelId: guildRows[0].welcomeChannel
        }),
        birthday: birthdayRows[0],
        starboard: starboardRows[0],
        suggestions: suggestionRows[0],
        achievementRoles: achievementRoleRows[0],
        achievementRoleResources: achievementRoleResourceRows || []
    };
}

function permissionGap(guild, featureName, channel, requiredPermissions) {
    const botMember = guild.members.me || guild.members.cache?.get(guild.client?.user?.id);
    const permissions = botMember && channel.permissionsFor(botMember);
    if (!permissions) return `${featureName}: unable to inspect bot channel permissions`;

    const missing = requiredPermissions.filter(permission => !permissions.has(permission));
    return missing.length === 0 ? null : `${featureName}: ${formatPermissionNames(missing)}`;
}

function isSupportedSendableTextChannel(channel) {
    return channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement;
}

async function inspectConfiguredTextChannel(guild, featureName, channelId, requiredPermissions) {
    const channel = await guild.channels.fetch(channelId).catch(() => null);
    if (!channel) return `${featureName} channel is unavailable`;
    if (!isSupportedSendableTextChannel(channel)) return `${featureName} channel is not a supported sendable text channel`;

    return permissionGap(guild, featureName, channel, requiredPermissions);
}

async function inspectConfiguredRole(guild, featureName, roleId) {
    const role = await guild.roles?.fetch(roleId).catch(() => null);
    if (!role) return { missing: `${featureName} role is unavailable` };
    if (role.managed) return { permission: `${featureName}: configured role is managed by an integration` };

    const botHighestRole = guild.members.me?.roles?.highest;
    if (!botHighestRole || role.position >= botHighestRole.position) {
        return { permission: `${featureName}: configured role is above or equal to the bot's highest role` };
    }
    return null;
}

function formatPermissionNames(permissions) {
    return getPermissionNames(permissions)
        .map(name => name.replace(/([A-Z])/g, ' $1').trim())
        .join(', ');
}

function status(enabled, configured) {
    if (!configured) return '⚪ Not configured';
    return enabled ? '✅ Enabled' : '❌ Disabled';
}

function formatGapList(items, emptyValue) {
    return boundedList(items.map(item => `• ${item}`), emptyValue, {
        limit: 1024, more: count => `• … and ${count} more ${count === 1 ? 'item' : 'items'}`
    });
}

module.exports = {
    register: false,
    data: new SlashCommandBuilder()
        .setName('community-status')
        .setDescription('View read-only community configuration status')
        .setDMPermission(false)
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
    virtualPermissions: [PermissionFlagsBits.Administrator],

    async execute(interaction) {
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });

        const config = await getGuildConfiguration(interaction.guild.id);
        const missingConfiguration = [];
        const permissionChecks = [];
        const guildConfig = config.guild;

        if (!guildConfig) missingConfiguration.push('Guild settings');
        if (!guildConfig?.voiceHubChannelId) missingConfiguration.push('BytePods hub channel');
        if (config.welcome?.enabled && !config.welcome.channelId) missingConfiguration.push('Welcome channel');
        if (config.birthday?.enabled && !config.birthday.channelId) missingConfiguration.push('Birthday announcement channel');
        if (config.starboard?.enabled && !config.starboard.channelId) missingConfiguration.push('Starboard channel');
        if (config.suggestions?.enabled && !config.suggestions.channelId) missingConfiguration.push('Suggestion channel');

        const botPermissions = interaction.guild.members.me?.permissions;
        const achievementRoles = config.achievementRoles || { enabled: true };
        const needsBirthdayRole = config.birthday?.enabled && Boolean(config.birthday.roleId);
        const needsSuggestionReviewRole = config.suggestions?.enabled && Boolean(config.suggestions.reviewRoleId);
        const needsAchievementRoles = achievementRoles.enabled;
        if ((needsBirthdayRole || needsSuggestionReviewRole || needsAchievementRoles) && !botPermissions?.has(PermissionFlagsBits.ManageRoles)) {
            if (needsBirthdayRole) permissionChecks.push(`Birthdays: ${formatPermissionNames([PermissionFlagsBits.ManageRoles])}`);
            if (needsSuggestionReviewRole) permissionChecks.push(`Suggestions: ${formatPermissionNames([PermissionFlagsBits.ManageRoles])}`);
            if (needsAchievementRoles) permissionChecks.push(`Achievement Roles: ${formatPermissionNames([PermissionFlagsBits.ManageRoles])}`);
        }

        let bytePodsUsable = Boolean(guildConfig?.voiceHubChannelId);
        const checkPodChannel = async (id, label, type, typeName) => {
            const channel = await interaction.guild.channels.fetch(id).catch(() => null);
            if (!channel || channel.type !== type) {
                bytePodsUsable = false;
                missingConfiguration.push(`${label} is ${channel ? `not a ${typeName}` : 'unavailable'}`);
            } else {
                const gap = permissionGap(interaction.guild, label, channel, POD_PERMISSIONS);
                if (gap) permissionChecks.push(gap);
            }
            return channel;
        };
        const hubChannel = guildConfig?.voiceHubChannelId
            && await checkPodChannel(guildConfig.voiceHubChannelId, 'BytePods hub channel', ChannelType.GuildVoice, 'voice channel');
        const categoryId = guildConfig?.voiceHubCategoryId || hubChannel?.parentId;
        if (categoryId) await checkPodChannel(categoryId, 'BytePods category', ChannelType.GuildCategory, 'category');

        const configuredChannels = [
            ['Welcome', config.welcome?.enabled, config.welcome?.channelId, CHANNEL_REQUIREMENTS.welcome],
            ['Birthdays', config.birthday?.enabled, config.birthday?.channelId, CHANNEL_REQUIREMENTS.birthday],
            ['Starboard', config.starboard?.enabled, config.starboard?.channelId, CHANNEL_REQUIREMENTS.starboard],
            ['Suggestions', config.suggestions?.enabled, config.suggestions?.channelId, CHANNEL_REQUIREMENTS.suggestions]
        ];
        const channelGaps = await Promise.all(configuredChannels
            .filter(([, enabled, channelId]) => enabled && channelId)
            .map(([featureName, , channelId, requirements]) => inspectConfiguredTextChannel(interaction.guild, featureName, channelId, requirements)));
        channelGaps.filter(Boolean).forEach(gap => {
            if (gap.includes(' channel is unavailable') || gap.includes(' channel is not a supported sendable text channel')) {
                missingConfiguration.push(gap);
            } else {
                permissionChecks.push(gap);
            }
        });

        const roleChecks = await Promise.all([
            config.birthday?.enabled && config.birthday.roleId
                ? inspectConfiguredRole(interaction.guild, 'Birthdays', config.birthday.roleId)
                : null,
            config.suggestions?.enabled && config.suggestions.reviewRoleId
                ? inspectConfiguredRole(interaction.guild, 'Suggestions', config.suggestions.reviewRoleId)
                : null,
            ...(achievementRoles.enabled ? config.achievementRoleResources.map(role =>
                inspectConfiguredRole(interaction.guild, 'Achievement Roles', role.roleId)) : [])
        ]);
        roleChecks.filter(Boolean).forEach(gap => {
            if (gap.missing) missingConfiguration.push(gap.missing);
            if (gap.permission) permissionChecks.push(gap.permission);
        });

        const embed = embeds.brand('Community Status', `Read-only status for ${interaction.guild.name}`)
            .addFields(
                { name: 'Achievements', value: status(guildConfig?.achievementsEnabled !== false, true), inline: true },
                { name: 'Activity Streaks', value: status(true, true), inline: true },
                { name: 'Achievement Roles', value: status(achievementRoles.enabled, true), inline: true },
                { name: 'BytePods', value: status(bytePodsUsable, Boolean(guildConfig?.voiceHubChannelId)), inline: true },
                { name: 'Welcome', value: status(config.welcome?.enabled, Boolean(config.welcome?.channelId)), inline: true },
                { name: 'Birthdays', value: status(config.birthday?.enabled, Boolean(config.birthday)), inline: true },
                { name: 'Starboard', value: status(config.starboard?.enabled, Boolean(config.starboard)), inline: true },
                { name: 'Suggestions', value: status(config.suggestions?.enabled, Boolean(config.suggestions)), inline: true },
                { name: 'Reminders', value: '✅ Available — no server configuration required', inline: true },
                { name: 'Bookmarks', value: '✅ Available — no server configuration required', inline: true },
                { name: 'Games', value: '✅ Available — no server configuration required', inline: true },
                { name: 'Missing Configuration', value: formatGapList(missingConfiguration, 'None'), inline: false },
                { name: 'Permission Gaps', value: formatGapList(permissionChecks, 'None detected'), inline: false }
            )
            .setFooter({ text: 'This view only reads current configuration and Discord permission state.' });

        return interaction.editReply({ embeds: [embed] });
    }
};
