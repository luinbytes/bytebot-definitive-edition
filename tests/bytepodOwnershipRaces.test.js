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

const member = id => ({ id, user: { bot: false } });
// Voice events through the real handler. `service` holds the handler at its first await.
const clientWith = service => (service ? { levelAnalyticsService: { reconcileVoiceState: () => service.promise } } : {});
const join = (pod, id, service) => voiceStateUpdate.execute({ channelId: null }, {
    member: member(id), guild: pod.guild, channelId: 'pod', channel: pod.channel, client: clientWith(service)
});
const leave = (pod, id, service) => voiceStateUpdate.execute({ channelId: 'pod', channel: pod.channel }, {
    member: member(id), guild: pod.guild, channelId: null, channel: null, client: clientWith(service)
});

// A pod whose first revoke of `old` waits on the returned gate; extra hooks run on every edit.
function gatedPod(memberIds, hook = () => {}) {
    const gate = deferred();
    let held = false;
    const pod = makePod(memberIds, {
        edit: (id, perms) => {
            if (id === 'old' && isRevoke(perms) && !held) { held = true; return gate.promise; }
            return hook(id, perms);
        }
    });
    return { pod, gate, isHeld: () => held };
}

// Run the automatic transfer until it is holding the old owner's revoke.
async function tickToGate(gated) {
    voiceStateUpdate.scheduleOwnershipTransfer(gated.pod.guild, 'pod', 0);
    await advance(0);
    expect(gated.isHeld()).toBe(true);
}

function acceptInteraction(pod, ownerId = 'old', requesterId = 'creator') {
    const bytepod = require('../src/commands/utility/bytepod');
    const interaction = {
        channel: pod.channel,
        guild: pod.guild,
        customId: `bytepod_reclaim_accept_pod_${requesterId}`,
        user: { id: ownerId, tag: `${ownerId}#0001` },
        reply: jest.fn().mockResolvedValue(undefined),
        followUp: jest.fn().mockResolvedValue(undefined),
        message: { delete: jest.fn().mockResolvedValue(undefined) }
    };
    return { interaction, run: () => bytepod.handleInteraction(interaction) };
}

