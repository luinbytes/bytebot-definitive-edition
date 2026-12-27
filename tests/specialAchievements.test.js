const Database = require('better-sqlite3');
const { drizzle } = require('drizzle-orm/better-sqlite3');
const { migrate } = require('drizzle-orm/better-sqlite3/migrator');

let mockDb;
const mockDbProxy = {
    insert: (...args) => mockDb.insert(...args),
    select: (...args) => mockDb.select(...args),
    update: (...args) => mockDb.update(...args),
    delete: (...args) => mockDb.delete(...args)
};
jest.mock('../src/database', () => ({ db: mockDbProxy }));
jest.mock('../src/utils/dbLogger', () => {
    const run = async (_table, operation) => operation();
    return { dbLog: { insert: run, select: run, update: run, delete: run } };
});
jest.mock('../src/utils/logger', () => ({
    info: jest.fn(), success: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn()
}));

const ActivityStreakService = require('../src/services/activityStreakService');
const { seasonWindow } = require('../src/services/achievementStats');
const { ALL_ACHIEVEMENTS, CORE_ACHIEVEMENTS } = require('../src/data/achievementDefinitions');
const logger = require('../src/utils/logger');

const DAY = 86400000;
const TODAY = '2026-11-18'; // a Wednesday
const before = (days, from = TODAY) => new Date(Date.parse(from) - days * DAY).toISOString().slice(0, 10);
const range = (count, start = 0) => Array.from({ length: count }, (_, i) => i + start);

let sqlite;
let guild;
let service;

function insert(table, row) {
    const columns = Object.keys(row);
    sqlite.prepare(`INSERT INTO ${table} (${columns}) VALUES (${columns.map(() => '?')})`).run(Object.values(row));
}
function log(date, row = { message_count: 1 }, userId = 'user-1') {
    insert('activity_logs', { user_id: userId, guild_id: 'guild-1', activity_date: date, ...row });
}
function streak(row = {}) {
    insert('activity_streaks', { user_id: 'user-1', guild_id: 'guild-1', ...row });
}
async function check(userId = 'user-1', totalDays = 1) {
    await service.awardEligibleAchievements(userId, 'guild-1', 1, totalDays);
    expect(logger.error).not.toHaveBeenCalled();
    return earned(userId);
}
const earned = (userId = 'user-1') => sqlite.prepare(
    'SELECT achievement_id FROM activity_achievements WHERE user_id = ?').pluck().all(userId);

beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }).setSystemTime(new Date(`${TODAY}T12:00:00Z`));
    sqlite = new Database(':memory:');
    mockDb = drizzle(sqlite);
    migrate(mockDb, { migrationsFolder: 'drizzle' });
    guild = { id: 'guild-1', name: 'Test', createdTimestamp: Date.parse('2020-05-05'), members: { cache: new Map() } };
    service = new ActivityStreakService({
        users: { fetch: async () => ({ send: async () => {} }) },
        guilds: { cache: new Map([['guild-1', guild]]), fetch: async () => guild }
    });
    const { isSeasonalActive } = service.achievementManager;
    service.achievementManager = {
        getById: async id => ({ ...ALL_ACHIEVEMENTS.find(achievement => achievement.id === id), grantRole: false }),
        isSeasonalActive
    };
});

afterEach(() => {
    jest.useRealTimers();
    sqlite.close();
});

test('every built-in achievement only asks for numbers the bot actually tracks', async () => {
    streak();
    const untracked = [];
    const { AchievementStats, seasonStats } = require('../src/services/achievementStats');
    const stats = await new AchievementStats(service.client)
        .load('user-1', 'guild-1', TODAY, await service.getUserTotals('user-1', 'guild-1', false), 1, []);
    const known = new Set([
        ...Object.keys(stats), 'streak', 'totalDays', 'messages', 'messageCount', 'voiceHours', 'commands', 'commandCount', 'commandsRun',
        'reactions', 'reactionsGiven', 'channelJoins', 'channelsJoined', 'bytepodsCreated', 'uniqueCommands',
        'activeHoursInDay', 'achievementCount', 'coreAchievementCount'
    ]);
    for (const { id, criteria, seasonal } of ALL_ACHIEVEMENTS) {
        for (const stat of Object.keys(JSON.parse(criteria))) {
            const found = seasonal ? stat in seasonStats([], { start: TODAY, end: TODAY }) : known.has(stat);
            if (!found) untracked.push(`${id}: ${stat}`);
        }
    }
    expect(untracked).toEqual([]);
});

