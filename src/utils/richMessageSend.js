const { PermissionFlagsBits } = require('discord.js');

// Members who can already manage messages in a channel may post clean bot messages there.
// Everyone else needs Send Messages and Embed Links in that channel, and the message goes out
// as a public interaction follow up so Discord shows who ran the command.
async function sendRichMessage(interaction, payload) {
    const channel = interaction.channel;
    if (!channel?.send) return interaction.editReply('Rich messages cannot be sent here.');
    if (!interaction.guild) {
        await channel.send(payload);
        return interaction.editReply('Rich message sent.');
    }
    const access = interaction.member && channel.permissionsFor?.(interaction.member);
    const send = channel.isThread?.() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
    if (!access?.has([PermissionFlagsBits.ViewChannel, send, PermissionFlagsBits.EmbedLinks])) {
        return interaction.editReply(`You need **${channel.isThread?.() ? 'Send Messages in Threads' : 'Send Messages'}** and **Embed Links** in this channel to post rich messages here.`);
    }
    if (access.has(PermissionFlagsBits.ManageMessages)) {
        await channel.send(payload);
        return interaction.editReply('Rich message sent.');
    }
    // The first follow up after a defer would replace the private "thinking" reply, so finish that first.
    await interaction.editReply('Rich message sent.');
    return interaction.followUp(payload);
}

module.exports = { sendRichMessage };
