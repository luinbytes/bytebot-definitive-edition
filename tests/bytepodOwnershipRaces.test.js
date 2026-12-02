// BytePod ownership transfers against real SQLite and the production scheduler and reclaim
// handler. Only Discord (channel, overwrites, interaction) is faked.
const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');

jest.mock('../src/utils/logger', () => ({
    info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn(), errorContext: jest.fn(), success: jest.fn()
}));

const { Connect, ManageChannels, MoveMembers } = PermissionFlagsBits;
const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const advance = async ms => { await jest.advanceTimersByTimeAsync(ms); await flush(); };
const deferred = () => {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
};

let database;
let logger;
let voiceStateUpdate;

beforeEach(async () => {
    jest.resetModules();
    jest.useFakeTimers();
    const previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = ':memory:';
    try {
        database = require('../src/database');
    } finally {
        if (previousUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = previousUrl;
    }
    await database.runMigrations();
    database.sqlite.exec(`INSERT INTO guilds (id, voice_hub_channel_id) VALUES ('guild', 'hub');
        INSERT INTO bytepods (channel_id, guild_id, owner_id, original_owner_id, owner_left_at)
        VALUES ('pod', 'guild', 'old', 'creator', ${Date.now()});`);
    logger = require('../src/utils/logger');
    voiceStateUpdate = require('../src/events/voiceStateUpdate');
});

afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    database?.sqlite.close();
});

const readPod = () => database.sqlite.prepare('SELECT owner_id, owner_left_at, reclaim_request_pending FROM bytepods').get();

// A pod whose overwrites follow the edits it receives. hooks.edit(id, perms) may throw or return a
// promise to hold the edit. The first member is the one an automatic transfer picks.
function makePod(memberIds, hooks = {}) {
    const cache = new Map();
    const set = (id, allow, type = 1) => cache.set(id, {
        id, type, allow: new PermissionsBitField(allow), deny: new PermissionsBitField()
    });
    set('guild', 0n, 0);
    set('old', [Connect, ManageChannels, MoveMembers]);
    const edit = jest.fn(async (id, perms) => {
        await hooks.edit?.(id, perms);
        const allow = new PermissionsBitField(cache.get(id)?.allow ?? 0n);
        for (const [key, value] of Object.entries(perms)) {
            if (value === true) allow.add(PermissionFlagsBits[key]);
            else allow.remove(PermissionFlagsBits[key]);
        }
        set(id, allow.bitfield, cache.get(id)?.type ?? 1);
    });
    const members = new Map(memberIds.map(id => [id, { id, user: { bot: false } }]));
    members.find = fn => [...members.values()].find(fn);
    const channel = {
        id: 'pod', guild: { id: 'guild' }, userLimit: 0, setUserLimit: jest.fn(), members,
        send: jest.fn().mockResolvedValue(undefined),
        permissionOverwrites: { cache, edit, delete: jest.fn(async id => { cache.delete(id); }) }
    };
    const guild = {
        id: 'guild',
        channels: { cache: new Map([['hub', {}]]), fetch: jest.fn(async () => channel) }
    };
    const managers = () => [...cache.values()]
        .filter(o => o.type === 1 && o.allow.has(ManageChannels)).map(o => o.id).sort();
    const sent = () => channel.send.mock.calls.map(([m]) => m.embeds?.[0]?.data?.title?.replace(/^[^A-Za-z]+/, ''));
    return { channel, guild, edit, managers, sent };
}

const isGrant = perms => perms.ManageChannels === true;
const isRevoke = perms => perms.ManageChannels === null;

describe('B1: a failed new-owner grant stays retryable', () => {
    test('grant failure leaves the DB on the old owner and the retry completes the transfer', async () => {
        let failures = 1;
        const pod = makePod(['new'], {
            edit: (id, perms) => {
                if (id === 'new' && isGrant(perms) && failures-- > 0) throw new Error('Missing Permissions');
            }
        });

        voiceStateUpdate.scheduleOwnershipTransfer(pod.guild, 'pod', 0);
        await advance(0);
        expect(readPod()).toMatchObject({ owner_id: 'old', owner_left_at: expect.any(Number) });
        expect(pod.managers()).toEqual(['old']);
        expect(jest.getTimerCount()).toBe(1);

        await advance(30 * 1000);
        expect(readPod()).toMatchObject({ owner_id: 'new', owner_left_at: null });
        expect(pod.managers()).toEqual(['new']);
        expect(pod.sent()).toEqual(['Ownership Transferred']);
        expect(jest.getTimerCount()).toBe(0);
    });
});

