const Database = require('better-sqlite3');
const { drizzle } = require('drizzle-orm/better-sqlite3');
const { reminders } = require('../src/database/schema');
const { PermissionFlagsBits } = require('discord.js');

let mockDb;
const mockDbProxy = {
    insert: (...args) => mockDb.insert(...args),
    select: (...args) => mockDb.select(...args),
    update: (...args) => mockDb.update(...args),
    delete: (...args) => mockDb.delete(...args)
};

jest.mock('../src/database', () => ({ db: mockDbProxy }));
jest.mock('../src/utils/logger', () => ({
    debug: jest.fn(), info: jest.fn(), success: jest.fn(), warn: jest.fn(),
    error: jest.fn(), errorContext: jest.fn()
}));
jest.mock('../src/utils/discordApiUtil', () => ({
    fetchMember: jest.fn(),
    fetchChannel: jest.fn(),
    safeDMUser: jest.fn().mockResolvedValue(false)
}));

const ReminderService = require('../src/services/reminderService');
const reminderCommand = require('../src/commands/utility/reminder');

describe('reminder delivery', () => {
    let sqlite;
    let service;

    beforeEach(() => {
        sqlite = new Database(':memory:');
        sqlite.exec(`CREATE TABLE reminders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            guild_id TEXT,
            channel_id TEXT,
            message TEXT NOT NULL,
            trigger_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            active INTEGER DEFAULT 1 NOT NULL
        )`);
        sqlite.prepare(`
            INSERT INTO reminders
                (user_id, message, trigger_at, created_at, active)
            VALUES (?, ?, ?, ?, 1)
        `).run('user-1', 'Do the thing', Date.now(), Date.now() - 60000);
        mockDb = drizzle(sqlite);
        service = new ReminderService({
            users: { fetch: jest.fn().mockResolvedValue({ id: 'user-1' }) },
            guilds: { fetch: jest.fn() }
        });
    });

    afterEach(() => {
        service.cleanup();
        sqlite.close();
    });

    test('backs off failed deliveries and gives up after the last retry', async () => {
        for (let attempt = 0; attempt < 6; attempt++) {
            sqlite.prepare('UPDATE reminders SET trigger_at = ? WHERE id = 1').run(Date.now() - 1000);
            await service.fireReminder(1);
        }
        const [reminder] = await mockDb.select().from(reminders);
        expect(reminder.active).toBe(false);
    });

    test('keeps a failed delivery active for retry', async () => {
        await service.fireReminder(1);

        const [reminder] = await mockDb.select().from(reminders);
        expect(reminder.active).toBe(true);
        expect(reminder.triggerAt.getTime()).toBeGreaterThan(Date.now());
    });

    test.each([
        ['me', null, null, "I'll remind you"],
        ['here', 'guild-1', 'channel-1', "I'll send a reminder in this channel"]
    ])('creates and schedules a %s reminder with the correct delivery target', async (subcommand, guildId, channelId, introduction) => {
        const botMember = {};
        const fetch = jest.fn().mockResolvedValue(botMember);
        const permissionsFor = jest.fn().mockReturnValue({ has: flag => flag === PermissionFlagsBits.SendMessages });
        const interaction = {
            user: { id: 'user-1' },
            guild: { id: 'guild-1', members: { fetch } },
            channel: { id: 'channel-1', permissionsFor },
            options: {
                getSubcommand: () => subcommand,
                getString: name => ({ time: '10m', message: 'Send this later' })[name]
            },
            editReply: jest.fn()
        };
        const scheduleReminder = jest.spyOn(service, 'scheduleReminder');

        await reminderCommand.execute(interaction, { user: { id: 'bot-1' }, reminderService: service });

        const created = mockDb.select().from(reminders).all().find(reminder => reminder.message === 'Send this later');
        expect(created).toMatchObject({ guildId, channelId, message: 'Send this later', active: true });
        expect(scheduleReminder).toHaveBeenCalledWith(created);
        expect(service.activeTimers.has(created.id)).toBe(true);
        const timestamp = Math.floor(created.triggerAt.getTime() / 1000);
        const [embed] = interaction.editReply.mock.calls[0][0].embeds;
        expect(embed.data.description).toBe(`${introduction} **<t:${timestamp}:R>** (<t:${timestamp}:F>)\n\n**Message:** Send this later`);
        if (channelId) {
            expect(fetch).toHaveBeenCalledWith('bot-1');
            expect(permissionsFor).toHaveBeenCalledWith(botMember);
        } else {
            expect(fetch).not.toHaveBeenCalled();
            expect(permissionsFor).not.toHaveBeenCalled();
        }
    });
});
