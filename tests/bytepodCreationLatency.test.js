const { PermissionFlagsBits } = require('discord.js');
const mockDbLog = {
    select: jest.fn(),
    insert: jest.fn(),
    update: jest.fn(),
    delete: jest.fn()
};

jest.mock('../src/database', () => ({ db: {} }));
jest.mock('../src/utils/dbLogger', () => ({ dbLog: mockDbLog }));
jest.mock('../src/utils/permissionCheck', () => ({
    checkBotPermissions: jest.fn().mockResolvedValue(true)
}));
jest.mock('../src/utils/logger', () => ({
    debug: jest.fn(), info: jest.fn(), warn: jest.fn(),
    error: jest.fn(), errorContext: jest.fn()
}));
jest.mock('../src/utils/embeds', () => ({ brand: jest.fn(() => ({})) }));
jest.mock('../src/components/bytepodControls', () => ({
    getControlPanel: jest.fn(() => ({ embeds: ['panel-embed'], components: ['panel-row'] }))
}));

const voiceStateUpdate = require('../src/events/voiceStateUpdate');

async function waitForCall(mock) {
    for (let attempt = 0; attempt < 10 && mock.mock.calls.length === 0; attempt++) {
        await new Promise(setImmediate);
    }
    expect(mock).toHaveBeenCalled();
}

test.each([1, 1200])('moves the creator promptly and bounds %i saved preset entries', async presetCount => {
    jest.clearAllMocks();
    let resolveMemberFetch;
    const memberFetch = new Promise(resolve => { resolveMemberFetch = resolve; });
    const setChannel = jest.fn().mockResolvedValue(undefined);
    const createdChannel = {
        id: 'pod-1',
        guild: { id: 'guild-1' },
        userLimit: 0,
        send: jest.fn().mockResolvedValue({ id: 'panel-msg-1' }),
        delete: jest.fn().mockResolvedValue(undefined),
        permissionOverwrites: { edit: jest.fn().mockResolvedValue(undefined), set: jest.fn().mockResolvedValue(undefined), cache: new Map() }
    };
    const create = jest.fn().mockResolvedValue(createdChannel);
    const member = {
        id: 'owner-1',
        user: { id: 'owner-1', bot: false, username: 'Owner', tag: 'Owner#0001' },
        voice: { channelId: 'hub-1', setChannel },
        send: jest.fn()
    };
    const guild = {
        id: 'guild-1',
        channels: {
            cache: new Map([['hub-1', { id: 'hub-1' }]]),
            fetch: jest.fn(),
            create
        },
        members: {
            me: { id: 'bot-1' },
            cache: new Map(),
            fetch: jest.fn(() => memberFetch)
        },
        voiceStates: { cache: new Map([[member.id, { channelId: 'hub-1' }]]) },
        client: { user: { id: 'bot-1' }, users: { fetch: jest.fn() } }
    };

    mockDbLog.select.mockImplementation(async table => ({
        guilds: { voiceHubChannelId: 'hub-1', voiceHubCategoryId: 'category-1' },
        bytepodUserSettings: null,
        bytepods: null,
        bytepodAutoWhitelist: Array.from({ length: presetCount }, (_, index) => ({ targetUserId: `friend-${index + 1}` }))
    })[table]);
    mockDbLog.insert.mockResolvedValue(undefined);
    mockDbLog.update.mockResolvedValue(undefined);

    const execution = voiceStateUpdate.execute(
        { channelId: null },
        { member, guild, channelId: 'hub-1', channel: { parentId: 'category-1' }, client: {} }
    );

    await waitForCall(create);
    await new Promise(setImmediate);

    expect(setChannel).toHaveBeenCalledWith(createdChannel);

    resolveMemberFetch({ user: { id: 'friend-1' } });
    await execution;
    // The whole preset lands in one channel edit, without fetching each member first.
    expect(createdChannel.permissionOverwrites.set).toHaveBeenCalledTimes(1);
    const applied = createdChannel.permissionOverwrites.set.mock.calls[0][0];
    expect(applied).toHaveLength(Math.min(presetCount, 998));
    expect(applied[0]).toEqual(expect.objectContaining({ id: 'friend-1', allow: [PermissionFlagsBits.Connect] }));
    expect(createdChannel.permissionOverwrites.edit).not.toHaveBeenCalled();
    expect(guild.members.fetch).not.toHaveBeenCalled();
    expect(create.mock.calls[0][0].permissionOverwrites).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'bot-1', allow: expect.arrayContaining([PermissionFlagsBits.Connect]) })
    ]));
    // The pod row exists before the owner is moved into it.
    expect(mockDbLog.insert.mock.invocationCallOrder[0]).toBeLessThan(setChannel.mock.invocationCallOrder[0]);
    // The welcome message is the control panel itself, and its id is stored for /pod panel cleanup.
    expect(createdChannel.send).toHaveBeenCalledTimes(1);
    expect(createdChannel.send.mock.calls[0][0]).toMatchObject({
        embeds: ['panel-embed'],
        components: ['panel-row']
    });
    expect(mockDbLog.update).toHaveBeenCalledWith(
        'bytepods', expect.any(Function), expect.objectContaining({ podId: 'pod-1', operation: 'storePanelMessage' })
    );
});
