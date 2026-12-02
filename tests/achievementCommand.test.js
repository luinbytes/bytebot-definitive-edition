const fs = require('fs');
const path = require('path');

jest.mock('../src/database', () => ({ db: {} }));
jest.mock('../src/utils/dbLogger', () => ({ dbLog: { select: jest.fn() } }));

const achievementCommand = require('../src/commands/administration/achievement');
const { dbLog } = require('../src/utils/dbLogger');

function readCommand() {
    return fs.readFileSync(path.join(__dirname, '../src/commands/administration/achievement.js'), 'utf8');
}

function functionBody(source, name) {
    const start = source.indexOf(`async function ${name}`);
    const next = source.indexOf('\n/**', start);
    return source.slice(start, next === -1 ? undefined : next);
}

describe('Achievement Command Interaction Acknowledgement', () => {
    test('setup acknowledges before reading database state', () => {
        const body = functionBody(readCommand(), 'handleSetup');

        expect(body.indexOf('await interaction.deferReply')).toBeGreaterThan(-1);
        expect(body.indexOf('await interaction.deferReply')).toBeLessThan(body.indexOf("dbLog.select('achievementRoleConfig'"));
        expect(body).toContain('interaction.editReply');
    });

    test('view acknowledges before reading database state', () => {
        const body = functionBody(readCommand(), 'handleView');

        expect(body.indexOf('await interaction.deferReply')).toBeGreaterThan(-1);
        expect(body.indexOf('await interaction.deferReply')).toBeLessThan(body.indexOf("dbLog.select('achievementRoleConfig'"));
        expect(body).toContain('interaction.editReply');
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
