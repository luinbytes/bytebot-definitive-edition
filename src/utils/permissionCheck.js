const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const embeds = require('./embeds');
const logger = require('./logger');

const POD_PERMISSIONS = [
    PermissionFlagsBits.ManageChannels,
    PermissionFlagsBits.MoveMembers,
    PermissionFlagsBits.Connect,
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks
];

async function checkBotPermissions(guild, triggerMember) {
    const botMember = guild.members.cache.get(guild.client.user.id);
    if (!botMember) return false;

    const missingPermissions = POD_PERMISSIONS.filter(perm => !botMember.permissions.has(perm));

    if (missingPermissions.length === 0) return true;

    logger.warn(`[BytePods] Missing permissions in guild ${guild.name} (${guild.id}): ${missingPermissions.join(', ')}`);

    const errorEmbed = embeds.error(
        'Missing Permissions',
        `ByteBot is missing the following permissions required for BytePods:\n- ${new PermissionsBitField(missingPermissions).toArray().map(name => `**${name.replace(/([A-Z])/g, ' $1').trim()}**`).join('\n- ')}\n\nPlease ask a server administrator to grant these permissions.`
    );

    await triggerMember?.send({ embeds: [errorEmbed] }).catch(() => {}); // DMs may be closed

    if (triggerMember?.id !== guild.ownerId) {
        try {
            const owner = await guild.fetchOwner();
            await owner.send({
                content: `🚨 **ByteBot Alert**: Permission Error in **${guild.name}**`,
                embeds: [errorEmbed]
            });
        } catch (err) {
            logger.warn('Failed to notify guild owner of permission error.');
        }
    }

    return false;
}

module.exports = { POD_PERMISSIONS, checkBotPermissions };
