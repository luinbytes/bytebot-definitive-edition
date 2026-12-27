jest.mock('../src/database', () => ({ db: {} }));

describe('Starboard System', () => {
    describe('Service Configuration', () => {
        test('config cache should invalidate correctly', () => {
            const StarboardService = require('../src/services/starboardService');
            const mockClient = { channels: { cache: new Map() } };
            const service = new StarboardService(mockClient);

            const mockConfig = { guildId: '123', channelId: '456', threshold: 5 };
            service.configCache.set('123', mockConfig);
            expect(service.configCache.has('123')).toBe(true);

            service.invalidateCache('123');
            expect(service.configCache.has('123')).toBe(false);
        });
    });

    describe('Debouncing', () => {
        let service;

        afterEach(async () => {
            await service?.cleanup();
            jest.useRealTimers();
        });

        test('coalesces repeated events until two seconds after the latest event', async () => {
            jest.useFakeTimers();
            const StarboardService = require('../src/services/starboardService');
            const mockClient = { channels: { fetch: jest.fn().mockResolvedValue(null) } };
            service = new StarboardService(mockClient);

            service.queueStarboardUpdate('msg1', 'channel-1');
            await jest.advanceTimersByTimeAsync(1000);
            service.queueStarboardUpdate('msg1', 'channel-1');
            await jest.advanceTimersByTimeAsync(1999);
            expect(mockClient.channels.fetch).not.toHaveBeenCalled();
            await jest.advanceTimersByTimeAsync(1);
            expect(mockClient.channels.fetch).toHaveBeenCalledTimes(1);
            expect(mockClient.channels.fetch).toHaveBeenCalledWith('channel-1');
        });
    });
});

test('/server starboard setup limits the threshold to 1 through 50', () => {
    const { options } = require('../src/commands/administration/server').data.toJSON();
    const find = (list, name) => list.find(option => option.name === name);
    const setup = find(find(options, 'starboard').options, 'setup');

    expect(find(setup.options, 'threshold')).toMatchObject({ min_value: 1, max_value: 50 });
});
