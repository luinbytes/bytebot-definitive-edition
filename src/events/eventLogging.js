const crypto = require('crypto');
const { Events } = require('discord.js');
const logger = require('../utils/logger');

const GROUPS = {
    messages: [Events.MessageUpdate, Events.MessageDelete],
    members: [Events.GuildMemberAdd, Events.GuildMemberRemove, Events.GuildMemberUpdate],
    moderation: [Events.AutoModerationActionExecution, Events.GuildAuditLogEntryCreate],
    server: [Events.GuildUpdate],
    voice: [Events.VoiceStateUpdate],
    channels: [Events.ChannelCreate, Events.ChannelDelete, Events.ChannelUpdate],
    roles: [Events.GuildRoleCreate, Events.GuildRoleDelete, Events.GuildRoleUpdate],
    invites: [Events.InviteCreate, Events.InviteDelete],
    emojis: [Events.GuildEmojiCreate, Events.GuildEmojiDelete, Events.GuildEmojiUpdate],
    stickers: [Events.GuildStickerCreate, Events.GuildStickerDelete, Events.GuildStickerUpdate],
    integrations: [Events.GuildIntegrationsUpdate],
    soundboard: [Events.GuildSoundboardSoundCreate, Events.GuildSoundboardSoundDelete,
        Events.GuildSoundboardSoundUpdate, Events.GuildSoundboardSoundsUpdate]
};

const membershipKey = member => `${member?.id}:${member?.joinedTimestamp || member?.joinedAt?.getTime?.() || 'unknown'}`;
const SPECIAL_EVENTS = {
    [Events.MessageUpdate]: {
        // Loading a link preview or pinning also sends this event, without a new edit time.
        ignore: (before, after) => !after?.editedTimestamp || after.editedTimestamp === before?.editedTimestamp,
        stableKey: (_before, after) => `${after?.id}:${after?.editedTimestamp}`,
        details: (value, oldValue) => ({
            title: 'Message edited',
            description: `Message ${value.id} in <#${value.channelId}>\nBefore: ${oldValue.content ?? '[content unavailable]'}\nAfter: ${value.content ?? '[content unavailable]'}`,
            actorId: value.author?.id, channelId: value.channelId
        })
    },
    [Events.MessageDelete]: {
        stableKey: message => message?.id,
        details: value => ({
            title: 'Message deleted',
            description: `Message ${value.id} in <#${value.channelId}>\n${value.content ?? '[content unavailable]'}`,
            actorId: value.author?.id, channelId: value.channelId
        })
    },
    [Events.GuildMemberAdd]: { stableKey: (member, second) => membershipKey(second?.id ? second : member) },
    [Events.GuildMemberRemove]: { stableKey: (member, second) => membershipKey(second?.id ? second : member) },
    [Events.GuildAuditLogEntryCreate]: {
        guildArgument: 1, stableKey: entry => entry?.id,
        details: (_value, entry) => ({
            title: 'Moderation audit event',
            description: `Action ${entry.action} by <@${entry.executorId || 'unknown'}> on ${entry.targetId || 'unknown target'}`,
            actorId: entry.executorId
        })
    },
    [Events.AutoModerationActionExecution]: {
        stableKey: execution => execution?.id,
        details: value => ({
            title: 'AutoMod action', description: `Action ${value.action?.type ?? 'unknown'} for <@${value.userId}> in <#${value.channelId}>`,
            actorId: value.userId, channelId: value.channelId
        })
    },
    [Events.GuildSoundboardSoundsUpdate]: {
        guildArgument: 1
    }
};

const routes = new Map();
for (const [group, names] of Object.entries(GROUPS)) {
    for (const name of names) routes.set(name, { group, label: name.replace(/([A-Z])/g, ' $1').trim(), ...SPECIAL_EVENTS[name] });
}

function entity(args) {
    return args.find(value => value?.guild?.id || value?.guildId) || args[0];
}

function eventKey(name, args, route = routes.get(name)) {
    const stable = route?.stableKey?.(args[0], args[1]);
    return `${name}:${stable || crypto.randomUUID()}`;
}

function details(route, args) {
    const oldValue = args[0];
    const value = args[1]?.guild || args[1]?.guildId ? args[1] : oldValue;
    if (route.details) return route.details(value, oldValue);
    const { label } = route;
    const id = value?.id || value?.code || value?.user?.id || value?.member?.id || value?.guildId || 'unknown';
    return {
        title: label,
        description: `${label} · ${value?.name || value?.user?.username || value?.member?.displayName || id}`,
        actorId: value?.user?.id || value?.member?.id,
        channelId: value?.channelId || (value?.isTextBased?.() ? value.id : null)
    };
}

module.exports = {
    names: [...routes.keys()],
    async execute(name, ...args) {
        const client = args.pop();
        const service = client.eventLoggingService;
        if (!service) return;
        const route = routes.get(name);
        if (route.ignore?.(...args)) return;
        const value = entity(args);
        if (value?.author?.bot || value?.user?.bot || value?.member?.user?.bot) return;
        const guild = route.guildArgument === 1 ? args[1]
            : value?.guild || client.guilds.cache.get(value?.guildId) || (value?.id && value?.members ? value : null);
        if (!guild) return;
        try {
            await service.log(guild, route.group, eventKey(name, args, route), details(route, args));
        } catch (error) {
            logger.error(`Event logging failed for ${name} in ${guild.id}: ${error.message}`);
        }
    }
};

module.exports.eventKey = eventKey;
