const { OverwriteType, PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const { sendControlPanel } = require('../src/utils/voice/bytepodPanel');

function overwrite(id, allow, type = OverwriteType.Member) {
    return [id, { id, type, allow: new PermissionsBitField(allow), deny: new PermissionsBitField() }];
}

test('posts the panel in the pod chat with the owner left out and the greeting kept', async () => {
    const send = jest.fn().mockResolvedValue({ id: 'msg-1' });
    const channel = {
        id: 'pod-1',
        guild: { id: 'guild-1' },
        userLimit: 4,
        send,
        permissionOverwrites: {
            cache: new Map([
                overwrite('owner-1', [PermissionFlagsBits.Connect, PermissionFlagsBits.ManageChannels]),
                overwrite('friend-1', [PermissionFlagsBits.Connect]),
                overwrite('co-1', [PermissionFlagsBits.Connect, PermissionFlagsBits.ManageChannels])
            ])
        }
    };

    const message = await sendControlPanel(channel, 'owner-1', { content: 'Welcome!' });

    expect(message).toEqual({ id: 'msg-1' });
    const payload = send.mock.calls[0][0];
    expect(payload.content).toBe('Welcome!');
    expect(payload.components.length).toBeGreaterThan(0);
    const fields = payload.embeds[0].toJSON().fields;
    const text = JSON.stringify(fields);
    expect(text).toContain('<@friend-1>');
    expect(text).toContain('<@co-1>');
    expect(text).not.toContain('<@owner-1>');
});
