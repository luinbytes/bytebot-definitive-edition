process.env.DATABASE_URL = ':memory:';

const { db, runMigrations, sqlite } = require('../src/database');
const { suggestions } = require('../src/database/schema');
const suggestionCommand = require('../src/commands/administration/suggestion');

afterAll(() => sqlite.close());

test('rolls back a suggestion when its Discord message cannot be sent', async () => {
    await runMigrations();
    sqlite.exec("INSERT INTO suggestion_config (guild_id, channel_id) VALUES ('guild-1', 'channel-1')");
    const channel = {
        permissionsFor: jest.fn().mockReturnValue({ has: jest.fn().mockReturnValue(true) }),
        send: jest.fn().mockRejectedValue(new Error('Discord unavailable')),
        toString: () => '<#channel-1>'
    };
    const interaction = {
        options: {
            getSubcommand: () => 'submit',
            getString: () => 'Make it better',
            getBoolean: () => false
        },
        guild: { id: 'guild-1', members: { me: {} }, channels: { fetch: async () => channel } },
        user: { id: 'user-1', toString: () => '<@user-1>' },
        deferReply: jest.fn(),
        editReply: jest.fn()
    };

    await expect(suggestionCommand.execute(interaction)).rejects.toThrow('Discord unavailable');

    expect(await db.select().from(suggestions)).toHaveLength(0);
});