describe('B1: the DB owner is granted after the commit, failures reconcile', () => {
    test('failed new-owner grant after the commit is reconciled without undoing the transfer', async () => {
        let failures = 1;
        const pod = makePod(['new'], {
            edit: (id, perms) => {
                if (id === 'new' && isGrant(perms) && failures-- > 0) throw new Error('Missing Permissions');
            }
        });

        voiceStateUpdate.scheduleOwnershipTransfer(pod.guild, 'pod', 0);
        await advance(0);
        expect(readPod()).toMatchObject({ owner_id: 'new', owner_left_at: null });
        expect(pod.managers()).toEqual([]);
        expect(pod.sent()).toEqual(['Ownership Transferred', 'BytePod Controls']);
        expect(jest.getTimerCount()).toBe(1);

        await advance(30 * 1000);
        expect(pod.managers()).toEqual(['new']);
        expect(pod.sent()).toEqual(['Ownership Transferred', 'BytePod Controls']);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('aborted transfer whose old-owner grant fails leaves no manager until the reconcile', async () => {
        let failures = 1;
        const gated = gatedPod(['new'], (id, perms) => {
            if (id === 'old' && isGrant(perms) && failures-- > 0) throw new Error('Missing Permissions');
        });
        await tickToGate(gated);
        gated.pod.channel.members.set('old', member('old'));
        await join(gated.pod, 'old');

        gated.gate.resolve();
        await flush();
        expect(readPod().owner_id).toBe('old');
        expect(gated.pod.managers()).toEqual([]);
        expect(jest.getTimerCount()).toBe(1);

        await advance(30 * 1000);
        expect(gated.pod.managers()).toEqual(['old']);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('aborted transfer never grants the new owner, so a failed cleanup cannot leave two managers', async () => {
        const gated = gatedPod(['new']);
        gated.pod.channel.permissionOverwrites.delete = jest.fn().mockRejectedValue(new Error('Missing Permissions'));
        await tickToGate(gated);
        gated.pod.channel.members.set('old', member('old'));
        await join(gated.pod, 'old');

        gated.gate.resolve();
        await flush();
        expect(gated.pod.managers()).toEqual(['old']);
        expect(gated.pod.edit.mock.calls.some(([id]) => id === 'new')).toBe(false);
    });
});

describe('B2a: an owner who returns during the transfer keeps the pod', () => {
    test('owner returning while the revoke is in flight keeps ownership', async () => {
        const gated = gatedPod(['new']);
        await tickToGate(gated);

        // The owner rejoins through the real voice handler while the revoke is pending.
        gated.pod.channel.members.set('old', member('old'));
        await join(gated.pod, 'old');
        expect(gated.pod.sent()).toEqual(['Owner Returned']);

        gated.gate.resolve();
        await flush();
        expect(readPod()).toMatchObject({ owner_id: 'old', owner_left_at: null });
        expect(gated.pod.managers()).toEqual(['old']);
        expect(gated.pod.channel.permissionOverwrites.cache.has('new')).toBe(false);
        expect(gated.pod.sent()).toEqual(['Owner Returned']);
    });

    test('owner return seen while the join handler is still blocked aborts the commit and announces once', async () => {
        const gated = gatedPod(['new']);
        await tickToGate(gated);
        gated.pod.channel.members.set('old', member('old'));
        const service = deferred();
        const joining = join(gated.pod, 'old', service);

        gated.gate.resolve();
        await flush();
        expect(readPod()).toMatchObject({ owner_id: 'old', owner_left_at: null });
        expect(gated.pod.managers()).toEqual(['old']);
        expect(gated.pod.sent()).toEqual(['Owner Returned']);

        service.resolve();
        await joining;
        await flush();
        expect(gated.pod.sent()).toEqual(['Owner Returned']);
    });

    test('owner back in the channel with no voice event yet aborts the commit', async () => {
        const gated = gatedPod(['new']);
        await tickToGate(gated);
        gated.pod.channel.members.set('old', member('old'));

        gated.gate.resolve();
        await flush();
        expect(readPod()).toMatchObject({ owner_id: 'old', owner_left_at: null });
        expect(gated.pod.managers()).toEqual(['old']);
        expect(gated.pod.sent()).not.toContain('Ownership Transferred');
    });

    test('owner returning with no transfer in flight is announced once by the join handler', async () => {
        const pod = makePod(['new']);
        voiceStateUpdate.scheduleOwnershipTransfer(pod.guild, 'pod');
        pod.channel.members.set('old', member('old'));
        await join(pod, 'old');
        expect(readPod()).toMatchObject({ owner_id: 'old', owner_left_at: null });
        expect(pod.sent()).toEqual(['Owner Returned']);
        expect(jest.getTimerCount()).toBe(0);

        await advance(5 * 60 * 1000);
        expect(readPod().owner_id).toBe('old');
        expect(pod.sent()).toEqual(['Owner Returned']);
    });
});

describe('B2b: a transfer never consumes a newer grace period', () => {
    test('owner returned and left again before the commit: the new departure gets its full delay', async () => {
        const gated = gatedPod(['new']);
        await tickToGate(gated);
        gated.pod.channel.members.set('old', member('old'));
        await join(gated.pod, 'old');
        await advance(1000);
        gated.pod.channel.members.delete('old');
        await leave(gated.pod, 'old');
        const secondLeftAt = readPod().owner_left_at;
        expect(secondLeftAt).toEqual(expect.any(Number));

        gated.gate.resolve();
        await flush();
        expect(readPod()).toMatchObject({ owner_id: 'old', owner_left_at: secondLeftAt });
        expect(jest.getTimerCount()).toBe(1);

        await advance(5 * 60 * 1000 - 1);
        expect(readPod().owner_id).toBe('old');
        await advance(1);
        expect(readPod().owner_id).toBe('new');
    });

    test('a changed ownerLeftAt alone aborts the commit', async () => {
        const gated = gatedPod(['new']);
        await tickToGate(gated);
        database.sqlite.exec('UPDATE bytepods SET owner_left_at = owner_left_at + 1000');

        gated.gate.resolve();
        await flush();
        expect(readPod().owner_id).toBe('old');
    });

    test('owner returned and left again while both handlers lag: a fresh grace period starts', async () => {
        const seed = readPod().owner_left_at;
        const gated = gatedPod(['new']);
        await tickToGate(gated);
        const service = deferred();
        gated.pod.channel.members.set('old', member('old'));
        const joining = join(gated.pod, 'old', service);
        await advance(1000);
        gated.pod.channel.members.delete('old');
        const leaving = leave(gated.pod, 'old', service);

        gated.gate.resolve();
        await flush();
        expect(readPod().owner_id).toBe('old');
        expect(readPod().owner_left_at).toBeGreaterThan(seed);
        expect(jest.getTimerCount()).toBe(1);

        service.resolve();
        await Promise.all([joining, leaving]);
        await advance(5 * 60 * 1000);
        expect(readPod().owner_id).toBe('new');
    });
});

describe('reclaim accept and automatic transfers', () => {
    test('reclaim accepted during an automatic transfer waits and then finds ownership changed', async () => {
        const gated = gatedPod(['new', 'creator']);
        await tickToGate(gated);

        const accept = acceptInteraction(gated.pod);
        const accepting = accept.run();
        await flush();
        gated.gate.resolve();
        await accepting;
        await flush();

        expect(readPod().owner_id).toBe('new');
        expect(gated.pod.managers()).toEqual(['new']);
        expect(accept.interaction.followUp).toHaveBeenCalledWith(expect.objectContaining({
            content: 'Ownership changed before this request could be accepted.'
        }));
    });

    test('automatic transfer firing during an accepted reclaim waits and leaves one manager', async () => {
        const gated = gatedPod(['new', 'creator']);

        const accept = acceptInteraction(gated.pod);
        const accepting = accept.run();
        await flush();
        expect(gated.isHeld()).toBe(true);

        voiceStateUpdate.scheduleOwnershipTransfer(gated.pod.guild, 'pod', 0);
        await advance(0);
        gated.gate.resolve();
        await accepting;
        await advance(0);

        expect(readPod()).toMatchObject({ owner_id: 'creator', owner_left_at: null });
        expect(gated.pod.managers()).toEqual(['creator']);
        expect(accept.interaction.followUp).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
    });

    test('S1: an accepted reclaim cancels the previous owner\'s queued transfer', async () => {
        database.sqlite.exec('UPDATE bytepods SET owner_left_at = NULL');
        const pod = makePod(['new', 'creator']);
        await leave(pod, 'old');
        expect(jest.getTimerCount()).toBe(1);

        await acceptInteraction(pod).run();
        expect(readPod()).toMatchObject({ owner_id: 'creator', owner_left_at: null });

        await advance(5 * 60 * 1000);
        expect(readPod().owner_id).toBe('creator');
        expect(pod.managers()).toEqual(['creator']);
        expect(pod.sent()).toEqual(['Ownership Transferred', 'BytePod Controls']);
    });
});

describe('presence is recorded at voice-event entry', () => {
    test('R3: owner rejoins and leaves while the tick awaits the channel fetch: no early transfer', async () => {
        const pod = makePod(['new']);
        const fetched = deferred();
        pod.guild.channels.fetch.mockImplementationOnce(() => fetched.promise);
        voiceStateUpdate.scheduleOwnershipTransfer(pod.guild, 'pod', 0, 0,
            { ownerId: 'old', ownerLeftAt: readPod().owner_left_at });
        await advance(0);
        await advance(1000);

        const service = deferred();
        pod.channel.members.set('old', member('old'));
        const joining = join(pod, 'old', service);
        pod.channel.members.delete('old');
        const leaving = leave(pod, 'old', service);
        const secondLeftAt = readPod().owner_left_at;

        fetched.resolve(pod.channel);
        await flush();
        expect(readPod()).toMatchObject({ owner_id: 'old', owner_left_at: secondLeftAt });
        expect(pod.managers()).toEqual(['old']);
        expect(pod.sent()).not.toContain('Ownership Transferred');

        service.resolve();
        await Promise.all([joining, leaving]);
        await advance(5 * 60 * 1000 - 1);
        expect(readPod().owner_id).toBe('old');
        await advance(1);
        expect(readPod().owner_id).toBe('new');
        expect(pod.managers()).toEqual(['new']);
    });

    test('R4: reclaim recipient who left during the accept gets a grace period', async () => {
        database.sqlite.exec('UPDATE bytepods SET owner_left_at = NULL');
        const gated = gatedPod(['old', 'creator']);
        const accept = acceptInteraction(gated.pod);
        const accepting = accept.run();
        await flush();
        expect(gated.isHeld()).toBe(true);

        gated.pod.channel.members.delete('creator');
        await leave(gated.pod, 'creator');
        gated.gate.resolve();
        await accepting;
        await flush();
        expect(readPod()).toMatchObject({ owner_id: 'creator', owner_left_at: expect.any(Number) });

        await advance(5 * 60 * 1000);
        expect(readPod().owner_id).toBe('old');
        expect(gated.pod.managers()).toEqual(['old']);
    });

    test('R6: a tick that finds the owner back announces the return exactly once', async () => {
        const pod = makePod(['new', 'old']);
        voiceStateUpdate.scheduleOwnershipTransfer(pod.guild, 'pod', 0);
        await advance(0);
        expect(readPod()).toMatchObject({ owner_id: 'old', owner_left_at: null });
        expect(pod.sent()).toEqual(['Owner Returned']);

        await join(pod, 'old');
        await flush();
        expect(pod.sent()).toEqual(['Owner Returned']);
    });
});

describe('R5: a lost revoke response is re-granted', () => {
    test('revoke applied but both responses lost: the unchanged DB owner is granted again', async () => {
        database.sqlite.exec('UPDATE bytepods SET owner_left_at = NULL');
        let revokeFailures = 2;
        let grantFailures = 1;
        const pod = makePod(['old', 'creator'], {
            edit: (id, perms) => {
                if (id === 'old' && isRevoke(perms) && revokeFailures-- > 0) {
                    pod.channel.permissionOverwrites.cache.get('old').allow.remove([ManageChannels, MoveMembers]);
                    throw new Error('socket hang up');
                }
                if (id === 'old' && isGrant(perms) && grantFailures-- > 0) throw new Error('socket hang up');
            }
        });
        const accept = acceptInteraction(pod);
        await accept.run();
        expect(accept.interaction.followUp).toHaveBeenCalledWith(expect.objectContaining({
            content: 'Failed to transfer ownership.'
        }));
        expect(readPod().owner_id).toBe('old');
        expect(pod.managers()).toEqual([]);
        expect(jest.getTimerCount()).toBe(1);

        await advance(30 * 1000);
        expect(pod.managers()).toEqual(['old']);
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

describe('round 5: presence record stays consistent', () => {
    const bot = id => ({ id, user: { bot: true } });
    // Abort one kind of bytepods write while installed, as a failing disk would.
    const failWrites = when => database.sqlite.exec(`CREATE TRIGGER fail_write BEFORE UPDATE OF owner_left_at ON bytepods
        WHEN ${when} BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    const restoreWrites = () => database.sqlite.exec('DROP TRIGGER fail_write');

    test('F1: accept commits the owner and departure in one write; a failed grant reconciles to the DB owner', async () => {
        database.sqlite.exec('UPDATE bytepods SET owner_left_at = NULL');
        let grantFailures = 1;
        const pod = makePod(['old'], {
            edit: (id, perms) => {
                if (id === 'creator' && isGrant(perms) && grantFailures-- > 0) throw new Error('Missing Permissions');
            }
        });
        // A departure-only write (owner unchanged) fails; an owner change is unaffected.
        failWrites('NEW.owner_id = OLD.owner_id AND NEW.owner_left_at IS NOT NULL');
        const accept = acceptInteraction(pod);
        await accept.run();
        restoreWrites();

        expect(readPod()).toMatchObject({ owner_id: 'creator', owner_left_at: expect.any(Number), reclaim_request_pending: 0 });
        expect(accept.interaction.followUp).not.toHaveBeenCalled();
        expect(pod.sent()).toEqual(['Ownership Transferred', 'BytePod Controls']);
        expect(pod.managers()).toEqual([]);

        await advance(30 * 1000);
        expect(pod.managers()).toEqual(['creator']);

        // The absent recipient's grace still runs from the commit.
        await advance(5 * 60 * 1000 - 30 * 1000);
        expect(readPod()).toMatchObject({ owner_id: 'old', owner_left_at: null });
        expect(pod.managers()).toEqual(['old']);
    });

    test('F2a: a departure that expired with only a bot left is re-armed when a human joins', async () => {
        database.sqlite.exec('UPDATE bytepods SET owner_left_at = NULL');
        const pod = makePod(['old']);
        pod.channel.members.set('bot', bot('bot'));
        pod.channel.members.delete('old');
        await leave(pod, 'old');
        expect(readPod().owner_left_at).toEqual(expect.any(Number));

        pod.channel.members.delete('bot');
        await voiceStateUpdate.execute({ channelId: 'pod', channel: pod.channel }, {
            member: bot('bot'), guild: pod.guild, channelId: null, channel: null, client: {}
        });
        await advance(5 * 60 * 1000);
        expect(readPod().owner_id).toBe('old');
        expect(jest.getTimerCount()).toBe(0);

        pod.channel.members.set('human', member('human'));
        await join(pod, 'human');
        await advance(0);
        expect(readPod()).toMatchObject({ owner_id: 'human', owner_left_at: null });
        expect(pod.managers()).toEqual(['human']);
        expect(pod.sent()).toEqual(['Ownership Transferred', 'BytePod Controls']);
    });

    test('F2a: bots are never picked as successors', async () => {
        const pod = makePod([]);
        pod.channel.members.set('bot', bot('bot'));
        voiceStateUpdate.scheduleOwnershipTransfer(pod.guild, 'pod', 0);
        await advance(0);
        expect(readPod()).toMatchObject({ owner_id: 'old', owner_left_at: expect.any(Number) });
        expect(pod.managers()).toEqual(['old']);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('F2b: a failed clear on return does not stop the next departure from getting its full grace', async () => {
        database.sqlite.exec('UPDATE bytepods SET owner_left_at = NULL');
        const pod = makePod(['old', 'new']);
        pod.channel.members.delete('old');
        await leave(pod, 'old');
        await advance(60 * 1000);

        failWrites('NEW.owner_left_at IS NULL');
        pod.channel.members.set('old', member('old'));
        await join(pod, 'old');
        restoreWrites();
        await advance(60 * 1000);

        pod.channel.members.delete('old');
        await leave(pod, 'old');
        expect(jest.getTimerCount()).toBe(1);
        await advance(5 * 60 * 1000 - 1);
        expect(readPod().owner_id).toBe('old');
        await advance(1);
        expect(readPod()).toMatchObject({ owner_id: 'new', owner_left_at: null });
        expect(pod.managers()).toEqual(['new']);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('F3: a legacy pod transferred before its creator returns keeps the creator reclaimable', async () => {
        database.sqlite.exec('UPDATE bytepods SET original_owner_id = NULL');
        const pod = makePod(['new', 'friend']);
        voiceStateUpdate.scheduleOwnershipTransfer(pod.guild, 'pod', 0);
        await advance(0);
        const originalOwner = () => database.sqlite.prepare('SELECT original_owner_id FROM bytepods').pluck().get();
        expect(readPod().owner_id).toBe('new');
        expect(originalOwner()).toBe('old');

        pod.channel.members.delete('new');
        await leave(pod, 'new');
        pod.channel.members.set('new', member('new'));
        await join(pod, 'new');
        expect(originalOwner()).toBe('old');

        pod.channel.members.set('old', member('old'));
        await join(pod, 'old');
        expect(readPod().reclaim_request_pending).toBe(1);
        expect(pod.sent()).toContain('Welcome Back!');

        await acceptInteraction(pod, 'new', 'old').run();
        expect(readPod()).toMatchObject({ owner_id: 'old', owner_left_at: null, reclaim_request_pending: 0 });
        expect(pod.managers()).toEqual(['old']);
    });

    test('F4: moves between ordinary channels never read channel.members', async () => {
        const pod = makePod(['old']);
        const reads = jest.fn();
        const plain = id => Object.defineProperty({ id, guild: pod.guild }, 'members', {
            get() { reads(id); return new Map(); }
        });
        const [a, b] = [plain('a'), plain('b')];
        await voiceStateUpdate.execute({ channelId: 'a', channel: a }, {
            member: member('someone'), guild: pod.guild, channelId: 'b', channel: b, client: {}
        });
        expect(reads).not.toHaveBeenCalled();

        // A pod still has its members read, once, by the presence sync.
        const podReads = jest.fn();
        const podChannel = Object.defineProperty({ id: 'pod', guild: pod.guild }, 'members', {
            get() { podReads(); return pod.channel.members; }
        });
        expect(voiceStateUpdate.syncOwnerPresence(pod.guild, podChannel)).toBe('old');
        expect(podReads).toHaveBeenCalledTimes(1);
        expect(readPod().owner_left_at).toBeNull();
    });
});

describe('round 6: departures and attempts are tracked exactly', () => {
    const bot = id => ({ id, user: { bot: true } });
    const failWrites = when => database.sqlite.exec(`CREATE TRIGGER fail_write BEFORE UPDATE OF owner_left_at ON bytepods
        WHEN ${when} BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    const restoreWrites = () => database.sqlite.exec('DROP TRIGGER fail_write');

    test('G1: an owner leaving as the last member starts a fresh grace even over a stale expired departure', async () => {
        database.sqlite.exec('UPDATE bytepods SET owner_left_at = NULL');
        const pod = makePod(['old']);
        pod.channel.members.set('bot', bot('bot'));
        pod.channel.members.delete('old');
        await leave(pod, 'old');
        // The bot leaves too; bot events never reach the empty-pod cleanup.
        pod.channel.members.delete('bot');
        await voiceStateUpdate.execute({ channelId: 'pod', channel: pod.channel }, {
            member: bot('bot'), guild: pod.guild, channelId: null, channel: null, client: {}
        });
        await advance(5 * 60 * 1000);
        expect(readPod()).toMatchObject({ owner_id: 'old', owner_left_at: expect.any(Number) });
        expect(jest.getTimerCount()).toBe(0);

        // The owner returns after the grace expired, but clearing the departure fails once.
        await advance(60 * 1000);
        failWrites('NEW.owner_left_at IS NULL');
        pod.channel.members.set('old', member('old'));
        await join(pod, 'old');
        restoreWrites();
        await advance(60 * 1000);

        // The owner leaves as the last member; a guest joins before the leave handler's cleanup runs.
        pod.channel.members.delete('old');
        const service = deferred();
        const leaving = leave(pod, 'old', service);
        const leftAt = Date.now();
        pod.channel.members.set('guest', member('guest'));
        await join(pod, 'guest');
        await advance(0);
        expect(readPod().owner_id).toBe('old');
        service.resolve();
        await leaving;
        await flush();

        await advance(leftAt + 5 * 60 * 1000 - 1 - Date.now());
        expect(readPod().owner_id).toBe('old');
        await advance(1);
        expect(readPod()).toMatchObject({ owner_id: 'guest', owner_left_at: null });
        expect(pod.managers()).toEqual(['guest']);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('G2: joins during an attempt\'s channel fetch never start another attempt; backoff still applies', async () => {
        database.sqlite.exec('UPDATE bytepods SET owner_left_at = NULL');
        const pod = makePod(['new']);
        pod.channel.members.delete('old');
        await leave(pod, 'old');
        const fetched = deferred();
        pod.guild.channels.fetch.mockImplementationOnce(() => fetched.promise);
        await advance(5 * 60 * 1000);
        expect(pod.guild.channels.fetch).toHaveBeenCalledTimes(1);

        for (const id of ['a', 'b', 'c', 'd']) {
            pod.channel.members.set(id, member(id));
            await join(pod, id);
            await advance(1);
        }
        expect(pod.guild.channels.fetch).toHaveBeenCalledTimes(1);

        // The held fetch fails transiently: only the 30 s retry may fetch again.
        fetched.resolve(Promise.reject(Object.assign(new Error('Service Unavailable'), { status: 503 })));
        await flush();
        await advance(0);
        expect(pod.guild.channels.fetch).toHaveBeenCalledTimes(1);
        expect(readPod().owner_id).toBe('old');
        expect(jest.getTimerCount()).toBe(1);

        await advance(30 * 1000 - 1);
        expect(pod.guild.channels.fetch).toHaveBeenCalledTimes(1);
        await advance(1);
        expect(pod.guild.channels.fetch).toHaveBeenCalledTimes(2);
        expect(readPod()).toMatchObject({ owner_id: 'new', owner_left_at: null });
        expect(pod.managers()).toEqual(['new']);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('G2: an owner who returns during the attempt cancels it without a retry or leaked timer', async () => {
        database.sqlite.exec('UPDATE bytepods SET owner_left_at = NULL');
        const pod = makePod(['new']);
        pod.channel.members.delete('old');
        await leave(pod, 'old');
        const fetched = deferred();
        pod.guild.channels.fetch.mockImplementationOnce(() => fetched.promise);
        await advance(5 * 60 * 1000);

        pod.channel.members.set('old', member('old'));
        await join(pod, 'old');
        fetched.resolve(Promise.reject(new Error('socket hang up')));
        await flush();
        expect(readPod()).toMatchObject({ owner_id: 'old', owner_left_at: null });
        expect(jest.getTimerCount()).toBe(0);

        // A new departure after the return gets its own full grace.
        pod.channel.members.delete('old');
        await leave(pod, 'old');
        await advance(5 * 60 * 1000);
        expect(readPod().owner_id).toBe('new');
        expect(pod.guild.channels.fetch).toHaveBeenCalledTimes(2);
    });

    test('G3: the join backfill never overwrites an originalOwnerId set after its read', async () => {
        database.sqlite.exec('UPDATE bytepods SET owner_left_at = NULL, original_owner_id = NULL');
        const { dbLog } = require('../src/utils/dbLogger');
        const update = dbLog.update.bind(dbLog);
        jest.spyOn(dbLog, 'update').mockImplementation((table, fn, context) => {
            // A concurrent writer fills the column between the handler's read and its write.
            if (context?.operation === 'backfillOriginalOwner') {
                database.sqlite.exec("UPDATE bytepods SET original_owner_id = 'creator'");
            }
            return update(table, fn, context);
        });
        const pod = makePod(['old']);
        await join(pod, 'old');
        expect(dbLog.update).toHaveBeenCalledWith('bytepods', expect.any(Function),
            expect.objectContaining({ operation: 'backfillOriginalOwner' }));
        expect(database.sqlite.prepare('SELECT original_owner_id FROM bytepods').pluck().get()).toBe('creator');
    });
});

describe('stale pod cleanup on hub join', () => {
    test('the last owner moving to the hub, with their pod deleted mid-handler, leaves no transfer timer', async () => {
        database.sqlite.exec('UPDATE bytepods SET owner_left_at = NULL');
        const pod = makePod([]);
        const { PermissionsBitField: Bits } = require('discord.js');
        const hubChannel = { id: 'hub', parentId: null };
        pod.guild.client = { user: { id: 'bot' } };
        pod.guild.members = { cache: new Map([['bot', { permissions: new Bits(Bits.All) }]]) };
        pod.guild.voiceStates = { cache: new Map([['old', { channelId: 'hub' }]]) };
        pod.guild.channels.cache.set('hub', hubChannel);
        // The pod still exists when the owner leaves; creation fails once the stale row is gone.
        pod.guild.channels.create = jest.fn().mockRejectedValue(new Error('stop after cleanup'));
        const oldMember = { id: 'old', user: { bot: false, tag: 'old#0001' }, send: jest.fn(), voice: { channelId: 'hub', disconnect: jest.fn() } };
        const service = deferred();

        const moving = voiceStateUpdate.execute(
            { channelId: 'pod', channel: pod.channel },
            { member: oldMember, guild: pod.guild, channelId: 'hub', channel: hubChannel, client: clientWith(service) }
        );
        // syncOwnerPresence armed the pinned 5-minute timer before the handler's first await.
        expect(jest.getTimerCount()).toBe(1);
        // The pod is deleted while the handler awaits.
        pod.guild.channels.fetch.mockRejectedValue(Object.assign(new Error('Unknown Channel'), { code: 10003 }));
        service.resolve();
        await moving;
        await flush();

        expect(database.sqlite.prepare('SELECT COUNT(*) FROM bytepods').pluck().get()).toBe(0);
        expect(jest.getTimerCount()).toBe(0);
        await advance(5 * 60 * 1000 + 1);
        expect(logger.debug.mock.calls.filter(([m]) => String(m).includes('[Transfer Timeout]'))).toEqual([]);
    });
});