describe('special achievements', () => {
    // [id, just short of it, enough for it]
    const cases = [
        ['message_night_owl', () => log(TODAY, { night_messages: 999 }), () => log(before(400), { night_messages: 1 })],
        ['special_midnight_caller', () => log(TODAY, { midnight_messages: 99 }), () => log(before(400), { midnight_messages: 1 })],
        ['voice_marathon', () => log(TODAY, { longest_voice_seconds: 12 * 3600 - 1 }), () => log(before(1), { longest_voice_seconds: 12 * 3600 })],
        ['voice_early_bird', () => log(TODAY, { morning_voice_seconds: 500 * 3600 - 1 }), () => log(before(1), { morning_voice_seconds: 1 })],
        ['special_perfect_week',
            () => range(6).forEach(i => log(before(i), { active_hours: JSON.stringify(range(24)) })),
            () => log(before(6), { active_hours: JSON.stringify(range(24)) })],
        ['special_perfect_month', () => range(29).forEach(i => log(before(i))), () => log(before(29))],
        ['special_freeze_master',
            () => sqlite.prepare('UPDATE activity_streaks SET freezes_used = 11').run(),
            () => sqlite.prepare('UPDATE activity_streaks SET freezes_used = 12').run()],
        ['special_jack_of_all_trades',
            () => log(TODAY, { message_count: 5000, voice_minutes: 6000, commands_run: 499 }),
            () => log(before(1), { commands_run: 1 })],
        ['social_suggestion_maker',
            () => range(9).forEach(i => suggestion(i)), () => suggestion(9)],
        ['social_birthday_sharer', () => {},
            () => insert('birthdays', { user_id: 'user-1', guild_id: 'guild-1', month: 1, day: 2, created_at: 1 })]
    ];
    const suggestion = i => insert('suggestions', {
        user_id: 'user-1', guild_id: 'guild-1', content: 'x', message_id: `m${i}`, channel_id: 'c', created_at: 1
    });

    test.each(cases)('%s', async (id, almost, enough) => {
        expect(ALL_ACHIEVEMENTS.map(achievement => achievement.id)).toContain(id);
        streak();
        almost();
        expect(await check()).not.toContain(id);
        enough();
        expect(await check()).toContain(id);
    });

    test('bookmarks count across servers, templates only in this one', async () => {
        streak();
        const bookmark = i => insert('bookmarks', {
            user_id: 'user-1', guild_id: i % 2 ? 'guild-1' : 'guild-2', channel_id: 'c', message_id: `m${i}`, content: 'x', author_id: 'a'
        });
        const template = (name, guildId) => insert('bytepod_templates', { user_id: 'user-1', guild_id: guildId, name });
        range(99).forEach(bookmark);
        range(4).forEach(i => template(`t${i}`, 'guild-1'));
        template('other', 'guild-2');
        expect(await check()).toEqual([]);
        bookmark(99);
        template('fifth', 'guild-1');
        expect(await check()).toEqual(expect.arrayContaining(['social_bookmark_collector', 'social_template_designer']));
    });

    test('Comeback Kid needs a 30 day break after earlier activity, then 7 days in a row', async () => {
        range(7).forEach(i => log(before(i)));
        expect(await check('user-1', 7)).not.toContain('special_comeback_kid'); // a new member
        log(before(36)); // 29 empty days
        expect(await check('user-1', 8)).not.toContain('special_comeback_kid');
        sqlite.prepare('UPDATE activity_logs SET activity_date = ? WHERE activity_date = ?').run(before(37), before(36));
        expect(await check('user-1', 8)).toContain('special_comeback_kid');
    });

    test('Comeback Kid does not count today before the member is active, as in the check after a restart', async () => {
        range(6, 1).forEach(i => log(before(i)));
        log(before(50));
        log(before(51));
        expect(await check('user-1', 8)).not.toContain('special_comeback_kid');
        log(TODAY);
        expect(await check('user-1', 9)).toContain('special_comeback_kid');
    });

    test('Weekend Warrior needs four weeks in a row, and an unfinished week does not break the run', async () => {
        const monday = before(2);
        for (const week of [1, 2, 3]) {
            log(before(week * 7 - 5, monday), { message_count: 10 });
            log(before(week * 7, monday), { message_count: 20 });
        }
        log(TODAY, { message_count: 50 });
        expect(await check()).not.toContain('special_weekend_warrior');
        log(before(4 * 7 - 5, monday), { message_count: 1 });
        expect(await check()).toContain('special_weekend_warrior');
    });

    test('only the earliest member of a server gets each first', async () => {
        log(before(3), { voice_minutes: 0, channels_joined: 1 }, 'user-2');
        log(before(2));
        log(TODAY, { message_count: 5, voice_minutes: 5 }, 'user-3');
        expect(await check('user-3')).toEqual([]);
        expect(await check('user-1')).toContain('special_first_message');
        expect(await check('user-2')).toEqual(['special_first_voice']);
    });

    test('two first messages on the same day go to whoever wrote first, not whoever was active first', async () => {
        log(TODAY, { reactions_given: 1, message_count: 1, first_activity_time: 2000 });
        log(TODAY, { message_count: 1, first_activity_time: 1000 }, 'user-2');
        expect(await check('user-1')).not.toContain('special_first_message');
        expect(await check('user-2')).toContain('special_first_message');
    });

    test('a first that somebody already holds is never given again, even after their history is gone', async () => {
        insert('activity_achievements', { user_id: 'gone', guild_id: 'guild-1', achievement_id: 'special_first_message' });
        log(TODAY);
        expect(await check()).not.toContain('special_first_message');
    });

    test('Early Adopter needs a join in the first week, and an unknown join date does not count', async () => {
        const join = joinedTimestamp => guild.members.cache.set('user-1', { joinedTimestamp });
        log(TODAY);
        join(null);
        expect(await check()).not.toContain('special_early_adopter');
        join(guild.createdTimestamp + 7 * DAY + 1);
        expect(await check()).not.toContain('special_early_adopter');
        join(guild.createdTimestamp + 7 * DAY);
        expect(await check()).toContain('special_early_adopter');
    });

    test('anniversaries need activity on the exact day', async () => {
        streak();
        guild.createdTimestamp = Date.parse('2024-11-18T20:00:00Z');
        log('2025-11-17');
        log(TODAY);
        const ids = await check();
        expect(ids).toContain('special_anniversary_2y');
        expect(ids).not.toContain('special_anniversary_1y');
        log('2025-11-18');
        expect(await check()).toContain('special_anniversary_1y');
    });

    test('Completionist counts the built-in achievements only', async () => {
        const core = CORE_ACHIEVEMENTS.map(achievement => achievement.id).filter(id => id !== 'meta_completionist');
        const give = id => insert('activity_achievements', { user_id: 'user-1', guild_id: 'guild-1', achievement_id: id });
        log(TODAY, { commands_run: 1 });
        // The meta ones are given too, so that this check can't add any.
        const given = [...core.filter(id => id.startsWith('meta_')), ...core.filter(id => !id.startsWith('meta_'))];
        given.slice(0, 79).forEach(give);
        range(10).forEach(i => give(`custom-${i}`));
        expect(await check()).not.toContain('meta_completionist');
        give(given[79]);
        expect(await check()).toContain('meta_completionist');
    });
});

