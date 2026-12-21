// upsert and insertIfNotExists check then write; concurrent callers must not turn into failures.
jest.mock('../src/utils/logger', () => ({
    debug: jest.fn(), info: jest.fn(), success: jest.fn(), warn: jest.fn(),
    error: jest.fn(), errorContext: jest.fn()
}));

let database;
let dbUtil;
let schema;

beforeEach(async () => {
    jest.resetModules();
    process.env.DATABASE_URL = ':memory:';
    database = require('../src/database');
    await database.runMigrations();
    dbUtil = require('../src/utils/dbUtil');
    schema = require('../src/database/schema');
});

afterEach(() => {
    database.sqlite.close();
    delete process.env.DATABASE_URL;
});

const where = () => {
    const { and, eq } = require('drizzle-orm');
    return and(eq(schema.birthdays.userId, 'user'), eq(schema.birthdays.guildId, 'guild'));
};

test('two concurrent upserts for the same row both succeed and the last write wins', async () => {
    const results = await Promise.all([3, 4].map(month => dbUtil.upsert(schema.birthdays, where,
        { month, day: 1 }, { userId: 'user', guildId: 'guild', month, day: 1 })));

    expect(results.map(result => result.success)).toEqual([true, true]);
    expect(database.sqlite.prepare('SELECT month FROM birthdays').all()).toEqual([{ month: 4 }]);
});

test('a concurrent duplicate insert is reported as a duplicate', async () => {
    const results = await Promise.all([1, 2].map(() => dbUtil.insertIfNotExists(schema.birthdays, where,
        { userId: 'user', guildId: 'guild', month: 1, day: 1 })));

    expect(results.filter(result => result.success)).toHaveLength(1);
    expect(results.filter(result => result.duplicate)).toHaveLength(1);
});
