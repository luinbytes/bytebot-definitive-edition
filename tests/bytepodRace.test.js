const fs = require('fs');
const path = require('path');

function readFile(relativePath) {
    return fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8');
}

describe('BytePod creation race prevention', () => {
    const voiceStateContent = readFile('src/events/voiceStateUpdate.js');

    test('checks for an existing owned pod before creating a new one', () => {
        const joinedHubSection = voiceStateContent.match(
            /if \(joinedChannelId && joinedChannelId === hubId\) \{([\s\S]*?)\/\/ Create Channel/
        );

        expect(joinedHubSection).toBeTruthy();
        expect(joinedHubSection[1]).toContain('existingOwnedPod');
        expect(joinedHubSection[1]).toContain('eq(bytepods.ownerId, member.id)');
        expect(joinedHubSection[1]).toContain('eq(bytepods.guildId, guild.id)');
        expect(joinedHubSection[1]).toContain("operation: 'existingOwnedPodCleanup'");
    });
});

describe('BytePod reclaim prompt reservation', () => {
    let database;
    let runJoin;
    let send;
    let readPod;

    beforeEach(async () => {
        jest.resetModules();
        const previousUrl = process.env.DATABASE_URL;
        process.env.DATABASE_URL = ':memory:';
        try {
            database = require('../src/database');
        } finally {
            if (previousUrl === undefined) delete process.env.DATABASE_URL;
            else process.env.DATABASE_URL = previousUrl;
        }
        await database.runMigrations();
        database.sqlite.exec(`INSERT INTO guilds (id, voice_hub_channel_id) VALUES ('guild', 'hub');
            INSERT INTO bytepods (channel_id, guild_id, owner_id, original_owner_id, reclaim_request_pending)
            VALUES ('pod', 'guild', 'owner', 'creator', NULL);`);
        readPod = () => database.sqlite.prepare('SELECT * FROM bytepods WHERE channel_id = ?').get('pod');

        const voiceStateUpdate = require('../src/events/voiceStateUpdate');
        const member = { id: 'creator', user: { bot: false } };
        send = jest.fn().mockResolvedValue(undefined);
        const channel = { members: new Map([[member.id, member]]), send };
        const guild = { id: 'guild', channels: { cache: new Map([['hub', {}]]) } };
        runJoin = () => voiceStateUpdate.execute({ channelId: null }, {
            member, guild, channelId: 'pod', channel, client: {}
        });
    });

    afterEach(() => database?.sqlite.close());

    test('sets the flag before sending and coalesces overlapping joins', async () => {
        send.mockImplementation(async () => {
            expect(readPod().reclaim_request_pending).toBe(1);
        });

        await Promise.all([runJoin(), runJoin()]);

        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0][0].components[0].toJSON().components[0].custom_id)
            .toBe('bytepod_reclaim_request_pod_creator');
        expect(readPod().reclaim_request_pending).toBe(1);
        expect(database.sqlite.prepare('SELECT COUNT(*) AS count FROM bytepod_active_sessions').get().count).toBe(1);
    });

    test('releases the flag when Discord rejects the prompt so a later join can retry', async () => {
        send.mockRejectedValueOnce(new Error('Message could not be sent'));
        await runJoin();
        expect(readPod().reclaim_request_pending).toBe(0);

        await runJoin();
        expect(send).toHaveBeenCalledTimes(2);
        expect(readPod().reclaim_request_pending).toBe(1);
    });

    test('releases the reservation when delivery fails after the owner left and returned during the grace period', async () => {
        send.mockImplementationOnce(async () => {
            database.sqlite.exec('UPDATE bytepods SET owner_left_at = 1');
            database.sqlite.exec('UPDATE bytepods SET owner_left_at = NULL');
            database.sqlite.exec('UPDATE bytepods SET owner_left_at = 1');
            throw new Error('Message could not be sent');
        });
        await runJoin();
        expect(readPod().reclaim_request_pending).toBe(0);

        database.sqlite.exec('UPDATE bytepods SET owner_left_at = NULL');
        await runJoin();
        expect(send).toHaveBeenCalledTimes(2);
        expect(readPod().reclaim_request_pending).toBe(1);
    });

    test('does not release a delivered prompt when the owner is away', async () => {
        await runJoin();
        database.sqlite.exec('UPDATE bytepods SET owner_left_at = 1');
        await runJoin();
        expect(send).toHaveBeenCalledTimes(1);
        expect(readPod().reclaim_request_pending).toBe(1);
    });

    test('backfills the original owner when the owner of a legacy pod joins', async () => {
        database.sqlite.exec("UPDATE bytepods SET owner_id = 'creator', original_owner_id = NULL");
        await runJoin();

        expect(readPod().original_owner_id).toBe('creator');
    });

    describe('buttons', () => {
        const press = async (action, userId, requesterId = 'creator') => {
            const interaction = {
                customId: `bytepod_reclaim_${action}_pod_${requesterId}`,
                user: { id: userId, tag: userId },
                guild: { id: 'guild' },
                channel: {
                    id: 'pod', guild: { id: 'guild' }, members: new Map([['creator', {}]]), userLimit: 0,
                    permissionOverwrites: { cache: new Map(), edit: jest.fn().mockResolvedValue({}) },
                    send: jest.fn().mockResolvedValue({})
                },
                message: { id: `prompt-${action}-${userId}`, edit: jest.fn().mockResolvedValue({}), delete: jest.fn().mockResolvedValue({}) },
                reply: jest.fn().mockResolvedValue({}), followUp: jest.fn(), deferUpdate: jest.fn()
            };
            await require('../src/commands/utility/bytepod').handleInteraction(interaction);
            // Deferring the update made Discord reconnect everyone in the voice channel.
            expect(interaction.deferUpdate).not.toHaveBeenCalled();
            return interaction;
        };

        beforeEach(() => database.sqlite.exec('UPDATE bytepods SET reclaim_request_pending = 1'));

        test.each([
            ['request', 'stranger', 'creator', 'not for you'],
            ['request', 'stranger', 'stranger', 'Only the original creator'],
            ['accept', 'creator', 'creator', 'Only the current owner can accept'],
            ['deny', 'creator', 'creator', 'Only the current owner can deny']
        ])('%s pressed by %s for %s is refused and changes nothing', async (action, userId, requesterId, message) => {
            const before = readPod();
            const interaction = await press(action, userId, requesterId);

            expect(interaction.reply).toHaveBeenCalledTimes(1);
            expect(interaction.reply.mock.calls[0][0].content).toContain(message);
            expect(interaction.channel.send).not.toHaveBeenCalled();
            expect(readPod()).toEqual(before);
        });

        test('the original creator can ask the owner', async () => {
            const interaction = await press('request', 'creator');
            expect(interaction.channel.send.mock.calls[0][0].content).toBe('<@owner>');
        });

        test('the owner can accept, which hands the pod back', async () => {
            await press('accept', 'owner');
            expect(readPod()).toMatchObject({ owner_id: 'creator', reclaim_request_pending: 0 });
        });

        test('the owner can deny, which keeps ownership and allows a later request', async () => {
            await press('deny', 'owner');
            expect(readPod()).toMatchObject({ owner_id: 'owner', reclaim_request_pending: 0 });
        });
    });
});

