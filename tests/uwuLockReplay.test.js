const fs = require('fs');
const os = require('os');
const path = require('path');
const { Collection, MessageType } = require('discord.js');

function createMessage(overrides = {}) {
    const replay = { delete: jest.fn() };
    const webhook = {
        name: 'ByteBot UwU Lock',
        owner: { id: 'bot1' },
        send: jest.fn().mockResolvedValue(replay),
        deleteMessage: jest.fn().mockResolvedValue(undefined)
    };
    const channel = {
        id: 'channel1',
        isThread: jest.fn().mockReturnValue(false),
        permissionsFor: jest.fn().mockReturnValue({ has: jest.fn().mockReturnValue(true) }),
        fetchWebhooks: jest.fn().mockResolvedValue(new Collection([['webhook1', webhook]])),
        createWebhook: jest.fn()
    };
    const message = {
        id: 'message1',
        type: MessageType.Default,
        content: 'Really <@999>',
        system: false,
        webhookId: null,
        deletable: true,
        reference: null,
        poll: null,
        components: [],
        stickers: new Collection(),
        attachments: new Collection(),
        author: {
            id: 'user1',
            bot: false,
            username: 'Member',
            displayAvatarURL: jest.fn().mockReturnValue('https://example.com/avatar.png')
        },
        member: { displayName: 'Visible Member' },
        guild: { id: 'guild1', members: { me: { id: 'bot1' } } },
        channel,
        channelId: channel.id,
        client: { user: { id: 'bot1' } },
        delete: jest.fn(),
        ...overrides
    };

    return { message, webhook, replay };
}

const PROTECT_SQL = "INSERT OR REPLACE INTO uwu_lock_members (guild_id, user_id, state) VALUES ('guild1', 'user1', 'protected')";

