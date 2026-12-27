const { Worker } = require('worker_threads');
const AutoResponderService = require('../src/services/autoResponderService');

function isolatedMatch(content, trigger, matchType, workerFault) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(`
            const workerThreads = require('worker_threads');
            const { parentPort, workerData, Worker } = workerThreads;
            if (workerData.workerFault) {
                let failed = false;
                workerThreads.Worker = class extends Worker {
                    constructor(filename, options) {
                        if (!failed && workerData.workerFault === 'startup') {
                            failed = true;
                            super('setInterval(() => {}, 1000)', { eval: true });
                            return;
                        }
                        super(filename, options);
                        if (!failed) {
                            failed = true;
                            queueMicrotask(() => workerData.workerFault === 'error'
                                ? this.emit('error', new Error('Injected worker failure'))
                                : this.terminate());
                        }
                    }
                };
            }
            const AutoResponderService = require(workerData.servicePath);
            const service = new AutoResponderService({});
            const heartbeat = setInterval(() => parentPort.postMessage({ heartbeat: true }), 10);
            parentPort.once('message', async () => {
                const matched = await service.matchesTrigger(workerData.content, workerData.trigger, workerData.matchType);
                const recovered = await service.matchesTrigger('HELLO123', '^hello[0-9]+$', 'regex');
                await service.cleanup();
                clearInterval(heartbeat);
                parentPort.postMessage({ finished: true, matched, recovered });
            });
            parentPort.postMessage({ ready: true });
        `, {
            eval: true,
            workerData: { servicePath: require.resolve('../src/services/autoResponderService'), content, trigger, matchType, workerFault }
        });
        let heartbeat = false;
        let timer = setTimeout(() => finish({ finished: false }), 3000);
        const finish = async result => {
            clearTimeout(timer);
            await worker.terminate();
            resolve({ ...result, heartbeat });
        };
        worker.on('error', async error => {
            clearTimeout(timer);
            await worker.terminate();
            reject(error);
        });
        worker.on('message', result => {
            if (result.ready) {
                clearTimeout(timer);
                timer = setTimeout(() => finish({ finished: false }), 2000);
                worker.postMessage('match');
            } else if (result.heartbeat) heartbeat = true;
            else if (result.finished) finish(result);
        });
    });
}

describe('Auto-Responder System', () => {
    let service;

    beforeEach(() => {
        service = new AutoResponderService({});
    });

    afterEach(() => service.cleanup());

    test('uses the current public 500-responder maximum', () => {
        expect(AutoResponderService.MAX_AUTO_RESPONDERS).toBe(500);
    });

    describe('Trigger Matching', () => {
        test.each([
            ['hello', 'hello', 'exact', true],
            ['Hello', 'hello', 'exact', true],
            ['hello world', 'hello', 'exact', false],
            ['hello world', 'world', 'contains', true],
            ['test message', 'sage', 'contains', true],
            ['test', 'example', 'contains', false],
            ['hello world', 'hello*', 'wildcard', true],
            ['test123', 'test?23', 'wildcard', true],
            ['hello world', 'hello', 'wildcard', false],
            ['file1.txt', 'file[1].*', 'wildcard', false],
            ['hello123', 'hello\\d+', 'regex', true],
            ['test@example.com', '\\S+@\\S+', 'regex', true],
            ['hello', 'world', 'regex', false],
            ['test', '[invalid(', 'regex', false],
            ['HELLO', '^hello$', 'regex', true],
            ['123', '\\D+', 'regex', false],
            ['ABC', '\\D+', 'regex', true],
            ['K', 'k', 'regex', false],
            ['FILE[1].TXT', 'file[1].*', 'wildcard', true],
            ['hello\n', 'hello', 'wildcard', false],
            ['a\nb', 'a*b', 'wildcard', false],
            ['😀', '?', 'wildcard', false],
            ['😀', '??', 'wildcard', true],
            ['hello', 'hello', 'unknown', false]
        ])('matching preserves %p against %p in %s mode', async (content, trigger, mode, expected) => {
            expect(await service.matchesTrigger(content, trigger, mode)).toBe(expected);
        });

        test.each([
            ['regex', '(a+)+$'],
            ['wildcard', '*a'.repeat(30) + 'b']
        ])('%s matching times out without blocking its caller', async (matchType, trigger) => {
            expect(await isolatedMatch('a'.repeat(100) + '!', trigger, matchType)).toEqual({
                finished: true, matched: false, heartbeat: true, recovered: true
            });
        });

        test.each(['exit', 'error', 'startup'])('a worker %s fails closed and the next match recovers', async fault => {
            expect(await isolatedMatch('hello', '^hello$', 'regex', fault)).toEqual(expect.objectContaining({
                finished: true, matched: false, recovered: true
            }));
        });

        test('a full matcher backlog rejects overflow without affecting another service', async () => {
            const other = new AutoResponderService({});
            const pending = Array.from({ length: 32 }, () => service.matchesTrigger('hello', '^hello$', 'regex'));
            await expect(service.matchesTrigger('hello', '^hello$', 'regex')).resolves.toBe(false);
            await expect(other.matchesTrigger('hello', 'hello*', 'wildcard')).resolves.toBe(true);
            expect(await Promise.all(pending)).toEqual(Array(32).fill(true));
            await other.cleanup();
        });

        test('shutdown settles active and queued matches and refuses further matching', async () => {
            const pending = Array.from({ length: 4 }, () => service.matchesTrigger('hello', '^hello$', 'regex'));
            await service.cleanup();
            expect(await Promise.all(pending)).toEqual([false, false, false, false]);
            await expect(service.matchesTrigger('hello', 'hello', 'exact')).resolves.toBe(false);
            await expect(service.matchesTrigger('hello', '^hello$', 'regex')).resolves.toBe(false);
            await service.cleanup();
        });
    });

    test('parses every response variable', () => {
        const message = {
            author: { id: '123', username: 'TestUser' }, guild: { name: 'Test Server' }, channel: { id: '456' }
        };

        expect(service.parseResponse('{user} {mention} {server} {channel} {username}', message))
            .toBe('<@123> <@123> Test Server <#456> TestUser');
    });

    describe('Cache Management', () => {
        test('should respect cache expiry', () => {
            jest.useFakeTimers();

            const mockResponses = [{ id: 1, trigger: 'test' }];
            service.cacheResponses('guild1', mockResponses);

            // Should be cached
            expect(service.getCachedResponses('guild1')).toEqual(mockResponses);

            // Fast-forward past expiry (5 minutes)
            jest.advanceTimersByTime(301000);

            // Should be expired
            expect(service.getCachedResponses('guild1')).toBeNull();

            jest.useRealTimers();
        });

        test('should invalidate cache', () => {
            const mockResponses = [{ id: 1, trigger: 'test' }];
            service.cacheResponses('guild1', mockResponses);
            expect(service.getCachedResponses('guild1')).toEqual(mockResponses);

            service.invalidateCache('guild1');
            expect(service.getCachedResponses('guild1')).toBeNull();
        });
    });
});
