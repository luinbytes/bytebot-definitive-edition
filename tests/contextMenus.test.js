const { ApplicationCommandType, PermissionFlagsBits } = require('discord.js');

describe('User Context Menus', () => {
    const contextMenuFiles = [
        'avatar',
        'userinfo',
        'copyid',
        'modactions'
    ];

    contextMenuFiles.forEach(filename => {
        describe(`${filename} context menu`, () => {
            let contextMenu;

            beforeAll(() => {
                contextMenu = require(`../src/commands/context-menus/${filename}`);
            });

            test('should be a user context menu', () => {
                expect(contextMenu.data.type).toBe(ApplicationCommandType.User);
            });

            test('should have cooldown configured', () => {
                expect(contextMenu.cooldown).toBeDefined();
                expect(typeof contextMenu.cooldown).toBe('number');
                expect(contextMenu.cooldown).toBeGreaterThan(0);
            });
        });
    });

    describe('modactions context menu', () => {
        let modactions;

        beforeAll(() => {
            modactions = require('../src/commands/context-menus/modactions');
        });

        test('should require ModerateMembers permission', () => {
            expect(modactions.permissions).toEqual([PermissionFlagsBits.ModerateMembers]);
        });

        test('should be guild-only', () => {
            expect(modactions.data.dm_permission).toBe(false);
        });
    });

    describe('avatar context menu', () => {
        let avatar;

        beforeAll(() => {
            avatar = require('../src/commands/context-menus/avatar');
        });

        test('should allow DM usage', () => {
            expect(avatar.data.dm_permission).not.toBe(false);
        });
    });

    describe('copyid context menu', () => {
        let copyid;

        beforeAll(() => {
            copyid = require('../src/commands/context-menus/copyid');
        });

        test('should allow DM usage', () => {
            expect(copyid.data.dm_permission).not.toBe(false);
        });
    });

    describe('userinfo context menu', () => {
        let userinfo;

        beforeAll(() => {
            userinfo = require('../src/commands/context-menus/userinfo');
        });

        test('should allow DM usage', () => {
            expect(userinfo.data.dm_permission).not.toBe(false);
        });
    });
});

describe('Message Context Menus', () => {
    describe('bookmark context menu', () => {
        let bookmark;

        beforeAll(() => {
            bookmark = require('../src/commands/context-menus/bookmark');
        });

        test('should be a message context menu', () => {
            expect(bookmark.data.type).toBe(ApplicationCommandType.Message);
        });

        test('should have correct name', () => {
            expect(bookmark.data.name).toBe('Bookmark Message');
        });

        test('should allow DM usage', () => {
            expect(bookmark.data.dm_permission).not.toBe(false);
        });

        test('should use longRunning flag', () => {
            expect(bookmark.longRunning).toBe(true);
        });
    });
});
