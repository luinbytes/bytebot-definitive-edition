jest.mock('../src/utils/logger', () => ({
    info: jest.fn(), success: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), errorContext: jest.fn()
}));

const logger = require('../src/utils/logger');
const interactionCreate = require('../src/events/interactionCreate');

let nextId = 0;
function component(customId, { deferred = false } = {}) {
    return {
        id: `interaction-${++nextId}`,
        customId,
        user: { id: 'user1' },
        guildId: 'guild1',
        deferred,
        replied: false,
        isButton: () => true,
        isAnySelectMenu: () => false,
        isStringSelectMenu: () => false,
        isModalSubmit: () => false,
        isAutocomplete: () => false,
        reply: jest.fn().mockResolvedValue({}),
        followUp: jest.fn().mockResolvedValue({})
    };
}

describe('service component failures', () => {
    beforeEach(() => jest.clearAllMocks());

    const failing = () => ({ handleInteraction: jest.fn().mockRejectedValue(new Error('boom')) });

    test.each([
        ['eventlogs:add', 'Event Log', client => { client.eventLoggingService = failing(); }],
        ['levels:page', 'Levels', client => { client.commands = new Map([['levels', failing()]]); }],
        ['community:poll', 'Community', client => { client.communityUtilityService = failing(); }],
        ['fun:game', 'Fun', client => { client.funService = failing(); }],
        ['economy:game', 'Economy', client => { client.economyService = failing(); }],
        ['giveaway:enter', 'Giveaway', client => { client.giveawayService = failing(); }],
        ['ticket:open', 'Ticket', client => { client.ticketService = failing(); }]
    ])('%s failures are logged and answered', async (customId, label, setup) => {
        const client = { commands: new Map(), contextMenus: new Map() };
        setup(client);
        const interaction = component(customId);

        await expect(interactionCreate.execute(interaction, client)).resolves.toBeUndefined();

        expect(logger.errorContext).toHaveBeenCalledWith(`${label} Interaction Error`, expect.any(Error), expect.objectContaining({ customId }));
        expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: expect.any(Array) }));
    });

    test('a deferred interaction gets a follow-up instead of a second reply', async () => {
        const client = { commands: new Map(), contextMenus: new Map(), economyService: failing() };
        const interaction = component('economy:game', { deferred: true });

        await interactionCreate.execute(interaction, client);

        expect(interaction.reply).not.toHaveBeenCalled();
        expect(interaction.followUp).toHaveBeenCalledTimes(1);
    });
});
