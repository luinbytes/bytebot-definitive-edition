// Mocks every service ready.js starts except the ones its tests exercise. Require this before anything from src.
const mockNothingPending = { recovered: 0, remaining: 0, retryAfterMs: null, failures: [] };
const mockRecoverPendingIncidents = jest.fn().mockResolvedValue(mockNothingPending);
const mockRecordActivity = jest.fn();
const mockAnalyticsInstances = [];

jest.mock('../../src/utils/logger', () => ({
    debug: jest.fn(), info: jest.fn(), success: jest.fn(), warn: jest.fn(),
    error: jest.fn(), errorContext: jest.fn()
}));
jest.mock('../../src/services/birthdayService', () => jest.fn().mockImplementation(() => ({
    startDailyCheck: jest.fn()
})));
jest.mock('../../src/services/autoResponderService', () => jest.fn());
jest.mock('../../src/services/lastfmOAuthServer', () => ({
    LastfmOAuthServer: jest.fn().mockImplementation(() => ({ start: jest.fn().mockResolvedValue(false) }))
}));
jest.mock('../../src/services/starboardService', () => jest.fn());
jest.mock('../../src/services/reminderService', () => jest.fn().mockImplementation(() => ({
    loadReminders: jest.fn()
})));
jest.mock('../../src/services/activityStreakService', () => jest.fn().mockImplementation(() => ({
    startDailyCheck: jest.fn(),
    cleanupOrphanedRoles: jest.fn().mockResolvedValue(undefined),
    recordActivity: mockRecordActivity
})));
jest.mock('../../src/services/antinukeService', () => ({
    recoverPendingIncidents: mockRecoverPendingIncidents
}));
jest.mock('../../src/services/antiraidService', () => ({
    recoverLockdowns: jest.fn().mockResolvedValue({ recovered: 0, failures: [] }),
    recoverPendingIncidents: jest.fn().mockReturnValue(0)
}));
jest.mock('../../src/services/automodService', () => ({
    reconcileNativeRules: jest.fn().mockResolvedValue({ reconciled: 0, failures: [] }),
    recoverPendingIncidents: jest.fn().mockReturnValue(0)
}));
jest.mock('../../src/services/levelAnalyticsService', () => {
    const LevelAnalyticsService = jest.requireActual('../../src/services/levelAnalyticsService');
    return jest.fn().mockImplementation(options => {
        const service = new LevelAnalyticsService(options);
        service.reconcileStartup = jest.fn().mockResolvedValue({ failures: [] });
        service.refreshLiveBoards = jest.fn().mockResolvedValue({ failures: [] });
        service.processRoleJobs = jest.fn().mockResolvedValue({ failures: [] });
        service.pruneAnalytics = jest.fn().mockReturnValue({ daily: 0, activity: 0, dedupe: 0, reactions: 0 });
        service.drainAnalytics = jest.fn().mockResolvedValue({ daily: 0, activity: 0, dedupe: 0, reactions: 0 });
        mockAnalyticsInstances.push(service);
        return service;
    });
});

// Stops everything ready.js started on this client.
function stopServices(client) {
    client.stopReadyTasks?.();
    for (const name of ['giveawayService', 'ticketService', 'levelAnalyticsService',
        'eventLoggingService', 'communityUtilityService', 'automationService', 'funService']) {
        client[name]?.cleanup();
    }
}

module.exports = { mockNothingPending, mockRecoverPendingIncidents, mockRecordActivity, mockAnalyticsInstances, stopServices };
