// Normal voice-session finalization through both callers (ready recovery and the voiceStateUpdate
// leave path) against real SQLite. Expected rows were captured from the pre-extraction code.
const { mockRecordActivity, mockAnalyticsInstances, stopServices } = require('./helpers/readyMocks');

const NOW = 1_800_000_000_000;
let database;

beforeEach(async () => {
    jest.resetModules();
    jest.useFakeTimers({ now: NOW });
    jest.clearAllMocks();
    process.env.DATABASE_URL = ':memory:';
    database = require('../src/database');
    await database.runMigrations();
    database.sqlite.exec(`INSERT INTO guilds (id, voice_hub_channel_id) VALUES ('guild', 'hub')`);
});

afterEach(() => {
    mockAnalyticsInstances.splice(0).forEach(service => service.cleanup());
    jest.clearAllTimers();
    jest.useRealTimers();
    database.sqlite.close();
    delete process.env.DATABASE_URL;
});

const rows = () => ({
    sessions: database.sqlite.prepare('SELECT user_id, pod_id FROM bytepod_active_sessions ORDER BY id').all(),
    stats: database.sqlite.prepare(
        'SELECT user_id, guild_id, total_seconds, session_count FROM bytepod_voice_stats ORDER BY id'
    ).all()
});

const seedSessions = () => database.sqlite.exec(`INSERT INTO bytepod_active_sessions (pod_id, user_id, guild_id, start_time)
    VALUES ('pod', 'new-user', 'guild', ${NOW - 125000}), ('pod', 'old-user', 'guild', ${NOW - 3700000});
    INSERT INTO bytepod_voice_stats (user_id, guild_id, total_seconds, session_count) VALUES ('old-user', 'guild', 100, 4)`);

const callers = {
    async 'voiceStateUpdate leave'() {
        const streak = { recordActivity: jest.fn() };
        const { execute } = require('../src/events/voiceStateUpdate');
        const guild = { id: 'guild', channels: { cache: new Map([['hub', {}]]) } };
        for (const id of ['new-user', 'old-user']) {
            await execute({ channelId: 'pod' }, {
                member: { id, user: { bot: false }, guild }, guild, channelId: null, client: { activityStreakService: streak }
            });
        }
        return streak.recordActivity;
    },
    async 'ready recovery'() {
        const ready = require('../src/events/ready');
        const channel = { members: new Map(), delete: jest.fn() };
        const guild = { channels: { fetch: jest.fn().mockResolvedValue(channel) } };
        const client = {
            user: { tag: 'ByteBot#0001', setPresence: jest.fn() },
            users: { fetch: jest.fn() },
            guilds: { cache: new Map(), fetch: jest.fn().mockResolvedValue(guild) }
        };
        await ready.execute(client);
        stopServices(client);
        return mockRecordActivity;
    }
};

describe.each(Object.keys(callers))('finalizing a session via %s', name => {
    test('deletes the session and inserts or updates aggregate stats', async () => {
        seedSessions();
        await callers[name]();
        expect(rows()).toEqual({
            sessions: [],
            stats: [
                { user_id: 'old-user', guild_id: 'guild', total_seconds: 3800, session_count: 5 },
                { user_id: 'new-user', guild_id: 'guild', total_seconds: 125, session_count: 1 }
            ]
        });
    });
});

test('voiceStateUpdate leave records voice minutes; ready recovery leaves that to level analytics', async () => {
    seedSessions();
    const record = await callers['voiceStateUpdate leave']();
    expect(record.mock.calls).toEqual([['new-user', 'guild', 'voice', 2], ['old-user', 'guild', 'voice', 61]]);

    seedSessions();
    await callers['ready recovery']();
    expect(rows().sessions).toEqual([]);
    expect(mockRecordActivity).not.toHaveBeenCalled();
});

test('ready recovery credits a session only up to shortly after it was last seen, not the whole outage', async () => {
    database.sqlite.exec(`INSERT INTO bytepod_active_sessions (pod_id, user_id, guild_id, start_time, last_seen_at)
        VALUES ('pod', 'away-user', 'guild', ${NOW - 7200000}, ${NOW - 6000000})`);
    await callers['ready recovery']();
    expect(rows().stats).toEqual([
        { user_id: 'away-user', guild_id: 'guild', total_seconds: 1260, session_count: 1 }
    ]);
});

test('open sessions are marked as seen while the bot runs', async () => {
    seedSessions();
    const { touchActiveSessions } = require('../src/utils/voice/voiceSessionFinalize');
    touchActiveSessions(NOW);
    expect(database.sqlite.prepare('SELECT DISTINCT last_seen_at FROM bytepod_active_sessions').all())
        .toEqual([{ last_seen_at: NOW }]);
});
