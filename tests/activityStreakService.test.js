const ActivityStreakService = require('../src/services/activityStreakService');

describe('Activity Streak Service', () => {
    let service;
    let mockClient;

    beforeEach(() => {
        mockClient = {};
        service = new ActivityStreakService(mockClient);
    });

    afterEach(() => {
        service?.cleanup();
    });

    describe('Date Utilities', () => {
        test('getTodayDateString should return YYYY-MM-DD format', () => {
            const today = service.getTodayDateString();
            expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        });

        test('getDaysBetween should calculate correct day difference', () => {
            expect(service.getDaysBetween('2025-01-01', '2025-01-01')).toBe(0);
            expect(service.getDaysBetween('2025-01-01', '2025-01-02')).toBe(1);
            expect(service.getDaysBetween('2025-01-01', '2025-01-05')).toBe(4);
            expect(service.getDaysBetween('2025-01-01', '2025-02-01')).toBe(31);
        });

        test('getDaysBetween should handle reverse order dates', () => {
            const result = service.getDaysBetween('2025-01-05', '2025-01-01');
            expect(Math.abs(result)).toBe(4);
        });
    });

    describe('Cleanup', () => {
        test('cleanup stops the daily check', () => {
            jest.useFakeTimers({ now: new Date('2026-01-01T23:00:00Z') });
            try {
                service.checkMissedDays = jest.fn();
                service.processDailyStreaks = jest.fn();
                service.startDailyCheck();
                jest.advanceTimersByTime(60 * 60 * 1000);
                expect(service.processDailyStreaks).toHaveBeenCalledTimes(1);
                jest.advanceTimersByTime(24 * 60 * 60 * 1000);
                expect(service.processDailyStreaks).toHaveBeenCalledTimes(2);

                service.cleanup();
                expect(jest.getTimerCount()).toBe(0);
            } finally {
                jest.useRealTimers();
            }
        });
    });
});
