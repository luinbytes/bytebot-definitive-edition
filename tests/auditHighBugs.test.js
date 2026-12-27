// Regressions for the 20 high severity bugs from the December 2026 audit. Discord is faked, SQLite and the bot code are real.
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
    AutoModerationActionType, ChannelType, Collection, MessageFlags, PermissionFlagsBits, PermissionsBitField
} = require('discord.js');

const all = new PermissionsBitField(PermissionFlagsBits.Administrator);
const none = new PermissionsBitField(0n);

describe('December 2026 audit regressions', () => {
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
        jest.useRealTimers();
        await require('../src/services/automodService').cleanup();
        require('../src/services/antiraidService').clearWindows();
        sqlite.close();
        delete process.env.DATABASE_URL;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function makeGuild() {
        const value = {
            id: 'guild1', name: 'Guild', ownerId: 'owner1',
            roles: { everyone: { id: 'guild1' }, cache: new Collection(), create: jest.fn() },
            channels: { cache: new Collection(), create: jest.fn(), fetch: jest.fn(async id => value.channels.cache.get(id) || null) },
            emojis: { cache: new Collection(), create: jest.fn() },
            stickers: { cache: new Collection(), create: jest.fn() },
            members: { cache: new Collection(), fetch: jest.fn(async query => value.members.cache.get(query.user || query)) }
        };
        value.members.me = makeMember('bot1', value, { permissions: all, position: 100 });
        return value;
    }

    function makeMember(id, inGuild, { permissions = none, position = 1, roles = [], joinedTimestamp = 0 } = {}) {
        const value = {
            id, guild: inGuild, permissions, joinedTimestamp,
            user: { id, bot: false, tag: id, username: id, avatar: 'a', createdTimestamp: 0, send: jest.fn().mockResolvedValue({}),
                displayAvatarURL: () => 'https://cdn.discordapp.com/a.png', toString: () => `<@${id}>` },
            roles: {
                highest: { position, color: 0 },
                cache: new Collection(roles.map(role => [role.id, role])),
                remove: jest.fn(async role => value.roles.cache.delete(role.id)), add: jest.fn().mockResolvedValue({})
            },
            permissionsIn: () => permissions,
            timeout: jest.fn().mockResolvedValue({}), ban: jest.fn().mockResolvedValue({}), kick: jest.fn().mockResolvedValue({}),
            toString: () => `<@${id}>`
        };
        return value;
    }

    function makeMessage(member, content, extra = {}) {
        return {
            id: `message-${Math.random()}`, guild, guildId: guild.id, author: member.user, member, content, channelId: 'channel1',
            channel: { id: 'channel1', permissionsFor: () => all }, mentions: { users: new Map(), roles: new Map(), everyone: false },
            attachments: new Map(), embeds: [], webhookId: null, system: false, delete: jest.fn().mockResolvedValue({}), ...extra
        };
    }

    // Behaves like discord.js: a second acknowledgement throws.
    function makeInteraction(command, { group = null, subcommand = null, values = {}, member } = {}) {
        const actor = member || makeMember('admin1', guild, { permissions: all, position: 50 });
        const read = name => values[name] ?? null;
        const acknowledge = value => {
            if (value.deferred || value.replied) throw new Error('The reply to this interaction has already been sent or deferred.');
        };
        return {
            commandName: command, guild, guildId: guild.id, channel: { id: 'channel1' }, channelId: 'channel1', user: actor.user, member: actor,
            deferred: false, replied: false,
            isChatInputCommand: () => true, isAutocomplete: () => false, isButton: () => false, isModalSubmit: () => false,
            isAnySelectMenu: () => false, isStringSelectMenu: () => false, isContextMenuCommand: () => false,
            isUserContextMenuCommand: () => false, isMessageContextMenuCommand: () => false, isMessageComponent: () => false,
            options: {
                getSubcommandGroup: () => group, getSubcommand: () => subcommand, getString: read, getInteger: read, getBoolean: read,
                getUser: read, getRole: read, getChannel: read, getMember: read, data: []
            },
            deferReply: jest.fn(async function () { acknowledge(this); this.deferred = true; }),
            reply: jest.fn(async function () { acknowledge(this); this.replied = true; }),
            editReply: jest.fn().mockResolvedValue({}), followUp: jest.fn().mockResolvedValue({})
        };
    }

    function makeClient(commands = []) {
        // No cooldown, so its timer does not outlive the test.
        const byName = new Collection(commands.map(command => [command.data.name, { ...command, cooldown: 0 }]));
        return {
            commands: byName, contextMenus: byName, cooldowns: new Collection()
        };
    }

    const dispatch = (interaction, client) => require('../src/events/interactionCreate').execute(interaction, client);
    const rendered = mock => JSON.stringify(mock.mock.calls);

    describe('backups', () => {
        let backups;
        beforeEach(() => {
            const { GuildBackupService } = require('../src/services/guildBackupService');
            backups = new GuildBackupService({ sqlite, sleep: async () => {} });
            guild.members.cache.set('admin1', makeMember('admin1', guild, { permissions: all, position: 50 }));
            guild.ownerId = 'admin1';
        });
        const restore = (id, mode) => backups.restore({ guild, creatorId: 'admin1', id, mode, sections: ['bytebot'], confirmed: true });

        test.each(['merge', 'destructive'])('%s restore keeps case and ticket numbering going', async mode => {
            const { recordCompletedCase } = require('../src/services/moderationService');
            const TicketService = require('../src/services/ticketService');
            const tickets = new (TicketService.TicketService || TicketService)(null, { sqlite });
            const warn = () => recordCompletedCase({ guildId: 'guild1', targetId: 'u', executorId: 'm', action: 'WARN', reason: 'r' });
            const open = openerId => tickets.reserveTicket({ guildId: 'guild1', openerId });
            warn(); warn(); open('a'); open('b');
            const backup = backups.create({ guild, creatorId: 'admin1', name: 'Config' });
            warn();
            sqlite.prepare('DELETE FROM moderation_cases WHERE case_number = 3').run();

            expect((await restore(backup.id, mode)).failures).toEqual([]);

            expect(warn().case_number).toBe(4);
            expect(open('c').number).toBe(3);
        });

        test('servers whose case counter was already reset recover on the next action', () => {
            const { recordCompletedCase } = require('../src/services/moderationService');
            const warn = () => recordCompletedCase({ guildId: 'guild1', targetId: 'u', executorId: 'm', action: 'WARN', reason: 'r' });
            warn(); warn();
            sqlite.prepare('UPDATE moderation_config SET next_case_number = 1').run();
            expect(warn().case_number).toBe(3);
            expect(warn().case_number).toBe(4);
        });

        test('destructive restore keeps pending runtime rules but replaces configured ones', async () => {
            const insert = sqlite.prepare(`INSERT INTO automation_rules (guild_id, kind, key, created_by, created_at, updated_at)
                VALUES ('guild1', ?, 'k', 'a', 1, 1)`);
            const backup = backups.create({ guild, creatorId: 'admin1', name: 'Empty' });
            for (const kind of ['temp-role', 'delete-message', 'booster-lost', 'timer']) insert.run(kind);

            await restore(backup.id, 'destructive');

            expect(sqlite.prepare('SELECT kind FROM automation_rules ORDER BY kind').pluck().all())
                .toEqual(['booster-lost', 'delete-message', 'temp-role']);
        });

        test('backups made before the repairs restore repaired settings', async () => {
            sqlite.prepare("INSERT INTO automod_filters (guild_id, filter, threshold) VALUES ('guild1', 'caps', 5), ('guild1', 'spam', 5)").run();
            sqlite.prepare(`INSERT INTO automation_rules (guild_id, kind, key, created_by, created_at, updated_at)
                VALUES ('guild1', 'stickymessage', 'k', 'a', 1, 1)`).run();
            sqlite.prepare("UPDATE guilds SET log_channel = 'logs'").run();
            const backup = backups.create({ guild, creatorId: 'admin1', name: 'Old' });
            sqlite.prepare('UPDATE guild_backups SET schema_version = 2').run();

            await restore(backup.id, 'destructive');

            expect(sqlite.prepare('SELECT filter, threshold FROM automod_filters ORDER BY filter').all())
                .toEqual([{ filter: 'caps', threshold: 70 }, { filter: 'spam', threshold: 5 }]);
            expect(sqlite.prepare('SELECT kind FROM automation_rules').pluck().get()).toBe('sticky');
            expect(sqlite.prepare('SELECT log_channel_id FROM moderation_config').pluck().get()).toBe('logs');
        });
    });

    test('a ticket can be opened after the ticket config was reset', () => {
        const TicketService = require('../src/services/ticketService');
        const tickets = new (TicketService.TicketService || TicketService)(null, { sqlite });
        tickets.reserveTicket({ guildId: 'guild1', openerId: 'a' });
        sqlite.prepare('DELETE FROM ticket_configs').run();
        expect(tickets.reserveTicket({ guildId: 'guild1', openerId: 'b' }).number).toBe(2);
        expect(tickets.reserveTicket({ guildId: 'guild1', openerId: 'c' }).number).toBe(3);
    });

    describe('raid protection', () => {
        test('an old raid timer leaves a later manual lockdown alone but still ends its own', async () => {
            jest.useFakeTimers();
            const antiraid = require('../src/services/antiraidService');
            const { executeAntiraid } = require('../src/utils/securityAutomationCommand');
            const channel = { id: 'c1', isTextBased: () => true, isThread: () => false, permissionsFor: () => all,
                permissionOverwrites: { cache: new Collection(), edit: jest.fn().mockResolvedValue({}), delete: jest.fn().mockResolvedValue({}) } };
            guild.channels.cache.set('c1', channel);
            antiraid.ensureConfig('guild1');
            antiraid.upsertModule('guild1', 'massmention', { enabled: 1, threshold: 5 });
            sqlite.prepare('UPDATE antiraid_config SET enabled = 1, massmention_lockdown_seconds = 60').run();
            sqlite.prepare("INSERT INTO moderation_config (guild_id, lock_role_id) VALUES ('guild1', 'everyone')").run();
            const raid = () => antiraid.handleMassMention(makeMessage(makeMember(`raider${Math.random()}`, guild), 'x',
                { mentions: { users: new Map([1, 2, 3, 4, 5].map(id => [id, id])), roles: new Map(), everyone: false } }));
            const state = () => sqlite.prepare('SELECT lockdown_enabled FROM antiraid_config').pluck().get();

            await raid();
            expect(state()).toBe(1);
            await jest.advanceTimersByTimeAsync(61000);
            expect(state()).toBe(0);

            await raid();
            const manual = makeInteraction('security', { group: 'antiraid', subcommand: 'lockdown', values: { enabled: true } });
            await executeAntiraid(manual);
            await jest.advanceTimersByTimeAsync(61000);
            expect(state()).toBe(1);
            expect(channel.permissionOverwrites.edit).toHaveBeenLastCalledWith('everyone', { SendMessages: false }, expect.anything());
        });

        test('raid cleanup acts on the newest members of the whole server', async () => {
            const { executeAntiraid } = require('../src/utils/securityAutomationCommand');
            const members = new Collection(Array.from({ length: 1500 }, (_, index) =>
                [`m${index}`, makeMember(`m${index}`, guild, { joinedTimestamp: index })]));
            guild.members.list = jest.fn(async ({ limit }) => new Collection([...members].slice(0, limit)));
            guild.members.fetch = jest.fn(async () => members);
            const interaction = makeInteraction('security', { group: 'antiraid', subcommand: 'cleanup',
                values: { confirm: true, mode: 'recent', amount: 3, punishment: 'kick' } });

            await executeAntiraid(interaction);

            expect([...members.values()].filter(member => member.kick.mock.calls.length).map(member => member.id))
                .toEqual(['m1497', 'm1498', 'm1499']);
            expect(rendered(interaction.editReply)).toContain('3/3');
        });
    });

    test('strip skips @everyone and managed roles, removes the rest and reports what it kept', async () => {
        const { executeMemberAction } = require('../src/services/moderationService');
        const role = (id, options = {}) => ({ id, name: id, position: 2, editable: true, managed: false, permissions: all, ...options });
        const everyone = role('guild1', { permissions: new PermissionsBitField(PermissionsBitField.Default) });
        const roles = [everyone, role('bot-role', { managed: true }), role('admin-role')];
        guild.roles.cache = new Collection(roles.map(item => [item.id, item]));
        const target = makeMember('target', guild, { roles });
        const executor = makeMember('admin1', guild, { permissions: all, position: 50 });

        const result = await executeMemberAction({ guild, executor, target, action: 'STRIP', reason: 'test' });

        expect(result.status).toBe('completed');
        expect(target.roles.remove.mock.calls.map(([removed]) => removed.id)).toEqual(['admin-role']);
        expect(result.keptManagedRoleIds).toEqual(['bot-role']);
    });

    test('honeypot exemptions are saved and removed', async () => {
        const honeypot = require('../src/commands/administration/honeypot');
        const user = { id: 'user1', tag: 'user1' };
        const role = { id: 'role1', name: 'role1' };
        const run = (subcommand, values) => honeypot.execute(
            makeInteraction('honeypot', { group: 'configure', subcommand, values }), {});
        const saved = () => [
            sqlite.prepare('SELECT user_id FROM honeypot_exempt_users').pluck().all(),
            sqlite.prepare('SELECT role_id FROM honeypot_exempt_roles').pluck().all()
        ];
        await run('exempt-user-add', { user });
        await run('exempt-role-add', { role });
        expect(saved()).toEqual([['user1'], ['role1']]);
        await run('exempt-user-remove', { user });
        await run('exempt-role-remove', { role });
        expect(saved()).toEqual([[], []]);
    });

    describe('AutoMod', () => {
        test('caps and walloftext ignore ordinary messages at their default thresholds', async () => {
            const automod = require('../src/services/automodService');
            automod.ensureConfig('guild1');
            sqlite.prepare('UPDATE automod_config SET enabled = 1').run();
            automod.upsertFilter('guild1', 'caps', { enabled: 1 });
            automod.upsertFilter('guild1', 'walloftext', { enabled: 1 });
            const member = makeMember('user1', guild);
            const check = async content => (await automod.handleMessage(makeMessage(member, content)))?.filter ?? null;
            expect(await check('Hello there my friend, how was your weekend?')).toBeNull();
            expect(await check('STOP SHOUTING AT EVERYONE')).toBe('caps');
            expect(await check('word '.repeat(300))).toBe('walloftext');
        });

        test('a message Discord blocked is punished once per block, without a message ID', async () => {
            const automod = require('../src/services/automodService');
            automod.ensureConfig('guild1');
            sqlite.prepare("UPDATE automod_config SET enabled = 1, native_rule_id = 'rule1'").run();
            automod.upsertFilter('guild1', 'keywords', { enabled: 1, action: 'timeout' });
            const member = makeMember('user1', guild);
            const event = type => ({ guild, ruleId: 'rule1', userId: member.id, member, messageId: null, action: { type } });

            expect(await automod.handleNativeActionExecution(event(AutoModerationActionType.BlockMessage)))
                .toMatchObject({ action: 'timeout', status: 'applied' });
            expect(await automod.handleNativeActionExecution(event(AutoModerationActionType.SendAlertMessage))).toBeNull();
            await automod.handleNativeActionExecution(event(AutoModerationActionType.BlockMessage));
            expect(member.timeout).toHaveBeenCalledTimes(2);
            expect(sqlite.prepare('SELECT COUNT(*) FROM automod_incidents').pluck().get()).toBe(2);
        });

        test('the migrated Discord rule follows the keyword list and goes away with it', async () => {
            const automod = require('../src/services/automodService');
            const { executeAutomod } = require('../src/utils/securityAutomationCommand');
            const rule = { id: 'rule1', edit: jest.fn(async () => rule), delete: jest.fn().mockResolvedValue({}) };
            guild.autoModerationRules = { fetch: jest.fn(async () => rule), create: jest.fn(async () => ({ id: 'nsfw1' })) };
            const run = async (subcommand, values) => {
                const interaction = makeInteraction('security', { group: 'automod', subcommand, values });
                await executeAutomod(interaction);
                return rendered(interaction.reply);
            };
            const ruleId = () => sqlite.prepare('SELECT native_rule_id FROM automod_config').pluck().get();
            automod.ensureConfig('guild1');
            automod.addRule('guild1', 'keyword', 'first');
            automod.addRule('guild1', 'keyword', 'second');
            sqlite.prepare("UPDATE automod_config SET native_rule_id = 'rule1'").run();

            await run('keywords', { action: 'remove', value: 'first' });
            expect(rule.edit).toHaveBeenLastCalledWith(expect.objectContaining({ triggerMetadata: { keywordFilter: ['second'], allowList: [] } }));
            await run('keywords', { action: 'clear', confirm: true });
            expect(rule.delete).toHaveBeenCalledTimes(1);
            expect(ruleId()).toBeNull();

            // Servers that cleared the list before this fix still have the old rule recorded.
            sqlite.prepare("UPDATE automod_config SET native_rule_id = 'rule1'").run();
            automod.upsertFilter('guild1', 'nsfw', { enabled: 1 });
            expect(await run('migration', { action: 'migrate' })).toContain('AutoMod Updated');
            expect(rule.delete).toHaveBeenCalledTimes(2);
            expect(ruleId()).toBeNull();
        });
    });

    test('quoting from a private thread needs thread membership or Manage Threads', async () => {
        const { CommunityUtilityService } = require('../src/services/communityUtilityService');
        const service = new CommunityUtilityService(null, { sqlite });
        const reader = new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]);
        const inThread = new Set(['insider']);
        const thread = { id: '2234567890123456', type: ChannelType.PrivateThread, isTextBased: () => true,
            members: { fetch: jest.fn(async id => { if (!inThread.has(id)) throw new Error('Unknown Member'); return { id }; }) },
            messages: { fetch: jest.fn().mockResolvedValue({ content: 'secret' }) } };
        guild.channels.cache.set(thread.id, thread);
        const quote = (id, permissions) => service.resolveMessage({ guildId: '1234567890123456', guild, channel: null,
            member: makeMember(id, guild, { permissions }) },
        'https://discord.com/channels/1234567890123456/2234567890123456/3234567890123456');

        await expect(quote('outsider', reader)).rejects.toThrow('private thread');
        expect(thread.messages.fetch).not.toHaveBeenCalled();
        await expect(quote('insider', reader)).resolves.toEqual({ content: 'secret' });
        await expect(quote('mod', reader.add(PermissionFlagsBits.ManageThreads))).resolves.toEqual({ content: 'secret' });
    });

    test('achievement roles held by offline members survive a restart', async () => {
        const ActivityStreakService = require('../src/services/activityStreakService');
        const members = new Collection();
        const role = id => ({ id, name: id, delete: jest.fn().mockResolvedValue({}),
            get members() { return members.filter(member => member.roleId === id); } });
        const held = role('held');
        const unused = role('unused');
        guild.roles.cache = new Collection([['held', held], ['unused', unused]]);
        guild.members.fetch = jest.fn().mockRejectedValueOnce(new Error('timed out'))
            .mockImplementation(async () => members.set('offline', { roleId: 'held' }));
        sqlite.prepare("INSERT INTO achievement_role_config (guild_id) VALUES ('guild1')").run();
        sqlite.prepare("INSERT INTO achievement_roles (achievement_id, guild_id, role_id) VALUES ('a', 'guild1', 'held'), ('b', 'guild1', 'unused')").run();
        const service = new ActivityStreakService({ guilds: { fetch: async () => guild } });

        await service.cleanupOrphanedRoles();
        expect(unused.delete).not.toHaveBeenCalled();
        await service.cleanupOrphanedRoles();
        expect(held.delete).not.toHaveBeenCalled();
        expect(unused.delete).toHaveBeenCalledTimes(1);
        expect(sqlite.prepare('SELECT role_id FROM achievement_roles').pluck().all()).toEqual(['held']);
    });

    test('the custom achievement form saves an achievement', async () => {
        const fields = { achievement_title: 'Legend', achievement_description: 'Was here', achievement_emoji: '🏅',
            achievement_rarity: 'rare', achievement_points: '50' };
        const interaction = { ...makeInteraction(null), customId: 'achievement_create_modal', isChatInputCommand: () => false,
            isModalSubmit: () => true, fields: { getTextInputValue: name => fields[name] } };
        await dispatch(interaction, makeClient());
        expect(rendered(interaction.editReply)).toContain('Custom Achievement Created');
        expect(sqlite.prepare('SELECT title, check_type FROM custom_achievements').all()).toEqual([{ title: 'Legend', check_type: 'manual' }]);
    });

    test('dollar sequences inside an {if} block are plain text', () => {
        const { renderTemplate } = require('../src/services/lifecycleMessageService');
        const member = makeMember('user1', guild);
        const render = text => renderTemplate(`{if {user.bot} == No}${text}{/if}`, member);
        expect(render('pay $$$ now')).toBe('pay $$$ now');
        expect(render("a $' b $` c $1")).toBe("a $' b $` c $1");
        // Rendering $& used to loop forever, so this goes last.
        expect(render('a $& b')).toBe('a $& b');
    });

    test('pinning an uncached message is not treated as an edit', async () => {
        const antiraid = require('../src/services/antiraidService');
        const updated = require('../src/events/messageUpdate');
        antiraid.ensureConfig('guild1');
        antiraid.upsertModule('guild1', 'massmention', { enabled: 1, threshold: 5 });
        sqlite.prepare('UPDATE antiraid_config SET enabled = 1').run();
        const update = async editedTimestamp => {
            const member = makeMember('author', guild);
            await updated.execute({ partial: true, content: null }, makeMessage(member, 'hi all', {
                partial: false, editedTimestamp, mentions: { users: new Map([1, 2, 3, 4, 5].map(id => [id, id])), roles: new Map(), everyone: false }
            }), {});
            return member.timeout.mock.calls.length + member.kick.mock.calls.length + member.ban.mock.calls.length;
        };
        expect(await update(null)).toBe(0);
        expect(await update(Date.now() - 86400000)).toBe(0);
        expect(await update(Date.now())).toBe(1);
    });

    test('/stickymessage posts when added and again after new chat', async () => {
        const AutomationService = require('../src/services/automationService');
        const channel = { id: 'channel1', isTextBased: () => true, permissionsFor: () => all,
            messages: { delete: jest.fn().mockResolvedValue({}) }, send: jest.fn().mockResolvedValue({ id: 'sent1' }) };
        guild.channels.cache.set(channel.id, channel);
        const service = new AutomationService({ guilds: { cache: new Map([[guild.id, guild]]) } });
        const command = require('../src/commands/utility/stickymessage');
        const interaction = makeInteraction('stickymessage', { subcommand: 'add', values: { channel, message: 'Read the rules' } });

        await command.execute(interaction, { automationService: service });
        await service.runDue();
        expect(channel.send).toHaveBeenCalledTimes(1);
        expect(channel.send.mock.calls[0][0].content).toBe('Read the rules');

        await service.handleMessage(makeMessage(makeMember('user1', guild), 'hello', { channel }));
        sqlite.prepare('UPDATE automation_rules SET next_run_at = 1').run();
        await service.runDue();
        expect(channel.messages.delete).toHaveBeenCalledWith('sent1');
        expect(channel.send).toHaveBeenCalledTimes(2);
    });

    test('tracking watch lists are only shown to the member who asked', async () => {
        const command = require('../src/commands/utility/tracking');
        const interaction = makeInteraction('tracking', { group: 'notify', subcommand: 'list' });
        const client = makeClient([command]);
        client.automationService = { get: async () => null, list: async () => [] };
        await dispatch(interaction, client);
        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: [MessageFlags.Ephemeral] });
        expect(interaction.editReply).toHaveBeenCalled();
    });

    test('/server logs modlog receives moderation cases', async () => {
        const server = require('../src/commands/administration/server');
        const { executeMemberAction } = require('../src/services/moderationService');
        const channel = { id: 'logs', send: jest.fn().mockResolvedValue({}), isTextBased: () => true };
        guild.channels.cache.set(channel.id, channel);
        await server.execute(makeInteraction('server', { group: 'logs', subcommand: 'modlog', values: { channel } }), {});
        await executeMemberAction({ guild, executor: makeMember('admin1', guild, { permissions: all, position: 50 }),
            target: makeMember('target', guild), action: 'KICK', reason: 'test' });
        expect(rendered(channel.send)).toContain('KICK');
        expect(sqlite.prepare('SELECT log_channel FROM guilds').pluck().get()).toBe('logs');
    });

    test('Apps > User Info answers privately', async () => {
        const menu = require('../src/commands/context-menus/userinfo');
        const target = makeMember('target', guild);
        const interaction = { ...makeInteraction('User Info'), isChatInputCommand: () => false, isContextMenuCommand: () => true,
            isUserContextMenuCommand: () => true, targetUser: { ...target.user, createdTimestamp: 1 }, targetMember: null };
        await dispatch(interaction, makeClient([menu]));
        expect(interaction.deferReply).toHaveBeenCalledTimes(1);
        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: [MessageFlags.Ephemeral] });
        expect(rendered(interaction.editReply)).toContain('target');
        expect(interaction.followUp).not.toHaveBeenCalled();
    });

    test.each([
        ['f1', 'schedule'], ['f1', 'standings'], ['f1', 'circuit'], ['f1', 'drivers'],
        ['warthunder', 'stats'], ['warthunder', 'bind'], ['roblox', 'profile']
    ])('/game %s %s acknowledges once', async (group, subcommand) => {
        // No network: every provider rejects, and the command has to say so itself instead of dying on a second defer.
        const axios = require('axios');
        jest.spyOn(axios, 'get').mockRejectedValue(new Error('offline'));
        jest.spyOn(global, 'fetch').mockRejectedValue(new Error('offline'));
        const commands = ['game', 'f1', 'warthunder'].map(name => require(`../src/commands/games/${name}`));
        const interaction = makeInteraction('game', { group, subcommand, values: { circuit: 'Monza', nickname: 'Ace', username: 'Builderman' } });
        const client = makeClient(commands);
        client.informationLookupService = { robloxProfile: async () => { throw new Error('offline'); } };
        await dispatch(interaction, client);
        expect(interaction.deferReply).toHaveBeenCalledTimes(1);
        global.fetch.mockRestore();
    });

    test('migration 0003 repairs settings saved by the broken versions', () => {
        const { applyMigrations, BASELINE_MIGRATIONS } = database;
        sqlite.prepare("UPDATE guilds SET log_channel = 'logs'").run();
        sqlite.prepare("INSERT INTO guilds (id, log_channel) VALUES ('guild2', 'old'), ('guild3', NULL)").run();
        sqlite.prepare("INSERT INTO moderation_config (guild_id, log_channel_id) VALUES ('guild2', 'chosen')").run();
        sqlite.prepare(`INSERT INTO automod_filters (guild_id, filter, threshold)
            VALUES ('guild1', 'caps', 5), ('guild1', 'walloftext', 5), ('guild1', 'spam', 5), ('guild2', 'caps', 80)`).run();
        sqlite.prepare(`INSERT INTO automation_rules (guild_id, kind, key, created_by, created_at, updated_at)
            VALUES ('guild1', 'stickymessage', 'k', 'a', 1, 1)`).run();
        const journal = JSON.parse(fs.readFileSync(path.join(BASELINE_MIGRATIONS, 'meta', '_journal.json'), 'utf8'));
        const { when } = journal.entries.find(entry => entry.tag === '0003_repair_saved_settings');
        sqlite.prepare('DELETE FROM "__drizzle_migrations" WHERE created_at >= ?').run(when);

        expect(applyMigrations(BASELINE_MIGRATIONS, { legacy: false }).failed).toBeNull();

        expect(sqlite.prepare('SELECT guild_id, log_channel_id FROM moderation_config ORDER BY guild_id').all())
            .toEqual([{ guild_id: 'guild1', log_channel_id: 'logs' }, { guild_id: 'guild2', log_channel_id: 'chosen' }]);
        expect(sqlite.prepare('SELECT filter, threshold FROM automod_filters ORDER BY guild_id, filter').all()).toEqual([
            { filter: 'caps', threshold: 70 }, { filter: 'spam', threshold: 5 }, { filter: 'walloftext', threshold: 1000 }, { filter: 'caps', threshold: 80 }
        ]);
        const sticky = sqlite.prepare('SELECT kind, next_run_at FROM automation_rules').get();
        expect(sticky.kind).toBe('sticky');
        expect(Math.abs(sticky.next_run_at - Date.now())).toBeLessThan(60000);
    });
});