describe('B2: concurrent ownership changes', () => {
    test('owner returning while the revoke is in flight keeps ownership and rolls back permissions', async () => {
        const gate = deferred();
        let held = false;
        const pod = makePod(['new'], {
            edit: (id, perms) => {
                if (id === 'old' && isRevoke(perms) && !held) { held = true; return gate.promise; }
            }
        });

        voiceStateUpdate.scheduleOwnershipTransfer(pod.guild, 'pod', 0);
        await advance(0);
        expect(held).toBe(true);

        // The owner rejoins through the real voice handler while the revoke is pending.
        const owner = { id: 'old', user: { bot: false } };
        pod.channel.members.set('old', owner);
        await voiceStateUpdate.execute({ channelId: null }, {
            member: owner, guild: pod.guild, channelId: 'pod', channel: pod.channel, client: {}
        });
        expect(pod.sent()).toEqual(['Owner Returned']);

        gate.resolve();
        await flush();
        expect(readPod()).toMatchObject({ owner_id: 'old', owner_left_at: null });
        expect(pod.managers()).toEqual(['old']);
        expect(pod.channel.permissionOverwrites.cache.has('new')).toBe(false);
        expect(pod.sent()).toEqual(['Owner Returned']);
    });

    function acceptInteraction(pod) {
        const bytepod = require('../src/commands/utility/bytepod');
        const interaction = {
            channel: pod.channel,
            customId: 'bytepod_reclaim_accept_pod_creator',
            user: { id: 'old', tag: 'old#0001' },
            reply: jest.fn().mockResolvedValue(undefined),
            followUp: jest.fn().mockResolvedValue(undefined),
            message: { delete: jest.fn().mockResolvedValue(undefined) }
        };
        return { interaction, run: () => bytepod.handleInteraction(interaction) };
    }

    test('reclaim accepted during an automatic transfer waits and then finds ownership changed', async () => {
        const gate = deferred();
        let held = false;
        const pod = makePod(['new', 'creator'], {
            edit: (id, perms) => {
                if (id === 'old' && isRevoke(perms) && !held) { held = true; return gate.promise; }
            }
        });
        voiceStateUpdate.scheduleOwnershipTransfer(pod.guild, 'pod', 0);
        await advance(0);
        expect(held).toBe(true);

        const accept = acceptInteraction(pod);
        const accepting = accept.run();
        await flush();
        gate.resolve();
        await accepting;
        await flush();

        expect(readPod().owner_id).toBe('new');
        expect(pod.managers()).toEqual(['new']);
        expect(accept.interaction.followUp).toHaveBeenCalledWith(expect.objectContaining({
            content: 'Ownership changed before this request could be accepted.'
        }));
    });

    test('automatic transfer firing during an accepted reclaim waits and leaves one manager', async () => {
        const gate = deferred();
        let held = false;
        const pod = makePod(['new', 'creator'], {
            edit: (id, perms) => {
                if (id === 'old' && isRevoke(perms) && !held) { held = true; return gate.promise; }
            }
        });

        const accept = acceptInteraction(pod);
        const accepting = accept.run();
        await flush();
        expect(held).toBe(true);

        voiceStateUpdate.scheduleOwnershipTransfer(pod.guild, 'pod', 0);
        await advance(0);
        gate.resolve();
        await accepting;
        await advance(0);

        expect(readPod()).toMatchObject({ owner_id: 'creator', owner_left_at: null });
        expect(pod.managers()).toEqual(['creator']);
        expect(accept.interaction.followUp).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
    });
});

describe('S4: transient failures retry with backoff', () => {
    test('a transient channel fetch failure is retried', async () => {
        let failures = 1;
        const pod = makePod(['new']);
        pod.guild.channels.fetch.mockImplementation(async () => {
            if (failures-- > 0) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
            return pod.channel;
        });

        voiceStateUpdate.scheduleOwnershipTransfer(pod.guild, 'pod', 0);
        await advance(0);
        expect(readPod().owner_id).toBe('old');
        expect(jest.getTimerCount()).toBe(1);

        await advance(30 * 1000);
        expect(readPod()).toMatchObject({ owner_id: 'new', owner_left_at: null });
        expect(pod.managers()).toEqual(['new']);
    });

    test('Unknown Channel ends the transfer without retrying', async () => {
        const pod = makePod(['new']);
        pod.guild.channels.fetch.mockRejectedValue(Object.assign(new Error('Unknown Channel'), { code: 10003 }));

        voiceStateUpdate.scheduleOwnershipTransfer(pod.guild, 'pod', 0);
        await advance(0);
        expect(jest.getTimerCount()).toBe(0);
        expect(logger.warn).not.toHaveBeenCalled();
    });

    test('a DB read failure is retried', async () => {
        const pod = makePod(['new']);
        database.sqlite.exec('ALTER TABLE bytepods RENAME TO bytepods_offline');

        voiceStateUpdate.scheduleOwnershipTransfer(pod.guild, 'pod', 0);
        await advance(0);
        expect(jest.getTimerCount()).toBe(1);

        database.sqlite.exec('ALTER TABLE bytepods_offline RENAME TO bytepods');
        await advance(30 * 1000);
        expect(readPod()).toMatchObject({ owner_id: 'new', owner_left_at: null });
        expect(pod.managers()).toEqual(['new']);
    });

    test('persistent fetch failures stop after the backoff with one warn', async () => {
        const pod = makePod(['new']);
        pod.guild.channels.fetch.mockRejectedValue(new Error('socket hang up'));

        voiceStateUpdate.scheduleOwnershipTransfer(pod.guild, 'pod', 0);
        for (const ms of [0, 30 * 1000, 2 * 60 * 1000, 10 * 60 * 1000]) await advance(ms);
        expect(pod.guild.channels.fetch).toHaveBeenCalledTimes(4);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);
    });
});

describe('S1: uncached members', () => {
    test('overwrite edits name the member type so discord.js does not need the user cached', async () => {
        const { Client, PermissionOverwriteManager } = require('discord.js');
        const { transferPodPermissions } = require('../src/utils/voice/bytepodPermissions');
        const client = new Client({ intents: [] });
        client.rest.put = jest.fn().mockResolvedValue(undefined);
        const channel = {
            id: 'pod', client, userLimit: 0, setUserLimit: jest.fn(),
            guild: { id: 'guild', roles: { resolveId: id => (id === 'guild' ? id : null), resolve: () => null } }
        };
        channel.permissionOverwrites = new PermissionOverwriteManager(channel);

        await expect(transferPodPermissions(channel, 'old', 'new', async () => true)).resolves.toBe(true);

        const bodies = client.rest.put.mock.calls.map(([, { body }]) => [body.id, body.type]);
        expect(bodies).toEqual([['old', 1], ['new', 1]]);
    });
});
