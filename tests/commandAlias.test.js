const { createCommandAliasInteraction, executeAliasCommand } = require('../src/utils/commandAlias');
const { db } = require('../src/database');
const { MessageFlags } = require('discord.js');

jest.mock('../src/utils/bookmarkUtil', () => ({
    getBookmarkById: jest.fn(), getBookmarks: jest.fn(), getBookmarkCount: jest.fn(), searchBookmarks: jest.fn()
}));

jest.mock('../src/database', () => ({
    db: {
        select: jest.fn()
    }
}));

function createInteraction() {
    const options = {
        getSubcommand: jest.fn(() => 'remove'),
        getSubcommandGroup: jest.fn(() => 'bookmark'),
        getInteger: jest.fn(name => name === 'id' ? 42 : null),
        getString: jest.fn(name => name === 'delivery' ? 'dm' : null),
        data: []
    };

    return {
        commandName: 'me',
        options
    };
}

describe('command alias interaction proxy', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('overrides command path while preserving option readers', () => {
        const interaction = createInteraction();
        const alias = createCommandAliasInteraction(interaction, {
            commandName: 'bookmark',
            subcommand: 'delete',
            subcommandGroup: null
        });

        expect(alias.commandName).toBe('bookmark');
        expect(alias.options.getSubcommand()).toBe('delete');
        expect(alias.options.getSubcommandGroup(false)).toBeNull();
        expect(alias.options.getInteger('id')).toBe(42);
    });

    test('can provide synthetic option values for legacy command shapes', () => {
        const interaction = createInteraction();
        const alias = createCommandAliasInteraction(interaction, {
            commandName: 'reminder',
            subcommand: 'me',
            optionValues: {
                time: '10m',
                message: 'stretch'
            }
        });

        expect(alias.options.getSubcommand()).toBe('me');
        expect(alias.options.getString('time')).toBe('10m');
        expect(alias.options.getString('message')).toBe('stretch');
        expect(alias.options.getString('delivery')).toBe('dm');
    });

    test('can rename user options for delegated commands', () => {
        const target = { id: '123' };
        const interaction = createInteraction();
        const alias = createCommandAliasInteraction(interaction, {
            commandName: 'userinfo',
            optionValues: {
                target
            }
        });

        expect(alias.options.getUser('target')).toBe(target);
    });

    test('enforces delegated command cooldowns', async () => {
        const command = {
            data: { name: 'warthunder' },
            cooldown: 10,
            execute: jest.fn()
        };
        const client = {
            commands: new Map([['warthunder', command]]),
            cooldowns: new Map()
        };
        const interaction = {
            ...createInteraction(),
            user: { id: 'user-1' },
            guild: null,
            reply: jest.fn()
        };

        await executeAliasCommand(interaction, client, {
            commandName: 'warthunder',
            subcommand: 'stats'
        });
        await executeAliasCommand(interaction, client, {
            commandName: 'warthunder',
            subcommand: 'stats'
        });

        expect(command.execute).toHaveBeenCalledTimes(1);
        expect(interaction.reply).toHaveBeenCalledTimes(1);
        expect(interaction.reply.mock.calls[0][0].embeds[0].data.title).toContain('Cooldown Active');
    });

    test.each(['view', 'list', 'search'])('the public bookmark %s defers privately before rendering saved content', async action => {
        const bookmarkUtil = require('../src/utils/bookmarkUtil');
        const savedBookmark = {
            id: 42, content: 'private cached content', authorId: 'author', channelId: 'private',
            guildId: 'DM', savedAt: new Date(), messageDeleted: true
        };
        bookmarkUtil.getBookmarkById.mockResolvedValue(savedBookmark);
        bookmarkUtil.getBookmarks.mockResolvedValue([savedBookmark]);
        bookmarkUtil.getBookmarkCount.mockResolvedValue(1);
        bookmarkUtil.searchBookmarks.mockResolvedValue({ results: [savedBookmark], total: 1 });
        const interaction = {
            ...createInteraction(), user: { id: 'owner' }, guild: null,
            deferReply: jest.fn().mockResolvedValue(), editReply: jest.fn().mockResolvedValue()
        };
        interaction.options.getSubcommand.mockReturnValue(action);
        interaction.options.getString.mockReturnValue('private');
        await require('../src/commands/utility/me').execute(interaction, {
            commands: new Map([['bookmark', require('../src/commands/utility/bookmark')]])
        });
        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: [MessageFlags.Ephemeral] });
        if (action === 'view') expect(bookmarkUtil.getBookmarkById).toHaveBeenCalledWith('owner', 42);
        expect(JSON.stringify(interaction.editReply.mock.calls[0][0])).toContain('private cached content');
        expect(interaction.deferReply.mock.invocationCallOrder[0]).toBeLessThan(interaction.editReply.mock.invocationCallOrder[0]);
    });

    test('keeps the public intent-hub path when authorizing a delegated command', async () => {
        db.select.mockReturnValue({
            from: jest.fn().mockReturnValue({
                where: jest.fn().mockResolvedValue([
                    { roleId: 'configRole', commandName: 'server config view', guildId: 'guild123' }
                ])
            })
        });

        const command = {
            data: { name: 'config' },
            permissions: [],
            execute: jest.fn()
        };
        const interaction = {
            commandName: 'server',
            guild: { id: 'guild123' },
            user: { id: 'user-1' },
            member: {
                roles: { cache: new Map([['configRole', {}]]) },
                permissions: { has: jest.fn().mockReturnValue(false) }
            },
            options: {
                getSubcommandGroup: jest.fn().mockReturnValue('config'),
                getSubcommand: jest.fn().mockReturnValue('view')
            },
            reply: jest.fn()
        };

        await executeAliasCommand(interaction, { commands: new Map([['config', command]]) }, {
            commandName: 'config',
            subcommand: 'view',
            subcommandGroup: null
        });

        expect(command.execute).toHaveBeenCalledTimes(1);
        expect(interaction.reply).not.toHaveBeenCalled();

        interaction.member.roles.cache = new Map();
        await executeAliasCommand(interaction, { commands: new Map([['config', command]]) }, {
            commandName: 'config',
            subcommand: 'view',
            subcommandGroup: null
        });
        expect(command.execute).toHaveBeenCalledTimes(1);
        expect(interaction.reply.mock.calls[0][0].embeds[0].data.title).toContain('Access Denied');
    });
});