test('message times count towards Night Owl and Midnight Caller in UTC', async () => {
    for (const time of ['2026-11-17T23:58:59Z', '2026-11-17T23:59:00Z', '2026-11-18T00:00:59Z', '2026-11-18T00:01:00Z',
        '2026-11-18T05:59:59Z', '2026-11-18T06:00:00Z']) {
        await service.recordMessageTime('user-1', 'guild-1', new Date(time));
    }
    expect(sqlite.prepare('SELECT activity_date, night_messages, midnight_messages FROM activity_logs ORDER BY 1').raw().all())
        .toEqual([['2026-11-17', 0, 1], ['2026-11-18', 3, 1]]);
});

test('freezes that save a streak are counted, and a lost streak uses none', async () => {
    service.isAchievementsEnabled = async () => true;
    service.isUserOptedOut = async () => false;
    const covered = { last_activity_date: before(2), streak_covered_through: before(2), current_streak: 5, freezes_used: 3 };
    streak({ ...covered, freezes_available: 1 });
    streak({ ...covered, guild_id: 'guild-2', freezes_available: 0 });
    await service.reconcileAllStreaks('test');
    expect(sqlite.prepare('SELECT guild_id, freezes_used, freezes_available FROM activity_streaks ORDER BY 1').raw().all())
        .toEqual([['guild-1', 4, 0], ['guild-2', 3, 0]]);
});

