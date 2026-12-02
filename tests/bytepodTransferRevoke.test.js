const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const { transferPodPermissions } = require('../src/utils/voice/bytepodPermissions');

const { Connect, ManageChannels, MoveMembers } = PermissionFlagsBits;
const OWNER = { Connect: true, ManageChannels: true, MoveMembers: true };
const OLD_REVOKE = { Connect: true, ManageChannels: null, MoveMembers: null };
const MEMBER = { type: 1 };

// Channel whose overwrites follow the edits it receives, so tests can inspect who can manage it.
function makePod(failOn = () => false) {
    const cache = new Map();
    const add = (id, allow, type = 1) => cache.set(id, {
        id, type, allow: new PermissionsBitField(allow), deny: new PermissionsBitField()
    });
    add('guild', 0n, 0);
    add('old', [Connect, ManageChannels, MoveMembers]);
    const edit = jest.fn(async (id, perms) => {
        if (failOn(id, perms)) throw new Error('Missing Permissions');
        const current = cache.get(id);
        const allow = new PermissionsBitField(current?.allow ?? 0n);
        for (const [key, value] of Object.entries(perms)) {
            if (value === true) allow.add(PermissionFlagsBits[key]);
            else allow.remove(PermissionFlagsBits[key]);
        }
        cache.set(id, { id, type: 1, allow, deny: new PermissionsBitField() });
    });
    const del = jest.fn(async id => { cache.delete(id); });
    const channel = { guild: { id: 'guild' }, userLimit: 0, setUserLimit: jest.fn(), permissionOverwrites: { edit, delete: del, cache } };
    const managers = () => [...cache.values()]
        .filter(o => o.type === 1 && o.allow.has(ManageChannels)).map(o => o.id);
    return { channel, edit, del, managers };
}

test('successful revoke: old then new, same edits as before', async () => {
    const { channel, edit, managers } = makePod();
    const updateOwner = jest.fn().mockResolvedValue(true);

    await expect(transferPodPermissions(channel, 'old', 'new', updateOwner)).resolves.toBe(true);

    expect(edit.mock.calls).toEqual([['old', OLD_REVOKE, MEMBER], ['new', OWNER, MEMBER]]);
    expect(updateOwner).toHaveBeenCalledTimes(1);
    expect(managers()).toEqual(['new']);
});

test('one transient revoke failure is retried and the transfer succeeds', async () => {
    let failures = 1;
    const { channel, edit, managers } = makePod(id => id === 'old' && failures-- > 0);
    const updateOwner = jest.fn().mockResolvedValue(true);

    await transferPodPermissions(channel, 'old', 'new', updateOwner);

    expect(edit.mock.calls.map(c => c[0])).toEqual(['old', 'old', 'new']);
    expect(updateOwner).toHaveBeenCalledTimes(1);
    expect(managers()).toEqual(['new']);
});

test('revoke rejected twice: aborts, new owner not granted, DB owner unchanged', async () => {
    const { channel, edit, managers } = makePod(id => id === 'old');
    const updateOwner = jest.fn().mockResolvedValue(true);

    await expect(transferPodPermissions(channel, 'old', 'new', updateOwner)).rejects.toThrow('Missing Permissions');

    expect(updateOwner).not.toHaveBeenCalled();
    expect(edit.mock.calls.some(([id]) => id === 'new')).toBe(false);
    expect(managers()).toEqual(['old']);
});

test('DB update failure after the grant takes the grant back and restores the old owner', async () => {
    const { channel, edit, del, managers } = makePod();
    const updateOwner = jest.fn().mockRejectedValue(new Error('db down'));

    await expect(transferPodPermissions(channel, 'old', 'new', updateOwner)).rejects.toThrow('db down');

    expect(edit.mock.calls).toEqual([['old', OLD_REVOKE, MEMBER], ['new', OWNER, MEMBER], ['old', OWNER, MEMBER]]);
    expect(del).toHaveBeenCalledWith('new');
    expect(managers()).toEqual(['old']);
});

test('grant failure: DB not touched, old owner restored', async () => {
    const { channel, managers } = makePod((id, perms) => id === 'new' && perms.ManageChannels === true);
    const updateOwner = jest.fn().mockResolvedValue(true);

    await expect(transferPodPermissions(channel, 'old', 'new', updateOwner)).rejects.toThrow('Missing Permissions');

    expect(updateOwner).not.toHaveBeenCalled();
    expect(managers()).toEqual(['old']);
});

test('lost compare-and-set rolls back to the old owner and restores the new owner\'s previous access', async () => {
    const { channel, edit, del, managers } = makePod();
    channel.permissionOverwrites.cache.set('new', {
        id: 'new', type: 1, allow: new PermissionsBitField(Connect), deny: new PermissionsBitField()
    });

    await expect(transferPodPermissions(channel, 'old', 'new', async () => false)).resolves.toBe(false);

    expect(del).not.toHaveBeenCalled();
    expect(edit.mock.calls.slice(2)).toEqual([
        ['new', { Connect: true, ManageChannels: null, MoveMembers: null }, MEMBER],
        ['old', OWNER, MEMBER]
    ]);
    expect(managers()).toEqual(['old']);
    expect(channel.permissionOverwrites.cache.get('new').allow.has(Connect)).toBe(true);
});
