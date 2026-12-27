// Deleting an empty BytePod against real SQLite: one cleanup per pod, nobody kicked, bots don't keep it alive.
jest.mock('../src/utils/logger', () => ({
    debug: jest.fn(), info: jest.fn(), success: jest.fn(), warn: jest.fn(),
    error: jest.fn(), errorContext: jest.fn()
}));

const NOW = 1_800_000_000_000;
let database;
let voiceStateUpdate;
let ownership;
let channel;
let guild;
let client;
let owner;

const human = id => ({ id, user: { bot: false } });
const bot = id => ({ id, user: { bot: true } });
const count = table => database.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;

beforeEach(async () => {
    jest.resetModules();
    jest.useFakeTimers({ now: NOW });
    process.env.DATABASE_URL = ':memory:';
    database = require('../src/database');
    await database.runMigrations();
    database.sqlite.exec(`INSERT INTO guilds (id, voice_hub_channel_id) VALUES ('guild', 'hub');
        INSERT INTO bytepods (channel_id, guild_id, owner_id, original_owner_id) VALUES ('pod', 'guild', 'owner', 'owner');
        INSERT INTO bytepod_user_settings (user_id, guild_id, summary_enabled) VALUES ('owner', 'guild', 1);
        INSERT INTO bytepod_active_sessions (pod_id, user_id, guild_id, start_time)
        VALUES ('pod', 'a', 'guild', ${NOW - 60000}), ('pod', 'b', 'guild', ${NOW - 60000});`);
    voiceStateUpdate = require('../src/events/voiceStateUpdate');
    ownership = require('../src/utils/voice/bytepodOwnershipState');
    channel = { id: 'pod', name: 'Pod', members: new Map(), delete: jest.fn().mockResolvedValue(undefined) };
    guild = { id: 'guild', channels: { cache: new Map([['hub', {}], ['pod', channel]]), fetch: jest.fn() } };
    owner = { send: jest.fn().mockResolvedValue(undefined) };
    client = { users: { fetch: jest.fn().mockResolvedValue(owner) } };
});

afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    database.sqlite.close();
    delete process.env.DATABASE_URL;
});

const leave = member => voiceStateUpdate.execute(
    { channelId: 'pod', channel },
    { member: { ...member, guild }, guild, channelId: null, channel: null, client }
);

test('switching channels with achievements on records the join and still cleans up the empty pod', async () => {
    client.activityStreakService = new (require('../src/services/activityStreakService'))(client);
    client.activityStreakService.awardEligibleAchievements = jest.fn().mockResolvedValue(0);

    await voiceStateUpdate.execute({ channelId: 'pod', channel }, {
        member: { ...human('a'), guild }, guild, channelId: 'lounge', channel: { id: 'lounge', members: new Map() }, client
    });

    expect(database.sqlite.prepare("SELECT channels_joined FROM activity_logs WHERE user_id = 'a'").get())
        .toEqual({ channels_joined: 1 });
    expect(channel.delete).toHaveBeenCalledTimes(1);
    expect(count('bytepods')).toBe(0);
});

test('channel joins count without a BytePod hub, but not for the hub itself or a mute', async () => {
    const recordChannelJoin = jest.fn();
    client.activityStreakService = { recordChannelJoin };
    const lounge = { channelId: 'lounge', channel: { id: 'lounge', members: new Map() } };
    const move = (from, to) => voiceStateUpdate.execute(from, { member: { ...human('a'), guild }, guild, client, ...to });
    database.sqlite.exec("UPDATE guilds SET voice_hub_channel_id = NULL");
    await move({ channelId: null }, lounge);
    expect(recordChannelJoin).toHaveBeenCalledTimes(1);
    await move(lounge, lounge);
    await move(lounge, { channelId: null, channel: null });
    expect(recordChannelJoin).toHaveBeenCalledTimes(1);
    database.sqlite.exec("UPDATE guilds SET voice_hub_channel_id = 'lounge'");
    await move({ channelId: null }, lounge).catch(() => {});
    expect(recordChannelJoin).toHaveBeenCalledTimes(1);
});

test('leaving voice checks achievements even when the stay earned no voice time, without touching the streak', async () => {
    const service = { recordCommittedActivity: jest.fn(), checkAllAchievements: jest.fn() };
    client.activityStreakService = service;
    client.levelAnalyticsService = { reconcileVoiceState: jest.fn(() => ({ settledSeconds: 0 })) };
    const muted = { channelId: 'lounge', channel: { id: 'lounge', members: new Map() }, member: { ...human('a'), guild }, guild, client };
    await voiceStateUpdate.execute(muted, muted);
    expect(service.checkAllAchievements).not.toHaveBeenCalled();
    await voiceStateUpdate.execute(muted, { ...muted, channelId: null, channel: null });
    expect(service.checkAllAchievements).toHaveBeenCalledWith('a', 'guild');
    expect(service.recordCommittedActivity).not.toHaveBeenCalled();
});

