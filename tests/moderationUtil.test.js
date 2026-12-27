const { PermissionFlagsBits } = require('discord.js');
const { notifyUser, validateHierarchy, validateManageableRole } = require('../src/utils/moderationUtil');

jest.mock('../src/database', () => ({
    sqlite: {
        prepare: jest.fn().mockReturnValue({
            get: jest.fn().mockReturnValue(undefined),
            all: jest.fn().mockReturnValue([])
        })
    }
}));

jest.mock('../src/utils/logger', () => ({
    info: jest.fn(),
    error: jest.fn(),
    debug: jest.fn()
}));

jest.mock('../src/utils/embeds', () => ({
    warn: jest.fn(() => ({ data: { title: 'Warning' } })),
    error: jest.fn(() => ({ data: { title: 'Error' } }))
}));

jest.mock('../src/utils/errorHandlerUtil', () => ({
    handleDMError: jest.fn()
}));

const logger = require('../src/utils/logger');

describe('Moderation Utility', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('notifyUser', () => {
        test('should handle DM failures gracefully', async () => {
            const mockUser = {
                send: jest.fn().mockRejectedValue(new Error('Cannot send DM')),
                tag: 'TestUser#1234',
                id: '123'
            };

            const result = await notifyUser(mockUser, 'warn', 'Test Guild', 'Test reason', 'Mod#5678');

            expect(result).toBe(false);
        });

        test('should support all action types (warn, kick, ban)', async () => {
            const mockUser = {
                send: jest.fn().mockResolvedValue({}),
                tag: 'TestUser#1234'
            };

            await expect(notifyUser(mockUser, 'warn', 'Guild', 'Reason', 'Mod')).resolves.toBe(true);
            await notifyUser(mockUser, 'kick', 'Guild', 'Reason', 'Mod');
            await notifyUser(mockUser, 'ban', 'Guild', 'Reason', 'Mod');

            expect(mockUser.send).toHaveBeenCalledTimes(3);
        });

        test('should handle unknown action types', async () => {
            const mockUser = {
                send: jest.fn().mockResolvedValue({}),
                tag: 'TestUser#1234'
            };

            const result = await notifyUser(mockUser, 'invalid_action', 'Guild', 'Reason', 'Mod');

            expect(result).toBe(false);
            expect(logger.error).toHaveBeenCalled();
        });
    });

    describe('validateHierarchy', () => {
        const server = (botPosition, ownerId = '999') => ({
            id: 'guild1', ownerId, members: { me: { roles: { highest: { position: botPosition } } } }
        });
        const member = (id, position, guild, { bot = false, admin = false } = {}) => ({
            id, guild, user: { bot },
            roles: { cache: new Map(), highest: { position } },
            permissions: { has: permission => admin && permission === PermissionFlagsBits.Administrator }
        });

        test('should reject self-moderation', () => {
            const self = member('123', 5, server(20));

            const result = validateHierarchy(self, self);

            expect(result.valid).toBe(false);
            expect(result.error).toContain('yourself');
        });

        test('should reject bot moderation by non-admins', () => {
            const guild = server(20);

            const result = validateHierarchy(member('123', 10, guild), member('456', 5, guild, { bot: true }));

            expect(result.valid).toBe(false);
            expect(result.error).toContain('bot');
        });

        test('should allow bot moderation by admins', () => {
            const guild = server(20);

            const result = validateHierarchy(member('123', 10, guild, { admin: true }), member('456', 5, guild, { bot: true }));

            expect(result.valid).toBe(true);
        });

        test('should reject targets above the bot even when the executor is an admin', () => {
            const guild = server(4);

            expect(validateHierarchy(member('123', 20, guild, { admin: true }), member('456', 5, guild))).toEqual({
                valid: false,
                error: 'I cannot moderate this user. They have a higher or equal role than me.'
            });
        });

        test('should reject an administrator moderating someone above them', () => {
            const guild = server(30);

            expect(validateHierarchy(member('123', 5, guild, { admin: true }), member('456', 20, guild))).toEqual({
                valid: false,
                error: 'You cannot moderate users with equal or higher roles than you.'
            });
        });

        test('should let the server owner moderate anyone below the bot', () => {
            const guild = server(30, '123');

            expect(validateHierarchy(member('123', 1, guild, { admin: true }), member('456', 20, guild)))
                .toEqual({ valid: true });
        });

        test('should stop an administrator managing a role above their own', () => {
            const guild = server(30);
            const role = { id: 'role1', position: 20, managed: false };

            expect(() => validateManageableRole(member('123', 5, guild, { admin: true }), guild, role))
                .toThrow('That role is higher than or equal to your highest role.');
        });

        test('should reject guild owner moderation', () => {
            const guild = server(200, '456');

            const result = validateHierarchy(member('123', 10, guild), member('456', 100, guild));

            expect(result.valid).toBe(false);
            expect(result.error).toContain('owner');
        });

        test('should allow moderation with proper hierarchy', () => {
            const guild = server(20);

            expect(validateHierarchy(member('123', 10, guild), member('456', 5, guild)).valid).toBe(true);
        });
    });
});
