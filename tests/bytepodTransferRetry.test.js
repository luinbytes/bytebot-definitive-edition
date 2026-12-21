const mockPod = { current: null };
const mockTransfer = jest.fn();

jest.mock('../src/database', () => ({
    db: {
        select: () => ({ from: () => ({ where: () => ({ get: () => mockPod.current }) }) }),
        update: () => ({ set: patch => ({ where: () => { Object.assign(mockPod.current || {}, patch); return { run: () => ({ changes: 1 }) }; } }) })
    }
}));
jest.mock('../src/utils/dbLogger', () => ({
    dbLog: { select: (_t, fn) => fn(), update: (_t, fn) => fn(), delete: (_t, fn) => fn() }
}));
jest.mock('../src/utils/voice/bytepodPermissions', () => ({
    transferPodPermissions: (...args) => mockTransfer(...args)
}));
const mockPostPanel = jest.fn().mockResolvedValue(undefined);
jest.mock('../src/utils/voice/bytepodPanel', () => ({
    sendControlPanel: jest.fn(),
    postPanelForNewOwner: (...args) => mockPostPanel(...args)
}));
jest.mock('../src/utils/logger', () => ({
    info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn(), errorContext: jest.fn()
}));

const logger = require('../src/utils/logger');
const { scheduleOwnershipTransfer } = require('../src/events/voiceStateUpdate');

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const advance = async ms => { jest.advanceTimersByTime(ms); await flush(); };

function setup() {
    const members = new Map([['u1', { id: 'u1', user: { bot: false } }]]);
    members.find = fn => [...members.values()].find(fn);
    const channel = { id: 'c1', members, send: jest.fn().mockResolvedValue(undefined) };
    const guild = { channels: { fetch: jest.fn().mockResolvedValue(channel) } };
    mockPod.current = { channelId: 'c1', ownerId: 'old', ownerLeftAt: 1 };
    return { channel, guild };
}

beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockTransfer.mockReset();
});
afterEach(() => jest.useRealTimers());

test('failure then success on retry', async () => {
    const { guild } = setup();
    mockTransfer
        .mockRejectedValueOnce(new Error('Missing Permissions'))
        .mockImplementationOnce(async (_c, _o, newId, update) => update());

    scheduleOwnershipTransfer(guild, 'c1', 0);
    await advance(0);
    expect(mockTransfer).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);

    await advance(30 * 1000);
    expect(mockTransfer).toHaveBeenCalledTimes(2);
    expect(mockPod.current).toMatchObject({ ownerLeftAt: null, ownerId: expect.anything() });
    expect(jest.getTimerCount()).toBe(0);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(mockPostPanel).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }), mockPod.current.ownerId);
});

test('owner returns before retry: retry cancelled, no transfer', async () => {
    const { guild } = setup();
    mockTransfer.mockRejectedValue(new Error('Missing Permissions'));

    scheduleOwnershipTransfer(guild, 'c1', 0);
    await advance(0);
    expect(mockTransfer).toHaveBeenCalledTimes(1);

    mockPod.current.ownerLeftAt = null; // what the owner-return path does
    await advance(30 * 1000);
    await advance(10 * 60 * 1000);

    expect(mockTransfer).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
});

test('retry cancelled when ownership changed or pod deleted', async () => {
    const { guild } = setup();
    mockTransfer.mockRejectedValue(new Error('Missing Permissions'));

    scheduleOwnershipTransfer(guild, 'c1', 0);
    await advance(0);
    mockPod.current.ownerId = 'someone-else';
    await advance(30 * 1000);
    expect(mockTransfer).toHaveBeenCalledTimes(1);

    setup();
    scheduleOwnershipTransfer(guild, 'c1', 0);
    await advance(0);
    mockPod.current = undefined;
    await advance(30 * 1000);
    expect(mockTransfer).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(0);
});

test('repeated failure stops after max attempts with one warn', async () => {
    const { guild } = setup();
    mockTransfer.mockRejectedValue(new Error('Missing Permissions'));

    scheduleOwnershipTransfer(guild, 'c1', 0);
    await advance(0);
    await advance(30 * 1000);
    await advance(2 * 60 * 1000);
    await advance(10 * 60 * 1000);
    expect(mockTransfer).toHaveBeenCalledTimes(4);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);

    await advance(60 * 60 * 1000);
    expect(mockTransfer).toHaveBeenCalledTimes(4);
});

test('no duplicate timers when scheduling or the failure path runs twice', async () => {
    const { guild } = setup();
    mockTransfer.mockRejectedValue(new Error('Missing Permissions'));

    scheduleOwnershipTransfer(guild, 'c1', 0);
    scheduleOwnershipTransfer(guild, 'c1', 0);
    expect(jest.getTimerCount()).toBe(1);
    await advance(0);
    expect(mockTransfer).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);

    // a fresh schedule replaces the pending retry instead of stacking
    scheduleOwnershipTransfer(guild, 'c1', 60 * 1000);
    expect(jest.getTimerCount()).toBe(1);
    await advance(30 * 1000);
    expect(mockTransfer).toHaveBeenCalledTimes(1);
    await advance(30 * 1000);
    expect(mockTransfer).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(1);
});
