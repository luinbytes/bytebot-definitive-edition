// VoiceMaster owner actions: drag reach, lock/hide with a default role, claim after restart.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChannelType, PermissionFlagsBits } = require('discord.js');

function memberInteraction(guild, member, subcommand, values = {}) {
    return {
        guild, guildId: guild.id, member, user: member.user,
        options: {
            getSubcommandGroup: () => null,
            getSubcommand: () => subcommand,
            getInteger: name => values[name] ?? null,
            getString: name => values[name] ?? null,
            getUser: name => values[name] ?? null,
            getMember: name => values[name] ?? null
        },
        editReply: jest.fn(async payload => payload)
    };
}

const admin = guild => memberInteraction(guild, {
    id: 'admin-1', user: { id: 'admin-1' },
    permissions: { has: permission => permission === PermissionFlagsBits.Administrator },
    roles: { cache: new Map() }, voice: {}
}, 'setup');

const allows = list => ({ has: permissions => [].concat(permissions).every(permission => list.includes(permission)) });

let tempDir;
let database;
let world;

async function buildWorld({ defaultRoleId = null } = {}) {
    const channels = new Map();
    const category = { id: 'category-1', type: ChannelType.GuildCategory, delete: jest.fn() };
    const join = { id: 'join-1', type: ChannelType.GuildVoice, send: jest.fn(async () => ({ id: 'interface-1' })), delete: jest.fn() };
    const temporary = {
        id: 'temporary-1', type: ChannelType.GuildVoice, name: 'Room', members: new Map(), guildId: 'guild-1',
        permissionOverwrites: { edit: jest.fn(async () => {}), cache: new Map() },
        send: jest.fn(async () => ({ id: 'controls-1' })), delete: jest.fn()
    };
    const create = jest.fn(async values => {
        const channel = values.type === ChannelType.GuildCategory ? category
            : values.name === 'Join to Create' ? join : temporary;
        channels.set(channel.id, channel);
        return channel;
    });
    const voiceStates = new Map();
    const owner = {
        id: 'owner-1', user: { id: 'owner-1', bot: false, username: 'Owner' }, displayName: 'Owner',
        permissions: { has: () => false }, roles: { cache: new Map(), add: jest.fn(), remove: jest.fn() },
        voice: { channelId: 'join-1', channel: join, setChannel: jest.fn(async channel => {
            owner.voice.channelId = channel.id; owner.voice.channel = channel;
            voiceStates.set(owner.id, { channelId: channel.id }); channel.members.set(owner.id, owner);
        }) }
    };
    voiceStates.set(owner.id, { channelId: 'join-1' });
    const guild = {
        id: 'guild-1', name: 'Guild',
        members: { me: { id: 'bot-1', permissions: { has: () => true } }, fetch: jest.fn(async () => null) },
        roles: { everyone: { id: 'guild-1' } }, voiceStates: { cache: voiceStates },
        channels: { cache: channels, create, fetch: jest.fn(async id => channels.get(id) || null) }
    };
    const client = { guilds: { fetch: jest.fn(async () => guild) } };
    const { VoiceMasterService } = require('../src/services/voiceMasterService');
    const service = new VoiceMasterService({ client, sqlite: database.sqlite, delay: async () => {} });
    await service.execute(admin(guild));
    if (defaultRoleId) database.sqlite.prepare('UPDATE voice_master_configs SET default_role_id = ?').run(defaultRoleId);
    await service.handleVoiceState({ channelId: null }, { member: owner, guild, channelId: 'join-1', channel: join, client });
    return { service, guild, owner, temporary, client, VoiceMasterService };
}

beforeEach(async () => {
    jest.resetModules();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bytebot-voicemaster-actions-'));
    process.env.DATABASE_URL = path.join(tempDir, 'sqlite.db');
    database = require('../src/database');
    await database.runMigrations();
});

afterEach(() => {
    database.sqlite.close();
    delete process.env.DATABASE_URL;
    fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('drag', () => {
    const targetIn = channel => ({
        id: 'target-1', user: { id: 'target-1', bot: false, username: 'Target' },
        voice: { channelId: channel.id, channel, setChannel: jest.fn(async () => {}) }
    });

    test('cannot pull someone out of a channel the owner cannot join', async () => {
        world = await buildWorld();
        const staff = { id: 'staff-1', permissionsFor: () => allows([PermissionFlagsBits.ViewChannel]) };
        const target = targetIn(staff);
        const reply = memberInteraction(world.guild, world.owner, 'drag', { user: target });
        world.guild.members.fetch.mockResolvedValue(target);

        await world.service.execute(reply);

        expect(target.voice.setChannel).not.toHaveBeenCalled();
        expect(JSON.stringify(reply.editReply.mock.calls)).toContain('cannot join');
    });

    test('pulls someone from a channel the owner can join, once per cooldown', async () => {
        world = await buildWorld();
        const lobby = { id: 'lobby-1', permissionsFor: () => allows([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]) };
        const target = targetIn(lobby);
        world.guild.members.fetch.mockResolvedValue(target);

        await world.service.execute(memberInteraction(world.guild, world.owner, 'drag', { user: target }));
        const again = memberInteraction(world.guild, world.owner, 'drag', { user: target });
        await world.service.execute(again);

        expect(target.voice.setChannel).toHaveBeenCalledTimes(1);
        expect(target.voice.setChannel).toHaveBeenCalledWith(world.temporary);
        expect(JSON.stringify(again.editReply.mock.calls)).toContain('again');
    });
});

test('lock and hide close the channel to the configured default role too', async () => {
    world = await buildWorld({ defaultRoleId: 'role-1' });
    for (const action of ['lock', 'unlock', 'hide', 'reveal']) {
        await world.service.execute(memberInteraction(world.guild, world.owner, action));
    }

    expect(world.temporary.permissionOverwrites.edit.mock.calls).toEqual([
        ['guild-1', { Connect: false }], ['role-1', { Connect: false }],
        ['guild-1', { Connect: false }], ['role-1', { Connect: true }],
        ['guild-1', { ViewChannel: false }], ['role-1', { ViewChannel: false }],
        ['guild-1', { ViewChannel: null }], ['role-1', { ViewChannel: true }]
    ]);
});

test('lock without a default role only touches @everyone', async () => {
    world = await buildWorld();
    await world.service.execute(memberInteraction(world.guild, world.owner, 'lock'));
    await world.service.execute(memberInteraction(world.guild, world.owner, 'unlock'));

    expect(world.temporary.permissionOverwrites.edit.mock.calls).toEqual([
        ['guild-1', { Connect: false }], ['guild-1', { Connect: null }]
    ]);
});

test('a channel whose owner left while the bot was down can be claimed after restart', async () => {
    world = await buildWorld();
    const claimant = {
        id: 'claimant-1', user: { id: 'claimant-1', bot: false, username: 'Claimant' },
        permissions: { has: () => false }, roles: { cache: new Map() },
        voice: { channelId: 'temporary-1', channel: world.temporary }
    };
    world.temporary.members.delete(world.owner.id);
    world.temporary.members.set(claimant.id, claimant);

    const restarted = new world.VoiceMasterService({ client: world.client, sqlite: database.sqlite, delay: async () => {} });
    await restarted.reconcile();
    const claim = memberInteraction(world.guild, claimant, 'claim');
    await restarted.execute(claim);

    expect(database.sqlite.prepare("SELECT owner_id FROM bytepods WHERE channel_id = 'temporary-1'").get().owner_id)
        .toBe('claimant-1');
});
