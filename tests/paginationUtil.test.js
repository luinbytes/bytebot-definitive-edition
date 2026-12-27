/**
 * Pagination Utility Tests
 * Tests reusable pagination functions
 */

const { createPaginationButtons, paginateArray, handlePaginationInteraction } = require('../src/utils/paginationUtil');

describe('Pagination Utility', () => {
    describe('createPaginationButtons', () => {
        test.each([[0, true, false], [1, false, false], [2, false, true]])('page %i of 3 disables the right buttons', (page, prevDisabled, nextDisabled) => {
            const { components } = createPaginationButtons(page, 3, 'test').toJSON();
            expect(components.map(button => [button.custom_id, Boolean(button.disabled)]))
                .toEqual([['test_prev', prevDisabled], ['test_next', nextDisabled]]);
        });
    });

    describe('paginateArray', () => {
        test.each([
            [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3, [[1, 2, 3], [4, 5, 6], [7, 8, 9], [10]]],
            [[], 5, []],
            [[1, 2, 3], 5, [[1, 2, 3]]],
            [[1, 2, 3, 4, 5, 6], 3, [[1, 2, 3], [4, 5, 6]]]
        ])('splits %j into pages of %i', (items, size, pages) => {
            expect(paginateArray(items, size)).toEqual(pages);
        });
    });

    describe('handlePaginationInteraction', () => {
        let mockCollector;
        let mockMessage;
        let mockInteraction;

        beforeEach(() => {
            mockCollector = {
                on: jest.fn(),
                listeners: {}
            };

            // Set up event emitter simulation
            mockCollector.on.mockImplementation((event, handler) => {
                mockCollector.listeners[event] = handler;
                return mockCollector;
            });

            mockMessage = {
                createMessageComponentCollector: jest.fn().mockReturnValue(mockCollector),
                edit: jest.fn().mockResolvedValue({})
            };

            mockInteraction = {
                user: { id: '123' }
            };
        });

        test('should create collector with correct timeout', async () => {
            const renderPage = jest.fn().mockResolvedValue({ data: { title: 'Page' } });

            await handlePaginationInteraction({
                message: mockMessage,
                interaction: mockInteraction,
                renderPage,
                totalPages: 3,
                customIdPrefix: 'test',
                timeout: 60000
            });

            expect(mockMessage.createMessageComponentCollector).toHaveBeenCalledWith(
                expect.objectContaining({
                    time: 60000
                })
            );
        });

        test('should remove buttons on collector end', async () => {
            const renderPage = jest.fn().mockResolvedValue({ data: { title: 'Page' } });

            await handlePaginationInteraction({
                message: mockMessage,
                interaction: mockInteraction,
                renderPage,
                totalPages: 3
            });

            // Trigger the 'end' event
            await mockCollector.listeners.end();

            expect(mockMessage.edit).toHaveBeenCalledWith({ components: [] });
        });

        test('should validate user on button click', async () => {
            const renderPage = jest.fn().mockResolvedValue({ data: { title: 'Page' } });

            await handlePaginationInteraction({
                message: mockMessage,
                interaction: mockInteraction,
                renderPage,
                totalPages: 3,
                customIdPrefix: 'test'
            });

            const mockButtonInteraction = {
                user: { id: '999' }, // Different user
                reply: jest.fn().mockResolvedValue({}),
                customId: 'test_next'
            };

            // Trigger the 'collect' event with wrong user
            await mockCollector.listeners.collect(mockButtonInteraction);

            expect(mockButtonInteraction.reply).toHaveBeenCalled();
            expect(renderPage).not.toHaveBeenCalled();
        });

        test('should navigate to next page', async () => {
            const renderPage = jest.fn()
                .mockResolvedValueOnce({ data: { title: 'Page 0' } })
                .mockResolvedValueOnce({ data: { title: 'Page 1' } });

            await handlePaginationInteraction({
                message: mockMessage,
                interaction: mockInteraction,
                renderPage,
                totalPages: 3,
                customIdPrefix: 'test'
            });

            const mockButtonInteraction = {
                user: { id: '123' }, // Same user
                update: jest.fn().mockResolvedValue({}),
                customId: 'test_next'
            };

            // Trigger the 'collect' event with next button
            await mockCollector.listeners.collect(mockButtonInteraction);

            expect(renderPage).toHaveBeenCalledWith(1); // Should render page 1
            expect(mockButtonInteraction.update).toHaveBeenCalledWith(expect.objectContaining({
                allowedMentions: { parse: [] }
            }));
        });

        test('answers the click instead of rejecting when a page fails to render', async () => {
            const renderPage = jest.fn().mockRejectedValue(new Error('row vanished'));
            await handlePaginationInteraction({
                message: mockMessage, interaction: mockInteraction, renderPage, totalPages: 3, customIdPrefix: 'test'
            });
            const click = {
                user: { id: '123' }, customId: 'test_next', replied: false, deferred: false,
                update: jest.fn(), reply: jest.fn().mockResolvedValue({}), followUp: jest.fn()
            };

            await expect(mockCollector.listeners.collect(click)).resolves.toBeUndefined();
            expect(click.update).not.toHaveBeenCalled();
            expect(click.reply).toHaveBeenCalledWith(expect.objectContaining({
                embeds: [expect.objectContaining({ data: expect.objectContaining({ title: '❌ Page Unavailable' }) })]
            }));
        });

        test('should navigate to previous page', async () => {
            const renderPage = jest.fn(async page => ({ data: { title: `Page ${page}` } }));

            await handlePaginationInteraction({
                message: mockMessage,
                interaction: mockInteraction,
                renderPage,
                totalPages: 3,
                customIdPrefix: 'test'
            });

            for (const action of ['next', 'next', 'prev', 'prev', 'prev']) {
                await mockCollector.listeners.collect({
                    user: { id: '123' }, update: jest.fn().mockResolvedValue({}), customId: `test_${action}`
                });
            }

            expect(renderPage.mock.calls).toEqual([[1], [2], [1], [0], [0]]);
        });
    });
});
