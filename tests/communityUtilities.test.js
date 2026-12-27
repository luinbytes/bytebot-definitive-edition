const fs = require('fs');
const os = require('os');
const path = require('path');
const { PermissionFlagsBits } = require('discord.js');

function confessionInteraction(guildId, userId, channel) {
    return {
        guildId, user: { id: userId }, fields: { getTextInputValue: () => 'A private confession' },
        guild: { channels: { fetch: jest.fn().mockResolvedValue(channel) } },
        deferReply: jest.fn().mockResolvedValue({}), editReply: jest.fn().mockResolvedValue({})
    };
}

function pendingOperation() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

describe('community utilities', () => {
    let tempDir;
    let database;
    let service;

    beforeEach(async () => {
        jest.resetModules();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bytebot-community-'));
        process.env.DATABASE_URL = path.join(tempDir, 'sqlite.db');
        database = require('../src/database');
        await database.runMigrations();
        const { CommunityUtilityService } = require('../src/services/communityUtilityService');
        service = new CommunityUtilityService(null, { sqlite: database.sqlite, now: () => 100000, randomInt: () => 1 });
    });

    afterEach(() => {
        service?.cleanup();
        database.sqlite.close();
        delete process.env.DATABASE_URL;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('registers the complete community slash hierarchy within Discord limits', () => {
        const server = require('../src/commands/administration/server').data.toJSON();
        const thread = require('../src/commands/administration/thread').data.toJSON();
        const fun = require('../src/commands/fun/fun').data.toJSON();
        const confess = require('../src/commands/utility/confess').data.toJSON();
        const group = (json, name) => json.options.find(option => option.name === name);

        expect(confess).toMatchObject({ name: 'confess', dm_permission: false });
        expect(group(server, 'confessions').options.map(option => option.name)).toEqual([
            'view', 'setup', 'remove', 'category', 'blacklist', 'emojis', 'mute', 'unmute', 'report'
        ]);
        expect(thread.options.map(option => option.name)).toEqual([
            'add', 'remove', 'rename', 'slowmode', 'lock', 'unlock', 'archive', 'unarchive', 'solved', 'delete'
        ]);
        expect(group(server, 'community').options.map(option => option.name)).toEqual(['view', 'image-only', 'pin', 'unpin']);
        expect(group(fun, 'poll').options.map(option => option.name)).toEqual(['create', 'quick', 'end']);
        expect(fun.options.map(option => option.name)).toEqual(expect.arrayContaining(['choose', 'random-member', 'quote']));
        expect(server.options).toHaveLength(18);
        expect(fun.options.length).toBeLessThanOrEqual(25);
    });

    test('enforces poll grammar, public bounds, unique options, and secure choice', () => {
        const { parsePollDuration, parsePollOptions } = require('../src/services/communityUtilityService');
        expect(parsePollDuration('10s')).toBe(10000);
        expect(parsePollDuration('7d')).toBe(604800000);
        expect(() => parsePollDuration('9s')).toThrow('between 10 seconds and 7 days');
        expect(() => parsePollDuration('8d')).toThrow('between 10 seconds and 7 days');
        expect(parsePollOptions('red, blue')).toEqual(['red', 'blue']);
        expect(() => parsePollOptions('red, RED')).toThrow('unique');
        expect(service.choose('red, blue, green')).toBe('blue');
        expect(() => service.choose('only one')).toThrow('between 2 and 100');
    });

    test('stores confession attribution while public output remains anonymous', async () => {
        service.setConfessionConfig('guild1', 'channel1');
        const sent = { id: 'message1', react: jest.fn().mockResolvedValue({}) };
        const channel = { id: 'channel1', isTextBased: () => true, send: jest.fn().mockResolvedValue(sent) };
        const interaction = {
            guildId: 'guild1', user: { id: 'author1' }, fields: { getTextInputValue: () => 'A private confession' },
            guild: { channels: { fetch: jest.fn().mockResolvedValue(channel) } },
            deferReply: jest.fn().mockResolvedValue({}), editReply: jest.fn().mockResolvedValue({})
        };

        await service.submitConfession(interaction, 0);

        const stored = database.sqlite.prepare('SELECT * FROM confessions').get();
        const publicPayload = channel.send.mock.calls[0][0];
        expect(stored).toMatchObject({ guild_id: 'guild1', number: 1, author_id: 'author1', message_id: 'message1', status: 'published' });
        expect(JSON.stringify(publicPayload)).not.toContain('author1');
        expect(JSON.stringify(publicPayload)).toContain('Anonymous Confession #1');
        expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Confession #1 was posted anonymously.' }));
    });

    test('rolls back a failed confession publish without consuming its number', async () => {
        service.setConfessionConfig('guild1', 'channel1');
        const interaction = {
            guildId: 'guild1', user: { id: 'author1' }, fields: { getTextInputValue: () => 'A private confession' },
            guild: { channels: { fetch: jest.fn().mockResolvedValue({ isTextBased: () => true, send: jest.fn().mockRejectedValue(new Error('Discord down')) }) } },
            deferReply: jest.fn().mockResolvedValue({})
        };
        await expect(service.submitConfession(interaction, 0)).rejects.toThrow('Discord down');
        expect(database.sqlite.prepare('SELECT COUNT(*) count FROM confessions').get().count).toBe(0);
        expect(service.confessionConfig('guild1').next_number).toBe(1);
    });

    test('keeps confession attribution when a published message cannot be deleted', async () => {
        service.setConfessionConfig('guild1', 'channel1');
        const message = { id: 'message1', delete: jest.fn().mockRejectedValue(new Error('missing permission')) };
        const interaction = {
            guildId: 'guild1', user: { id: 'author1' }, fields: { getTextInputValue: () => 'A private confession' },
            guild: { channels: { fetch: jest.fn().mockResolvedValue({ isTextBased: () => true, send: jest.fn().mockResolvedValue(message) }) } },
            deferReply: jest.fn().mockResolvedValue({})
        };
        const update = database.sqlite.prepare("UPDATE confessions SET message_id = ?, status = 'published' WHERE id = ?");
        const run = update.run.bind(update);
        jest.spyOn(update, 'run').mockImplementationOnce(() => { throw new Error('database busy'); }).mockImplementation(run);
        jest.spyOn(database.sqlite, 'prepare').mockImplementation(sql => sql.startsWith('UPDATE confessions SET message_id') ? update : database.sqlite.constructor.prototype.prepare.call(database.sqlite, sql));

        await expect(service.submitConfession(interaction, 0)).rejects.toThrow('database busy');
        expect(database.sqlite.prepare('SELECT author_id, message_id, status FROM confessions').get())
            .toEqual({ author_id: 'author1', message_id: 'message1', status: 'published' });
    });

    test('serializes concurrent confession publication without numbering gaps', async () => {
        service.setConfessionConfig('guild1', 'channel1');
        const message = { id: 'message2', react: jest.fn().mockResolvedValue({}) };
        const channel = { isTextBased: () => true, send: jest.fn().mockRejectedValueOnce(new Error('first failed')).mockResolvedValueOnce(message) };
        const makeInteraction = userId => ({
            guildId: 'guild1', user: { id: userId }, fields: { getTextInputValue: () => 'A private confession' },
            guild: { channels: { fetch: jest.fn().mockResolvedValue(channel) } },
            deferReply: jest.fn().mockResolvedValue({}), editReply: jest.fn().mockResolvedValue({})
        });

        const first = service.submitConfession(makeInteraction('author1'), 0);
        const second = service.submitConfession(makeInteraction('author2'), 0);

        await expect(first).rejects.toThrow('first failed');
        await expect(second).resolves.toBeDefined();
        expect(database.sqlite.prepare('SELECT number FROM confessions').all()).toEqual([{ number: 1 }]);
        expect(service.confessionConfig('guild1').next_number).toBe(2);
    });

    test('rejects guild overflow before deferring while a Discord send is unresolved', async () => {
        service.setConfessionConfig('guild1', 'channel1');
        let release;
        const message = { id: 'message1', react: jest.fn().mockResolvedValue({}) };
        const channel = { isTextBased: () => true, send: jest.fn(() => new Promise(resolve => { release = resolve; })) };
        const submissions = Array.from({ length: 4 }, (_, index) =>
            service.submitConfession(confessionInteraction('guild1', `author${index}`, channel), 0).catch(error => error));
        await new Promise(setImmediate);
        expect(channel.send).toHaveBeenCalledTimes(1);
        const overflow = confessionInteraction('guild1', 'overflow', channel);
        let rejection;
        const extra = service.submitConfession(overflow, 0).catch(error => { rejection = error; });
        try {
            await new Promise(setImmediate);
            expect(rejection?.message).toMatch(/busy.*try again/i);
            expect(overflow.deferReply).not.toHaveBeenCalled();
            expect(channel.send).toHaveBeenCalledTimes(1);
        } finally {
            channel.send.mockResolvedValue(message);
            release(message);
            await Promise.all([...submissions, extra]);
        }
    });

    test('rejects a duplicate pending author without blocking that author in another guild', async () => {
        service.setConfessionConfig('guild1', 'channel1');
        service.setConfessionConfig('guild2', 'channel2');
        const blocked = pendingOperation();
        const message = { id: 'message1', react: jest.fn().mockResolvedValue({}) };
        const slowChannel = { isTextBased: () => true, send: jest.fn(() => blocked.promise) };
        const otherChannel = { isTextBased: () => true, send: jest.fn().mockResolvedValue(message) };
        const first = service.submitConfession(confessionInteraction('guild1', 'author1', slowChannel), 0);
        const duplicate = confessionInteraction('guild1', 'author1', slowChannel);
        try {
            await expect(service.submitConfession(duplicate, 0)).rejects.toThrow(/pending confession.*wait/i);
            expect(duplicate.deferReply).not.toHaveBeenCalled();
            const otherGuild = confessionInteraction('guild2', 'author1', otherChannel);
            await service.submitConfession(otherGuild, 0);
            expect(otherGuild.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Confession #1 was posted anonymously.' }));
            expect(slowChannel.send).toHaveBeenCalledTimes(1);
        } finally {
            blocked.resolve(message);
            await first;
        }
    });

    test('bounds admission globally and restores capacity after sends fail', async () => {
        const blocked = pendingOperation();
        const channel = { isTextBased: () => true, send: jest.fn(() => blocked.promise) };
        const submissions = [];
        for (let guild = 0; guild < 8; guild++) {
            const guildId = `guild${guild}`;
            service.setConfessionConfig(guildId, 'channel1');
            for (let user = 0; user < 4; user++) {
                submissions.push(service.submitConfession(confessionInteraction(guildId, `author${user}`, channel), 0).catch(error => error));
            }
        }
        service.setConfessionConfig('overflow', 'channel1');
        const overflow = confessionInteraction('overflow', 'author1', channel);
        try {
            await expect(service.submitConfession(overflow, 0)).rejects.toThrow(/busy.*try again/i);
            expect(overflow.deferReply).not.toHaveBeenCalled();
            await new Promise(setImmediate);
            expect(channel.send).toHaveBeenCalledTimes(8);
        } finally {
            blocked.reject(new Error('Discord unavailable'));
            const results = await Promise.all(submissions);
            expect(results.every(error => error.message === 'Discord unavailable')).toBe(true);
        }
        const message = { id: 'message1', react: jest.fn().mockResolvedValue({}) };
        channel.send.mockResolvedValue(message);
        const retries = [];
        for (let guild = 0; guild < 8; guild++) {
            for (let user = 0; user < 4; user++) {
                const interaction = confessionInteraction(`guild${guild}`, `author${user}`, channel);
                retries.push(service.submitConfession(interaction, 0));
            }
        }
        await Promise.all(retries);
        for (let guild = 0; guild < 8; guild++) {
            expect(service.confessionConfig(`guild${guild}`).next_number).toBe(5);
        }
    });

    test('releases admission after defer rejection and preserves admission order across slow defers', async () => {
        service.setConfessionConfig('guild1', 'channel1');
        const blocked = pendingOperation();
        const message = { id: 'message1', react: jest.fn().mockResolvedValue({}) };
        const channel = { isTextBased: () => true, send: jest.fn().mockResolvedValue(message) };
        const first = confessionInteraction('guild1', 'author1', channel);
        first.deferReply.mockReturnValue(blocked.promise);
        const failed = service.submitConfession(first, 0).catch(error => error);
        const queued = Array.from({ length: 3 }, (_, index) => {
            const interaction = confessionInteraction('guild1', `queued${index}`, channel);
            return { interaction, result: service.submitConfession(interaction, 0) };
        });
        await new Promise(setImmediate);
        expect(channel.send).not.toHaveBeenCalled();
        blocked.reject(new Error('defer failed'));
        expect((await failed).message).toBe('defer failed');
        const retry = confessionInteraction('guild1', 'author1', channel);
        await service.submitConfession(retry, 0);
        await Promise.all(queued.map(entry => entry.result));
        expect(queued[0].interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Confession #1 was posted anonymously.' }));
        expect(retry.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Confession #4 was posted anonymously.' }));
    });

    test('publishes in admission order even when a later modal defers first', async () => {
        service.setConfessionConfig('guild1', 'channel1');
        const deferred = pendingOperation();
        const message = { id: 'message1', react: jest.fn().mockResolvedValue({}) };
        const channel = { isTextBased: () => true, send: jest.fn().mockResolvedValue(message) };
        const first = confessionInteraction('guild1', 'author1', channel);
        first.deferReply.mockReturnValue(deferred.promise);
        const second = confessionInteraction('guild1', 'author2', channel);
        const submissions = [service.submitConfession(first, 0), service.submitConfession(second, 0)];
        try {
            await new Promise(setImmediate);
            expect(channel.send).not.toHaveBeenCalled();
        } finally {
            deferred.resolve({});
            await Promise.all(submissions);
        }
        expect(first.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Confession #1 was posted anonymously.' }));
        expect(second.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Confession #2 was posted anonymously.' }));
    });

    test.each(['cleanup', 'purgeGuild'])('%s cancels queued confessions before an in-flight send settles', async operation => {
        service.setConfessionConfig('guild1', 'channel1');
        const blocked = pendingOperation();
        const message = { id: 'message1', react: jest.fn().mockResolvedValue({}) };
        const channel = { isTextBased: () => true, send: jest.fn(() => blocked.promise) };
        const first = service.submitConfession(confessionInteraction('guild1', 'active', channel), 0);
        const cancellations = [];
        const queued = Array.from({ length: 3 }, (_, index) =>
            service.submitConfession(confessionInteraction('guild1', `queued${index}`, channel), 0).catch(error => { cancellations.push(error); }));
        await new Promise(setImmediate);
        expect(channel.send).toHaveBeenCalledTimes(1);
        service[operation]('guild1');
        service[operation]('guild1');
        try {
            await new Promise(setImmediate);
            expect(cancellations).toHaveLength(3);
            expect(cancellations.every(error => /cancelled.*try again/i.test(error.message))).toBe(true);
            expect(channel.send).toHaveBeenCalledTimes(1);
        } finally {
            channel.send.mockResolvedValue(message);
            blocked.resolve(message);
            await Promise.all([first, ...queued]);
        }
        expect(channel.send).toHaveBeenCalledTimes(1);
        if (operation === 'purgeGuild') {
            service.setConfessionConfig('guild1', 'channel1');
            const retry = confessionInteraction('guild1', 'queued0', channel);
            await service.submitConfession(retry, 0);
            expect(retry.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Confession #1 was posted anonymously.' }));
        } else {
            const retry = confessionInteraction('guild1', 'new', channel);
            await expect(service.submitConfession(retry, 0)).rejects.toThrow('cancelled');
            expect(retry.deferReply).not.toHaveBeenCalled();
        }
    });

    test.each(['cleanup', 'purgeGuild'])('%s prevents publication after a pending channel fetch', async operation => {
        service.setConfessionConfig('guild1', 'channel1');
        const blocked = pendingOperation();
        const channel = { isTextBased: () => true, send: jest.fn() };
        const interaction = confessionInteraction('guild1', 'author1', channel);
        interaction.guild.channels.fetch.mockReturnValue(blocked.promise);
        const result = service.submitConfession(interaction, 0).catch(error => error);
        await new Promise(setImmediate);
        service[operation]('guild1');
        blocked.resolve(channel);
        expect((await result).message).toMatch(/cancelled/);
        expect(channel.send).not.toHaveBeenCalled();
    });

    test('purge releases queued slots and late defer rejection cannot release a new submission', async () => {
        service.setConfessionConfig('guild1', 'channel1');
        const deferred = pendingOperation();
        const channel = { isTextBased: () => true, send: jest.fn() };
        const interaction = confessionInteraction('guild1', 'author1', channel);
        interaction.deferReply.mockReturnValue(deferred.promise);
        const cancelled = service.submitConfession(interaction, 0).catch(error => error);
        service.purgeGuild('guild1');
        expect((await cancelled).message).toMatch(/cancelled/);

        const acknowledgement = pendingOperation();
        const submissions = Array.from({ length: 32 }, (_, index) => {
            const next = confessionInteraction(`guild${index}`, 'author1', channel);
            next.deferReply.mockReturnValue(acknowledgement.promise);
            return service.submitConfession(next, 0).catch(error => error);
        });
        try {
            const overflow = confessionInteraction('overflow', 'author1', channel);
            await expect(service.submitConfession(overflow, 0)).rejects.toThrow('busy');
            deferred.reject(new Error('token expired'));
            await new Promise(setImmediate);
            await expect(service.submitConfession(overflow, 0)).rejects.toThrow('busy');
            expect(overflow.deferReply).not.toHaveBeenCalled();
            expect(channel.send).not.toHaveBeenCalled();
        } finally {
            service.cleanup();
            acknowledgement.resolve({});
            const results = await Promise.all(submissions);
            expect(results.every(error => /cancelled/.test(error.message))).toBe(true);
        }
        await new Promise(setImmediate);
        expect(channel.send).not.toHaveBeenCalled();
    });

    test('purge keeps an in-flight send counted until it settles and releases queued capacity', async () => {
        service.setConfessionConfig('guild1', 'channel1');
        const blocked = pendingOperation();
        const message = { id: 'message1', react: jest.fn().mockResolvedValue({}) };
        const channel = { isTextBased: () => true, send: jest.fn(() => blocked.promise) };
        const first = service.submitConfession(confessionInteraction('guild1', 'active', channel), 0);
        const queued = Array.from({ length: 3 }, (_, index) =>
            service.submitConfession(confessionInteraction('guild1', `queued${index}`, channel), 0).catch(error => error));
        await new Promise(setImmediate);
        service.purgeGuild('guild1');
        await Promise.all(queued);
        const deferred = pendingOperation();
        const replacements = Array.from({ length: 31 }, (_, index) => {
            const interaction = confessionInteraction(`other${index}`, 'author1', channel);
            interaction.deferReply.mockReturnValue(deferred.promise);
            return service.submitConfession(interaction, 0).catch(error => error);
        });
        try {
            const overflow = confessionInteraction('overflow', 'author1', channel);
            await expect(service.submitConfession(overflow, 0)).rejects.toThrow('busy');
            blocked.resolve(message);
            await first;
            service.setConfessionConfig('overflow', 'channel1');
            await service.submitConfession(overflow, 0);
            expect(overflow.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Confession #1 was posted anonymously.' }));
        } finally {
            blocked.resolve(message);
            await first;
            service.cleanup();
            deferred.resolve({});
            const results = await Promise.all(replacements);
            expect(results.every(error => /cancelled/.test(error.message))).toBe(true);
        }
    });

    test('preserves category routing, anonymous output, numbering and the 60 second cooldown', async () => {
        let now = 100000;
        service.now = () => now;
        service.setConfessionConfig('guild1', 'general');
        const [category] = service.configureCategory('guild1', 'add', 'Life', 'life-channel');
        const message = { id: 'message1', react: jest.fn().mockResolvedValue({}) };
        const channel = { isTextBased: () => true, send: jest.fn().mockResolvedValue(message) };
        const first = confessionInteraction('guild1', 'secret-author', channel);
        await service.submitConfession(first, category.id);
        expect(first.guild.channels.fetch).toHaveBeenCalledWith('life-channel');
        const payload = channel.send.mock.calls[0][0];
        expect(payload.embeds[0].data.footer.text).toBe('Life');
        expect(JSON.stringify(payload)).not.toContain('secret-author');
        await expect(service.submitConfession(confessionInteraction('guild1', 'secret-author', channel), 0)).rejects.toThrow('60 seconds');
        now = 159999;
        await expect(service.submitConfession(confessionInteraction('guild1', 'secret-author', channel), 0)).rejects.toThrow('60 seconds');
        now = 160000;
        const next = confessionInteraction('guild1', 'secret-author', channel);
        await service.submitConfession(next, 0);
        expect(next.guild.channels.fetch).toHaveBeenCalledWith('general');
        expect(channel.send.mock.calls[1][0].embeds[0].data.footer.text).toBe('General');
        expect(next.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Confession #2 was posted anonymously.' }));
    });

    test('keeps published confession attribution when acknowledgement fails', async () => {
        service.setConfessionConfig('guild1', 'channel1');
        const message = { id: 'message1', react: jest.fn().mockResolvedValue({}) };
        const interaction = {
            guildId: 'guild1', user: { id: 'author1' }, fields: { getTextInputValue: () => 'A private confession' },
            guild: { channels: { fetch: jest.fn().mockResolvedValue({ isTextBased: () => true, send: jest.fn().mockResolvedValue(message) }) } },
            deferReply: jest.fn().mockResolvedValue({}), editReply: jest.fn().mockRejectedValue(new Error('token expired'))
        };

        await expect(service.submitConfession(interaction, 0)).rejects.toThrow('token expired');
        expect(database.sqlite.prepare('SELECT author_id, status FROM confessions').get()).toEqual({ author_id: 'author1', status: 'published' });
    });

    test('rejects links, blocked phrases, muted authors, and cooldown replays', () => {
        service.setConfessionConfig('guild1', 'channel1');
        service.configureBlacklist('guild1', 'add', 'secret phrase', 'mod1');
        expect(() => service.validateConfessionText('guild1', 'user1', 'https://example.com')).toThrow('Links');
        expect(() => service.validateConfessionText('guild1', 'user1', 'my SECRET phrase here')).toThrow('blocked phrase');
        database.sqlite.prepare(`INSERT INTO confession_mutes (guild_id, user_id, muted_by, created_at) VALUES ('guild1','user2','mod1',1)`).run();
        expect(() => service.validateConfessionText('guild1', 'user2', 'hello')).toThrow('muted');
        database.sqlite.prepare(`INSERT INTO confessions (guild_id, number, channel_id, author_id, content, status, created_at)
            VALUES ('guild1',1,'channel1','user3','hello','published',99999)`).run();
        expect(() => service.validateConfessionText('guild1', 'user3', 'again')).toThrow('60 seconds');
    });

    test('binds poll votes to guild, channel, and message and rejects duplicates', async () => {
        const row = database.sqlite.prepare(`INSERT INTO community_polls
            (guild_id, channel_id, message_id, creator_id, question, options_json, status, created_at)
            VALUES ('guild1','channel1','message1','creator','Question?','["Yes","No"]','active',1) RETURNING id`).get();
        const interaction = {
            guildId: 'guild1', channelId: 'channel1', user: { id: 'user1', bot: false }, member: {},
            message: { id: 'message1', edit: jest.fn().mockResolvedValue({}) },
            deferReply: jest.fn().mockResolvedValue({}), editReply: jest.fn().mockResolvedValue({})
        };
        await service.vote(interaction, row.id, 0);
        await expect(service.vote(interaction, row.id, 1)).rejects.toThrow('already voted');
        expect(database.sqlite.prepare('SELECT option_index FROM community_poll_votes').get().option_index).toBe(0);
        await expect(service.vote({ ...interaction, user: { id: 'user2' }, message: { id: 'forged' } }, row.id, 0)).rejects.toThrow('stale');
    });

    test('publishes new polls with enabled controls', async () => {
        const message = { id: 'message1', url: 'https://discord.com/channels/guild1/channel1/message1' };
        const interaction = {
            guildId: 'guild1', channelId: 'channel1', user: { id: 'creator' },
            channel: { send: jest.fn().mockResolvedValue(message) },
            deferReply: jest.fn().mockResolvedValue({}), editReply: jest.fn().mockResolvedValue({})
        };

        const question = 'Q'.repeat(300);
        const poll = await service.createPoll(interaction, question, ['Yes', 'No'], null);

        expect(poll.status).toBe('active');
        expect(interaction.channel.send.mock.calls[0][0].embeds[0].data.description).toContain(question);
        expect(interaction.channel.send.mock.calls[0][0].components.flatMap(component => component.components)
            .every(button => button.data.disabled === false)).toBe(true);
    });

    test('keeps poll controls mapped when a published message cannot be deleted', async () => {
        const message = { id: 'message1', delete: jest.fn().mockRejectedValue(new Error('missing permission')) };
        const interaction = {
            guildId: 'guild1', channelId: 'channel1', user: { id: 'creator' },
            channel: { send: jest.fn().mockResolvedValue(message) }, deferReply: jest.fn().mockResolvedValue({})
        };
        const update = database.sqlite.prepare("UPDATE community_polls SET message_id = ?, status = 'active' WHERE id = ?");
        const run = update.run.bind(update);
        jest.spyOn(update, 'run').mockImplementationOnce(() => { throw new Error('database busy'); }).mockImplementation(run);
        jest.spyOn(database.sqlite, 'prepare').mockImplementation(sql => sql.startsWith('UPDATE community_polls SET message_id') ? update : database.sqlite.constructor.prototype.prepare.call(database.sqlite, sql));

        await expect(service.createPoll(interaction, 'Question?', ['Yes', 'No'], null)).rejects.toThrow('database busy');
        expect(database.sqlite.prepare('SELECT message_id, status FROM community_polls').get())
            .toEqual({ message_id: 'message1', status: 'active' });
    });

    test('recovers interrupted publications without discarding unresolved attribution', async () => {
        service.setConfessionConfig('guild1', 'channel1');
        database.sqlite.prepare(`INSERT INTO confessions (guild_id, number, channel_id, author_id, content, created_at)
            VALUES ('guild1',1,'channel1','author1','private',1)`).run();
        database.sqlite.prepare("UPDATE confession_configs SET next_number = 2 WHERE guild_id = 'guild1'").run();
        database.sqlite.prepare(`INSERT INTO community_polls (guild_id, channel_id, creator_id, question, options_json, created_at)
            VALUES ('guild1','channel1','creator','Question?','[\"Yes\",\"No\"]',1)`).run();
        database.sqlite.prepare(`INSERT INTO confessions (guild_id, number, channel_id, author_id, content, created_at)
            VALUES ('guild1',2,'channel1','author2','unresolved',2)`).run();
        database.sqlite.prepare("UPDATE confession_configs SET next_number = 3 WHERE guild_id = 'guild1'").run();
        const recent = new Map([
            ['message1', { id: 'message1', author: { id: 'bytebot' }, embeds: [{ title: 'Anonymous Confession #1' }],
                components: [{ components: [{ customId: 'community:cf:r:1' }, { customId: 'community:cf:g:1' }] }] }],
            ['message2', { id: 'message2', author: { id: 'bytebot' }, embeds: [{ description: '**Question?**\n\nresults' }],
                components: [{ components: [{ customId: 'community:poll:1:0' }, { customId: 'community:poll:1:1' }] }] }],
            ['forged', { id: 'forged', author: { id: 'another-bot' }, embeds: [{ title: 'Anonymous Confession #2' }],
                components: [{ components: [{ customId: 'community:cf:r:2' }, { customId: 'community:cf:g:2' }] }] }]
        ]);
        service.client = { user: { id: 'bytebot' }, guilds: { fetch: jest.fn().mockResolvedValue({ channels: { fetch: jest.fn()
            .mockResolvedValue({ messages: { fetch: jest.fn().mockImplementation(async () => recent) } }) } }) } };

        await service.reconcile();

        expect(database.sqlite.prepare('SELECT number, message_id, status FROM confessions ORDER BY number').all()).toEqual([
            { number: 1, message_id: 'message1', status: 'published' },
            { number: 2, message_id: null, status: 'pending' }
        ]);
        expect(database.sqlite.prepare('SELECT message_id, status FROM community_polls').get()).toEqual({ message_id: 'message2', status: 'active' });
        expect(service.confessionConfig('guild1').next_number).toBe(3);

        recent.set('message3', { id: 'message3', author: { id: 'bytebot' }, embeds: [{ title: 'Anonymous Confession #2' }],
            components: [{ components: [{ customId: 'community:cf:r:2' }, { customId: 'community:cf:g:2' }] }] });
        service.now = () => 160000;
        await service.reconcilePendingPublications();
        expect(database.sqlite.prepare('SELECT message_id, status FROM confessions WHERE number = 2').get())
            .toEqual({ message_id: 'message3', status: 'published' });
    });

    test('retries pending recovery after a database read failure', async () => {
        database.sqlite.prepare(`INSERT INTO confessions (guild_id, number, channel_id, author_id, content, created_at)
            VALUES ('guild1',1,'channel1','author1','private',1)`).run();
        const message = { id: 'message1', author: { id: 'bytebot' }, embeds: [{ title: 'Anonymous Confession #1' }],
            components: [{ components: [{ customId: 'community:cf:r:1' }, { customId: 'community:cf:g:1' }] }] };
        const channel = { messages: { fetch: async () => new Map([[message.id, message]]) } };
        service.client = { user: { id: 'bytebot' }, guilds: { fetch: async () => ({ channels: { fetch: async () => channel } }) } };
        const prepare = database.sqlite.prepare.bind(database.sqlite);
        jest.spyOn(database.sqlite, 'prepare').mockImplementationOnce(() => { throw new Error('database busy'); }).mockImplementation(prepare);

        await expect(service.reconcilePendingPublications()).rejects.toThrow('database busy');
        expect(service.reconciling).toBe(false);
        service.now = () => 160000;
        await service.reconcilePendingPublications();
        expect(database.sqlite.prepare('SELECT message_id, status FROM confessions').get())
            .toEqual({ message_id: 'message1', status: 'published' });
    });

    test('does not accept votes or render controls after a poll starts ending', async () => {
        const row = database.sqlite.prepare(`INSERT INTO community_polls
            (guild_id, channel_id, message_id, creator_id, question, options_json, status, created_at)
            VALUES ('guild1','channel1','message1','creator','Question?','["Yes","No"]','ending',1) RETURNING *`).get();
        const interaction = {
            guildId: 'guild1', channelId: 'channel1', user: { id: 'user1', bot: false }, member: {},
            message: { id: 'message1', edit: jest.fn() }
        };

        await expect(service.vote(interaction, row.id, 0)).rejects.toThrow('stale');
        expect(database.sqlite.prepare('SELECT COUNT(*) count FROM community_poll_votes').get().count).toBe(0);
        expect(service.pollPayload({ ...row, options: ['Yes', 'No'] }).components.flatMap(component => component.components)
            .every(button => button.data.disabled)).toBe(true);
    });

    test('a poll whose message is gone ends instead of retrying forever, and outages back off', async () => {
        const gone = database.sqlite.prepare(`INSERT INTO community_polls
            (guild_id, channel_id, message_id, creator_id, question, options_json, status, ends_at, created_at)
            VALUES ('guild1','channel1','gone','creator','Question?','["Yes","No"]','active',1,1) RETURNING id`).get();
        const flaky = database.sqlite.prepare(`INSERT INTO community_polls
            (guild_id, channel_id, message_id, creator_id, question, options_json, status, ends_at, created_at)
            VALUES ('guild1','channel1','flaky','creator','Question?','["Yes","No"]','active',1,1) RETURNING id`).get();
        const fetch = jest.fn(async id => {
            throw Object.assign(new Error(id === 'gone' ? 'Unknown Message' : 'Service Unavailable'), { code: id === 'gone' ? 10008 : 0 });
        });
        service.client = { guilds: { fetch: jest.fn().mockResolvedValue({ channels: { fetch: jest.fn().mockResolvedValue({ messages: { fetch } }) } }) } };

        await service.runDuePolls();
        await service.runDuePolls();

        expect(database.sqlite.prepare('SELECT status FROM community_polls WHERE id = ?').get(gone.id).status).toBe('ended');
        expect(database.sqlite.prepare('SELECT status FROM community_polls WHERE id = ?').get(flaky.id).status).toBe('active');
        expect(fetch.mock.calls.filter(([id]) => id === 'flaky')).toHaveLength(1);
    });

    test('polls in backoff do not crowd later due polls out of the batch', async () => {
        const insert = database.sqlite.prepare(`INSERT INTO community_polls
            (guild_id, channel_id, message_id, creator_id, question, options_json, status, ends_at, created_at)
            VALUES ('guild1','channel1',?,'creator','Question?','["Yes","No"]','active',?,1) RETURNING id`);
        for (let index = 0; index < 25; index++) {
            service.pollRetries.set(insert.get(`stuck${index}`, 1).id, { attempts: 3, at: Number.MAX_SAFE_INTEGER });
        }
        insert.get('later', 2);
        const fetch = jest.fn(async () => { throw Object.assign(new Error('Unknown Message'), { code: 10008 }); });
        service.client = { guilds: { fetch: jest.fn().mockResolvedValue({ channels: { fetch: jest.fn().mockResolvedValue({ messages: { fetch } }) } }) } };

        await service.runDuePolls();

        expect(fetch.mock.calls.map(([id]) => id)).toEqual(['later']);
    });

    test('claims and ends a timed poll once with durable results', async () => {
        const row = database.sqlite.prepare(`INSERT INTO community_polls
            (guild_id, channel_id, message_id, creator_id, question, options_json, status, ends_at, created_at)
            VALUES ('guild1','channel1','message1','creator','Question?','["Yes","No"]','active',99999,1) RETURNING id`).get();
        database.sqlite.prepare("INSERT INTO community_poll_votes VALUES (?, 'user1', 0, 1)").run(row.id);
        const message = { edit: jest.fn().mockResolvedValue({}) };
        const channel = { messages: { fetch: jest.fn().mockResolvedValue(message) } };
        service.client = { guilds: { fetch: jest.fn().mockResolvedValue({ channels: { fetch: jest.fn().mockResolvedValue(channel) } }) } };

        const ended = await service.finishPoll(row.id);
        const retry = await service.finishPoll(row.id);

        expect(ended.status).toBe('ended');
        expect(retry.status).toBe('ended');
        expect(message.edit).toHaveBeenCalledTimes(1);
        expect(message.edit.mock.calls[0][0].components.flatMap(component => component.components).every(button => button.data.disabled)).toBe(true);
    });

    test('enforces image-only after moderator and attachment exemptions', async () => {
        service.setImageOnly('guild1', 'channel1', true, 'mod1');
        const base = {
            guild: { id: 'guild1' }, channel: { id: 'channel1' }, author: { bot: false }, webhookId: null,
            attachments: new Map(), delete: jest.fn().mockResolvedValue({}),
            member: { permissionsIn: () => ({ has: () => false }) }
        };
        await expect(service.handleMessage(base)).resolves.toBe(true);
        expect(base.delete).toHaveBeenCalledTimes(1);
        await expect(service.handleMessage({ ...base, delete: jest.fn(), attachments: new Map([['file', {}]]) })).resolves.toBe(false);
        await expect(service.handleMessage({ ...base, delete: jest.fn(), member: { permissionsIn: () => ({ has: () => true }) } })).resolves.toBe(false);
        await expect(service.handleMessage({ ...base, delete: jest.fn(), system: true })).resolves.toBe(false);
    });

    test('requires source-channel visibility before resolving a message', async () => {
        const channel = { isTextBased: () => true, messages: { fetch: jest.fn() }, toString: () => '#private' };
        const interaction = {
            guildId: '1234567890123456', channel,
            guild: { channels: { fetch: jest.fn().mockResolvedValue(channel) } },
            member: { permissionsIn: () => ({ has: () => false }) }
        };

        await expect(service.resolveMessage(interaction, 'https://discord.com/channels/1234567890123456/2234567890123456/3234567890123456'))
            .rejects.toThrow('View Channel and Read Message History');
        expect(channel.messages.fetch).not.toHaveBeenCalled();
    });

    test('requires bot visibility before resolving a message', async () => {
        const channel = { isTextBased: () => true, messages: { fetch: jest.fn() }, toString: () => '#private' };
        const interaction = {
            guildId: '1234567890123456', channel,
            guild: {
                channels: { fetch: jest.fn().mockResolvedValue(channel) },
                members: { me: { permissionsIn: () => ({ has: () => false }) } }
            },
            member: { permissionsIn: () => ({ has: () => true }) }
        };

        await expect(service.resolveMessage(interaction, '3234567890123456')).rejects.toThrow('I need View Channel');
        expect(channel.messages.fetch).not.toHaveBeenCalled();
    });

    test('refreshes an incomplete member cache once before random selection', async () => {
        const cache = new Map([['bot', { user: { bot: true } }]]);
        const guild = { id: 'guild1', memberCount: 3, members: { cache, fetch: jest.fn(async () => {
            cache.set('one', { user: { bot: false }, id: 'one' });
            cache.set('two', { user: { bot: false }, id: 'two' });
            return cache;
        }) } };

        await expect(service.randomMember(guild)).resolves.toMatchObject({ id: 'two' });
        await service.randomMember(guild);
        expect(guild.members.fetch).toHaveBeenCalledTimes(1);
    });

    test('retries member refresh after a transient failure', async () => {
        service.randomInt = () => 0;
        const cache = new Map([['bot', { user: { bot: true } }]]);
        const guild = { id: 'guild1', memberCount: 2, members: { cache, fetch: jest.fn()
            .mockRejectedValueOnce(new Error('Discord unavailable'))
            .mockImplementationOnce(async () => {
                cache.set('one', { user: { bot: false }, id: 'one' });
                return cache;
            }) } };

        await expect(service.randomMember(guild)).rejects.toThrow('Discord unavailable');
        await expect(service.randomMember(guild)).resolves.toMatchObject({ id: 'one' });
        expect(guild.members.fetch).toHaveBeenCalledTimes(2);
    });

    test('keeps a published poll when acknowledgement fails', async () => {
        const message = { id: 'message1', url: 'https://discord.com/channels/guild1/channel1/message1' };
        const interaction = {
            guildId: 'guild1', channelId: 'channel1', user: { id: 'creator' },
            channel: { send: jest.fn().mockResolvedValue(message) },
            deferReply: jest.fn().mockResolvedValue({}), editReply: jest.fn().mockRejectedValue(new Error('token expired'))
        };

        await expect(service.createPoll(interaction, 'Question?', ['Yes', 'No'], null)).rejects.toThrow('token expired');
        expect(database.sqlite.prepare('SELECT status, message_id FROM community_polls').get()).toEqual({ status: 'active', message_id: 'message1' });
    });

    test('requires target-channel moderation permission to end another creator poll', async () => {
        database.sqlite.prepare(`INSERT INTO community_polls
            (guild_id, channel_id, message_id, creator_id, question, options_json, status, created_at)
            VALUES ('guild1','target','1234567890123456','creator','Question?','["Yes","No"]','active',1)`).run();
        const channel = {};
        const interaction = {
            guildId: 'guild1', user: { id: 'moderator' },
            guild: { channels: { fetch: jest.fn().mockResolvedValue(channel) } },
            member: { permissionsIn: () => ({ has: () => false }) }
        };

        await expect(service.endPoll(interaction, '1234567890123456')).rejects.toThrow('moderator in the poll channel');
    });

    test('accepts only one durable report per reporter and confession', async () => {
        database.sqlite.prepare(`INSERT INTO confessions
            (guild_id, number, channel_id, author_id, content, message_id, status, created_at)
            VALUES ('guild1',1,'channel1','author1','content','message1','published',1)`).run();
        const interaction = {
            guildId: 'guild1', user: { id: 'reporter1' },
            fields: { getTextInputValue: () => 'unsafe' },
            guild: { channels: { fetch: jest.fn() } },
            reply: jest.fn().mockResolvedValue({})
        };

        await service.submitConfessionReport(interaction, 1);
        expect(() => service.submitConfessionReport(interaction, 1)).toThrow('already reported');
        expect(database.sqlite.prepare("SELECT COUNT(*) count FROM moderation_logs WHERE action = 'CONFESSION_REPORT'").get().count).toBe(1);
        // A member's report must not tie the confession to its author anywhere a reporter or mod history could see.
        expect(database.sqlite.prepare("SELECT COUNT(*) count FROM moderation_logs WHERE target_id = 'author1'").get().count).toBe(0);
    });

    test('the mod log copy of a confession report hides the author', async () => {
        database.sqlite.prepare("INSERT INTO moderation_config (guild_id, log_channel_id) VALUES ('guild1', 'log1')").run();
        database.sqlite.prepare(`INSERT INTO confessions
            (guild_id, number, channel_id, author_id, content, message_id, status, created_at)
            VALUES ('guild1',1,'channel1','author1','content','message1','published',1)`).run();
        const send = jest.fn().mockResolvedValue({});
        const interaction = {
            guildId: 'guild1', user: { id: 'reporter1' },
            fields: { getTextInputValue: () => 'unsafe' },
            guild: { channels: { fetch: jest.fn().mockResolvedValue({ send }) } },
            reply: jest.fn().mockResolvedValue({})
        };

        await service.submitConfessionReport(interaction, 1);
        await new Promise(resolve => setImmediate(resolve));

        expect(send).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(send.mock.calls[0][0])).not.toContain('author1');
    });

    test('renders bounded quote PNGs and suppresses remote non-Discord avatars', async () => {
        const get = jest.spyOn(require('axios'), 'get').mockRejectedValue(new Error('offline'));
        const attachment = await service.quoteImage({
            id: 'message1', content: '<hello> @everyone', createdTimestamp: 1000,
            author: { username: 'Alice', displayAvatarURL: () => 'https://example.com/avatar.png' },
            member: { displayName: 'Alice & Bob' }
        });
        expect(Buffer.isBuffer(attachment.attachment)).toBe(true);
        expect(attachment.attachment.subarray(1, 4).toString()).toBe('PNG');
        expect(attachment.attachment.length).toBeLessThan(8_000_000);
        expect(get).not.toHaveBeenCalled();

        await service.quoteImage({
            id: 'message2', content: 'hello', createdTimestamp: 1000,
            author: { username: 'Alice', displayAvatarURL: () => 'https://cdn.discordapp.com/avatar.png' }
        });
        expect(get).toHaveBeenCalledWith('https://cdn.discordapp.com/avatar.png', expect.any(Object));
        get.mockRestore();
    });

    test('does not enable confession setup when panel publication fails', async () => {
        const { executeCommunityUtilityAdmin } = require('../src/utils/communityUtilityCommand');
        const channel = { id: 'channel1', send: jest.fn().mockRejectedValue(new Error('Discord unavailable')), toString: () => '#confessions' };
        const interaction = {
            guildId: 'guild1', guild: { members: { me: { permissionsIn: () => ({ has: () => true }) } } },
            user: { id: 'admin' }, memberPermissions: { has: () => true }, reply: jest.fn().mockResolvedValue({}),
            options: { getSubcommandGroup: () => 'confessions', getSubcommand: () => 'setup', getChannel: () => channel }
        };

        await executeCommunityUtilityAdmin(interaction, { communityUtilityService: service });

        expect(service.confessionConfig('guild1')).toBeUndefined();
        expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Discord unavailable' }));
    });

    test('allows unmute all with Manage Messages in every confession channel', async () => {
        const { executeCommunityUtilityAdmin } = require('../src/utils/communityUtilityCommand');
        service.setConfessionConfig('guild1', 'channel1');
        const channel = { toString: () => '#confessions' };
        const interaction = {
            guildId: 'guild1', guild: { channels: { fetch: jest.fn().mockResolvedValue(channel) } },
            user: { id: 'moderator' }, memberPermissions: { has: () => false },
            member: { permissionsIn: () => ({ has: permission => permission === PermissionFlagsBits.ManageMessages }) },
            reply: jest.fn().mockResolvedValue({}),
            options: {
                getSubcommandGroup: () => 'confessions', getSubcommand: () => 'unmute', getBoolean: () => true, getInteger: () => null
            }
        };

        await executeCommunityUtilityAdmin(interaction, { communityUtilityService: service });

        expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Removed 0 confession mutes.' }));
    });

    test('purges every private community record for a departed guild', () => {
        service.setConfessionConfig('guild1', 'channel1');
        service.configureBlacklist('guild1', 'add', 'blocked', 'mod1');
        service.setImageOnly('guild1', 'channel1', true, 'mod1');
        database.sqlite.prepare(`INSERT INTO community_polls
            (guild_id, channel_id, creator_id, question, options_json, created_at) VALUES ('guild1','channel1','user1','Q','["Y","N"]',1)`).run();
        service.purgeGuild('guild1');
        for (const table of ['confession_configs', 'confession_blacklist', 'community_polls', 'image_only_channels']) {
            expect(database.sqlite.prepare(`SELECT COUNT(*) count FROM ${table}`).get().count).toBe(0);
        }
    });
});

describe('community administration native permissions', () => {
    test('does not let ByteBot RBAC substitute for Manage Threads', async () => {
        jest.resetModules();
        const { executeCommunityUtilityAdmin } = require('../src/utils/communityUtilityCommand');
        const thread = { isThread: () => true, setLocked: jest.fn(), guild: {}, toString: () => '#thread' };
        const reply = jest.fn().mockResolvedValue({});
        const interaction = {
            guildId: 'guild1', guild: { members: { me: { permissionsIn: () => ({ has: () => true }) } } },
            channel: thread, user: { id: 'user1', tag: 'User' }, memberPermissions: { has: () => false }, reply,
            options: { getSubcommandGroup: () => 'thread', getSubcommand: () => 'lock', getChannel: () => null, getString: () => null }
        };
        await executeCommunityUtilityAdmin(interaction, { communityUtilityService: {} });
        expect(thread.setLocked).not.toHaveBeenCalled();
        expect(reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('real Discord Manage Threads') }));
    });

    test('applies a thread action only when caller and bot have Manage Threads', async () => {
        jest.resetModules();
        const { executeCommunityUtilityAdmin } = require('../src/utils/communityUtilityCommand');
        const thread = { name: 'help', isThread: () => true, setLocked: jest.fn().mockResolvedValue({}), toString: () => '#help' };
        const interaction = {
            guildId: 'guild1', guild: { members: { me: { permissionsIn: () => ({ has: permission => permission === PermissionFlagsBits.ManageThreads }) } } },
            channel: thread, user: { id: 'mod1', tag: 'Mod' }, member: { permissionsIn: () => ({ has: permission => permission === PermissionFlagsBits.ManageThreads }) },
            reply: jest.fn().mockResolvedValue({}),
            options: { getSubcommandGroup: () => 'thread', getSubcommand: () => 'lock', getChannel: () => null, getString: () => null }
        };
        await executeCommunityUtilityAdmin(interaction, { communityUtilityService: {} });
        expect(thread.setLocked).toHaveBeenCalledWith(true, 'Thread lock by Mod');
    });

    test('uses target-channel permissions for confession attribution', async () => {
        jest.resetModules();
        const { executeCommunityUtilityAdmin } = require('../src/utils/communityUtilityCommand');
        const service = {
            confessionByNumber: jest.fn(() => ({ number: 1, channel_id: 'private', author_id: 'author' })),
            muteConfessionAuthor: jest.fn()
        };
        const interaction = {
            guildId: 'guild1', guild: { channels: { fetch: jest.fn().mockResolvedValue({ toString: () => '#private' }) } },
            user: { id: 'mod1' }, member: { permissionsIn: () => ({ has: () => false }) }, reply: jest.fn().mockResolvedValue({}),
            options: {
                getSubcommandGroup: () => 'confessions', getSubcommand: () => 'mute', getInteger: () => 1, getString: () => null
            }
        };

        await executeCommunityUtilityAdmin(interaction, { communityUtilityService: service });

        expect(service.muteConfessionAuthor).not.toHaveBeenCalled();
        expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('in #private') }));
    });

    test('passes the audit reason inside solved thread edits', async () => {
        jest.resetModules();
        const { executeCommunityUtilityAdmin } = require('../src/utils/communityUtilityCommand');
        const thread = { name: 'help', isThread: () => true, edit: jest.fn().mockResolvedValue({}), toString: () => '#help' };
        const interaction = {
            guildId: 'guild1', guild: { members: { me: { permissionsIn: () => ({ has: () => true }) } } },
            channel: thread, user: { id: 'mod1', tag: 'Mod' }, member: { permissionsIn: () => ({ has: () => true }) },
            reply: jest.fn().mockResolvedValue({}),
            options: { getSubcommandGroup: () => 'thread', getSubcommand: () => 'solved', getChannel: () => null, getString: () => 'Resolved duplicate' }
        };

        await executeCommunityUtilityAdmin(interaction, { communityUtilityService: {} });

        expect(thread.edit).toHaveBeenCalledWith({ locked: true, archived: true, reason: 'Resolved duplicate' });
    });

    test('edits an acknowledged response when thread deletion fails', async () => {
        jest.resetModules();
        const { executeCommunityUtilityAdmin } = require('../src/utils/communityUtilityCommand');
        const thread = { name: 'help', isThread: () => true, delete: jest.fn().mockRejectedValue(new Error('Discord denied deletion')), toString: () => '#help' };
        const interaction = {
            guildId: 'guild1', guild: { members: { me: { permissionsIn: () => ({ has: () => true }) } } },
            channel: thread, user: { id: 'mod1', tag: 'Mod' }, member: { permissionsIn: () => ({ has: () => true }) },
            replied: false, editReply: jest.fn().mockResolvedValue({}),
            options: {
                getSubcommandGroup: () => 'thread', getSubcommand: () => 'delete', getChannel: () => null,
                getString: () => null, getBoolean: () => true
            }
        };
        interaction.reply = jest.fn(async () => { interaction.replied = true; });

        await executeCommunityUtilityAdmin(interaction, { communityUtilityService: {} });

        expect(interaction.reply).toHaveBeenCalledTimes(1);
        expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Discord denied deletion' }));
    });
});