test('BytePod transfer preserves access without rewriting an unchanged overwrite or limit', async () => {
    const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');
    const { transferPodPermissions } = require('../src/utils/voice/bytepodPermissions');
    const { Connect, ManageChannels, MoveMembers } = PermissionFlagsBits;
    const overwrite = (id, allow, type = 1) => [id, {
        id, type, allow: new PermissionsBitField(allow), deny: new PermissionsBitField()
    }];
    const edit = jest.fn().mockResolvedValue(undefined);
    const channel = {
        guild: { id: 'guild' },
        userLimit: 5,
        setUserLimit: jest.fn(),
        permissionOverwrites: {
            edit,
            cache: new Map([
                overwrite('guild', Connect, 0),
                overwrite('old', [Connect, ManageChannels, MoveMembers]),
                overwrite('guest', Connect),
                overwrite('coowner', ManageChannels)
            ])
        }
    };

    await transferPodPermissions(channel, 'old', 'new', async () => true);

    const ownerPermissions = { Connect: true, ManageChannels: true, MoveMembers: true };
    const member = { type: 1 };
    expect(edit.mock.calls).toEqual([
        ['old', { Connect: true, ManageChannels: null, MoveMembers: null }, member],
        ['new', ownerPermissions, member],
        ['coowner', ownerPermissions, member],
        ['guild', { Connect: null }]
    ]);
    expect(channel.setUserLimit).not.toHaveBeenCalled();
});
