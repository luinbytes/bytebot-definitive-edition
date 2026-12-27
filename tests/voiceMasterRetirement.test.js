const { Collection } = require('discord.js');

describe('VoiceMaster retirement', () => {
    let sqlite;
    let handleVoiceLeave;
    let sweep;
    let members;
    let room;
    let guild;
    let client;

    const person = (id, bot = false) => ({ id, user: { id, bot }, roles: { remove: jest.fn().mockResolvedValue({}) } });
    const apiError = code => Object.assign(new Error(`code ${code}`), { code });
    const state = table => sqlite.prepare(`SELECT state FROM ${table}`).get()?.state;
    const grant = () => sqlite.prepare('SELECT added_by_bot FROM voice_master_join_roles').get();
    const leave = member => {
        members.delete(member.id);
        return handleVoiceLeave({ channelId: 'room' }, { guild, member, channelId: null });
    };
    const addRoom = () => sqlite.exec(`INSERT INTO bytepods (channel_id, guild_id, owner_id, source_channel_id)
        VALUES ('room', 'guild', 'owner', 'hub')`);
    const addGrant = (addedByBot = 1) => sqlite.exec(`INSERT INTO voice_master_join_roles
        (guild_id, channel_id, member_id, role_id, added_by_bot, updated_at) VALUES ('guild', 'room', 'owner', 'role', ${addedByBot}, 1)`);

    beforeEach(async () => {
        jest.resetModules();
        process.env.DATABASE_URL = ':memory:';
        const database = require('../src/database');
        await database.runMigrations();
        sqlite = database.sqlite;
        ({ handleVoiceLeave, sweep } = require('../src/services/voiceMasterRetirement'));
        members = new Collection();
        room = { id: 'room', members, delete: jest.fn().mockResolvedValue({}) };
        guild = {
            id: 'guild',
            channels: { cache: new Collection([['room', room]]), fetch: jest.fn().mockRejectedValue(apiError(10003)) },
            members: { cache: new Collection(), fetch: jest.fn().mockRejectedValue(apiError(10007)) }
        };
        client = { guilds: { cache: new Collection([['guild', guild]]) } };
    });

    afterEach(() => {
        sqlite.close();
        delete process.env.DATABASE_URL;
    });

    function addPerson(id, bot) {
        const member = person(id, bot);
        members.set(id, member);
        guild.members.cache.set(id, member);
        return member;
    }

    test('an open room survives until its last person leaves, even with a bot still inside', async () => {
        addRoom();
        const owner = addPerson('owner');
        const guest = addPerson('guest');
        addPerson('music', true);

        await sweep(client);
        await leave(owner);
        expect(room.delete).not.toHaveBeenCalled();

        await leave(guest);
        expect(room.delete).toHaveBeenCalledTimes(1);
        expect(state('bytepods')).toBe('lost');
    });

    test('BytePods are never touched', async () => {
        sqlite.exec("INSERT INTO bytepods (channel_id, guild_id, owner_id) VALUES ('room', 'guild', 'owner')");

        await leave(addPerson('owner'));
        await sweep(client);

        expect(room.delete).not.toHaveBeenCalled();
        expect(state('bytepods')).toBe('active');
    });

    test('the join role is taken back once on leave and its row is kept', async () => {
        addRoom();
        addGrant();
        const owner = addPerson('owner');
        await sweep(client);
        expect(owner.roles.remove).not.toHaveBeenCalled();

        await leave(owner);
        await sweep(client);

        expect(owner.roles.remove).toHaveBeenCalledTimes(1);
        expect(owner.roles.remove).toHaveBeenCalledWith('role', expect.any(String));
        expect(grant()).toEqual({ added_by_bot: 0 });
    });

    test('a role the member already had is left alone', async () => {
        addRoom();
        addGrant(0);
        const owner = addPerson('owner');
        await leave(owner);
        expect(owner.roles.remove).not.toHaveBeenCalled();
    });

    test('the sweep finishes rooms and roles left behind while the bot was offline', async () => {
        addRoom();
        addGrant();
        const owner = addPerson('owner');
        members.delete('owner');

        await sweep(client);

        expect(owner.roles.remove).toHaveBeenCalledTimes(1);
        expect(room.delete).toHaveBeenCalledTimes(1);
    });

    test('members and channels that no longer exist count as finished', async () => {
        addRoom();
        addGrant();
        guild.channels.cache.clear();

        await sweep(client);

        expect(state('bytepods')).toBe('lost');
        expect(grant()).toEqual({ added_by_bot: 0 });
    });

    test('a failed Discord call is retried by the next sweep', async () => {
        addRoom();
        addGrant();
        const owner = addPerson('owner');
        owner.roles.remove.mockRejectedValueOnce(apiError(500));
        room.delete.mockRejectedValueOnce(apiError(500));

        await leave(owner);
        expect(state('bytepods')).toBe('active');
        expect(grant()).toEqual({ added_by_bot: 1 });

        await sweep(client);
        expect(state('bytepods')).toBe('lost');
        expect(grant()).toEqual({ added_by_bot: 0 });
    });

    test('rooms look empty during an outage, so an unavailable server is skipped', async () => {
        addRoom();
        guild.available = false;
        await sweep(client);
        expect(room.delete).not.toHaveBeenCalled();
    });

    test('a channel from an interrupted creation is closed', async () => {
        sqlite.exec(`INSERT INTO voice_master_creations (guild_id, source_channel_id, member_id, channel_id, state, updated_at)
            VALUES ('guild', 'hub', 'owner', 'room', 'pending', 1)`);
        await sweep(client);
        expect(room.delete).toHaveBeenCalledTimes(1);
        expect(state('voice_master_creations')).toBe('failed');
    });

    test('saved server setup is untouched until the bot leaves the server', async () => {
        const count = table => sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE guild_id = 'guild'`).get().n;
        sqlite.exec(`INSERT INTO voice_master_configs (guild_id, updated_at) VALUES ('guild', 1);
            INSERT INTO voice_master_sources (channel_id, guild_id, created_at) VALUES ('hub', 'guild', 1);`);
        addRoom();
        await sweep(client);
        expect(['voice_master_configs', 'voice_master_sources', 'bytepods'].map(count)).toEqual([1, 1, 1]);

        await require('../src/events/guildDelete').execute({ id: 'guild', name: 'Guild', client: {} });
        expect(['voice_master_configs', 'voice_master_sources', 'bytepods'].map(count)).toEqual([0, 0, 0]);
    });

    test('buttons on old interfaces point people to BytePods', async () => {
        const reply = jest.fn().mockResolvedValue({});
        await require('../src/events/interactionCreate').execute({
            customId: 'voicemaster:hub:lock', reply, user: { id: 'owner' }, guildId: 'guild',
            isAutocomplete: () => false, isChatInputCommand: () => false, isButton: () => true, isModalSubmit: () => false,
            isContextMenuCommand: () => false, isUserContextMenuCommand: () => false, isMessageContextMenuCommand: () => false
        }, { commands: new Collection() });
        expect(reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('/pod setup') }));
    });
});
