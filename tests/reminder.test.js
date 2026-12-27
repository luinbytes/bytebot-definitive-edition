describe('Reminder System', () => {
    let serviceInstances = [];

    afterEach(() => {
        // Clean up all service instances to prevent timer leaks
        serviceInstances.forEach(service => {
            if (service && service.cleanup) {
                service.cleanup();
            }
        });
        serviceInstances = [];
    });

    describe('Service Structure', () => {
        describe('with stored reminders', () => {
            let sqlite;
            let service;
            let send;
            const active = () => sqlite.prepare('SELECT id FROM reminders WHERE active = 1 ORDER BY id').pluck().all();

            beforeEach(async () => {
                jest.resetModules();
                jest.useFakeTimers({ now: new Date('2026-01-10T00:00:00Z') });
                process.env.DATABASE_URL = ':memory:';
                const database = require('../src/database');
                sqlite = database.sqlite;
                await database.runMigrations();
                const ReminderService = require('../src/services/reminderService');
                send = jest.fn().mockResolvedValue({});
                service = new ReminderService({ users: { fetch: jest.fn().mockResolvedValue({ id: 'user', createDM: async () => ({ send }) }) } });
                serviceInstances.push(service);
                const insert = sqlite.prepare(`INSERT INTO reminders (id, user_id, message, trigger_at, created_at, active)
                    VALUES (?, 'user', ?, ?, 0, 1)`);
                const hour = 3600000;
                insert.run(1, 'later', Date.now() + hour);
                insert.run(2, 'just missed', Date.now() - hour);
                insert.run(3, 'long gone', Date.now() - 8 * 24 * hour);
            });

            afterEach(() => {
                sqlite.close();
                delete process.env.DATABASE_URL;
                jest.useRealTimers();
            });

            test('startup delivers recent ones, drops old ones and schedules the rest', async () => {
                await service.loadReminders();
                expect(send).toHaveBeenCalledTimes(1);
                expect(send.mock.calls[0][0].embeds[0].data.description).toContain('just missed');
                expect(active()).toEqual([1]);

                await jest.advanceTimersByTimeAsync(3600000);
                expect(send).toHaveBeenCalledTimes(2);
                expect(active()).toEqual([]);
            });

            test('only the owner can cancel, and a cancelled reminder never fires', async () => {
                await service.loadReminders();
                await expect(service.cancelReminder(1, 'someone-else')).rejects.toThrow('not found');
                expect(active()).toEqual([1]);

                await service.cancelReminder(1, 'user');
                expect(active()).toEqual([]);
                expect(service.activeTimers.size).toBe(0);
            });
        });

        test('cleanup stops pending reminders from firing', () => {
            jest.useFakeTimers();
            const ReminderService = require('../src/services/reminderService');
            const mockClient = {
                channels: { fetch: jest.fn() },
                users: { fetch: jest.fn() }
            };
            const service = new ReminderService(mockClient);
            serviceInstances.push(service);

            service.scheduleReminder({ id: 1, triggerAt: Date.now() + 1000 });
            expect(jest.getTimerCount()).toBe(1);

            service.cleanup();

            expect(jest.getTimerCount()).toBe(0);
            expect(service.activeTimers.size).toBe(0);
            jest.useRealTimers();
        });
    });

    describe('Delay Handling', () => {
        beforeEach(() => {
            jest.useFakeTimers();
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        test('should use setTimeout for short delays', () => {
            const ReminderService = require('../src/services/reminderService');
            const mockClient = {
                channels: { fetch: jest.fn() },
                users: { fetch: jest.fn() }
            };
            const service = new ReminderService(mockClient);
            serviceInstances.push(service);
            service.fireReminder = jest.fn();

            const shortReminder = {
                id: 1,
                userId: 'user1',
                triggerAt: Date.now() + 60000, // 1 minute
                message: 'Test'
            };

            service.scheduleReminder(shortReminder);

            expect(service.activeTimers.has(1)).toBe(true);
        });

        test('should fire long delays at the exact deadline', async () => {
            const ReminderService = require('../src/services/reminderService');
            const mockClient = {
                channels: { fetch: jest.fn() },
                users: { fetch: jest.fn() }
            };
            const service = new ReminderService(mockClient);
            serviceInstances.push(service);
            service.fireReminder = jest.fn();

            const maxTimeout = 2147483647;
            jest.setSystemTime(new Date('2026-01-01T00:00:00Z'));

            const longReminder = {
                id: 2,
                userId: 'user2',
                triggerAt: Date.now() + maxTimeout + 60000,
                message: 'Test'
            };

            service.scheduleReminder(longReminder);

            await jest.advanceTimersByTimeAsync(maxTimeout);
            expect(service.fireReminder).not.toHaveBeenCalled();

            await jest.advanceTimersByTimeAsync(60000);
            expect(service.fireReminder).toHaveBeenCalledTimes(1);
        });
    });

    describe('Relative Time Formatting', () => {
        test('should format relative time correctly', () => {
            const ReminderService = require('../src/services/reminderService');
            const mockClient = {
                channels: { fetch: jest.fn() },
                users: { fetch: jest.fn() }
            };
            const service = new ReminderService(mockClient);
            serviceInstances.push(service);

            const now = Date.now();

            expect(service.getRelativeTime(now - 30000)).toContain('second');
            expect(service.getRelativeTime(now - 120000)).toContain('minute');
            expect(service.getRelativeTime(now - 7200000)).toContain('hour');
            expect(service.getRelativeTime(now - 172800000)).toContain('day');
        });
    });
});

describe('Reminder Command', () => {
    function findGroup(command, name) {
        return command.data.options.find(opt => opt.name === name);
    }

    function findSubcommand(command, groupName, subcommandName) {
        const group = findGroup(command, groupName);
        return group.options.find(opt => opt.name === subcommandName);
    }

    test('/reminder command should have all required subcommands', () => {
        const reminderCmd = require('../src/commands/utility/reminder');
        const groups = reminderCmd.data.options;

        expect(groups.map(opt => opt.name)).toEqual(['create', 'manage']);
        expect(findGroup(reminderCmd, 'create').options.map(opt => opt.name)).toEqual(['me', 'here']);
        expect(findGroup(reminderCmd, 'manage').options.map(opt => opt.name)).toEqual(['list', 'cancel', 'snooze']);
    });

    test('/reminder me should require time and message', () => {
        const reminderCmd = require('../src/commands/utility/reminder');
        const meSubcommand = findSubcommand(reminderCmd, 'create', 'me');

        const timeOption = meSubcommand.options.find(opt => opt.name === 'time');
        const messageOption = meSubcommand.options.find(opt => opt.name === 'message');

        expect(timeOption.required).toBe(true);
        expect(messageOption.required).toBe(true);
        expect(messageOption.max_length).toBe(1000);
    });

    test('/reminder cancel should validate ID as positive integer', () => {
        const reminderCmd = require('../src/commands/utility/reminder');
        const cancelSubcommand = findSubcommand(reminderCmd, 'manage', 'cancel');
        const idOption = cancelSubcommand.options.find(opt => opt.name === 'id');

        expect(idOption.required).toBe(true);
        expect(idOption.min_value).toBe(1);
    });
});
