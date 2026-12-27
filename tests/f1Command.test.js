jest.mock('axios', () => ({ get: jest.fn() }));
jest.mock('../src/utils/ephemeralHelper', () => ({ shouldBeEphemeral: jest.fn().mockResolvedValue(false) }));
const axios = require('axios');
const f1 = require('../src/commands/games/f1');

const NOW = new Date('2026-03-01T12:00:00Z');
const race = (key, end) => ({ session_key: key, date_end: end });

function respond(sessionsByYear) {
    axios.get.mockImplementation(async url => {
        const { pathname, searchParams } = new URL(url);
        if (pathname.endsWith('/sessions')) return { data: sessionsByYear[searchParams.get('year')] || [] };
        return { data: [
            { driver_number: 1, name_acronym: 'VER', team_name: 'Red Bull' },
            { driver_number: 4, name_acronym: 'NOR', team_name: 'McLaren' },
            { driver_number: 81, name_acronym: 'PIA', team_name: 'McLaren' }
        ] };
    });
}

async function drivers(year = null) {
    const interaction = {
        user: { tag: 'lu' }, deferReply: jest.fn(), editReply: jest.fn(),
        options: { getSubcommand: () => 'drivers', getInteger: () => year }
    };
    await f1.execute(interaction);
    return interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
}

beforeEach(() => jest.useFakeTimers({ now: NOW }));
afterEach(() => jest.useRealTimers());

test('drivers skips races that have not finished and groups the grid by team', async () => {
    respond({ 2026: [race('future', '2026-12-01T00:00:00Z'), race('old', '2026-01-10T00:00:00Z'), race('latest', '2026-02-10T00:00:00Z')] });
    const embed = await drivers();
    expect(axios.get.mock.calls.at(-1)[0]).toContain('/drivers?session_key=latest');
    expect(embed.title).toContain('F1 Drivers 2026');
    expect(embed.fields).toEqual([
        { name: 'Red Bull', value: '#1 VER', inline: true },
        { name: 'McLaren', value: '#4 NOR, #81 PIA', inline: true }
    ]);
});

test('drivers skips a cancelled race', async () => {
    respond({ 2026: [race('ran', '2026-01-10T00:00:00Z'), { ...race('cancelled', '2026-02-10T00:00:00Z'), is_cancelled: true }] });
    await drivers();
    expect(axios.get.mock.calls.at(-1)[0]).toContain('/drivers?session_key=ran');
});

test('drivers falls back to last year only when no year was asked for', async () => {
    respond({ 2026: [race('future', '2026-12-01T00:00:00Z')], 2025: [race('last', '2025-12-01T00:00:00Z')] });
    expect((await drivers()).title).toContain('F1 Drivers 2025');
    expect((await drivers(2026)).title).toContain('No Sessions Found');
});
