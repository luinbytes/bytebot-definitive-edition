const {
    UserFacingError, handleCommandError, handleDMError, generateErrorId, publicErrorMessage, safeReply
} = require('../src/utils/errorHandlerUtil');
const logger = require('../src/utils/logger');

jest.mock('../src/utils/logger', () => ({
    error: jest.fn(),
    debug: jest.fn()
}));

jest.mock('../src/utils/embeds', () => ({
    error: jest.fn((title, description) => ({
        setFooter: jest.fn().mockReturnThis(),
        data: { title, description }
    }))
}));

const interaction = overrides => ({
    reply: jest.fn().mockResolvedValue({}),
    editReply: jest.fn().mockResolvedValue({}),
    replied: false,
    deferred: false,
    ...overrides
});

describe('Error Handler Utility', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('only explicitly user-facing errors expose their diagnostic', () => {
        expect(publicErrorMessage(new UserFacingError('Provider is unavailable.'))).toBe('Provider is unavailable.');
        expect(publicErrorMessage(new Error('secret provider detail'))).toBeNull();
    });

    describe('generateErrorId', () => {
        test('should generate unique IDs', () => {
            const id1 = generateErrorId();
            const id2 = generateErrorId();
            expect(id1).not.toBe(id2);
        });
    });

    describe('handleCommandError', () => {
        test('should log error with unique ID', async () => {
            const mockInteraction = interaction();

            const error = new Error('Test error');
            await handleCommandError(error, mockInteraction, 'testing command');

            expect(logger.error).toHaveBeenCalled();
            const logCall = logger.error.mock.calls[0];
            expect(logCall[0]).toMatch(/\[[0-9a-f]{8}\]/); // Check for error ID
            expect(logCall[0]).toContain('testing command');
        });

        test.each([
            [10003, 'Unknown Channel'],
            [10008, 'Unknown Message'],
            [10013, 'Unknown User'],
            [50013, 'Missing Permissions'],
            [50035, 'Invalid Form Body']
        ])('should handle Discord API error %i with a specific message', async (code, message) => {
            const mockInteraction = interaction();

            await handleCommandError(Object.assign(new Error('raw'), { code }), mockInteraction, 'deleting channel');

            expect(mockInteraction.reply.mock.calls[0][0].embeds[0].data.description).toContain(message);
        });

        test.each([
            [true, 'by default', undefined],
            [false, 'when asked', { ephemeral: false }]
        ])('should reply with ephemeral %s %s', async (ephemeral, _when, options) => {
            const mockInteraction = interaction();

            await handleCommandError(new Error('Test error'), mockInteraction, 'testing', options);

            expect(mockInteraction.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral }));
        });
    });

    describe('handleDMError', () => {
        test('should log DM disabled errors as debug', () => {
            const error = new Error('Cannot send messages to this user');
            error.code = 50007;

            handleDMError(error, '123456789', 'test notification');

            expect(logger.debug).toHaveBeenCalled();
            const logCall = logger.debug.mock.calls[0];
            expect(logCall[0]).toContain('123456789');
            expect(logCall[0]).toContain('test notification');
        });

        test('should log other errors as error level', () => {
            const error = new Error('Unknown error');
            error.code = 50001;

            handleDMError(error, '123456789', 'test notification');

            expect(logger.error).toHaveBeenCalled();
        });
    });

    describe('safeReply', () => {
        test('should reply when interaction not replied/deferred', async () => {
            const mockInteraction = interaction();

            const options = { content: 'test' };
            await safeReply(mockInteraction, options);

            expect(mockInteraction.reply).toHaveBeenCalledWith(options);
            expect(mockInteraction.editReply).not.toHaveBeenCalled();
        });

        test.each(['replied', 'deferred'])('should editReply when interaction already %s', async state => {
            const mockInteraction = interaction({ [state]: true });

            const options = { content: 'test' };
            await safeReply(mockInteraction, options);

            expect(mockInteraction.editReply).toHaveBeenCalledWith(options);
            expect(mockInteraction.reply).not.toHaveBeenCalled();
        });

        test('should catch and log errors from failed replies', async () => {
            await safeReply(interaction({ reply: jest.fn().mockRejectedValue(new Error('Failed to reply')) }), { content: 'test' });

            expect(logger.error).toHaveBeenCalled();
        });
    });
});
