jest.mock('discord.js', () => {
    const actual = jest.requireActual('discord.js');
    return { ...actual, REST: jest.fn(() => ({ setToken: () => mockRest })) };
});
const mockRest = { get: jest.fn(), put: jest.fn() };
const unregister = require('../src/commands/developer/unregister');

function setup(answer, scope = 'both') {
    const button = { user: { id: 'dev' }, customId: `clear_${answer}`, update: jest.fn(), editReply: jest.fn() };
    const awaitMessageComponent = jest.fn(async ({ filter }) => {
        if (answer === 'timeout') throw new Error('time');
        expect(filter({ ...button, user: { id: 'other' } })).toBe(false);
        expect(filter(button)).toBe(true);
        return button;
    });
    const interaction = {
        user: { id: 'dev' }, guild: { id: 'guild1', name: 'Guild' }, options: { getString: () => scope },
        editReply: jest.fn().mockResolvedValue({ awaitMessageComponent })
    };
    return { button, interaction, awaitMessageComponent };
}
const title = mock => mock.mock.calls.at(-1)[0].embeds[0].toJSON().title;

beforeEach(() => {
    process.env.CLIENT_ID = 'client';
    mockRest.get.mockReset().mockResolvedValue([{}, {}]);
    mockRest.put.mockReset().mockResolvedValue([]);
});

test('confirming clears the chosen registrations and reports each one', async () => {
    const { button, interaction, awaitMessageComponent } = setup('confirm');
    await unregister.execute(interaction);

    expect(awaitMessageComponent).toHaveBeenCalledWith(expect.objectContaining({ time: 30000 }));
    expect(mockRest.put.mock.calls).toEqual([
        ['/applications/client/commands', { body: [] }],
        ['/applications/client/guilds/guild1/commands', { body: [] }]
    ]);
    const { title: heading, description } = button.editReply.mock.calls[0][0].embeds[0].toJSON();
    expect(heading).toContain('Commands Cleared');
    expect(description).toContain('Cleared **2** global commands');
    expect(description).toContain('Cleared **2** guild commands from **Guild**');
});

test('one failed target does not stop the other', async () => {
    const { button, interaction } = setup('confirm');
    mockRest.get.mockRejectedValueOnce(new Error('offline'));
    await unregister.execute(interaction);

    expect(mockRest.put.mock.calls).toEqual([['/applications/client/guilds/guild1/commands', { body: [] }]]);
    expect(title(button.editReply)).toContain('Partially Completed');
});

test.each([['cancel', 'Operation Cancelled'], ['timeout', 'Operation Timed Out']])('%s clears nothing', async (answer, heading) => {
    const { button, interaction } = setup(answer);
    await unregister.execute(interaction);

    expect(mockRest.put).not.toHaveBeenCalled();
    const reply = answer === 'cancel' ? button.update : interaction.editReply;
    expect(title(reply)).toContain(heading);
    expect(reply.mock.calls.at(-1)[0].components).toEqual([]);
});