describe('UwU Lock message replay', () => {
    let tempDir;
    let database;
    let messageCreate;

    beforeEach(async () => {
        jest.resetModules();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bytebot-uwu-replay-'));
        process.env.DATABASE_URL = path.join(tempDir, 'sqlite.db');
        database = require('../src/database');
        await database.runMigrations();
        database.sqlite.prepare(`
            INSERT INTO uwu_lock_members (guild_id, user_id, state)
            VALUES ('guild1', 'user1', 'target')
        `).run();
        messageCreate = require('../src/events/messageCreate');
    });

    afterEach(() => {
        database.sqlite.close();
        delete process.env.DATABASE_URL;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('sends a mention-safe replay before deleting the original', async () => {
        const { message, webhook } = createMessage();

        await messageCreate.execute(message, {});

        expect(webhook.send).toHaveBeenCalledWith({
            content: 'Weawwy <@999>',
            username: 'Visible Member',
            avatarURL: 'https://example.com/avatar.png',
            allowedMentions: { parse: [], repliedUser: false }
        });
        expect(message.delete).toHaveBeenCalledTimes(1);
        expect(webhook.send.mock.invocationCallOrder[0]).toBeLessThan(
            message.delete.mock.invocationCallOrder[0]
        );
    });

    test('never replays webhook messages or members from another guild', async () => {
        const webhookMessage = createMessage();
        webhookMessage.message.webhookId = 'existing-webhook';
        await messageCreate.execute(webhookMessage.message, {});
        expect(webhookMessage.webhook.send).not.toHaveBeenCalled();

        const otherGuild = createMessage();
        otherGuild.message.guild.id = 'guild2';
        await messageCreate.execute(otherGuild.message, {});
        expect(otherGuild.webhook.send).not.toHaveBeenCalled();

        const owner = createMessage();
        owner.message.guild.ownerId = 'user1';
        await messageCreate.execute(owner.message, {});
        expect(owner.webhook.send).not.toHaveBeenCalled();

        database.sqlite.prepare("UPDATE uwu_lock_members SET state = 'protected' WHERE user_id = 'user1'").run();
        const protectedMember = createMessage();
        await messageCreate.execute(protectedMember.message, {});
        expect(protectedMember.webhook.send).not.toHaveBeenCalled();
    });

    test('keeps the original when replay delivery fails', async () => {
        const { message, webhook } = createMessage();
        webhook.send.mockRejectedValue(new Error('send failed'));

        await messageCreate.execute(message, {});

        expect(webhook.send).toHaveBeenCalledTimes(1);
        expect(message.delete).not.toHaveBeenCalled();
    });

    test('uses updated settings after a guild has already handled messages', async () => {
        const { setUwuLockState, removeUwuLockState, setUwuRoulette } = require('../src/utils/uwuLockUtil');
        const { message, webhook } = createMessage();
        await messageCreate.execute(message, {});
        expect(webhook.send).toHaveBeenCalledTimes(1);

        setUwuLockState('guild1', 'user1', 'protected');
        setUwuRoulette('guild1', 100);
        await messageCreate.execute(message, {});
        expect(webhook.send).toHaveBeenCalledTimes(1);

        removeUwuLockState('guild1', 'user1', 'protected');
        await messageCreate.execute(message, {});
        expect(webhook.send).toHaveBeenCalledTimes(2);

        setUwuRoulette('guild1', 0);
        await messageCreate.execute(message, {});
        expect(webhook.send).toHaveBeenCalledTimes(2);
    });

    test('rechecks a cached target protected directly in the database', async () => {
        const first = createMessage();
        await messageCreate.execute(first.message, {});
        expect(first.webhook.send).toHaveBeenCalledTimes(1);

        database.sqlite.prepare("UPDATE uwu_lock_members SET state = 'protected' WHERE user_id = 'user1'").run();
        const protectedMember = createMessage();
        await messageCreate.execute(protectedMember.message, {});
        expect(protectedMember.webhook.send).not.toHaveBeenCalled();
        expect(protectedMember.message.delete).not.toHaveBeenCalled();
    });

    test('rechecks a cached target removed directly from the database', async () => {
        await messageCreate.execute(createMessage().message, {});
        database.sqlite.prepare('DELETE FROM uwu_lock_members').run();
        const removed = createMessage();
        await messageCreate.execute(removed.message, {});
        expect(removed.webhook.send).not.toHaveBeenCalled();
        expect(removed.message.delete).not.toHaveBeenCalled();
    });

    test('rechecks a roulette-selected member protected by another writer', async () => {
        const { setUwuRoulette, removeUwuLockState } = require('../src/utils/uwuLockUtil');
        removeUwuLockState('guild1', 'user1', 'target');
        setUwuRoulette('guild1', 100);
        const first = createMessage();
        await messageCreate.execute(first.message, {});
        expect(first.webhook.send).toHaveBeenCalledTimes(1);

        database.sqlite.prepare(`
            INSERT INTO uwu_lock_members (guild_id, user_id, state) VALUES ('guild1', 'user1', 'protected')
        `).run();
        const protectedMember = createMessage();
        await messageCreate.execute(protectedMember.message, {});
        expect(protectedMember.webhook.send).not.toHaveBeenCalled();
        expect(protectedMember.message.delete).not.toHaveBeenCalled();
    });

    test('skips replay and delete when the target is protected during the webhook lookup', async () => {
        const { message, webhook } = createMessage();
        const lookup = message.channel.fetchWebhooks;
        message.channel.fetchWebhooks = jest.fn().mockImplementation(async () => {
            database.sqlite.prepare("UPDATE uwu_lock_members SET state = 'protected' WHERE user_id = 'user1'").run();
            return lookup();
        });

        await messageCreate.execute(message, {});

        expect(message.channel.fetchWebhooks).toHaveBeenCalledTimes(1);
        expect(webhook.send).not.toHaveBeenCalled();
        expect(message.delete).not.toHaveBeenCalled();
    });

    test('skips replay and delete when a roulette pick is protected during the webhook lookup', async () => {
        const { setUwuRoulette, removeUwuLockState } = require('../src/utils/uwuLockUtil');
        removeUwuLockState('guild1', 'user1', 'target');
        setUwuRoulette('guild1', 100);
        const { message, webhook } = createMessage();
        const lookup = message.channel.fetchWebhooks;
        message.channel.fetchWebhooks = jest.fn().mockImplementation(async () => {
            database.sqlite.prepare(`
                INSERT INTO uwu_lock_members (guild_id, user_id, state) VALUES ('guild1', 'user1', 'protected')
            `).run();
            return lookup();
        });

        await messageCreate.execute(message, {});

        expect(webhook.send).not.toHaveBeenCalled();
        expect(message.delete).not.toHaveBeenCalled();
    });

    test('keeps the original and removes the replay when a cached target is protected during send', async () => {
        const { message, webhook, replay } = createMessage();
        webhook.send.mockImplementation(async () => {
            database.sqlite.prepare(PROTECT_SQL).run();
            return replay;
        });

        const handled = await require('../src/utils/uwuLockUtil').handleUwuLockMessage(message);

        expect(webhook.send).toHaveBeenCalledTimes(1);
        expect(message.delete).not.toHaveBeenCalled();
        expect(webhook.deleteMessage).toHaveBeenCalledWith(replay, undefined);
        expect(handled).toBe(false);
    });

    test('keeps the original and removes the replay when a roulette pick is protected during send', async () => {
        const { setUwuRoulette, removeUwuLockState } = require('../src/utils/uwuLockUtil');
        removeUwuLockState('guild1', 'user1', 'target');
        setUwuRoulette('guild1', 100);
        const { message, webhook, replay } = createMessage();
        webhook.send.mockImplementation(async () => {
            database.sqlite.prepare(PROTECT_SQL).run();
            return replay;
        });

        await messageCreate.execute(message, {});

        expect(webhook.send).toHaveBeenCalledTimes(1);
        expect(message.delete).not.toHaveBeenCalled();
        expect(webhook.deleteMessage).toHaveBeenCalledWith(replay, undefined);
    });

    test('logs and swallows a failed replay cleanup after a mid-send protect', async () => {
        const logger = require('../src/utils/logger');
        const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
        const { message, webhook, replay } = createMessage();
        webhook.send.mockImplementation(async () => {
            database.sqlite.prepare(PROTECT_SQL).run();
            return replay;
        });
        webhook.deleteMessage.mockRejectedValue(new Error('cleanup failed'));

        await expect(messageCreate.execute(message, {})).resolves.not.toThrow();

        expect(message.delete).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('cleanup failed'));
        warn.mockRestore();
    });

    test('lets a protected member continue through the pipeline when the webhook lookup fails', async () => {
        await messageCreate.execute(createMessage().message, {});
        database.sqlite.prepare(PROTECT_SQL).run();
        const { message, webhook } = createMessage();
        message.channel.fetchWebhooks.mockRejectedValue(new Error('lookup failed'));

        const handled = await require('../src/utils/uwuLockUtil').handleUwuLockMessage(message);

        expect(webhook.send).not.toHaveBeenCalled();
        expect(message.delete).not.toHaveBeenCalled();
        expect(handled).toBe(false);
    });

    test('a cached target whose row was removed falls back to roulette', async () => {
        const { setUwuRoulette } = require('../src/utils/uwuLockUtil');
        await messageCreate.execute(createMessage().message, {});
        database.sqlite.prepare('DELETE FROM uwu_lock_members').run();
        setUwuRoulette('guild1', 100);
        const replayed = createMessage();
        await messageCreate.execute(replayed.message, {});
        expect(replayed.webhook.send).toHaveBeenCalledTimes(1);
        expect(replayed.message.delete).toHaveBeenCalledTimes(1);
    });

    test('deletes the replay when deleting the original fails', async () => {
        const { message, replay } = createMessage();
        message.delete.mockRejectedValue(new Error('delete failed'));
        message.channel.messages = { fetch: jest.fn().mockResolvedValue(message) };

        await messageCreate.execute(message, {});

        expect(message.channel.messages.fetch).toHaveBeenCalledWith({
            message: 'message1',
            force: true
        });
        expect(replay.delete).toHaveBeenCalledTimes(1);
    });

    test('keeps the replay when a failed delete leaves the original state unknown', async () => {
        const { message, replay } = createMessage();
        message.delete.mockRejectedValue(new Error('connection lost'));
        message.channel.messages = { fetch: jest.fn().mockRejectedValue(new Error('connection lost')) };

        await messageCreate.execute(message, {});

        expect(replay.delete).not.toHaveBeenCalled();
    });

    test('replays bounded attachments and leaves unsupported payloads untouched', async () => {
        const supported = createMessage();
        supported.message.attachments.set('file1', {
            url: 'https://cdn.example.com/file.png',
            name: 'file.png',
            size: 1024
        });
        await messageCreate.execute(supported.message, {});
        expect(supported.webhook.send.mock.calls[0][0].files).toEqual([{
            attachment: 'https://cdn.example.com/file.png',
            name: 'file.png'
        }]);

        const oversized = createMessage();
        oversized.message.attachments.set('file1', {
            url: 'https://cdn.example.com/large.bin',
            name: 'large.bin',
            size: 8 * 1024 * 1024 + 1
        });
        await messageCreate.execute(oversized.message, {});
        expect(oversized.webhook.send).not.toHaveBeenCalled();
        expect(oversized.message.delete).not.toHaveBeenCalled();

        const reply = createMessage();
        reply.message.reference = { messageId: 'original' };
        await messageCreate.execute(reply.message, {});
        expect(reply.webhook.send).not.toHaveBeenCalled();
        expect(reply.message.delete).not.toHaveBeenCalled();
    });

    test('leaves the original untouched when required bot permissions are missing', async () => {
        const { message, webhook } = createMessage();
        message.channel.permissionsFor.mockReturnValue({ has: jest.fn().mockReturnValue(false) });

        await messageCreate.execute(message, {});

        expect(webhook.send).not.toHaveBeenCalled();
        expect(message.delete).not.toHaveBeenCalled();
    });

    test('creates the channel webhook lazily when ByteBot does not have one', async () => {
        const { message, webhook } = createMessage();
        message.channel.fetchWebhooks.mockResolvedValue(new Collection());
        message.channel.createWebhook.mockResolvedValue(webhook);

        await messageCreate.execute(message, {});

        expect(message.channel.createWebhook).toHaveBeenCalledWith({
            name: 'ByteBot UwU Lock',
            reason: 'UwU Lock message replay'
        });
        expect(webhook.send).toHaveBeenCalledTimes(1);
    });

    test('concurrent first messages create only one channel webhook', async () => {
        const first = createMessage({ id: 'message1' });
        const second = createMessage({ id: 'message2' });
        second.message.channel = first.message.channel;
        second.message.channelId = first.message.channel.id;
        first.message.channel.fetchWebhooks.mockResolvedValue(new Collection());
        first.message.channel.createWebhook.mockResolvedValue(first.webhook);

        await Promise.all([messageCreate.execute(first.message, {}), messageCreate.execute(second.message, {})]);

        expect(first.message.channel.fetchWebhooks).toHaveBeenCalledTimes(1);
        expect(first.message.channel.createWebhook).toHaveBeenCalledTimes(1);
        expect(first.webhook.send).toHaveBeenCalledTimes(2);
    });

    test('routes thread replays through the parent channel webhook', async () => {
        const { message, webhook } = createMessage();
        const parent = message.channel;
        const thread = {
            id: 'thread1',
            parent,
            isThread: jest.fn().mockReturnValue(true),
            permissionsFor: jest.fn().mockReturnValue({ has: jest.fn().mockReturnValue(true) })
        };
        message.channel = thread;
        message.channelId = thread.id;

        await messageCreate.execute(message, {});

        expect(parent.fetchWebhooks).toHaveBeenCalledTimes(1);
        expect(webhook.send.mock.calls[0][0].threadId).toBe('thread1');
        expect(message.delete).toHaveBeenCalledTimes(1);
    });

    test('roulette applies its percentage ceiling and throttles busy channels', async () => {
        database.sqlite.prepare("DELETE FROM uwu_lock_members").run();
        database.sqlite.prepare("INSERT INTO uwu_roulette_configs (guild_id, percentage, updated_at) VALUES ('guild1', 100, 1)").run();

        const attempts = [];
        for (let index = 0; index < 11; index++) {
            const attempt = createMessage({ id: `message${index}` });
            attempts.push(attempt);
            await messageCreate.execute(attempt.message, {});
        }

        expect(attempts.filter(attempt => attempt.webhook.send.mock.calls.length).length).toBe(10);
        expect(attempts[10].message.delete).not.toHaveBeenCalled();
    });
});
