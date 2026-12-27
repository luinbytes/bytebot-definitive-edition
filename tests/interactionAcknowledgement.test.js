const fs = require('fs');
const path = require('path');

jest.mock('../src/database', () => ({ db: {}, sqlite: { prepare: jest.fn(() => ({ get: jest.fn(), all: jest.fn(() => []) })) } }));
jest.mock('../src/utils/bookmarkUtil', () => ({ deleteAllBookmarks: jest.fn() }));

const { sqlite } = require('../src/database');
const bookmarkUtil = require('../src/utils/bookmarkUtil');
const modactions = require('../src/commands/context-menus/modactions');

function readFile(relativePath) {
    return fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8');
}

describe('Interaction acknowledgement timing', () => {
    test('welcome command acknowledges before loading guild configuration', () => {
        const source = readFile('src/commands/administration/welcome.js');
        const executeStart = source.indexOf('async execute(interaction)');
        const executeEnd = source.indexOf('\n};', executeStart);
        const body = source.slice(executeStart, executeEnd);

        expect(body.indexOf('await interaction.deferReply')).toBeGreaterThan(-1);
        expect(body.indexOf('await interaction.deferReply')).toBeLessThan(body.indexOf("dbLog.select('guilds'"));
        expect(body).not.toContain('interaction.reply({');
    });

    // Records the order of the acknowledgement and the first slow step.
    function recorder() {
        const calls = [];
        const step = (name, result) => jest.fn(async () => { calls.push(name); return result; });
        return { calls, step };
    }

    test('moderation modal actions acknowledge before fetching users', async () => {
        const { calls, step } = recorder();
        const fetch = jest.fn(async () => { calls.push('work'); throw new Error('stop here'); });

        await expect(modactions.handleModal({
            customId: 'modal_warn_user1', fields: { getTextInputValue: () => 'spam' }, deferReply: step('acknowledged')
        }, { users: { fetch } })).rejects.toThrow('stop here');

        expect(calls).toEqual(['acknowledged', 'work']);
    });

    test('moderation history button acknowledges before reading history', async () => {
        const { calls, step } = recorder();
        sqlite.prepare.mockImplementation(() => { calls.push('work'); return { all: () => [] }; });

        await modactions.handleButton({
            customId: 'mod_history_user1', guild: { id: 'guild1' }, deferReply: step('acknowledged'), editReply: step('answered')
        });

        expect(calls).toEqual(['acknowledged', 'work', 'answered']);
    });

    test('bookmark clear confirmation acknowledges before deleting bookmarks', async () => {
        const { calls, step } = recorder();
        bookmarkUtil.deleteAllBookmarks.mockImplementation(step('work', { success: true, count: 1 }));

        await require('../src/commands/utility/bookmark').handleInteraction({
            customId: 'bookmark_clear_confirm', user: { id: 'user1' }, deferUpdate: step('acknowledged'), editReply: step('answered')
        });

        expect(calls).toEqual(['acknowledged', 'work', 'answered']);
    });
});
