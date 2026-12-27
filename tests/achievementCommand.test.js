jest.mock('../src/database', () => ({ db: {} }));
jest.mock('../src/utils/dbLogger', () => ({ dbLog: { select: jest.fn(), insert: jest.fn(), update: jest.fn() } }));

const achievementCommand = require('../src/commands/administration/achievement');
const { dbLog } = require('../src/utils/dbLogger');

describe('Achievement Command Interaction Acknowledgement', () => {
    test.each(['setup', 'view'])('%s acknowledges before reading database state', async subcommand => {
        const calls = [];
        const interaction = {
            options: { getSubcommand: () => subcommand, getBoolean: () => true, getString: () => null },
            guild: { id: 'guild1', name: 'Guild' },
            deferReply: jest.fn(async () => {
                await Promise.resolve();
                calls.push('acknowledged');
            }),
            editReply: jest.fn(async () => calls.push('reply'))
        };
        dbLog.select.mockImplementation(async () => { calls.push('read'); });

        await achievementCommand.execute(interaction, {});

        expect(calls).toEqual(['acknowledged', 'read', 'reply']);
    });

    test.each([
        ['disable', false, 'Already Disabled'],
        ['enable', true, 'Already Enabled']
    ])('%s acknowledges before reading database state', async (subcommand, achievementsEnabled, title) => {
        const calls = [];
        const interaction = {
            options: { getSubcommand: () => subcommand },
            guild: { id: 'guild1' },
            deferReply: jest.fn(async () => {
                await Promise.resolve();
                calls.push('acknowledged');
            }),
            editReply: jest.fn(async () => calls.push('reply'))
        };
        dbLog.select.mockImplementation(async () => {
            calls.push('read');
            return { achievementsEnabled };
        });

        await achievementCommand.execute(interaction, {});

        expect(calls).toEqual(['acknowledged', 'read', 'reply']);
        expect(dbLog.select).toHaveBeenLastCalledWith('guilds', expect.any(Function), { guildId: 'guild1' });
        expect(interaction.editReply.mock.calls[0][0].embeds[0].toJSON().title).toContain(title);
    });
});
