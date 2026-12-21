jest.mock('../src/utils/logger', () => ({
    info: jest.fn(), success: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn()
}));

const logger = require('../src/utils/logger');
const { execute } = require('../src/handlers/eventHandler');

describe('event handler failures', () => {
    beforeEach(() => jest.clearAllMocks());

    test('a rejected handler is logged with its Error instead of escaping', async () => {
        const failure = new Error('database locked');
        const event = { name: 'messageCreate', execute: jest.fn().mockRejectedValue(failure) };

        await expect(execute(event, {}, [{ guildId: 'guild1' }])).resolves.toBeUndefined();
        expect(logger.error).toHaveBeenCalledWith('Event handler messageCreate failed:', failure);
    });

    test('a handler that throws synchronously is logged too', async () => {
        const failure = new Error('bad state');
        const event = { name: 'guildCreate', execute: jest.fn(() => { throw failure; }) };

        await expect(execute(event, {}, [])).resolves.toBeUndefined();
        expect(logger.error).toHaveBeenCalledWith('Event handler guildCreate failed:', failure);
    });

    test('a successful handler still receives its arguments and the client', async () => {
        const client = {};
        const event = { name: 'ready', execute: jest.fn().mockResolvedValue('done') };

        await expect(execute(event, client, ['arg'])).resolves.toBe('done');
        expect(event.execute).toHaveBeenCalledWith('arg', client);
        expect(logger.error).not.toHaveBeenCalled();
    });
});
