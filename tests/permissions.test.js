const { checkUserPermissions } = require('../src/utils/permissions');
const { db } = require('../src/database');
const { PermissionFlagsBits } = require('discord.js');

// Mock the database
jest.mock('../src/database', () => ({
    db: {
        select: jest.fn(),
        insert: jest.fn(),
        delete: jest.fn()
    }
}));

const rows = list => ({ from: () => ({ where: async () => list }) });
const override = (roleId, commandName = 'testcommand') => ({ roleId, commandName, guildId: 'guild123' });
const command = (permissions, name = 'testcommand') => ({ data: { name }, permissions });

function makeInteraction({ role, has = false, ...overrides } = {}) {
    return {
        guild: { id: 'guild123' },
        member: {
            roles: { cache: new Map(role ? [[role, {}]] : []) },
            permissions: { has: jest.fn().mockReturnValue(has) }
        },
        ...overrides
    };
}

describe('RBAC Permission System', () => {
    beforeEach(() => {
        jest.resetAllMocks();
    });

    describe('checkUserPermissions', () => {
        describe('Database Override Permissions', () => {
            test('should allow user with overridden role', async () => {
                db.select.mockReturnValue(rows([override('role123')]));

                const result = await checkUserPermissions(makeInteraction({ role: 'role123' }), command([]));

                expect(result.allowed).toBe(true);
                expect(result.error).toBeUndefined();
            });

            test('should deny user without overridden role', async () => {
                db.select.mockReturnValue(rows([override('role123')]));

                const result = await checkUserPermissions(makeInteraction({ role: 'differentRole' }), command([]));

                expect(result.allowed).toBe(false);
                expect(result.error).toBeDefined();
                expect(result.error.data.description).toContain('<@&role123>');
            });

            test('should allow Administrator even without overridden role', async () => {
                db.select.mockReturnValue(rows([override('role123')]));
                const interaction = makeInteraction({ role: 'differentRole', has: true });

                const result = await checkUserPermissions(interaction, command([]));

                expect(result.allowed).toBe(true);
                expect(interaction.member.permissions.has).toHaveBeenCalledWith(PermissionFlagsBits.Administrator);
            });

            test('should handle multiple role overrides', async () => {
                db.select.mockReturnValue(rows([override('role123'), override('role456'), override('role789')]));

                const result = await checkUserPermissions(makeInteraction({ role: 'role456' }), command([]));

                expect(result.allowed).toBe(true);
            });
        });

        describe('Default Code-Defined Permissions', () => {
            test('should allow user with required permissions when no overrides exist', async () => {
                db.select.mockReturnValue(rows([]));
                const interaction = makeInteraction({ has: true });

                const result = await checkUserPermissions(interaction, command([PermissionFlagsBits.ManageMessages]));

                expect(result.allowed).toBe(true);
                expect(interaction.member.permissions.has).toHaveBeenCalledWith([PermissionFlagsBits.ManageMessages]);
            });

            test('should deny user without required permissions when no overrides exist', async () => {
                db.select.mockReturnValue(rows([]));

                const result = await checkUserPermissions(makeInteraction(),
                    command([PermissionFlagsBits.ManageMessages, PermissionFlagsBits.KickMembers]));

                expect(result.allowed).toBe(false);
                expect(result.error).toBeDefined();
                expect(result.error.data.description).toContain('permissions');
            });

            test.each([[[]], [undefined]])('should allow a command whose permissions are %p', async permissions => {
                db.select.mockReturnValue(rows([]));

                expect((await checkUserPermissions(makeInteraction(), command(permissions))).allowed).toBe(true);
            });
        });

        describe('Override Priority', () => {
            const uwulockAdd = () => makeInteraction({
                role: 'rootRole',
                options: { getSubcommandGroup: () => 'uwulock', getSubcommand: () => 'add' }
            });

            test('should prefer the deepest command-path override over the root override', async () => {
                db.select.mockReturnValue(rows([override('rootRole', 'fun'), override('uwuRole', 'fun uwulock add')]));

                const result = await checkUserPermissions(uwulockAdd(), command([], 'fun'));

                expect(result.allowed).toBe(false);
                expect(result.error.data.description).toContain('<@&uwuRole>');
                expect(result.error.data.description).not.toContain('<@&rootRole>');
            });

            test('should fall back to the root override for a command path', async () => {
                db.select.mockReturnValue(rows([override('rootRole', 'fun')]));

                expect((await checkUserPermissions(uwulockAdd(), command([], 'fun'))).allowed).toBe(true);
            });

            test('database role access never replaces required Discord permissions', async () => {
                db.select.mockReturnValue(rows([override('role123')]));
                const interaction = makeInteraction({ role: 'role123' });

                const result = await checkUserPermissions(interaction, command([PermissionFlagsBits.BanMembers]));

                expect(result.allowed).toBe(false);
                expect(interaction.member.permissions.has).toHaveBeenCalledWith([PermissionFlagsBits.BanMembers]);
            });
        });

        test('fake role permissions satisfy only explicitly virtual command checks', async () => {
            db.select.mockReturnValueOnce(rows([])).mockReturnValueOnce(rows([]));
            const interaction = makeInteraction({ role: 'role1', commandName: 'community-status', user: { id: 'user1' } });
            interaction.member.id = 'user1';
            const virtual = {
                data: { name: 'community-status' },
                virtualPermissions: [PermissionFlagsBits.Administrator]
            };

            expect((await checkUserPermissions(interaction, virtual)).allowed).toBe(false);

            db.select.mockReset();
            db.select
                .mockReturnValueOnce(rows([]))
                .mockReturnValueOnce(rows([{ roleId: 'role1', permission: 'Administrator' }]))
                .mockReturnValueOnce(rows([]));

            expect((await checkUserPermissions(interaction, virtual)).allowed).toBe(true);
        });
    });
});
