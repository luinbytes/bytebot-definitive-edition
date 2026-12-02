const mockPut = jest.fn();
const mockGet = jest.fn();
jest.mock('discord.js', () => ({
    ...jest.requireActual('discord.js'),
    REST: class { setToken() { return this; } put(...a) { return mockPut(...a); } get(...a) { return mockGet(...a); } },
    Routes: { applicationGuildCommands: (c, g) => `/guild/${g}`, applicationCommands: () => '/global' },
}));
jest.mock('../src/utils/logger', () => ({
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn(), debug: jest.fn(), errorContext: jest.fn(),
}));
jest.mock('../src/utils/commandRegistration', () => ({
    ...jest.requireActual('../src/utils/commandRegistration'),
    loadCommandDefinitions: jest.fn(async () => ({ commands: [{ name: 'ping' }], hash: 'h' })),
    writeCommandCache: jest.fn(async () => {}),
}));

const { registerCommands } = require('../src/utils/commandRegistration');
const deploy = require('../src/commands/developer/deploy');

// Hangs until its signal aborts, then rejects like @discordjs/rest does.
const hangUntilAborted = (route, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason ?? new Error('AbortError')));
});

describe('single-guild /deploy cancellation', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        mockPut.mockReset();
        mockGet.mockReset().mockResolvedValue([]);
        process.env.DISCORD_TOKEN = 't';
        process.env.CLIENT_ID = 'c';
    });
    afterEach(() => jest.useRealTimers());

    test('hanging PUT: TIMEOUT reply at 30s, request aborted at 60s, no pending timers', async () => {
        let putSignal;
        mockPut.mockImplementation((route, opts) => { putSignal = opts.signal; return hangUntilAborted(route, opts); });
        const interaction = {
            guild: { id: 'g1', name: 'Guild1' },
            options: { getString: () => 'guild' },
            editReply: jest.fn(async () => {}),
        };

        const done = deploy.execute(interaction);
        await jest.advanceTimersByTimeAsync(29999);
        expect(putSignal.aborted).toBe(false);
        expect(interaction.editReply).toHaveBeenCalledTimes(1); // only "Deploying..."
        await jest.advanceTimersByTimeAsync(1);
        await done;

        expect(interaction.editReply).toHaveBeenCalledTimes(2);
        const last = interaction.editReply.mock.calls[1][0].embeds[0].toJSON();
        expect(last.title).toContain('Deployment Failed');
        expect(last.description).toContain('timed out after 30 seconds');
        expect(putSignal.aborted).toBe(false);

        await jest.advanceTimersByTimeAsync(30000);
        expect(putSignal.aborted).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('caller-supplied signal aborts the request early', async () => {
        let putSignal;
        mockPut.mockImplementation((route, opts) => { putSignal = opts.signal; return hangUntilAborted(route, opts); });
        const caller = new AbortController();
        const result = registerCommands({ put: mockPut }, '/r', [], { signal: caller.signal });
        const assertion = expect(result).rejects.toBeDefined();

        await jest.advanceTimersByTimeAsync(5000);
        expect(putSignal.aborted).toBe(false);
        caller.abort(new Error('caller'));
        await assertion;
        expect(putSignal.aborted).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('fast PUT clears both timers', async () => {
        mockPut.mockResolvedValue([{}]);
        await expect(registerCommands({ put: mockPut }, '/r', [])).resolves.toEqual([{}]);
        await jest.advanceTimersByTimeAsync(0);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('hanging GET: error reply at 30s, request aborted at 60s, no deploy, no pending timers', async () => {
        const getSignals = [];
        // A GET sent without a signal never settles, like a hung socket nothing can cancel.
        mockGet.mockImplementation((route, opts) => {
            getSignals.push(opts?.signal);
            return opts?.signal ? hangUntilAborted(route, opts) : new Promise(() => {});
        });
        const interaction = {
            guild: { id: 'g1', name: 'Guild1' },
            options: { getString: () => 'guild' },
            editReply: jest.fn(async () => {}),
        };

        const done = deploy.execute(interaction);
        await jest.advanceTimersByTimeAsync(29999);
        expect(interaction.editReply).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        expect(interaction.editReply).toHaveBeenCalledTimes(1);
        await done;

        const last = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
        expect(last.title).toContain('Deployment Failed');
        expect(last.description).toContain('timed out after 30 seconds');
        expect(mockGet).toHaveBeenCalledTimes(1); // guild GET not attempted after the global GET timed out
        expect(mockPut).not.toHaveBeenCalled();
        expect(getSignals[0]?.aborted).toBe(false);

        await jest.advanceTimersByTimeAsync(30000);
        expect(getSignals[0]?.aborted).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('non-timeout GET errors stay non-fatal', async () => {
        mockGet.mockRejectedValue(new Error('boom'));
        mockPut.mockResolvedValue([{}]);
        const interaction = {
            guild: { id: 'g1', name: 'Guild1' },
            options: { getString: () => 'guild' },
            editReply: jest.fn(async () => {}),
        };
        await deploy.execute(interaction);
        expect(mockPut).toHaveBeenCalledTimes(1);
        expect(interaction.editReply.mock.calls.at(-1)[0].embeds[0].toJSON().title).toContain('Deployment Complete');
    });
});
