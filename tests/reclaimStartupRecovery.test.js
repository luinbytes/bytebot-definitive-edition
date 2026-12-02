const mockDbLog = {
    select: jest.fn(),
    insert: jest.fn(),
    update: jest.fn(),
    delete: jest.fn()
};
const mockRecordActivity = jest.fn();
const mockRecoverPendingIncidents = jest.fn().mockResolvedValue({ recovered: 0, remaining: 0, retryAfterMs: null, failures: [] });
const mockAnalyticsInstances = [];

jest.mock('../src/database', () => ({ db: {} }));
jest.mock('../src/utils/dbLogger', () => ({ dbLog: mockDbLog }));
jest.mock('../src/utils/logger', () => ({
    debug: jest.fn(), info: jest.fn(), success: jest.fn(), warn: jest.fn(),
    error: jest.fn(), errorContext: jest.fn()
}));
jest.mock('../src/services/birthdayService', () => jest.fn().mockImplementation(() => ({
    startDailyCheck: jest.fn()
})));
jest.mock('../src/services/autoResponderService', () => jest.fn());
jest.mock('../src/services/lastfmOAuthServer', () => ({
    LastfmOAuthServer: jest.fn().mockImplementation(() => ({ start: jest.fn().mockResolvedValue(false) }))
}));
jest.mock('../src/services/starboardService', () => jest.fn());
jest.mock('../src/services/reminderService', () => jest.fn().mockImplementation(() => ({
    loadReminders: jest.fn()
})));
jest.mock('../src/services/activityStreakService', () => jest.fn().mockImplementation(() => ({
    startDailyCheck: jest.fn(),
    cleanupOrphanedRoles: jest.fn().mockResolvedValue(undefined),
    recordActivity: mockRecordActivity
})));
jest.mock('../src/services/antinukeService', () => ({
    recoverPendingIncidents: mockRecoverPendingIncidents
}));
jest.mock('../src/services/antiraidService', () => ({
    recoverLockdowns: jest.fn().mockResolvedValue({ recovered: 0, failures: [] }),
    recoverPendingIncidents: jest.fn().mockReturnValue(0)
}));
jest.mock('../src/services/automodService', () => ({
    reconcileNativeRules: jest.fn().mockResolvedValue({ reconciled: 0, failures: [] }),
    recoverPendingIncidents: jest.fn().mockReturnValue(0)
}));
jest.mock('../src/services/levelAnalyticsService', () => {
    const LevelAnalyticsService = jest.requireActual('../src/services/levelAnalyticsService');
    return jest.fn().mockImplementation(options => {
        const service = new LevelAnalyticsService(options);
        service.reconcileStartup = jest.fn().mockResolvedValue({ failures: [] });
        service.refreshLiveBoards = jest.fn().mockResolvedValue({ failures: [] });
        service.processRoleJobs = jest.fn().mockResolvedValue({ failures: [] });
        service.pruneAnalytics = jest.fn().mockReturnValue({ daily: 0, activity: 0, dedupe: 0, reactions: 0 });
        service.drainAnalytics = jest.fn().mockResolvedValue({ daily: 0, activity: 0, dedupe: 0, reactions: 0 });
        mockAnalyticsInstances.push(service);
        return service;
    });
});


