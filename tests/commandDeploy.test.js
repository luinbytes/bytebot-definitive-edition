const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mockPut = jest.fn();
jest.mock('discord.js', () => ({
    REST: class { setToken() { return this; } put(...args) { return mockPut(...args); } },
    Routes: {
        applicationGuildCommands: (c, g) => `/guild/${g}`,
        applicationCommands: () => '/global',
    },
}));
jest.mock('../src/utils/logger', () => ({
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn(), debug: jest.fn(), errorContext: jest.fn(),
}));
jest.mock('../src/utils/commandRegistration', () => ({
    ...jest.requireActual('../src/utils/commandRegistration'),
    loadCommandDefinitions: jest.fn(async () => ({ commands: [{ name: 'ping' }], hash: 'current-hash' })),
    writeCommandCache: jest.fn(async () => {}),
    registerCommands: jest.fn((...args) => jest.requireActual('../src/utils/commandRegistration').registerCommands(...args)),
}));

const logger = require('../src/utils/logger');
const commandHandler = require('../src/handlers/commandHandler');
const { readCommandCache, writeCommandCache, registerCommands } = require('../src/utils/commandRegistration');

describe('command cache / deploy', () => {
    const cwd = process.cwd();
    const env = { ...process.env };
    const argv = process.argv.slice();
    let tmp;

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cmd-cache-'));
        process.chdir(tmp);
        mockPut.mockReset();
        writeCommandCache.mockClear();
        Object.values(logger).forEach(fn => fn.mockClear());
        process.env.DISCORD_TOKEN = 't';
        process.env.CLIENT_ID = 'c';
        process.env.GUILD_ID = 'g';
    });
    afterEach(() => {
        process.chdir(cwd);
        process.env = { ...env };
        process.argv = argv.slice();
        jest.useRealTimers();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    test('cache JSON without hash resolves to undefined, not null', async () => {
        fs.writeFileSync('.command-cache.json', JSON.stringify({ timestamp: 1 }));
        expect(await readCommandCache()).toBeUndefined();
    });

    test('hashless cache + AUTO_DEPLOY=none skips registration', async () => {
        fs.writeFileSync('.command-cache.json', JSON.stringify({ timestamp: 1 }));
        process.env.AUTO_DEPLOY = 'none';
        await commandHandler({ commands: new Map() });
        expect(mockPut).not.toHaveBeenCalled();
    });

    test('missing cache + AUTO_DEPLOY=none still registers', async () => {
        process.env.AUTO_DEPLOY = 'none';
        mockPut.mockResolvedValue([{}]);
        await commandHandler({ commands: new Map() });
        expect(mockPut).toHaveBeenCalledTimes(1);
    });

    test('--deploy-all: guild waiting for a slot is not timed out while queued', async () => {
        jest.useFakeTimers();
        process.argv = [...argv, '--deploy-all'];
        const guilds = Array.from({ length: 5 }, (_, i) => [`g${i}`, { id: `g${i}`, name: `Guild${i}` }]);
        let ready;
        const client = { guilds: { cache: new Map(guilds) }, once: (_, cb) => { ready = cb; } };
        // Every request takes 25s: the 5th starts at 25s and ends at 50s (> 30s since queued).
        mockPut.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve([{}]), 25000)));

        await commandHandler(client);
        const done = ready();
        await jest.advanceTimersByTimeAsync(60000);
        await done;

        expect(mockPut).toHaveBeenCalledTimes(5);
        expect(logger.error).not.toHaveBeenCalled();
        expect(logger.success).toHaveBeenCalledWith('✓ Guild4 (g4)');
        expect(logger.info).toHaveBeenCalledWith('\nDeployment complete: 5 succeeded, 0 failed');
    });

    test('--deploy-all: running request still times out after 30s', async () => {
        jest.useFakeTimers();
        process.argv = [...argv, '--deploy-all'];
        let ready;
        const client = { guilds: { cache: new Map([['g0', { id: 'g0', name: 'Guild0' }]]) }, once: (_, cb) => { ready = cb; } };
        mockPut.mockImplementation(() => new Promise(() => {}));

        await commandHandler(client);
        const done = ready();
        await jest.advanceTimersByTimeAsync(31000);
        await done;

        expect(logger.error).toHaveBeenCalledWith('✗ Guild0 (g0): TIMEOUT');
    });

    test('--deploy-all: timed-out PUTs keep their slot, so outstanding requests never exceed 4', async () => {
        jest.useFakeTimers();
        process.argv = [...argv, '--deploy-all'];
        const guilds = Array.from({ length: 8 }, (_, i) => [`g${i}`, { id: `g${i}`, name: `Guild${i}` }]);
        let ready;
        const client = { guilds: { cache: new Map(guilds) }, once: (_, cb) => { ready = cb; } };
        let outstanding = 0;
        let maxOutstanding = 0;
        mockPut.mockImplementation(() => {
            maxOutstanding = Math.max(maxOutstanding, ++outstanding);
            return new Promise(resolve => setTimeout(() => { outstanding--; resolve([{}]); }, 60000));
        });

        await commandHandler(client);
        const done = ready();
        await jest.advanceTimersByTimeAsync(31000);
        const loggedAt31s = logger.error.mock.calls.map(([m]) => m);
        const putsAt31s = mockPut.mock.calls.length;

        await jest.advanceTimersByTimeAsync(100000);
        await done;

        expect(maxOutstanding).toBeLessThanOrEqual(4);
        // First wave is reported as timed out at 30s, and no new PUT starts while those requests are still running.
        expect(putsAt31s).toBe(4);
        expect(loggedAt31s).toEqual([0, 1, 2, 3].map(i => `✗ Guild${i} (g${i}): TIMEOUT`));
        expect(mockPut).toHaveBeenCalledTimes(8);
        expect(logger.error).toHaveBeenCalledTimes(8);
        expect(logger.error).toHaveBeenCalledWith('✗ Guild7 (g7): TIMEOUT');
        expect(logger.info).toHaveBeenCalledWith('\nDeployment complete: 0 succeeded, 8 failed');
    });

    describe('--deploy-all: hung requests', () => {
        const setup = count => {
            // No home guild among these, so the cache-skip warn stays out of the warn counts below.
            delete process.env.GUILD_ID;
            jest.useFakeTimers();
            process.argv = [...argv, '--deploy-all'];
            const guilds = Array.from({ length: count }, (_, i) => [`g${i}`, { id: `g${i}`, name: `Guild${i}` }]);
            let ready;
            const client = { guilds: { cache: new Map(guilds) }, once: (_, cb) => { ready = cb; } };
            const stats = { outstanding: 0, max: 0, aborted: 0 };
            return { client, stats, start: async () => { await commandHandler(client); return ready; } };
        };

        test('PUTs that honor abort: all guilds TIMEOUT, outstanding <= 4, deploy resolves', async () => {
            const { stats, start } = setup(8);
            mockPut.mockImplementation((route, { signal }) => new Promise((_, reject) => {
                stats.max = Math.max(stats.max, ++stats.outstanding);
                signal.addEventListener('abort', () => { stats.outstanding--; stats.aborted++; reject(new Error('aborted')); });
            }));

            const done = (await start())();
            await jest.advanceTimersByTimeAsync(200000);
            await done;

            expect(mockPut).toHaveBeenCalledTimes(8);
            expect(stats.aborted).toBe(8);
            expect(stats.max).toBeLessThanOrEqual(4);
            for (let i = 0; i < 8; i++) expect(logger.error).toHaveBeenCalledWith(`✗ Guild${i} (g${i}): TIMEOUT`);
            expect(logger.warn).not.toHaveBeenCalled();
            expect(logger.info).toHaveBeenCalledWith('\nDeployment complete: 0 succeeded, 8 failed');
        });

        test('PUTs that ignore abort: slot freed after grace with a warn, deploy resolves', async () => {
            const { start } = setup(5);
            mockPut.mockImplementation(() => new Promise(() => {}));

            const done = (await start())();
            await jest.advanceTimersByTimeAsync(64000);
            expect(mockPut).toHaveBeenCalledTimes(4); // still held until 60s abort + 5s grace
            await jest.advanceTimersByTimeAsync(2000);
            expect(mockPut).toHaveBeenCalledTimes(5);
            await jest.advanceTimersByTimeAsync(100000);
            await done;

            expect(logger.warn).toHaveBeenCalledTimes(5);
            expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Abandoned hung request for Guild0 (g0)'));
            expect(logger.error).toHaveBeenCalledWith('✗ Guild4 (g4): TIMEOUT');
            expect(logger.info).toHaveBeenCalledWith('\nDeployment complete: 0 succeeded, 5 failed');
        });

        test('deploy deadline: unstarted guilds are SKIPPED and the summary still prints', async () => {
            const { start } = setup(60); // deadline 900s; ignoring abort => a wave every 65s, wave 15 would start at 910s
            mockPut.mockImplementation(() => new Promise(() => {}));

            const done = (await start())();
            await jest.advanceTimersByTimeAsync(1000000);
            await done;

            expect(mockPut).toHaveBeenCalledTimes(56);
            for (let i = 56; i < 60; i++) {
                expect(logger.error).toHaveBeenCalledWith(`✗ Guild${i} (g${i}): SKIPPED (deploy deadline)`);
            }
            expect(logger.error).toHaveBeenCalledTimes(60);
            expect(logger.info).toHaveBeenCalledWith('\nDeployment complete: 0 succeeded, 60 failed');
        });
    });

    describe('--deploy-all: command cache', () => {
        const run = async (count, put) => {
            jest.useFakeTimers();
            process.argv = [...argv, '--deploy-all'];
            const guilds = Array.from({ length: count }, (_, i) => [`g${i}`, { id: `g${i}`, name: `Guild${i}` }]);
            guilds.push(['g', { id: 'g', name: 'Home' }]);
            let ready;
            const client = { guilds: { cache: new Map(guilds) }, once: (_, cb) => { ready = cb; } };
            mockPut.mockImplementation(put);
            await commandHandler(client);
            const done = ready();
            await jest.advanceTimersByTimeAsync(1000000);
            await done;
        };

        test('GUILD_ID failing to deploy leaves the cache untouched', async () => {
            await run(2, async route => { if (route === '/guild/g') throw new Error('Missing Access'); return [{}]; });
            expect(writeCommandCache).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Command cache not updated'));
        });

        test('GUILD_ID skipped by the deploy deadline leaves the cache untouched', async () => {
            process.env.GUILD_ID = 'g59';
            jest.useFakeTimers();
            process.argv = [...argv, '--deploy-all'];
            const guilds = Array.from({ length: 60 }, (_, i) => [`g${i}`, { id: `g${i}`, name: `Guild${i}` }]);
            let ready;
            const client = { guilds: { cache: new Map(guilds) }, once: (_, cb) => { ready = cb; } };
            mockPut.mockImplementation(() => new Promise(() => {}));
            await commandHandler(client);
            const done = ready();
            await jest.advanceTimersByTimeAsync(1000000);
            await done;
            expect(logger.error).toHaveBeenCalledWith('✗ Guild59 (g59): SKIPPED (deploy deadline)');
            expect(writeCommandCache).not.toHaveBeenCalled();
        });

        test('GUILD_ID deployed with another guild failing still caches the hash', async () => {
            await run(1, async route => { if (route === '/guild/g0') throw new Error('Missing Access'); return [{}]; });
            expect(writeCommandCache).toHaveBeenCalledTimes(1);
            expect(writeCommandCache).toHaveBeenCalledWith('current-hash');
        });

        test('a signal passed to the wrapped put is honored', async () => {
            const caller = new AbortController();
            registerCommands.mockImplementationOnce(rest => rest.put('/guild/g', { body: [], signal: caller.signal }));
            let received;
            await run(0, (_route, { signal }) => {
                received = signal;
                caller.abort();
                return Promise.resolve([{}]);
            });
            expect(received.aborted).toBe(true);
        });
    });
});
