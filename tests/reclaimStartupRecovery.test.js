const mockDbLog = {
    select: jest.fn(),
    insert: jest.fn(),
    update: jest.fn(),
    delete: jest.fn()
};
const mockRecordActivity = jest.fn();
const mockScheduleOwnershipTransfer = jest.fn();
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
jest.mock('../src/events/voiceStateUpdate', () => ({
    scheduleOwnershipTransfer: mockScheduleOwnershipTransfer
}));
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

    function startupClient(messages, canReadHistory = true) {
        const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');
        channel = {
            members: new Map([['member', { id: 'member' }]]),
            delete: jest.fn(),
            messages: { fetch: jest.fn().mockImplementation(async () => messages) },
            permissionsFor: jest.fn(() => new PermissionsBitField(canReadHistory
                ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]
                : [PermissionFlagsBits.ViewChannel]))
        };
        const guild = { id: 'guild', channels: { fetch: jest.fn().mockResolvedValue(channel) } };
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
        database.sqlite.exec(`INSERT INTO bytepods (channel_id, guild_id, owner_id, original_owner_id, reclaim_request_pending)
            VALUES ('pod', 'guild', 'owner', 'creator', 1)`);
        mockDbLog.select.mockImplementation(async (table, fn) => table === 'bytepods' ? fn() : []);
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
        startupClient(collection([]));
        channel.messages.fetch.mockRejectedValue(new Error('Missing Access'));
        await require('../src/events/ready').execute(client);
        expect(pending()).toBe(1);
        expect(mockScheduleOwnershipTransfer).toHaveBeenCalledWith(expect.anything(), 'pod', expect.any(Number),
            0, { ownerId: 'owner', ownerLeftAt: expect.any(Number) });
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
            database.sqlite.exec(`UPDATE bytepods SET reclaim_request_pending = 0;
                INSERT INTO guilds (id, voice_hub_channel_id) VALUES ('guild', 'hub');`);
            const creator = { id: 'creator', user: { bot: false } };
            const selectFallback = mockDbLog.select.getMockImplementation();
            mockDbLog.select.mockImplementation(async (_table, fn) => fn());
            await voiceJoin({ channelId: null }, {
                member: creator, channelId: 'pod', client: {},
                guild: { id: 'guild', channels: { cache: new Map([['hub', {}]]) } },
                channel: { members: new Map([['creator', creator]]), send }
            });
            mockDbLog.select.mockImplementation(selectFallback);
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

        database.sqlite.exec("INSERT INTO guilds (id, voice_hub_channel_id) VALUES ('guild', 'hub')");
        mockDbLog.select.mockImplementation(async (_table, fn) => fn());
        const creator = { id: 'creator', user: { bot: false } };
        await jest.requireActual('../src/events/voiceStateUpdate').execute({ channelId: null }, {
            member: creator, channelId: 'pod', client: {},
            guild: { id: 'guild', channels: { cache: new Map([['hub', {}]]) } },
            channel: { members: new Map([['creator', creator]]), send: jest.fn().mockResolvedValue(undefined) }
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
        const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');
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
});