describe('seasonal achievements', () => {
    const on = date => jest.setSystemTime(new Date(`${date}T12:00:00Z`));

    test.each([
        ['2024-10-01', '2024-10-31', '2026-09-30', null],
        ['2024-10-01', '2024-10-31', '2026-10-01', { start: '2026-10-01', end: '2026-10-31' }],
        ['2024-10-01', '2024-10-31', '2026-10-31', { start: '2026-10-01', end: '2026-10-31' }],
        ['2024-10-01', '2024-10-31', '2026-11-01', null],
        ['2024-12-26', '2025-01-05', '2026-12-25', null],
        ['2024-12-26', '2025-01-05', '2026-12-26', { start: '2026-12-26', end: '2027-01-05' }],
        ['2024-12-26', '2025-01-05', '2027-01-05', { start: '2026-12-26', end: '2027-01-05' }],
        ['2024-12-26', '2025-01-05', '2027-01-06', null]
    ])('the season %s to %s on %s', (startDate, endDate, today, expected) => {
        expect(seasonWindow({ startDate, endDate }, today)).toEqual(expected);
        expect(seasonWindow({ startDate: new Date(startDate), endDate: new Date(endDate) }, today)).toEqual(expected);
    });

    test('every day of Halloween month includes the 31st, and last year does not count', async () => {
        on('2026-10-31');
        log('2025-10-31');
        range(30).forEach(i => log(before(i, '2026-10-31')));
        expect(await check()).not.toContain('seasonal_halloween_master');
        log('2026-10-01');
        expect(await check()).toEqual(expect.arrayContaining(['seasonal_halloween_master', 'seasonal_halloween_2024']));
    });

    test('the New Year season counts across the year change', async () => {
        on('2027-01-05');
        range(11).forEach(i => log(before(i, '2027-01-05')));
        expect(await check()).toEqual(expect.arrayContaining(['seasonal_new_year', 'seasonal_countdown_champion']));
    });

    test('messages, reactions, voice hours and channel joins count only inside their season', async () => {
        on('2026-02-14');
        log('2026-01-31', { reactions_given: 24 });
        log('2026-02-14', { reactions_given: 24 });
        expect(await check()).not.toContain('seasonal_cupid');
        log('2026-02-01', { reactions_given: 1 });
        on('2026-08-31');
        log('2026-06-01', { voice_minutes: 3000 });
        on('2026-12-31');
        log('2026-12-01', { message_count: 100, channels_joined: 10 });
        const ids = await check();
        expect(ids).toEqual(expect.arrayContaining(['seasonal_gift_giver', 'seasonal_santa_helper']));
        expect(ids).not.toContain('seasonal_beach_bum'); // summer is over
        on('2026-08-31');
        expect(await check()).toContain('seasonal_beach_bum');
        on('2026-02-14');
        expect(await check()).toContain('seasonal_cupid');
    });
});