describe('stale BytePod reclaim reservations on startup', () => {
    let database;
    let client;
    let channel;

    const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');
    const { Connect, ManageChannels, MoveMembers } = PermissionFlagsBits;
    const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
    const advance = async ms => { await jest.advanceTimersByTimeAsync(ms); await flush(); };
    const deferred = () => {
        let resolve;
        const promise = new Promise(r => { resolve = r; });
        return { promise, resolve };
    };
    const member = id => ({ id, user: { bot: false } });
    const owner = () => database.sqlite.prepare('SELECT owner_id AS o FROM bytepods WHERE channel_id = ?').get('pod').o;

    // Overwrites that follow the edits they receive; `owner` starts with the full owner grant.
    function statefulOverwrites() {
        const cache = new Map();
        const set = (id, allow) => cache.set(id, { id, type: 1, allow: new PermissionsBitField(allow), deny: new PermissionsBitField() });
        set('owner', [Connect, ManageChannels, MoveMembers]);
        const edit = jest.fn(async (id, perms) => {
            const allow = new PermissionsBitField(cache.get(id)?.allow ?? 0n);
            for (const [key, value] of Object.entries(perms)) {
                if (value === true) allow.add(PermissionFlagsBits[key]);
                else allow.remove(PermissionFlagsBits[key]);
            }
            set(id, allow.bitfield);
        });
        return { cache, edit };
    }
    const managers = () => [...channel.permissionOverwrites.cache.values()]
        .filter(o => o.allow.has(ManageChannels)).map(o => o.id).sort();

    // Voice events through the real handler.
    const voice = () => jest.requireActual('../src/events/voiceStateUpdate');
    const join = id => voice().execute({ channelId: null }, {
        member: member(id), guild: channel.guild, channelId: 'pod', channel, client: {}
    });
    const leave = id => voice().execute({ channelId: 'pod', channel }, {
        member: member(id), guild: channel.guild, channelId: null, channel: null, client: {}
    });

    // Start ready and run it until it is reading the pod's message history. Returns [startup promise]
    // in an array so awaiting this helper does not also wait for startup.
    async function startUntilHistoryFetch() {
        const starting = require('../src/events/ready').execute(client);
        for (let i = 0; i < 50 && !channel.messages.fetch.mock.calls.length; i++) await flush();
        expect(channel.messages.fetch).toHaveBeenCalled();
        return [starting];
    }

    function startupClient(messages, canReadHistory = true, memberIds = ['owner']) {
        const members = new Map(memberIds.map(id => [id, member(id)]));
        members.find = fn => [...members.values()].find(fn);
        const guild = { id: 'guild', channels: { cache: new Map([['hub', {}]]), fetch: jest.fn(async () => channel) } };
        channel = {
            id: 'pod', guild, userLimit: 0, setUserLimit: jest.fn(),
            members,
            send: jest.fn().mockResolvedValue(undefined),
            permissionOverwrites: statefulOverwrites(),
            delete: jest.fn(),
            messages: { fetch: jest.fn().mockImplementation(async () => messages) },
            permissionsFor: jest.fn(() => new PermissionsBitField(canReadHistory
                ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]
                : [PermissionFlagsBits.ViewChannel]))
        };
        client = {
            user: { id: 'bot', tag: 'ByteBot#0001', setPresence: jest.fn() },
            users: { fetch: jest.fn() },
            guilds: { cache: new Map(), fetch: jest.fn().mockResolvedValue(guild) }
        };
    }

    const pending = () => database.sqlite.prepare('SELECT reclaim_request_pending AS p FROM bytepods WHERE channel_id = ?').get('pod').p;
    const message = (authorId, customId) => ({
        author: { id: authorId },
        components: [{ components: [{ customId }] }]
    });
    const collection = items => ({ size: items.length, some: fn => items.some(fn) });

    beforeEach(async () => {
        jest.resetModules();
        jest.useFakeTimers();
        jest.clearAllMocks();
        process.env.DATABASE_URL = ':memory:';
        database = jest.requireActual('../src/database');
        await database.runMigrations();
        Object.assign(require('../src/database'), database);
        database.sqlite.exec(`INSERT INTO guilds (id, voice_hub_channel_id) VALUES ('guild', 'hub');
            INSERT INTO bytepods (channel_id, guild_id, owner_id, original_owner_id, reclaim_request_pending)
            VALUES ('pod', 'guild', 'owner', 'creator', 1)`);
        mockDbLog.select.mockImplementation(async (table, fn) => fn());
        mockDbLog.update.mockImplementation(async (table, fn) => fn());
        mockDbLog.insert.mockResolvedValue(undefined);
        mockDbLog.delete.mockResolvedValue(undefined);
        mockRecoverPendingIncidents.mockResolvedValue({ recovered: 0, remaining: 0, retryAfterMs: null, failures: [] });
    });

    afterEach(() => {
        client.stopReadyTasks?.();
        for (const name of ['voiceMasterService', 'giveawayService', 'ticketService', 'levelAnalyticsService',
            'eventLoggingService', 'communityUtilityService', 'automationService', 'funService']) {
            client[name]?.cleanup();
        }
        mockAnalyticsInstances.splice(0).forEach(service => service.cleanup());
        database.sqlite.close();
        delete process.env.DATABASE_URL;
        jest.clearAllTimers();
        jest.useRealTimers();
    });

    test('releases a reservation with no delivered prompt after a restart', async () => {
        startupClient(collection([message('bot', 'bytepod_panel_other')]));
        await require('../src/events/ready').execute(client);
        expect(pending()).toBe(0);
    });

    test.each([
        ['request prompt', 'bytepod_reclaim_request_pod_creator'],
        ['accept/deny prompt', 'bytepod_reclaim_accept_pod_creator']
    ])('keeps a reservation whose %s was delivered', async (_name, customId) => {
        startupClient(collection([message('bot', customId)]));
        await require('../src/events/ready').execute(client);
        expect(pending()).toBe(1);
    });

    test('ignores lookalike prompts from other authors or other pods', async () => {
        startupClient(collection([
            message('someone', 'bytepod_reclaim_request_pod_creator'),
            message('bot', 'bytepod_reclaim_request_pod2_creator')
        ]));
        await require('../src/events/ready').execute(client);
        expect(pending()).toBe(0);
    });

    test('keeps the reservation when messages cannot be read, and still resumes transfers', async () => {
        database.sqlite.exec("UPDATE bytepods SET owner_left_at = " + (Date.now() - 60000));
        startupClient(collection([]), true, ['member']);
        channel.messages.fetch.mockRejectedValue(new Error('Missing Access'));
        await require('../src/events/ready').execute(client);
        expect(pending()).toBe(1);

        client.stopReadyTasks();
        await advance(4 * 60 * 1000 - 1);
        expect(owner()).toBe('owner');
        await advance(1);
        expect(owner()).toBe('member');
    });

    test('keeps the reservation when a full page of messages has no prompt', async () => {
        startupClient(collection(Array.from({ length: 100 }, () => message('someone', 'other'))));
        await require('../src/events/ready').execute(client);
        expect(pending()).toBe(1);
    });

    test('keeps the reservation when the bot cannot read message history', async () => {
        startupClient(collection([]), false);
        await require('../src/events/ready').execute(client);
        expect(pending()).toBe(1);
        expect(channel.permissionsFor).toHaveBeenCalledWith(client.user);
    });

    test('keeps a reservation this process made while recovery was checking for its prompt', async () => {
        startupClient(collection([]));
        const { execute: voiceJoin } = jest.requireActual('../src/events/voiceStateUpdate');
        const send = jest.fn().mockResolvedValue(undefined);
        channel.messages.fetch.mockImplementation(async () => {
            const recent = collection([]);
            // While recovery reads history: the old request is denied and the creator rejoins,
            // so this process reserves again and sends a prompt the page above does not contain.
            database.sqlite.exec('UPDATE bytepods SET reclaim_request_pending = 0');
            const creator = member('creator');
            await voiceJoin({ channelId: null }, {
                member: creator, channelId: 'pod', client: {},
                guild: { id: 'guild', channels: { cache: new Map([['hub', {}]]) } },
                channel: { id: 'pod', members: new Map([['owner', member('owner')], ['creator', creator]]), send }
            });
            return recent;
        });
        await require('../src/events/ready').execute(client);
        expect(send).toHaveBeenCalledTimes(1);
        expect(pending()).toBe(1);
        expect(require('../src/utils/voice/bytepodOwnershipState').reclaimReservationsSinceBoot.size).toBe(0);
    });

    test('reservations made after startup recovery are not remembered', async () => {
        startupClient(collection([]));
        await require('../src/events/ready').execute(client);
        expect(pending()).toBe(0);

        const creator = member('creator');
        await jest.requireActual('../src/events/voiceStateUpdate').execute({ channelId: null }, {
            member: creator, channelId: 'pod', client: {},
            guild: { id: 'guild', channels: { cache: new Map([['hub', {}]]) } },
            channel: { id: 'pod', members: new Map([['owner', member('owner')], ['creator', creator]]),
                send: jest.fn().mockResolvedValue(undefined) }
        });
        expect(pending()).toBe(1);
        expect(require('../src/utils/voice/bytepodOwnershipState').reclaimReservationsSinceBoot.size).toBe(0);
    });

    test('grants the DB owner its missing owner permissions on startup', async () => {
        startupClient(collection([]));
        channel.permissionOverwrites = { cache: new Map(), edit: jest.fn().mockResolvedValue(undefined) };
        await require('../src/events/ready').execute(client);
        expect(channel.permissionOverwrites.edit).toHaveBeenCalledWith('owner',
            { Connect: true, ManageChannels: true, MoveMembers: true }, { type: 1 });
    });

    test('leaves a complete owner grant alone on startup', async () => {
        startupClient(collection([]));
        channel.permissionOverwrites = {
            cache: new Map([['owner', { id: 'owner', type: 1, deny: new PermissionsBitField(),
                allow: new PermissionsBitField([PermissionFlagsBits.Connect, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.MoveMembers]) }]]),
            edit: jest.fn()
        };
        await require('../src/events/ready').execute(client);
        expect(channel.permissionOverwrites.edit).not.toHaveBeenCalled();
    });

    test('keeps the reservation when the pod owner changed while recovery was checking', async () => {
        startupClient(collection([]));
        channel.messages.fetch.mockImplementation(async () => {
            database.sqlite.exec("UPDATE bytepods SET owner_id = 'someone-else'");
            return collection([]);
        });
        await require('../src/events/ready').execute(client);
        expect(pending()).toBe(1);
    });

    test('R1: a reclaim accepted while startup reads history leaves only the new owner managing', async () => {
        startupClient(collection([]), true, ['owner', 'creator']);
        const history = deferred();
        channel.messages.fetch.mockImplementation(() => history.promise);
        const [starting] = await startUntilHistoryFetch();

        const interaction = {
            channel, guild: channel.guild,
            customId: 'bytepod_reclaim_accept_pod_creator',
            user: { id: 'owner', tag: 'owner#0001' },
            reply: jest.fn().mockResolvedValue(undefined),
            followUp: jest.fn().mockResolvedValue(undefined),
            message: { delete: jest.fn().mockResolvedValue(undefined) }
        };
        await require('../src/commands/utility/bytepod').handleInteraction(interaction);
        expect(owner()).toBe('creator');

        history.resolve(collection([]));
        await starting;
        expect(owner()).toBe('creator');
        expect(managers()).toEqual(['creator']);
    });

    test('R2: an owner who returns and leaves during startup keeps the fresh grace period', async () => {
        database.sqlite.exec("UPDATE bytepods SET owner_left_at = " + (Date.now() - 60000));
        startupClient(collection([]), true, ['member']);
        const history = deferred();
        channel.messages.fetch.mockImplementation(() => history.promise);
        const [starting] = await startUntilHistoryFetch();

        channel.members.set('owner', member('owner'));
        await join('owner');
        await advance(1000);
        channel.members.delete('owner');
        await leave('owner');
        const secondLeftAt = database.sqlite.prepare('SELECT owner_left_at AS t FROM bytepods').get().t;
        expect(secondLeftAt).toBe(Date.now());

        history.resolve(collection([]));
        await starting;
        client.stopReadyTasks();
        await advance(5 * 60 * 1000 - 1);
        expect(owner()).toBe('owner');
        await advance(1);
        expect(owner()).toBe('member');
    });
});
