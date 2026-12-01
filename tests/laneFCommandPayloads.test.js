const masterPayloads = require('./fixtures/laneFCommandPayloads.master.json');

beforeAll(() => {
    process.env.DATABASE_URL = ':memory:';
});

afterAll(() => {
    require('../src/database').sqlite.close();
});

// Captured from the command builders on master at 7a9f479.
test.each(Object.entries(masterPayloads))('%s keeps the same Discord command payload', (command, expected) => {
    const actual = require(`../src/commands/${command}`).data.toJSON();
    expect(JSON.parse(JSON.stringify(actual))).toStrictEqual(expected);
});
