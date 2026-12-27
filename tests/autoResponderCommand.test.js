const fs = require('fs');
const os = require('os');
const path = require('path');
const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');

describe('/autoresponder', () => {
    let tempDir;
    let database;
    let command;
    let service;
    let createAutoResponder;

    beforeEach(async () => {
        jest.resetModules();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bytebot-autoresponder-'));
        process.env.DATABASE_URL = path.join(tempDir, 'sqlite.db');
        database = require('../src/database');
        await database.runMigrations();
        const AutoResponderService = require('../src/services/autoResponderService');
        createAutoResponder = AutoResponderService.createAutoResponder;
        service = new AutoResponderService({});
        command = require('../src/commands/administration/autoresponder');
    });

    afterEach(async () => {
        await service.cleanup();
        database.sqlite.close();
        delete process.env.DATABASE_URL;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const responder = values => createAutoResponder({ guildId: 'guild1', trigger: 'hello', response: 'Hi', creatorId: 'old', ...values });
    const stored = id => database.sqlite.prepare('SELECT * FROM auto_responses WHERE id = ?').get(id);
    const count = () => database.sqlite.prepare('SELECT COUNT(*) FROM auto_responses').pluck().get();

    // Runs a subcommand and returns the reply.
    async function run(action, values = {}, userId = 'admin1') {
        const option = name => values[name] ?? null;
        const interaction = {
            guild: { id: 'guild1', ownerId: 'owner1' }, user: { id: userId },
            member: { id: userId, permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild) },
            options: { getSubcommand: () => action, getString: option, getInteger: option, getBoolean: option, getChannel: option, getRole: option },
            editReply: jest.fn().mockResolvedValue({ createMessageComponentCollector: () => ({ on: jest.fn() }) })
        };
        await command.execute(interaction, { autoResponderService: service });
        return interaction.editReply.mock.calls[0][0];
    }

    async function suggestions(focused) {
        const respond = jest.fn();
        await command.autocomplete({ guild: { id: 'guild1' }, options: { getFocused: () => focused }, respond });
        return respond.mock.calls[0][0];
    }

    async function responds(channelId, roleIds = []) {
        const send = jest.fn().mockResolvedValue({ id: 'sent' });
        await service.checkMessage({
            guild: { id: 'guild1', name: 'Guild', roles: { cache: new Map() } }, content: 'hello', author: { id: 'user1', username: 'User' },
            member: { roles: { cache: new Map(roleIds.map(id => [id, {}])) } }, channel: { id: channelId, send }
        });
        return send.mock.calls.length > 0;
    }

    test('add combines the options of both old commands', async () => {
        await run('add', {
            trigger: 'hel*', response: 'Hi', match_type: 'wildcard', cooldown: 5, channel: { id: 'c1' }, role: { id: 'r1' },
            reply: true, delete: true, self_destruct: 10, mentions: 'users'
        });
        expect(stored(1)).toEqual(expect.objectContaining({
            match_type: 'wildcard', cooldown: 5, channel_ids: '["c1"]', role_ids: '["r1"]',
            reply: 1, delete_trigger: 1, self_destruct_seconds: 10, mention_policy: 'users', enabled: 1
        }));
    });

    test('regex triggers stay limited to developers', async () => {
        const config = require('../src/utils/config');
        config.developers = ['dev1'];
        const add = { trigger: '^a', response: 'Hi', match_type: 'regex' };
        expect((await run('add', add)).content).toContain('restricted to bot developers');
        expect((await run('add', { ...add, trigger: '(' }, 'dev1')).content).toContain('invalid');
        expect(count()).toBe(0);
        await run('add', add, 'dev1');
        expect(count()).toBe(1);
    });

    test('a trigger can repeat for another channel but not for the same scope', async () => {
        responder({ channelId: 'c1' });
        const add = channel => run('add', { trigger: 'hello', response: 'Hi', channel: { id: channel } });
        expect((await add('c1')).content).toContain('already has an auto-responder (#1)');
        await add('c2');
        expect(count()).toBe(2);

        expect((await run('remove', { trigger: 'hello' })).content).toContain('#1, #2');
        expect(count()).toBe(2);
        await run('remove', { trigger: '#2' });
        expect(stored(1)).toBeDefined();
        expect(stored(2)).toBeUndefined();
    });

    test('IDs from another server are never matched', async () => {
        const other = responder({ guildId: 'guild2' });
        expect((await run('remove', { trigger: `#${other.id}` })).content).toBe('That auto-responder does not exist.');
        expect(await suggestions('')).toEqual([]);
        expect(stored(other.id)).toBeDefined();
    });

    test('responders limited by the old /autorespond keep their limits and can be edited', async () => {
        const { id } = responder({ channelId: 'c1', requireRoleId: 'r1', cooldown: 0 });
        expect((await run('channels-list', { trigger: 'hello' })).content).toBe('<#c1>');
        await run('channels-add', { trigger: 'hello', channel: { id: 'c2' } });
        // A booster role is fine here: it only decides who can trigger the responder.
        await run('roles-add', { trigger: 'hello', role: { id: 'r2', managed: true, editable: false } });
        expect(stored(id)).toEqual(expect.objectContaining({ channel_id: null, channel_ids: '["c1","c2"]', require_role_id: null, role_ids: '["r1","r2"]' }));

        expect(await responds('c1', ['r1'])).toBe(true);
        expect(await responds('c2', ['r2'])).toBe(true);
        expect(await responds('c3', ['r1'])).toBe(false);
        expect(await responds('c1')).toBe(false);

        await run('channels-remove', { trigger: 'hello', channel: { id: 'c1' } });
        expect(stored(id).channel_ids).toBe('["c2"]');
    });

    test('suggestions fit Discord limits and match by trigger or ID', async () => {
        for (let index = 0; index < 30; index++) responder({ trigger: `${index}`.padEnd(100, 'x') });
        responder({ trigger: 'needle' });
        const all = await suggestions('');
        expect(all).toHaveLength(25);
        expect(all.every(choice => choice.name.length <= 100)).toBe(true);
        expect((await suggestions('NEED')).map(choice => choice.value)).toEqual(['#31']);
        expect((await suggestions('#31')).map(choice => choice.value)).toEqual(['#31']);
    });

    test('the list is private, paged and fits an embed even with the longest responders', async () => {
        const ids = JSON.stringify(Array.from({ length: 3 }, () => '1'.repeat(20)));
        for (let index = 0; index < 10; index++) {
            responder({ trigger: 'x'.repeat(100), response: 'y'.repeat(2000), channelIds: ids, roleIds: ids, reply: true, deleteTrigger: true, selfDestructSeconds: 60, mentionPolicy: 'everyone' });
        }
        const { embeds: [embed], components } = await run('list');
        expect(embed.data.description.length).toBeLessThanOrEqual(4096);
        expect(embed.data.footer.text).toContain('10/500');
        expect(components).toHaveLength(1);
        expect(command.deferEphemeral).toBe(true);
    });

    test('clear needs confirmation and only touches this server', async () => {
        responder();
        responder({ guildId: 'guild2' });
        await run('clear', { confirm: false });
        expect(count()).toBe(2);
        await run('clear', { confirm: true });
        expect(count()).toBe(1);
    });
});
