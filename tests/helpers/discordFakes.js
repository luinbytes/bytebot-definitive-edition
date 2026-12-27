// Fakes for Discord objects, shared by the audit regression tests. SQLite and the bot code stay real.
const { Collection, PermissionFlagsBits, PermissionsBitField } = require('discord.js');

const all = new PermissionsBitField(PermissionFlagsBits.Administrator);
const none = new PermissionsBitField(0n);

function makeGuild() {
    const value = {
        id: 'guild1', name: 'Guild', ownerId: 'owner1',
        roles: { everyone: { id: 'guild1' }, cache: new Collection(), create: jest.fn() },
        channels: { cache: new Collection(), create: jest.fn(), fetch: jest.fn(async id => value.channels.cache.get(id) || null) },
        emojis: { cache: new Collection(), create: jest.fn() },
        stickers: { cache: new Collection(), create: jest.fn() },
        members: { cache: new Collection(), fetch: jest.fn(async query => query ? value.members.cache.get(query.user || query) : value.members.cache) }
    };
    value.members.me = makeMember('bot1', value, { permissions: all, position: 100 });
    return value;
}

function makeMember(id, inGuild, { permissions = none, position = 1, roles = [], joinedTimestamp = 0 } = {}) {
    const value = {
        id, guild: inGuild, permissions, joinedTimestamp,
        user: { id, bot: false, tag: id, username: id, avatar: 'a', createdTimestamp: 0, send: jest.fn().mockResolvedValue({}),
            displayAvatarURL: () => 'https://cdn.discordapp.com/a.png', toString: () => `<@${id}>` },
        roles: {
            highest: { position, color: 0 },
            cache: new Collection(roles.map(role => [role.id, role])),
            remove: jest.fn(async role => value.roles.cache.delete(role.id)), add: jest.fn().mockResolvedValue({})
        },
        permissionsIn: () => permissions,
        timeout: jest.fn().mockResolvedValue({}), ban: jest.fn().mockResolvedValue({}), kick: jest.fn().mockResolvedValue({}),
        toString: () => `<@${id}>`
    };
    return value;
}

function makeMessage(guild, member, content, extra = {}) {
    return {
        id: `message-${Math.random()}`, guild, guildId: guild.id, author: member.user, member, content, channelId: 'channel1',
        channel: { id: 'channel1', permissionsFor: () => all }, mentions: { users: new Map(), roles: new Map(), everyone: false },
        attachments: new Map(), embeds: [], webhookId: null, system: false, delete: jest.fn().mockResolvedValue({}), ...extra
    };
}

// Behaves like discord.js: a second acknowledgement throws.
function makeInteraction(guild, command, { group = null, subcommand = null, values = {}, member } = {}) {
    const actor = member || makeMember('admin1', guild, { permissions: all, position: 50 });
    const read = name => values[name] ?? null;
    const acknowledge = value => {
        if (value.deferred || value.replied) throw new Error('The reply to this interaction has already been sent or deferred.');
    };
    return {
        commandName: command, guild, guildId: guild.id, channel: { id: 'channel1' }, channelId: 'channel1', user: actor.user, member: actor,
        deferred: false, replied: false,
        isChatInputCommand: () => true, isAutocomplete: () => false, isButton: () => false, isModalSubmit: () => false,
        isAnySelectMenu: () => false, isStringSelectMenu: () => false, isContextMenuCommand: () => false,
        isUserContextMenuCommand: () => false, isMessageContextMenuCommand: () => false, isMessageComponent: () => false,
        options: {
            getSubcommandGroup: () => group, getSubcommand: () => subcommand, getString: read, getInteger: read, getBoolean: read,
            getUser: read, getRole: read, getChannel: read, getMember: read, data: []
        },
        deferReply: jest.fn(async function () { acknowledge(this); this.deferred = true; }),
        reply: jest.fn(async function () { acknowledge(this); this.replied = true; }),
        editReply: jest.fn().mockResolvedValue({}), followUp: jest.fn().mockResolvedValue({})
    };
}

function makeClient(commands = []) {
    // No cooldown, so its timer does not outlive the test.
    const byName = new Collection(commands.map(command => [command.data.name, { ...command, cooldown: 0 }]));
    return {
        commands: byName, contextMenus: byName, cooldowns: new Collection()
    };
}

const dispatch = (interaction, client) => require('../../src/events/interactionCreate').execute(interaction, client);
const rendered = mock => JSON.stringify(mock.mock.calls);

module.exports = { all, none, makeGuild, makeMember, makeMessage, makeInteraction, makeClient, dispatch, rendered };
