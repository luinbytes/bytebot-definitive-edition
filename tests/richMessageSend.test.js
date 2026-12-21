const { PermissionFlagsBits } = require('discord.js');
const { sendRichMessage } = require('../src/utils/richMessageSend');

function setup(granted) {
    const allowed = new Set(granted);
    const channel = {
        send: jest.fn().mockResolvedValue({}),
        permissionsFor: jest.fn(() => ({ has: permission => [].concat(permission).every(value => allowed.has(value)) }))
    };
    const interaction = {
        guild: { id: 'guild1' }, member: { id: 'user1' }, channel,
        followUp: jest.fn().mockResolvedValue({}), editReply: jest.fn().mockResolvedValue({})
    };
    return { channel, interaction };
}

const basic = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];
const payload = { embeds: [{ title: 'Announcement' }], allowedMentions: { parse: [] } };

describe('rich message sending', () => {
    test('a member who cannot post embeds in the channel is refused and nothing is sent', async () => {
        const { channel, interaction } = setup([PermissionFlagsBits.ViewChannel]);
        await sendRichMessage(interaction, payload);
        expect(channel.send).not.toHaveBeenCalled();
        expect(interaction.followUp).not.toHaveBeenCalled();
        expect(interaction.editReply).toHaveBeenCalledWith(expect.stringContaining('Send Messages'));
    });

    test('a regular member posts as a visible interaction follow up so Discord shows who sent it', async () => {
        const { channel, interaction } = setup(basic);
        await sendRichMessage(interaction, payload);
        expect(channel.send).not.toHaveBeenCalled();
        expect(interaction.followUp).toHaveBeenCalledWith(payload);
        expect(interaction.editReply.mock.invocationCallOrder[0]).toBeLessThan(interaction.followUp.mock.invocationCallOrder[0]);
    });

    test('in a thread the thread send permission is what counts', async () => {
        const { channel, interaction } = setup([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessagesInThreads, PermissionFlagsBits.EmbedLinks]);
        channel.isThread = () => true;
        await sendRichMessage(interaction, payload);
        expect(interaction.followUp).toHaveBeenCalledWith(payload);
    });

    test('a member who can manage messages may post a clean bot message', async () => {
        const { channel, interaction } = setup([...basic, PermissionFlagsBits.ManageMessages]);
        await sendRichMessage(interaction, payload);
        expect(channel.send).toHaveBeenCalledWith(payload);
        expect(interaction.followUp).not.toHaveBeenCalled();
    });
});