test('two last leavers delete the pod once and archive one summary', async () => {
    await Promise.all([leave(human('a')), leave(human('b'))]);

    expect(channel.delete).toHaveBeenCalledTimes(1);
    expect(owner.send).toHaveBeenCalledTimes(1);
    expect(count('bytepod_session_history')).toBe(1);
    expect(count('bytepods')).toBe(0);
    expect(count('bytepod_active_sessions')).toBe(0);
});

test('a member who joins while cleanup waits for the pod is not kicked', async () => {
    let release;
    const held = ownership.withPodLock('pod', () => new Promise(resolve => { release = resolve; }));
    const leaving = leave(human('a'));
    await jest.advanceTimersByTimeAsync(0);
    channel.members.set('c', human('c'));
    release();
    await Promise.all([held, leaving]);

    expect(channel.delete).not.toHaveBeenCalled();
    expect(count('bytepods')).toBe(1);
});

test('a bot left alone in the pod does not keep it alive', async () => {
    channel.members.set('music', bot('music'));
    await leave(human('a'));

    expect(channel.delete).toHaveBeenCalledTimes(1);
    expect(count('bytepods')).toBe(0);
});

test('the pod is deleted when the last bot leaves after everyone else', async () => {
    database.sqlite.exec('DELETE FROM bytepod_active_sessions');
    await leave(bot('music'));

    expect(channel.delete).toHaveBeenCalledTimes(1);
    expect(count('bytepods')).toBe(0);
});

test('finalizing the same session twice credits it once', async () => {
    const { finalizeVoiceSession } = require('../src/utils/voice/voiceSessionFinalize');
    const session = database.sqlite.prepare("SELECT id, pod_id AS podId, user_id AS userId, guild_id AS guildId, start_time AS startTime FROM bytepod_active_sessions WHERE user_id = 'a'").get();

    await Promise.all([finalizeVoiceSession(session), finalizeVoiceSession(session)]);

    expect(database.sqlite.prepare("SELECT total_seconds, session_count FROM bytepod_voice_stats WHERE user_id = 'a'").all())
        .toEqual([{ total_seconds: 60, session_count: 1 }]);
});

test('after a restart the summary still counts the final leaver and members still in session', async () => {
    // b's session is still open (its leave was missed while the bot was down); a is the last human out.
    database.sqlite.exec(`UPDATE bytepod_active_sessions SET start_time = ${NOW - 120000} WHERE user_id = 'b'`);
    await leave(human('a'));

    const history = database.sqlite.prepare('SELECT unique_visitors, total_voice_minutes, visitor_data FROM bytepod_session_history').get();
    expect(JSON.parse(history.visitor_data)).toEqual(expect.arrayContaining([
        { userId: 'a', durationSeconds: 60 }, { userId: 'b', durationSeconds: 120 }
    ]));
    expect(history).toMatchObject({ unique_visitors: 2, total_voice_minutes: 3 });
});

test('a bot cleanup that runs before the last human leave is processed still counts that human', async () => {
    database.sqlite.exec("DELETE FROM bytepod_active_sessions WHERE user_id = 'b'");
    channel.members.set('a', human('a'));
    await voiceStateUpdate.execute({ channelId: null }, {
        member: { ...human('a'), guild }, guild, channelId: 'pod', channel, client
    });
    channel.members.clear();

    await leave(bot('music'));

    const history = database.sqlite.prepare('SELECT unique_visitors, visitor_data FROM bytepod_session_history').get();
    expect(JSON.parse(history.visitor_data)).toEqual([{ userId: 'a', durationSeconds: 60 }]);
    expect(history.unique_visitors).toBe(1);
});

test('deleting an empty pod by hand drops its row', async () => {
    database.sqlite.exec('DELETE FROM bytepod_active_sessions');
    await require('../src/events/channelDelete').execute({ id: 'pod', guildId: 'guild', client: {} });

    expect(count('bytepods')).toBe(0);
});

test('deleting an occupied pod leaves it for the leave events to settle', async () => {
    await require('../src/events/channelDelete').execute({ id: 'pod', guildId: 'guild', client: {} });

    expect(count('bytepods')).toBe(1);
    expect(count('bytepod_active_sessions')).toBe(2);
});
