const fs = require('fs');
const os = require('os');
const path = require('path');
const { Events, PermissionFlagsBits } = require('discord.js');

describe('EventLoggingService', () => {
    let database;
    let service;
    let tempDir;
    let now;

    beforeEach(async () => {
        jest.resetModules();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bytebot-event-logs-'));
        process.env.DATABASE_URL = path.join(tempDir, 'sqlite.db');
        database = require('../src/database');
        await database.runMigrations();
        now = Date.UTC(2026, 7, 24, 12);
        const EventLoggingService = require('../src/services/eventLoggingService');
        service = new EventLoggingService({
            sqlite: database.sqlite,
            client: { guilds: { cache: new Map() } },
            now: () => now
        });
    });

    afterEach(() => {
        database.sqlite.close();
        delete process.env.DATABASE_URL;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function guild(channels) {
        return {
            id: 'guild1',
            members: { me: { permissions: { has: () => true }, permissionsIn: () => ({ has: () => true }) } },
            channels: { cache: new Map(channels.map(channel => [channel.id, channel])), fetch: jest.fn() }
        };
    }

    test('same-module fan-out delivers each event once per configured channel', async () => {
        const first = { id: 'channel1', send: jest.fn().mockResolvedValue({}) };
        const second = { id: 'channel2', send: jest.fn().mockResolvedValue({}) };
        const server = guild([first, second]);
        service.client.guilds.cache.set(server.id, server);
        service.add(server, first, 'message');
        service.add(server, second, 'messages');

        await service.log(server, 'messages', 'messageDelete:1', { title: 'Deleted', description: 'content' });
        await service.log(server, 'messages', 'messageDelete:1', { title: 'Deleted', description: 'content' });

        expect(first.send).toHaveBeenCalledTimes(1);
        expect(second.send).toHaveBeenCalledTimes(1);
        expect(database.sqlite.prepare(`SELECT status, COUNT(*) AS count FROM event_log_outbox GROUP BY status`).get())
            .toEqual({ status: 'sent', count: 2 });
    });

    test('typed ignores suppress matching events and the channel cap counts distinct channels', async () => {
        const channels = Array.from({ length: 16 }, (_, index) => ({ id: `channel${index}`, send: jest.fn() }));
        const server = guild(channels);
        for (const channel of channels.slice(0, 15)) service.add(server, channel, 'messages');
        service.add(server, channels[0], 'members');
        expect(() => service.add(server, channels[15], 'messages')).toThrow('15');

        database.sqlite.prepare(`
            INSERT INTO event_log_ignores (guild_id, target_type, target_id, created_at)
            VALUES ('guild1', 'member', 'user1', 1)
        `).run();
        expect(await service.log(server, 'messages', 'message:ignored', { actorId: 'user1' })).toBe(0);
        expect(database.sqlite.prepare(`SELECT 1 FROM event_log_outbox WHERE event_key = 'message:ignored'`).get()).toBeUndefined();
    });

    test('remove-all confirmation is actor-bound, one-use, and bound to its exact plan', async () => {
        const channel = { id: 'channel1', send: jest.fn() };
        const addedLater = { id: 'channel2', send: jest.fn() };
        const server = guild([channel, addedLater]);
        service.add(server, channel, 'messages');
        const permissions = { has: permission => permission === PermissionFlagsBits.ManageGuild };
        const reply = jest.fn();
        await service.execute({
            guildId: 'guild1', guild: server, user: { id: 'admin1' }, member: { permissions }, reply,
            options: { getSubcommand: () => 'remove', getChannel: () => null, getString: () => null }
        });
        const customId = reply.mock.calls[0][0].components[0].components[0].data.custom_id;
        service.add(server, addedLater, 'members');
        const component = { customId, guildId: 'guild1', user: { id: 'admin1' }, member: { permissions }, update: jest.fn() };
        await service.handleInteraction(component);
        expect(database.sqlite.prepare(`SELECT module, channel_id FROM event_log_channels`).all())
            .toEqual([{ module: 'members', channel_id: 'channel2' }]);
        await expect(service.handleInteraction(component)).rejects.toThrow('expired');
    });

    test('the shared adapter routes human events and rejects bot-authored loops', async () => {
        const adapter = require('../src/events/eventLogging');
        const log = jest.fn();
        const guild = { id: 'guild1' };
        const client = { eventLoggingService: { log }, guilds: { cache: new Map() } };
        const message = {
            id: 'message1', guild, guildId: guild.id, channelId: 'channel1', content: 'deleted',
            author: { id: 'user1', bot: false }
        };
        await adapter.execute(Events.MessageDelete, message, client);
        expect(log).toHaveBeenCalledWith(guild, 'messages', 'messageDelete:message1', expect.objectContaining({
            actorId: 'user1', channelId: 'channel1'
        }));
        message.author.bot = true;
        await adapter.execute(Events.MessageDelete, message, client);
        expect(log).toHaveBeenCalledTimes(1);
    });

    test('membership event keys distinguish later rejoin cycles', async () => {
        const adapter = require('../src/events/eventLogging');
        const log = jest.fn();
        const guild = { id: 'guild1' };
        const client = { eventLoggingService: { log }, guilds: { cache: new Map() } };
        await adapter.execute(Events.GuildMemberAdd, { id: 'user1', joinedTimestamp: 100, guild, user: { bot: false } }, client);
        await adapter.execute(Events.GuildMemberRemove, { id: 'user1', joinedTimestamp: 100, guild, user: { bot: false } }, client);
        await adapter.execute(Events.GuildMemberAdd, { id: 'user1', joinedTimestamp: 200, guild, user: { bot: false } }, client);

        expect(log.mock.calls.map(call => call[2])).toEqual([
            'guildMemberAdd:user1:100', 'guildMemberRemove:user1:100', 'guildMemberAdd:user1:200'
        ]);
    });

    test('state-only events retain distinct occurrence identities', () => {
        const { eventKey } = require('../src/events/eventLogging');
        const role = { id: 'role1', guild: { id: 'guild1' }, name: 'Member', permissions: { bitfield: 1n } };

        expect(eventKey(Events.GuildRoleUpdate, [role, role]))
            .not.toBe(eventKey(Events.GuildRoleUpdate, [role, role]));
        expect(eventKey(Events.MessageDelete, [{ id: 'message1' }]))
            .toBe(eventKey(Events.MessageDelete, [{ id: 'message1' }]));
    });

    test('startup blocks ambiguously claimed deliveries instead of risking duplicates', async () => {
        const channel = { id: 'channel1', send: jest.fn().mockResolvedValue({}) };
        const server = guild([channel]);
        service.client.guilds.cache.set(server.id, server);
        database.sqlite.prepare(`
            INSERT INTO event_log_outbox
                (guild_id, event_key, channel_id, module, payload, attempts, next_attempt_at, status, created_at)
            VALUES ('guild1', 'event1', 'channel1', 'messages', '{"title":"Event","description":"Body","color":"#8A2BE2"}', 1, 1, 'sending', ${now})
        `).run();
        const EventLoggingService = require('../src/services/eventLoggingService');
        const recovered = new EventLoggingService({ sqlite: database.sqlite, client: service.client, now: () => now });
        await recovered.processOutbox();
        expect(channel.send).not.toHaveBeenCalled();
        expect(database.sqlite.prepare(`SELECT status FROM event_log_outbox WHERE event_key = 'event1'`).get())
            .toEqual({ status: 'uncertain' });
    });

    test('startup never creates a fourth attempt for a delivery claimed on attempt three', () => {
        database.sqlite.prepare(`
            INSERT INTO event_log_outbox
                (guild_id, event_key, channel_id, module, payload, attempts, next_attempt_at, status, created_at)
            VALUES ('guild1', 'event3', 'channel1', 'messages', '{}', 3, 1, 'sending', ${now})
        `).run();
        const EventLoggingService = require('../src/services/eventLoggingService');
        new EventLoggingService({ sqlite: database.sqlite, client: service.client, now: () => now });

        expect(database.sqlite.prepare(`SELECT status, attempts FROM event_log_outbox WHERE event_key = 'event3'`).get())
            .toEqual({ status: 'failed', attempts: 3 });
    });

    test('startup retries work that crashed before the Discord send began', async () => {
        const channel = { id: 'channel1', send: jest.fn().mockResolvedValue({}) };
        const server = guild([channel]);
        service.client.guilds.cache.set(server.id, server);
        database.sqlite.prepare(`
            INSERT INTO event_log_outbox
                (guild_id, event_key, channel_id, module, payload, attempts, next_attempt_at, status, created_at)
            VALUES ('guild1', 'event2', 'channel1', 'messages', '{"title":"Event","description":"Body","color":"#8A2BE2"}', 1, 1, 'claimed', ${now})
        `).run();
        const EventLoggingService = require('../src/services/eventLoggingService');
        const recovered = new EventLoggingService({ sqlite: database.sqlite, client: service.client, now: () => now });

        await recovered.processOutbox();

        expect(channel.send).toHaveBeenCalledTimes(1);
        expect(database.sqlite.prepare(`SELECT status, attempts FROM event_log_outbox WHERE event_key = 'event2'`).get())
            .toEqual({ status: 'sent', attempts: 2 });
    });

    test('an ambiguous send failure is held for administrator recovery', async () => {
        const channel = { id: 'channel1', send: jest.fn().mockRejectedValue(new Error('connection reset')) };
        const server = guild([channel]);
        service.client.guilds.cache.set(server.id, server);
        service.add(server, channel, 'messages');

        await service.log(server, 'messages', 'message:uncertain', {});
        now += 10_000;
        await service.processOutbox();

        expect(channel.send).toHaveBeenCalledTimes(1);
        expect(database.sqlite.prepare(`SELECT status, attempts FROM event_log_outbox WHERE event_key = 'message:uncertain'`).get())
            .toEqual({ status: 'uncertain', attempts: 1 });

        let recovery = 'list';
        const options = {
            getSubcommand: () => 'recover', getString: () => recovery,
            getInteger: () => database.sqlite.prepare(`SELECT id FROM event_log_outbox WHERE event_key = 'message:uncertain'`).get().id,
            getBoolean: () => true
        };
        const reply = jest.fn();
        const interaction = {
            guildId: 'guild1', guild: server, member: { permissions: { has: () => true } },
            options, reply
        };
        await service.execute(interaction);
        expect(reply.mock.calls[0][0].embeds[0].data.description).toContain('messages');
        recovery = 'retry';
        await service.execute({
            ...interaction, reply: jest.fn()
        });
        channel.send.mockResolvedValue({});
        await service.processOutbox();

        expect(channel.send).toHaveBeenCalledTimes(2);
        expect(database.sqlite.prepare(`SELECT status, attempts FROM event_log_outbox WHERE event_key = 'message:uncertain'`).get())
            .toEqual({ status: 'sent', attempts: 2 });
    });

    test('failed deliveries stop after three exponential retry attempts', async () => {
        const error = Object.assign(new Error('no access'), { status: 403 });
        const channel = { id: 'channel1', send: jest.fn().mockRejectedValue(error) };
        const server = guild([channel]);
        service.client.guilds.cache.set(server.id, server);
        service.add(server, channel, 'messages');
        await service.log(server, 'messages', 'message:retry', {});
        now += 1000;
        await service.processOutbox();
        now += 2000;
        await service.processOutbox();

        expect(channel.send).toHaveBeenCalledTimes(3);
        expect(database.sqlite.prepare(`SELECT status, attempts FROM event_log_outbox WHERE event_key = 'message:retry'`).get())
            .toEqual({ status: 'failed', attempts: 3 });
    });

    test('outbox retention removes terminal and stale uncertain deliveries', () => {
        const insert = database.sqlite.prepare(`
            INSERT INTO event_log_outbox
                (guild_id, event_key, channel_id, module, payload, attempts, next_attempt_at, status, created_at)
            VALUES ('guild1', ?, 'channel1', 'messages', '{}', 1, 1, ?, ?)
        `);
        insert.run('old-sent', 'sent', now - 31 * 86400000);
        insert.run('old-uncertain', 'uncertain', now - 31 * 86400000);
        insert.run('recoverable', 'uncertain', now);

        expect(service.pruneOutbox()).toBe(2);
        expect(database.sqlite.prepare(`SELECT event_key FROM event_log_outbox ORDER BY event_key`).all())
            .toEqual([{ event_key: 'recoverable' }]);
    });

    test('outbox admission is bounded per guild', async () => {
        const channel = { id: 'channel1', send: jest.fn() };
        const server = guild([channel]);
        service.add(server, channel, 'messages');
        const insert = database.sqlite.prepare(`
            INSERT INTO event_log_outbox
                (guild_id, event_key, channel_id, module, payload, attempts, next_attempt_at, status, created_at)
            VALUES ('guild1', ?, 'channel1', 'messages', '{}', 0, ?, 'pending', ?)
        `);
        database.sqlite.transaction(() => {
            for (let index = 0; index < 5000; index++) insert.run(`queued:${index}`, now, now);
        })();

        expect(await service.log(server, 'messages', 'overflow', {})).toBe(0);
        expect(database.sqlite.prepare("SELECT 1 FROM event_log_outbox WHERE event_key = 'overflow'").get()).toBeUndefined();
    });

    test('delivered history does not block new events once the backlog cap is reached', async () => {
        const channel = { id: 'channel1', send: jest.fn().mockResolvedValue({}) };
        const server = guild([channel]);
        service.client.guilds.cache.set(server.id, server);
        service.add(server, channel, 'messages');
        const insert = database.sqlite.prepare(`
            INSERT INTO event_log_outbox
                (guild_id, event_key, channel_id, module, payload, attempts, next_attempt_at, status, created_at)
            VALUES ('guild1', ?, 'channel1', 'messages', '{}', 1, ?, 'sent', ?)
        `);
        database.sqlite.transaction(() => {
            for (let index = 0; index < 5000; index++) insert.run(`delivered:${index}`, now, now);
        })();

        expect(await service.log(server, 'messages', 'after-cap', { title: 'Deleted' })).toBe(1);
        expect(channel.send).toHaveBeenCalledTimes(1);
        expect(await service.log(server, 'messages', 'delivered:0', { title: 'Replay' })).toBe(0);
    });

    test('uncertain deliveries still count against the backlog cap', async () => {
        const channel = { id: 'channel1', send: jest.fn().mockResolvedValue({}) };
        const server = guild([channel]);
        service.add(server, channel, 'messages');
        const insert = database.sqlite.prepare(`
            INSERT INTO event_log_outbox
                (guild_id, event_key, channel_id, module, payload, attempts, next_attempt_at, status, created_at)
            VALUES ('guild1', ?, 'channel1', 'messages', '{}', 1, ?, 'uncertain', ?)
        `);
        database.sqlite.transaction(() => {
            for (let index = 0; index < 5000; index++) insert.run(`uncertain:${index}`, now, now);
        })();

        expect(await service.log(server, 'messages', 'during-outage', {})).toBe(0);
    });

    test.each([1, 15])('outbox accounting does not rescan for each of %i destinations', async destinations => {
        const channels = Array.from({ length: destinations }, (_, index) => ({ id: `channel${index}`, send: jest.fn() }));
        const server = guild(channels);
        for (const channel of channels) service.add(server, channel, 'messages');
        database.sqlite.exec(`INSERT INTO event_log_outbox
            (guild_id, event_key, channel_id, module, payload, status, next_attempt_at, created_at)
            VALUES ('guild1', 'retained', 'channel0', 'messages', '{}', 'sent', 0, ${now})`);
        jest.spyOn(service, 'processOutbox').mockResolvedValue(0);
        const prepare = jest.spyOn(database.sqlite, 'prepare');

        expect(await service.log(server, 'messages', 'fanout', { description: 'A retained event' })).toBe(destinations);
        const aggregates = prepare.mock.calls.filter(([sql]) => /SUM\(length\(CAST\(payload/.test(sql));
        expect(aggregates).toHaveLength(2);
        expect(database.sqlite.prepare("SELECT COUNT(*) AS count FROM event_log_outbox WHERE event_key = 'fanout'").get().count)
            .toBe(destinations);
        prepare.mockRestore();
    });

    test('fan-out respects the remaining row and UTF-8 byte capacity', async () => {
        const channels = Array.from({ length: 15 }, (_, index) => ({ id: `channel${index}`, send: jest.fn() }));
        const server = guild(channels);
        for (const channel of channels) service.add(server, channel, 'messages');
        jest.spyOn(service, 'processOutbox').mockResolvedValue(0);
        const insert = database.sqlite.prepare(`INSERT INTO event_log_outbox
            (guild_id, event_key, channel_id, module, payload, status, next_attempt_at, created_at)
            VALUES ('guild1', ?, 'channel0', 'messages', ?, 'pending', 0, ?)`);
        database.sqlite.transaction(() => {
            for (let index = 0; index < 4998; index++) insert.run(`row:${index}`, '{}', now);
        })();
        expect(await service.log(server, 'messages', 'row-bound', {})).toBe(2);
        expect(database.sqlite.prepare('SELECT COUNT(*) AS count FROM event_log_outbox').get().count).toBe(5000);

        database.sqlite.exec('DELETE FROM event_log_outbox');
        await service.log(server, 'messages', 'measure', { title: 'Event', description: '🦉'.repeat(500) });
        const bytes = database.sqlite.prepare("SELECT length(CAST(payload AS BLOB)) AS bytes FROM event_log_outbox LIMIT 1").get().bytes;
        database.sqlite.exec('DELETE FROM event_log_outbox');
        insert.run('bytes', 'x'.repeat(16 * 1024 * 1024 - 2 * bytes), now);
        // Rows written behind the service's back; in the bot only log() inserts, and it keeps its cache in step.
        service.backlogCache?.clear();
        expect(await service.log(server, 'messages', 'byte-bound', { title: 'Event', description: '🦉'.repeat(500) })).toBe(2);
        expect(database.sqlite.prepare('SELECT SUM(length(CAST(payload AS BLOB))) AS bytes FROM event_log_outbox').get().bytes)
            .toBe(16 * 1024 * 1024);
    });

    test('hourly admission maintenance still prunes expired outbox rows', async () => {
        const server = guild([{ id: 'channel1', send: jest.fn() }]);
        service.add(server, server.channels.cache.get('channel1'), 'messages');
        jest.spyOn(service, 'processOutbox').mockResolvedValue(0);
        database.sqlite.prepare(`INSERT INTO event_log_outbox
            (guild_id, event_key, channel_id, module, payload, status, next_attempt_at, created_at)
            VALUES ('guild1', 'expired', 'channel1', 'messages', '{}', 'sent', 0, ?)`)
            .run(now - 31 * 86400000);
        now += 3600000;

        await service.log(server, 'messages', 'new', {});

        expect(database.sqlite.prepare("SELECT 1 FROM event_log_outbox WHERE event_key = 'expired'").get()).toBeUndefined();
        expect(database.sqlite.prepare("SELECT 1 FROM event_log_outbox WHERE event_key = 'new'").get()).toBeDefined();
    });

    test('guild purge removes durable and interactive event-log state only for that guild', () => {
        const first = guild([{ id: 'channel1', send: jest.fn() }]);
        const second = { ...guild([{ id: 'channel2', send: jest.fn() }]), id: 'guild2' };
        service.add(first, first.channels.cache.get('channel1'), 'messages');
        service.add(second, second.channels.cache.get('channel2'), 'messages');
        service.pending.set('guild1:user1', { expiresAt: now + 1000 });
        service.pending.set('guild2:user2', { expiresAt: now + 1000 });
        service.confirmations.set('one', { guildId: 'guild1', expiresAt: now + 1000 });
        service.confirmations.set('two', { guildId: 'guild2', expiresAt: now + 1000 });

        service.purgeGuild('guild1');

        expect(database.sqlite.prepare('SELECT guild_id FROM event_log_channels').all()).toEqual([{ guild_id: 'guild2' }]);
        expect([...service.pending.keys()]).toEqual(['guild2:user2']);
        expect([...service.confirmations.keys()]).toEqual(['two']);
    });
});
