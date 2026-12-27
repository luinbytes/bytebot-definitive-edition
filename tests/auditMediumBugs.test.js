// Regressions for the medium severity bugs from the December 2026 audit. Discord is faked, SQLite and the bot code are real.
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { ChannelType, Collection, Embed, OverwriteType, PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const sharp = require('sharp');
const fakes = require('./helpers/discordFakes');

const { all, none, makeGuild, makeMember, makeClient, dispatch, rendered } = fakes;

describe('December 2026 audit regressions, medium severity', () => {
    let tempDir;
    let database;
    let sqlite;
    let guild;

    beforeEach(async () => {
        jest.resetModules();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bytebot-audit-'));
        process.env.DATABASE_URL = path.join(tempDir, 'sqlite.db');
        database = require('../src/database');
        await database.runMigrations();
        sqlite = database.sqlite;
        guild = makeGuild();
        sqlite.prepare("INSERT INTO guilds (id) VALUES ('guild1')").run();
    });

    afterEach(async () => {
        await require('../src/services/automodService').cleanup();
        require('../src/services/antiraidService').clearWindows();
        sqlite.close();
        delete process.env.DATABASE_URL;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const makeMessage = (...args) => fakes.makeMessage(guild, ...args);
    const makeInteraction = (...args) => fakes.makeInteraction(guild, ...args);
    const makeRole = (id, position = 1, extra = {}) => {
        const role = {
            id, name: id, position, managed: false, editable: true, permissions: new PermissionsBitField(0n), guild,
            comparePositionTo: other => position - other.position, toString: () => `<@&${id}>`, ...extra
        };
        guild.roles.cache.set(id, role);
        return role;
    };
    const compare = member => {
        member.roles.highest.comparePositionTo = other => member.roles.highest.position - other.position;
        return member;
    };

    describe('backups', () => {
        test('a saved role above ByteBot is left alone instead of refusing the whole restore', async () => {
            const { GuildBackupService } = require('../src/services/guildBackupService');
            const backups = new GuildBackupService({ sqlite, sleep: async () => {} });
            guild.members.me.roles.highest.position = 20;
            guild.ownerId = 'admin1';
            guild.members.cache.set('admin1', makeMember('admin1', guild, { permissions: all, position: 50 }));
            makeRole('above', 30, { editable: false, edit: jest.fn(), delete: jest.fn() });
            const gone = makeRole('gone', 5);
            const backup = backups.create({ guild, creatorId: 'admin1', name: 'Roles' });
            guild.roles.cache.delete(gone.id);
            guild.roles.create.mockResolvedValue({ id: 'recreated' });

            for (const mode of ['merge', 'destructive']) {
                const result = await backups.restore({ guild, creatorId: 'admin1', id: backup.id, mode, sections: ['roles'], confirmed: true });
                expect(result).toMatchObject({ created: { roles: 1 }, failures: [] });
            }
            expect(guild.roles.cache.get('above').edit).not.toHaveBeenCalled();
            expect(guild.roles.cache.get('above').delete).not.toHaveBeenCalled();
        });
    });

    describe('moderation', () => {
        test('a link preview or a pin is not logged as an edit', async () => {
            const { Events } = require('discord.js');
            const handler = require('../src/events/eventLogging');
            const log = jest.fn(async () => {});
            const update = (before, after) => handler.execute(Events.MessageUpdate, { id: 'm', guild, editedTimestamp: before },
                { id: 'm', guild, content: 'x', editedTimestamp: after, author: { id: 'u' } }, { eventLoggingService: { log } });
            await update(null, null);
            await update(5, 5);
            expect(log).not.toHaveBeenCalled();
            await update(null, 5);
            expect(log).toHaveBeenCalledTimes(1);
        });

        test('a refused hub command says why after it has already deferred', async () => {
            const { executeAliasCommand } = require('../src/utils/commandAlias');
            const command = require('../src/commands/moderation/clear');
            const interaction = makeInteraction('mod', { member: makeMember('user1', guild) });
            await interaction.deferReply();
            await executeAliasCommand(interaction, makeClient([command]), { commandName: 'clear' });
            expect(rendered(interaction.editReply)).toContain('Insufficient Permissions');
            expect(interaction.reply).not.toHaveBeenCalled();
        });

        test('clear only takes messages sent before its own reply', async () => {
            const interaction = makeInteraction('clear', { values: { amount: 2 } });
            const stored = ['own-reply', 'b', 'a'].map(id => [id, { id }]);
            interaction.fetchReply = async () => ({ id: 'own-reply' });
            interaction.channel.messages = { fetch: async ({ limit, before }) => new Collection(
                stored.slice(stored.findIndex(([id]) => id === before) + 1).slice(0, limit)) };
            interaction.channel.bulkDelete = jest.fn(async messages => messages);
            await require('../src/commands/moderation/clear').execute(interaction);
            expect([...interaction.channel.bulkDelete.mock.calls[0][0].keys()]).toEqual(['b', 'a']);
            expect(rendered(interaction.editReply)).toContain('**2** messages');
        });

        test('cleanup looks at the amount asked for and no further', async () => {
            const { purgeMessages } = require('../src/services/channelModerationService');
            const messages = Array.from({ length: 20 }, (_, index) => ({
                id: String(1000 - index), content: 'x', author: { id: 'x', bot: index % 2 === 0 }, createdTimestamp: Date.now(),
                attachments: new Map(), embeds: [], reactions: { cache: new Map() }, mentions: { users: new Map() }, stickers: new Map()
            }));
            const channel = { id: 'channel1', guild, client: { user: { id: 'bot1' } }, bulkDelete: jest.fn(async () => {}), messages: {
                fetch: async ({ limit, before }) => {
                    const page = messages.filter(message => !before || BigInt(message.id) < BigInt(before)).slice(0, limit);
                    return new Collection(page.map(message => [message.id, message]));
                }
            } };
            const executor = makeMember('admin1', guild, { permissions: all, position: 50 });
            await expect(purgeMessages({ guild, channel, executor, interactionId: 'i', amount: 5, filter: 'cleanup', prefix: '!' })).resolves.toBe(3);
        });

        test('setting one jail option keeps the other', async () => {
            sqlite.prepare("INSERT INTO moderation_config (guild_id, jail_role_id, jail_channel_id) VALUES ('guild1', 'role', 'channel')").run();
            const { data, execute } = require('../src/commands/moderation/mod');
            expect(data.name).toBe('mod');
            const interaction = makeInteraction('mod', { group: 'config', subcommand: 'jail', values: { channel: { id: 'new-channel' } } });
            interaction.deferred = true;
            await execute(interaction, makeClient());
            expect(sqlite.prepare('SELECT jail_role_id, jail_channel_id FROM moderation_config').get())
                .toEqual({ jail_role_id: 'role', jail_channel_id: 'new-channel' });
        });

        test('undoing an old jail case leaves a newer jail in place', async () => {
            const { undoCase } = require('../src/services/moderationService');
            const target = makeMember('target', guild);
            target.roles.set = jest.fn();
            guild.members.cache.set('target', target);
            const addCase = number => sqlite.prepare(`INSERT INTO moderation_cases
                (guild_id, case_number, target_id, executor_id, action, reason, status, metadata, created_at, updated_at)
                VALUES ('guild1', ?, 'target', 'admin1', 'JAIL', 'r', 'completed', ?, 1, 1)`)
                .run(number, JSON.stringify({ jailRoleId: 'jail', previousRoleIds: [] }));
            addCase(1); addCase(2);
            sqlite.prepare(`INSERT INTO moderation_jail_state (guild_id, user_id, case_number, previous_role_ids, state, created_at)
                VALUES ('guild1', 'target', 2, '[]', 'active', 1)`).run();
            const executor = compare(makeMember('admin1', guild, { permissions: all, position: 50 }));
            await expect(undoCase({ guild, executor, caseNumber: 1, reason: 'r' })).rejects.toThrow('case #2');
            expect(target.roles.set).not.toHaveBeenCalled();
            await undoCase({ guild, executor, caseNumber: 2, reason: 'r' });
            expect(sqlite.prepare('SELECT COUNT(*) AS count FROM moderation_jail_state').get().count).toBe(0);
        });

        test('role restore skips roles the member still holds', async () => {
            const { restoreMemberRoles } = require('../src/services/roleModerationService');
            const executor = compare(makeMember('admin1', guild, { permissions: new PermissionsBitField(PermissionFlagsBits.ManageRoles), position: 50 }));
            const held = makeRole('held', 5, { permissions: new PermissionsBitField(PermissionFlagsBits.Administrator) });
            const member = makeMember('member', guild, { roles: [held] });
            sqlite.prepare("INSERT INTO member_role_snapshots (guild_id, user_id, role_ids, updated_at) VALUES ('guild1', 'member', '[\"held\"]', 1)").run();
            await expect(restoreMemberRoles({ guild, executor, member, reason: 'r' })).resolves.toBe(0);
        });

        test('a bad template color is refused when saved and never loses the notice', () => {
            const { validateTemplate, renderTemplate } = require('../src/services/moderationTemplateService');
            expect(validateTemplate('{embed}{color: red}{title: Hi}')).toContain('red');
            expect(validateTemplate('{embed}{color: #ff0000}{title: Hi}')).toBeNull();
            const target = makeMember('target', guild);
            const payload = renderTemplate('{embed}{color: red}{thumbnail: nope}{title: Hi}', {
                guild, target, executor: target, moderationCase: { caseNumber: 1, action: 'WARN', reason: 'r' }
            });
            expect(payload.embeds[0].data.title).toBe('Hi');
        });

        test('a member AntiRaid failed to punish is still checked by AutoMod', async () => {
            const automod = require('../src/services/automodService');
            automod.ensureConfig('guild1');
            sqlite.prepare("UPDATE automod_config SET enabled = 1 WHERE guild_id = 'guild1'").run();
            automod.addRule('guild1', 'keyword', 'badword');
            automod.upsertFilter('guild1', 'keywords', { enabled: 1, action: 'delete' });
            const antiraid = require('../src/services/antiraidService');
            antiraid.ensureConfig('guild1');
            sqlite.prepare("UPDATE antiraid_config SET enabled = 1 WHERE guild_id = 'guild1'").run();
            antiraid.upsertModule('guild1', 'massmention', { enabled: 1, threshold: 1 });
            const warn = jest.spyOn(require('../src/utils/logger'), 'warn').mockImplementation(() => {});
            const member = makeMember('user1', guild, { position: 500 });
            const mentions = { users: new Map([['a', { id: 'a' }], ['b', { id: 'b' }]]), roles: new Map(), everyone: false };
            const message = makeMessage(member, 'badword', { mentions });
            await require('../src/events/messageUpdate').execute({ content: 'before' }, message, {});
            expect(sqlite.prepare('SELECT status FROM antiraid_incidents').get().status).toBe('failed');
            expect(warn.mock.calls.flat().join()).toContain('AntiRaid could not');
            expect(message.delete).toHaveBeenCalled();
        });

        test('a slow worker start does not count against a harmless regex', async () => {
            jest.doMock('worker_threads', () => {
                const { EventEmitter } = require('events');
                return { ...jest.requireActual('worker_threads'), Worker: class extends EventEmitter {
                    constructor() {
                        super();
                        this.started = new Promise(resolve => setTimeout(resolve, 150)).then(() => this.emit('message', { ready: true }));
                    }
                    postMessage({ id }) { this.started.then(() => this.emit('message', { id, matched: false })); }
                    terminate() { return Promise.resolve(); }
                    unref() {}
                } };
            });
            try {
                await expect(require('../src/services/automodService').testRegex('bad', 'hello', 50)).resolves.toEqual({ id: 1, matched: false });
            } finally {
                jest.dontMock('worker_threads');
            }
        });

        test('a runaway regex is still stopped, and the next check works', async () => {
            const { testRegex } = require('../src/services/automodService');
            await expect(testRegex('(a+)+$', `${'a'.repeat(40)}!`, 50)).resolves.toMatchObject({ timedOut: true });
            await expect(testRegex('bad', 'so bad', 50)).resolves.toMatchObject({ matched: true });
        });
    });

    describe('security commands', () => {
        const run = async (group, subcommand, values, prepare = () => {}) => {
            const command = require('../src/commands/administration/security');
            const interaction = makeInteraction('security', { group, subcommand, values });
            prepare(interaction);
            await dispatch(interaction, makeClient([command]));
            return interaction;
        };
        const said = interaction => rendered(interaction.reply) + rendered(interaction.editReply);

        test('lockdown acknowledges before it edits channels', async () => {
            sqlite.prepare("INSERT INTO moderation_config (guild_id, lock_role_id) VALUES ('guild1', 'everyone')").run();
            let acknowledged;
            const edit = jest.fn(async function () { acknowledged = interaction.deferred; });
            guild.channels.cache.set('general', {
                id: 'general', type: ChannelType.GuildText, guild, isTextBased: () => true, isThread: () => false, manageable: true,
                permissionOverwrites: { cache: new Map(), edit, delete: edit }, permissionsFor: () => all
            });
            guild.channels.fetch = async () => guild.channels.cache;
            let interaction;
            await run('antiraid', 'lockdown', { enabled: true }, value => { interaction = value; });
            expect(edit).toHaveBeenCalled();
            expect(acknowledged).toBe(true);
        });

        test.each([
            ['automod', 'keywords', { action: 'add', value: 'x'.repeat(33) }, '32 characters'],
            ['automod', 'regex', { action: 'add', name: 'x', pattern: '(' }, 'Invalid regex'],
            ['automod', 'whitelist', { action: 'add' }, 'exactly one'],
            ['automod', 'strikes', { action: 'toggle' }, 'action value is required'],
            ['automod', 'filter', { action: 'toggle', filter: 'caps' }, 'action value is required'],
            ['antiraid', 'whitelist', { action: 'add' }, 'exactly one']
        ])('/security %s %s says what was wrong', async (group, subcommand, values, reason) => {
            expect(said(await run(group, subcommand, values))).toContain(reason);
        });

        test('toggle without a value changes nothing', async () => {
            const automod = require('../src/services/automodService');
            automod.ensureConfig('guild1');
            sqlite.prepare("UPDATE automod_config SET strikes_enabled = 1 WHERE guild_id = 'guild1'").run();
            automod.upsertFilter('guild1', 'caps', { enabled: 1 });
            await run('automod', 'strikes', { action: 'toggle' });
            await run('automod', 'filter', { action: 'toggle', filter: 'caps' });
            expect(sqlite.prepare('SELECT strikes_enabled FROM automod_config').get().strikes_enabled).toBe(1);
            expect(sqlite.prepare("SELECT enabled FROM automod_filters WHERE filter = 'caps'").get().enabled).toBe(1);
        });
    });

    describe('BytePods', () => {
        const voice = (channelId, member, channel = null) => ({
            channelId, channel, guild, member, id: member.id, client: { }, mute: false, deaf: false
        });
        const openPod = () => {
            const leaver = makeMember('leaver', guild);
            const pod = { id: 'pod', name: 'pod', guild, members: new Collection(), send: jest.fn(async () => ({})), delete: jest.fn(async () => {}) };
            guild.channels.cache.set('pod', pod);
            guild.voiceStates = { cache: new Collection() };
            sqlite.prepare("INSERT INTO bytepods (channel_id, guild_id, owner_id, original_owner_id) VALUES ('pod', 'guild1', 'leaver', 'leaver')").run();
            return { leaver, pod };
        };

        test.each([['turned off', null, null], ['deleted', 'old-hub', { code: 10003 }], ['unreachable', 'old-hub', { code: 500 }]])(
            'a pod is tracked and cleaned up while the hub is %s', async (_state, hub, failure) => {
                const { leaver, pod } = openPod();
                sqlite.prepare('UPDATE guilds SET voice_hub_channel_id = ?').run(hub);
                if (failure) guild.channels.fetch = jest.fn().mockRejectedValue(failure);
                const event = require('../src/events/voiceStateUpdate');
                pod.members.set(leaver.id, leaver);
                await event.execute(voice(null, leaver), voice('pod', leaver, pod));
                expect(sqlite.prepare('SELECT COUNT(*) AS count FROM bytepod_active_sessions').get().count).toBe(1);
                pod.members.clear();
                await event.execute(voice('pod', leaver, pod), voice(null, leaver));
                expect(pod.delete).toHaveBeenCalledTimes(1);
                expect(sqlite.prepare('SELECT COUNT(*) AS count FROM bytepod_active_sessions').get().count).toBe(0);
                expect(sqlite.prepare('SELECT COUNT(*) AS count FROM bytepods').get().count).toBe(0);
                expect(sqlite.prepare('SELECT voice_hub_channel_id AS hub FROM guilds').get().hub).toBe(failure?.code === 500 ? 'old-hub' : null);
            });

        test('joining the hub still makes a pod and moves the member with one session', async () => {
            const event = require('../src/events/voiceStateUpdate');
            const member = makeMember('creator', guild);
            const hub = { id: 'hub', guild, parentId: null, members: new Collection([['creator', member]]), permissionsFor: () => all };
            guild.channels.cache.set('hub', hub);
            guild.voiceStates = { cache: new Collection([['creator', { channelId: 'hub' }]]) };
            guild.client = { user: { id: 'bot1' } };
            guild.members.cache.set('bot1', guild.members.me);
            const pod = { id: 'new-pod', name: 'pod', guild, members: new Collection([['creator', member]]), send: jest.fn(async () => ({ id: 'panel' })),
                delete: jest.fn(), permissionOverwrites: { edit: jest.fn(), cache: new Map() } };
            guild.channels.create.mockResolvedValue(pod);
            sqlite.prepare("UPDATE guilds SET voice_hub_channel_id = 'hub'").run();
            member.voice = { channelId: 'hub', disconnect: jest.fn(), setChannel: jest.fn(async () => {
                await event.execute(voice('hub', member, hub), voice('new-pod', member, pod));
            }) };
            await event.execute(voice(null, member), voice('hub', member, hub));
            expect(member.voice.setChannel).toHaveBeenCalledWith(pod);
            expect(pod.delete).not.toHaveBeenCalled();
            expect(sqlite.prepare('SELECT pod_id, user_id FROM bytepod_active_sessions').all()).toEqual([{ pod_id: 'new-pod', user_id: 'creator' }]);
        });
    });

    describe('tickets', () => {
        let tickets;
        let channel;
        let ticket;
        let clock;
        beforeEach(() => {
            const { TicketService } = require('../src/services/ticketService');
            clock = 1000;
            const client = { user: { id: 'bot1' }, users: { fetch: async () => null }, guilds: { cache: new Collection([['guild1', guild]]) } };
            tickets = new TicketService(client, { sqlite, now: () => clock });
            channel = { id: 'ticket1', guild, client: { ticketService: tickets }, send: jest.fn(async () => ({})), permissionOverwrites: { edit: jest.fn(async () => {}) } };
            guild.channels.cache.set('ticket1', channel);
            makeRole('support');
            const reserved = tickets.reserveTicket({ guildId: 'guild1', openerId: 'opener', accessSnapshot: { supportRoleIds: ['deleted-role', 'support'] } });
            ticket = tickets.attachChannel(reserved.id, 'ticket1');
        });

        test('closing works when the opener is not cached and a support role is gone', async () => {
            channel.permissionOverwrites.edit.mockRejectedValueOnce(new Error('Unknown Member'));
            await expect(tickets.closeDiscordTicket(ticket, channel, 'staff', null)).resolves.toMatchObject({ status: 'closed' });
            expect(channel.permissionOverwrites.edit.mock.calls.map(([id, , options]) => [id, options.type]))
                .toEqual([['opener', OverwriteType.Member], ['support', OverwriteType.Role]]);
            expect(rendered(channel.send)).toContain('Ticket closed');
        });

        test('one ticket that cannot be warned does not hold up the others', async () => {
            const other = { id: 'ticket2', send: jest.fn(async () => ({})) };
            guild.channels.cache.set('ticket2', other);
            const second = tickets.attachChannel(tickets.reserveTicket({ guildId: 'guild1', openerId: 'opener2' }).id, 'ticket2');
            sqlite.prepare('UPDATE tickets SET inactivity_deadline = 10 WHERE id = ?').run(ticket.id);
            sqlite.prepare('UPDATE tickets SET inactivity_deadline = 20 WHERE id = ?').run(second.id);
            channel.send.mockRejectedValue(new Error('Missing Access'));
            await tickets.runDue();
            await tickets.runDue();
            expect(channel.send).toHaveBeenCalledTimes(1);
            expect(other.send).toHaveBeenCalledTimes(1);
            clock += 3600000;
            channel.send.mockResolvedValue({});
            await tickets.runDue();
            expect(tickets.getTicket(ticket.id).status).toBe('open');
            expect(channel.send).toHaveBeenCalledTimes(2);
        });

        test('transcripts keep form answers and other embeds', async () => {
            channel.messages = { fetch: async () => new Collection([['m', {
                id: 'm', content: '', createdTimestamp: 1, author: { id: 'bot1' },
                embeds: [new Embed({ title: 'New ticket', description: 'Opening text', fields: [{ name: 'Order <id>', value: '1234' }] })]
            }]]) };
            const { html } = await tickets.createTranscript(ticket, channel);
            for (const text of ['New ticket', 'Opening text', 'Order &lt;id&gt;', '1234']) expect(html).toContain(text);
        });

        test('deleting the channel by hand frees the opener to open another', async () => {
            expect(() => tickets.reserveTicket({ guildId: 'guild1', openerId: 'opener' })).toThrow('already have an open ticket');
            await require('../src/events/channelDelete').execute(channel);
            expect(tickets.getTicket(ticket.id).status).toBe('lost');
            expect(() => tickets.reserveTicket({ guildId: 'guild1', openerId: 'opener' })).not.toThrow();
        });

        test('a deletion ByteBot is running itself is not marked lost', async () => {
            tickets.deletions.set(ticket.id, Promise.resolve());
            await require('../src/events/channelDelete').execute(channel);
            expect(tickets.getTicket(ticket.id).status).toBe('open');
        });
    });

    describe('achievements and streaks', () => {
        const makeStreaks = () => {
            const ActivityStreakService = require('../src/services/activityStreakService');
            return new (ActivityStreakService.ActivityStreakService || ActivityStreakService)({ guilds: { fetch: async id => id === 'guild1' ? guild : null, cache: new Collection([['guild1', guild]]) } });
        };

        test('cleanup covers servers that never saved achievement settings, and only the server that asked', async () => {
            const role = makeRole('unused', 1, { members: new Collection(), delete: jest.fn(async () => {}) });
            const add = sqlite.prepare("INSERT INTO achievement_roles (achievement_id, guild_id, role_id) VALUES ('streak_3', ?, ?)");
            add.run('guild1', role.id); add.run('guild2', 'elsewhere');
            await expect(makeStreaks().cleanupOrphanedRoles('guild1')).resolves.toEqual({ cleaned: 0, deleted: 1 });
            expect(role.delete).toHaveBeenCalledTimes(1);
            expect(sqlite.prepare('SELECT guild_id FROM achievement_roles').all()).toEqual([{ guild_id: 'guild2' }]);
        });

        test('the daily cleanup respects servers that turned it off', async () => {
            const role = makeRole('unused', 1, { members: new Collection(), delete: jest.fn(async () => {}) });
            sqlite.prepare("INSERT INTO achievement_roles (achievement_id, guild_id, role_id) VALUES ('streak_3', 'guild1', ?)").run(role.id);
            const config = sqlite.prepare("INSERT INTO achievement_role_config (guild_id, cleanup_orphaned) VALUES ('guild1', 0)");
            config.run();
            await makeStreaks().cleanupOrphanedRoles();
            expect(role.delete).not.toHaveBeenCalled();
            sqlite.prepare('DELETE FROM achievement_role_config').run();
            await makeStreaks().cleanupOrphanedRoles();
            expect(role.delete).toHaveBeenCalledTimes(1);
        });

        test('an outage over the 1st still uses the new monthly freeze', async () => {
            const day = offset => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);
            sqlite.prepare(`INSERT INTO activity_streaks (user_id, guild_id, current_streak, longest_streak, total_active_days, last_activity_date,
                freezes_available, last_freeze_reset, created_at, updated_at) VALUES ('u', 'guild1', 40, 40, 40, ?, 0, 1, 1, 1)`).run(day(2));
            await makeStreaks().checkMissedDays();
            expect(sqlite.prepare('SELECT current_streak, freezes_available FROM activity_streaks').get()).toEqual({ current_streak: 40, freezes_available: 0 });
        });

        test('/server achievement award suggests achievements', async () => {
            const server = require('../src/commands/administration/server');
            const group = server.data.toJSON().options.find(option => option.name === 'achievement');
            for (const name of ['award', 'remove']) {
                expect(group.options.find(sub => sub.name === name).options.find(option => option.name === 'achievement').autocomplete).toBe(true);
            }
            const interaction = makeInteraction('server', { group: 'achievement', subcommand: 'award' });
            interaction.options.getFocused = () => ({ name: 'achievement', value: '' });
            interaction.respond = jest.fn();
            await server.autocomplete(interaction, { activityStreakService: makeStreaks() });
            expect(interaction.respond.mock.calls[0][0].length).toBeGreaterThan(5);
        });
    });

    describe('server setup', () => {
        test('leaving a server removes its public listing', async () => {
            sqlite.prepare(`INSERT INTO server_listings (guild_id, name, member_count, invite_url, tags, bumped_at, updated_by, updated_at)
                VALUES ('guild1', 'Guild', 1, 'https://discord.gg/abc', '[]', 1, 'a', 1)`).run();
            await require('../src/events/guildDelete').execute({ ...guild, client: {} });
            expect(sqlite.prepare('SELECT COUNT(*) AS count FROM server_listings').get().count).toBe(0);
        });

        test('discovery lists without a search and stays inside one message', async () => {
            const add = sqlite.prepare(`INSERT INTO server_listings (guild_id, name, description, member_count, invite_url, tags, bumped_at, updated_by, updated_at)
                VALUES (?, ?, ?, 1, 'https://discord.gg/abc', '[]', 1, 'a', 1)`);
            for (let index = 0; index < 12; index++) add.run(`g${index}`, `Server ${index}`, 'd'.repeat(400));
            const { executeDiscovery } = require('../src/utils/serverPresentationCommand');
            const interaction = makeInteraction('server', { group: 'discovery', subcommand: 'list' });
            await executeDiscovery(interaction);
            const { content } = interaction.reply.mock.calls[0][0];
            expect(content).toContain('Server ');
            expect(content).toContain('more. Add a query');
            expect(content.length).toBeLessThanOrEqual(2000);
        });

        test('logs modlog saves in a server with no settings row', async () => {
            sqlite.prepare('DELETE FROM guilds').run();
            const channel = { id: '555' };
            guild.members.me.permissionsIn = () => all;
            const interaction = makeInteraction('server', { group: 'logs', subcommand: 'modlog', values: { channel } });
            await require('../src/commands/administration/server').execute(interaction, makeClient());
            expect(sqlite.prepare('SELECT id, log_channel FROM guilds').get()).toEqual({ id: 'guild1', log_channel: '555' });
        });

        test('an approved suggestion can be marked implemented, a denied one cannot', async () => {
            const command = require('../src/commands/administration/suggestion');
            sqlite.prepare("INSERT INTO suggestion_config (guild_id, channel_id) VALUES ('guild1', 'channel1')").run();
            const add = sqlite.prepare("INSERT INTO suggestions (id, guild_id, channel_id, message_id, user_id, content, status) VALUES (?, 'guild1', 'channel1', ?, 'u', 'idea', ?)");
            add.run(1, 'm1', 'approved'); add.run(2, 'm2', 'denied');
            for (const id of [1, 2]) {
                const interaction = makeInteraction('suggestion', { subcommand: 'implement', values: { id } });
                interaction.client = { users: { fetch: async () => { throw new Error('no user'); } } };
                await command.execute(interaction);
            }
            expect(sqlite.prepare('SELECT status FROM suggestions ORDER BY id').all().map(row => row.status)).toEqual(['implemented', 'denied']);
        });

        test('/security antinuke lets in developers named in config.local.json', async () => {
            jest.doMock('../src/utils/config', () => ({ ...jest.requireActual('../config.json'), developers: ['local-dev'] }));
            try {
                const developer = makeMember('local-dev', guild, { permissions: all });
                const interaction = makeInteraction('security', { group: 'antinuke', subcommand: 'settings', member: developer });
                await require('../src/commands/administration/security').execute(interaction, makeClient());
                expect(rendered(interaction.reply)).not.toContain('Access Denied');
            } finally {
                jest.dontMock('../src/utils/config');
            }
        });
    });

    describe('roles and automation', () => {
        let automation;
        beforeEach(() => {
            const AutomationService = require('../src/services/automationService');
            automation = new AutomationService({ guilds: { cache: new Collection([['guild1', guild]]) }, user: { id: 'bot1' } });
        });
        const rule = (kind, key) => sqlite.prepare('SELECT * FROM automation_rules WHERE kind = ? AND key = ?').get(kind, key);

        test('a temporary role is refused when the member already has it for good', async () => {
            const role = makeRole('vip');
            const target = makeMember('target', guild, { roles: [role] });
            guild.members.fetch = async () => target;
            const interaction = makeInteraction('temprole', { subcommand: 'add', values: { member: target.user, role, duration: '1h' } });
            interaction.deferred = true;
            await require('../src/commands/utility/temprole').execute(interaction, {
                automationService: automation, roleAutomationService: { validateRole: async () => null }
            });
            expect(rendered(interaction.editReply)).toContain('permanently');
            expect(rule('temp-role', 'target:vip')).toBeUndefined();
        });

        test('adding a role button never replaces what the message already holds', async () => {
            const RoleAutomationService = require('../src/services/roleAutomationService');
            const service = new RoleAutomationService({ user: { id: 'bot1' } }, automation);
            service.automation = automation;
            const role = makeRole('vip');
            const actor = compare(makeMember('admin1', guild, { permissions: all, position: 50 }));
            const message = { id: 'm', author: { id: 'bot1' }, channel: { id: 'c' }, edit: jest.fn(async () => {}), components: [] };
            service.fetchMessage = async () => message;
            const add = () => service.addButtonRole({ guild, messageLink: 'x', role, actor, createdBy: 'admin1' });
            message.components = [{ components: [{ url: 'https://example.com' }] }];
            await expect(add()).rejects.toThrow('other buttons');
            message.components = [{ content: 'text display' }];
            await expect(add()).rejects.toThrow('layout blocks');
            expect(message.edit).not.toHaveBeenCalled();
            message.components = [{ components: [{ customId: 'rolebtn:m:other' }] }];
            await add();
            expect(message.edit).toHaveBeenCalledTimes(1);
        });

        const vanity = async (subcommand, values = {}) => {
            const command = require('../src/commands/administration/vanity');
            const interaction = makeInteraction('vanity', { subcommand, values });
            await dispatch(interaction, { ...makeClient([command]), automationService: automation });
            return rendered(interaction.reply) + rendered(interaction.editReply);
        };

        test('vanity cannot be enabled before it is set, and an old empty one rewards nobody', async () => {
            await expect(vanity('enable')).resolves.toContain('Set the vanity first');
            expect(rule('vanity', 'main')).toBeUndefined();
            const role = makeRole('reward');
            await automation.upsert({ guildId: 'guild1', kind: 'vanity', key: 'main', config: { roleIds: [role.id] }, createdBy: 'a' });
            const member = makeMember('user1', guild);
            await automation.handlePresence(null, { guild, member, userId: 'user1', status: 'online', activities: [{ type: 4, state: 'hello' }] });
            expect(member.roles.add).not.toHaveBeenCalled();
        });

        test('a deleted reward role does not lock the vanity settings', async () => {
            await automation.upsert({ guildId: 'guild1', kind: 'vanity', key: 'main', config: { vanity: '/old', roleIds: ['deleted'] }, createdBy: 'a' });
            await vanity('set', { vanity: '/new' });
            expect(JSON.parse(rule('vanity', 'main').config)).toMatchObject({ vanity: '/new', roleIds: [] });
        });

        test('an autoreact role only limits who triggers it, so ByteBot need not be able to give it', async () => {
            const command = require('../src/commands/administration/autoreact');
            await automation.upsert({ guildId: 'guild1', kind: 'autoreact', key: 'hi', config: { trigger: 'hi', emojis: ['👋'] }, createdBy: 'a' });
            const role = makeRole('admins', 500, { editable: false });
            const interaction = makeInteraction('autoreact', { group: 'roles', subcommand: 'add', values: { trigger: 'hi', role } });
            interaction.options.getSubcommand = () => 'roles-add';
            await dispatch(interaction, { ...makeClient([command]), automationService: automation });
            expect(JSON.stringify(rule('autoreact', 'hi'))).toContain('admins');
        });

        test('a metric counter updates again after disable and enable', async () => {
            const channel = { id: 'count', type: ChannelType.GuildVoice, toString: () => '#count' };
            await automation.upsert({ guildId: 'guild1', kind: 'counter', key: 'count', config: { mode: 'metric', channelId: 'count', metric: 'members' }, nextRunAt: 1, createdBy: 'a' });
            for (const subcommand of ['disable', 'enable']) {
                const interaction = makeInteraction('counter', { subcommand, values: { channel } });
                interaction.deferred = true;
                await require('../src/commands/utility/counter').execute(interaction, { automationService: automation });
            }
            expect(rule('counter', 'count')).toMatchObject({ enabled: 1, next_run_at: expect.any(Number) });
        });

        test('a booster can only take back a role they shared', async () => {
            const role = makeRole('booster');
            const holder = makeMember('holder', guild, { roles: [role] });
            guild.members.fetch = async () => holder;
            await automation.upsert({ guildId: 'guild1', kind: 'booster-role', key: 'booster1', config: { roleId: role.id, shares: [], included: true }, createdBy: 'a' });
            const command = require('../src/commands/administration/boosterrole');
            const booster = makeMember('booster1', guild);
            booster.premiumSince = new Date();
            const base = makeRole('base');
            await automation.upsert({ guildId: 'guild1', kind: 'booster-config', key: 'main', config: { enabled: true, baseRoleId: base.id, maxShares: 5 }, createdBy: 'a' });
            for (const [group, subcommand] of [['shares', 'remove'], [null, 'share'], [null, 'share']]) {
                const interaction = makeInteraction('boosterrole', { group, subcommand, values: { member: holder.user }, member: booster });
                interaction.deferred = true;
                await command.execute(interaction, {
                    automationService: automation,
                    roleAutomationService: {
                        boosterConfig: async () => ({ baseRoleId: base.id, maxShares: 5 }),
                        boosterRole: () => automation.get('guild1', 'booster-role', 'booster1'), withBoosterLock: (_key, work) => work()
                    }
                });
                expect(rendered(interaction.editReply)).toMatch(/not sharing|already has/);
            }
            expect(holder.roles.remove).not.toHaveBeenCalled();
        });
    });

    describe('levels', () => {
        let levels;
        let clock;
        const config = changes => {
            sqlite.prepare("INSERT OR IGNORE INTO level_configs (guild_id, updated_at) VALUES ('guild1', 1)").run();
            for (const [column, value] of Object.entries(changes)) sqlite.prepare(`UPDATE level_configs SET ${column} = ?`).run(value);
        };
        beforeEach(() => {
            clock = Date.UTC(2026, 11, 27, 12);
            const LevelAnalyticsService = require('../src/services/levelAnalyticsService');
            levels = new LevelAnalyticsService({ sqlite, now: () => clock });
        });

        test.each([
            ['an ignored channel', () => sqlite.prepare("INSERT INTO level_ignores (guild_id, target_type, target_id, created_at) VALUES ('guild1', 'channel', 'voice1', 1)").run(), 0],
            ['voice XP turned off', () => config({ voice_enabled: 0 }), 0],
            ['a normal channel', () => {}, 1]
        ])('a restart gives voice XP in %s only when it should', (_name, prepare, paid) => {
            config({});
            prepare();
            const members = ['a', 'b'].map(id => makeMember(id, guild));
            const state = member => ({ guild, member, channelId: 'voice1', mute: false, deaf: false, id: member.id });
            guild.voiceStates = { cache: new Collection(members.map(member => [member.id, state(member)])) };
            levels.reconcileGuild(guild);
            clock += 3600000;
            guild.voiceStates.cache.delete('a');
            const { xpAwarded } = levels.reconcileVoiceState(state(members[0]), { ...state(members[0]), channelId: null });
            expect(xpAwarded > 0 ? 1 : 0).toBe(paid);
        });

        test('without level rewards, Manage Roles is not needed', async () => {
            guild.members.me.permissions = none;
            await expect(levels.reconcileMemberRoles(makeMember('user1', guild))).resolves.toBe(false);
        });

        test('the owner can manage rewards, and a deleted reward role frees its level', async () => {
            compare(guild.members.me);
            const owner = compare(makeMember('owner1', guild, { permissions: all, position: 0 }));
            const run = async (member, role) => {
                const interaction = makeInteraction('levels', { group: 'reward', subcommand: 'add', values: { role, level: 3 }, member });
                await levels.execute(interaction);
            };
            await run(owner, makeRole('first', 5));
            await expect(run(compare(makeMember('admin2', guild, { permissions: all, position: 1 })), makeRole('second', 5))).rejects.toThrow('below both');
            await expect(run(owner, guild.roles.cache.get('second'))).rejects.toThrow('Remove the existing reward');
            guild.roles.cache.delete('first');
            await run(owner, guild.roles.cache.get('second'));
            expect(sqlite.prepare('SELECT level, role_id FROM level_role_rewards').all()).toEqual([{ level: 3, role_id: 'second' }]);
        });
    });

    describe('economy games', () => {
        let economy;
        let clock;
        beforeEach(() => {
            clock = 1000000;
            const { EconomyService } = require('../src/services/economyService');
            economy = new EconomyService({ sqlite, now: () => clock, randomInt: minimum => minimum });
            economy.enable('guild1', 'admin1');
            economy.configure('guild1', 'admin1', { startingBalance: 1000 });
            economy.open({ guildId: 'guild1', userId: 'user1' });
        });
        const wallet = () => sqlite.prepare("SELECT wallet FROM economy_accounts WHERE user_id = 'user1'").get().wallet;
        const play = () => economy.playGame({ guildId: 'guild1', userId: 'user1', game: 'ladder', bet: 100 });

        test('an abandoned game is refunded once it expires instead of blocking the next', () => {
            play();
            expect(play).toThrow('Finish your active');
            expect(wallet()).toBe(900);
            clock += 3600000;
            play();
            expect(wallet()).toBe(900);
            expect(sqlite.prepare('SELECT status FROM economy_game_sessions ORDER BY created_at').all().map(row => row.status)).toEqual(['refunded', 'active']);
        });

        test('a finished game keeps its final board', () => {
            let session = play();
            for (let rung = 1; rung <= 6; rung++) {
                session = economy.actGame({ guildId: 'guild1', userId: 'user1', sessionId: session.id, nonce: session.nonce, action: 'climb' });
            }
            expect(session.status).toBe('won');
            expect(JSON.parse(sqlite.prepare('SELECT state_json FROM economy_game_sessions').get().state_json).rung).toBe(6);
        });
    });

    describe('media and content', () => {
        const { ImageManipulationService } = require('../src/services/imageManipulationService');
        const picture = (width, height, orientation) => {
            const image = sharp({ create: { width, height, channels: 3, background: '#3366cc' } }).jpeg();
            return (orientation ? image.withMetadata({ orientation }) : image).toBuffer();
        };
        const images = buffer => new ImageManipulationService({ media: { processImage: async (_input, work) => {
            const { width, height } = await sharp(buffer).metadata();
            return work({ buffer, width, height }, null, new AbortController().signal);
        } } });

        test.each([['pixelate', 40, 80], ['stretch', 60, 80]])('%s keeps a rotated photo upright', async (effect, width, height) => {
            await expect(images(await picture(80, 40, 6)).effect('x', effect)).resolves.toMatchObject({ width, height });
        });

        test.each([[800, 'The quick brown fox jumps over the lazy dog while everybody watches from the old bridge now'],
            [320, 'alpha bravo charlie delta echo foxtrot golf hotel india juliett kilo lima mike november oscar papa quebec romeo'],
            [320, 'W'.repeat(120)]])('a caption on a %ipx image stays inside its band', async (width, first) => {
            const { buffer } = await images(await picture(width, 200)).meme('x', 'caption', { first });
            const { data, info } = await sharp(buffer).greyscale().raw().toBuffer({ resolveWithObject: true });
            const band = info.height - 200;
            const lit = (x, y) => data[(y * info.width + x) * info.channels] > 60;
            const row = y => Array.from({ length: info.width }, (_, x) => lit(x, y)).some(Boolean);
            const column = x => Array.from({ length: band }, (_, y) => lit(x, y)).some(Boolean);
            expect([row(1), row(band - 2), column(1), column(info.width - 2)]).toEqual([false, false, false, false]);
            expect(Array.from({ length: band }, (_, y) => row(y)).some(Boolean)).toBe(true);
        });

        test('both compare labels fit above the pictures', async () => {
            const { buffer } = await images(await picture(320, 320)).meme('x', 'compare', { first: 'before the audit there were quite many bugs to fix '.repeat(2), second: 'after' });
            const { data, info } = await sharp(buffer).greyscale().raw().toBuffer({ resolveWithObject: true });
            for (const y of [1, 78]) {
                expect(Array.from({ length: 300 }, (_, x) => data[(y * info.width + x + 10) * info.channels]).some(value => value > 150)).toBe(false);
            }
        });

        test('mistakes tell the user what to fix instead of "Critical Error"', () => {
            const { UserFacingError } = require('../src/utils/errorHandlerUtil');
            const { renderScript } = require('../src/services/richContentService');
            const lifecycle = require('../src/services/lifecycleMessageService');
            const { parsePollDuration } = require('../src/services/communityUtilityService');
            for (const attempt of [() => renderScript('{embed}{color: nope', {}), () => lifecycle.validateTemplate('{nope}'), () => parsePollDuration('soon')]) {
                let caught;
                try { attempt(); } catch (error) { caught = error; }
                expect(caught).toBeInstanceOf(UserFacingError);
            }
            expect(() => lifecycle.validateTemplate('{if user}hi{else}bye{/if}')).not.toThrow('{else}');
        });

        test('five long attachment links fit in a bookmark', async () => {
            const urls = Array.from({ length: 5 }, (_, index) => `https://cdn.discordapp.com/attachments/1/${index}/${'x'.repeat(230)}.png`);
            sqlite.prepare(`INSERT INTO bookmarks (id, user_id, guild_id, channel_id, message_id, content, author_id, attachment_urls, saved_at)
                VALUES (1, 'admin1', 'guild1', 'c', 'm', 'text', 'author', ?, 1)`).run(urls.join(','));
            const interaction = makeInteraction('bookmark', { subcommand: 'view', values: { id: 1 } });
            interaction.deferred = true;
            await require('../src/commands/utility/bookmark').execute(interaction, { guilds: { fetch: async () => guild } });
            const fields = interaction.editReply.mock.calls[0][0].embeds[0].data.fields.map(field => field.value);
            for (const url of urls) expect(fields.join()).toContain(url);
        });

        test('a starboard post is only posted again when it was deleted', async () => {
            const StarboardService = require('../src/services/starboardService');
            const failure = { code: 500 };
            const service = new StarboardService({ channels: { fetch: async () => ({ messages: { fetch: () => Promise.reject(failure) } }) } });
            service.repost = jest.fn();
            await service.editStarboardMessage({ id: 'm' }, 5, 'post', { channelId: 'c' });
            expect(service.repost).not.toHaveBeenCalled();
            failure.code = 10008;
            await service.editStarboardMessage({ id: 'm' }, 5, 'post', { channelId: 'c' });
            expect(service.repost).toHaveBeenCalledTimes(1);
        });

        test('music stop leaves the channel after the queue has ended', async () => {
            const { MusicService } = require('../src/services/musicService');
            const service = new MusicService({ client: {}, db: database.db });
            service.db = database.db;
            const state = { current: null, channelId: 'voice1', queue: [] };
            service.players.set('guild1', state);
            service.destroy = jest.fn();
            const member = makeMember('user1', guild);
            member.voice = { channelId: 'voice1' };
            const interaction = makeInteraction('music', { subcommand: 'stop', member });
            await service.stop(interaction);
            expect(service.destroy).toHaveBeenCalledWith('guild1');
            service.destroy.mockClear();
            member.voice.channelId = 'elsewhere';
            await service.stop(makeInteraction('music', { subcommand: 'stop', member }));
            expect(service.destroy).not.toHaveBeenCalled();
        });

        test('Last.fm OAuth fails loudly when its port is taken', async () => {
            const { LastfmOAuthServer } = require('../src/services/lastfmOAuthServer');
            const blocker = net.createServer();
            await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
            try {
                const server = new LastfmOAuthServer({ oauthReady: () => true, callbackUrl: 'http://localhost/callback' }, { port: blocker.address().port });
                await expect(server.start()).rejects.toMatchObject({ code: 'EADDRINUSE' });
            } finally {
                await new Promise(resolve => blocker.close(resolve));
            }
        });
    });

    describe('foreign keys on upgraded installs', () => {
        const keyed = ['economy_gang_members', 'economy_gang_invites', 'economy_lab_operations', 'confessions', 'confession_replies',
            'community_poll_votes', 'lastfm_artists'];
        const keyCount = table => sqlite.pragma(`foreign_key_list(${table})`).length;
        const indexes = table => sqlite.pragma(`index_list(${table})`).map(index => index.name).filter(name => !name.startsWith('sqlite_')).sort();
        const addGang = id => sqlite.prepare(`INSERT INTO economy_gangs SELECT ${sqlite.pragma('table_info(economy_gangs)')
            .map(column => column.name === 'id' ? `'${id}'` : column.name === 'guild_id' ? "'guild1'" : column.type === 'INTEGER' ? 1 : `'${id}'`).join(', ')}`).run();

        test('a table repair had to create keeps its foreign key', async () => {
            sqlite.pragma('foreign_keys = OFF');
            for (const table of keyed) sqlite.exec(`DROP TABLE ${table}`);
            sqlite.pragma('foreign_keys = ON');
            await database.runMigrations();
            for (const table of keyed) expect([table, keyCount(table)]).toEqual([table, 1]);
        });

        test('tables an older repair left without keys are rebuilt with their rows and indexes', async () => {
            const { buildExpectedSchema } = require('../src/database/expectedSchema');
            const expected = buildExpectedSchema(require('../src/database/schema'));
            const before = Object.fromEntries(keyed.map(table => [table, indexes(table)]));
            sqlite.pragma('foreign_keys = OFF');
            for (const table of keyed) {
                const saved = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").pluck().all(table);
                sqlite.exec(`DROP TABLE ${table}; CREATE TABLE ${table} (${Object.entries(expected[table]).map(column => column.join(' ')).join(', ')})`);
                for (const sql of saved) sqlite.exec(sql);
            }
            sqlite.pragma('foreign_keys = ON');
            addGang('live');
            const add = sqlite.prepare("INSERT INTO economy_gang_members (guild_id, gang_id, user_id, role, joined_at) VALUES ('guild1', ?, ?, 'owner', 1)");
            add.run('live', 'keeper'); add.run('disbanded', 'locked-out');

            await database.runMigrations();

            for (const table of keyed) {
                expect([table, keyCount(table)]).toEqual([table, 1]);
                expect(indexes(table)).toEqual(expect.arrayContaining(before[table]));
            }
            const members = () => sqlite.prepare('SELECT user_id FROM economy_gang_members').pluck().all();
            expect(members()).toEqual(['keeper']);
            expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
            sqlite.prepare("DELETE FROM economy_gangs WHERE id = 'live'").run();
            expect(members()).toEqual([]);
        });

        test('a table that cannot be rebuilt cleanly is kept as it was', async () => {
            sqlite.pragma('foreign_keys = OFF');
            sqlite.exec('DROP TABLE lastfm_artists; CREATE TABLE lastfm_artists (user_id TEXT, artist TEXT, mystery TEXT)');
            sqlite.prepare("INSERT INTO lastfm_artists VALUES ('u', 'a', 'keep me')").run();
            sqlite.pragma('foreign_keys = ON');
            await database.runMigrations();
            expect(sqlite.prepare('SELECT mystery FROM lastfm_artists').get()).toEqual({ mystery: 'keep me' });
            expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name LIKE '\\_\\_fk%' ESCAPE '\\'").all()).toEqual([]);
        });
    });

    test('unregister forgets the saved hash so a restart registers commands again', async () => {
        const cwd = process.cwd();
        jest.doMock('discord.js', () => ({ ...jest.requireActual('discord.js'), REST: class {
            setToken() { return this; }
            get() { return []; }
            put() { return []; }
        } }));
        jest.doMock('../src/utils/confirmPrompt', () => ({ confirmThen: (_interaction, { onConfirm }) => onConfirm({ update: async () => {}, editReply }) }));
        const editReply = jest.fn();
        const command = require('../src/commands/developer/unregister');
        process.chdir(tempDir);
        process.env.CLIENT_ID = '1';
        try {
            fs.writeFileSync('.command-cache.json', '{"hash":"x"}');
            await command.execute(makeInteraction('unregister', { values: { scope: 'both' } }));
            expect(fs.existsSync('.command-cache.json')).toBe(false);
            expect(rendered(editReply)).toContain('--deploy');
        } finally {
            process.chdir(cwd);
            delete process.env.CLIENT_ID;
            jest.dontMock('discord.js');
            jest.dontMock('../src/utils/confirmPrompt');
        }
    });
});
