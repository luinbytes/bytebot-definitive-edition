const embeds = require('./embeds');

function buildAvatarEmbed(user, member) {
    const userAvatar = user.displayAvatarURL({ size: 4096, extension: 'png' });
    const userAvatarWebP = user.displayAvatarURL({ size: 4096, extension: 'webp' });

    const userAvatarGIF = user.avatarURL({ size: 4096, extension: 'gif' });
    const isAnimated = userAvatarGIF && userAvatarGIF.includes('.gif');

    const guildAvatar = member?.avatarURL({ size: 4096, extension: 'png' });
    const guildAvatarWebP = member?.avatarURL({ size: 4096, extension: 'webp' });
    const hasGuildAvatar = guildAvatar && guildAvatar !== userAvatar;

    const embed = embeds.brand(
        `${user.tag}'s Avatar`,
        hasGuildAvatar
            ? '**Server Avatar** (below) • [User Avatar](' + userAvatar + ')'
            : null
    );

    embed.setImage(hasGuildAvatar ? guildAvatar : userAvatar);

    const links = [];

    if (hasGuildAvatar) {
        links.push(`[Server PNG](${guildAvatar})`);
        links.push(`[Server WebP](${guildAvatarWebP})`);
    }

    links.push(`[User PNG](${userAvatar})`);
    links.push(`[User WebP](${userAvatarWebP})`);

    if (isAnimated) {
        links.push(`[User GIF](${userAvatarGIF})`);
    }

    embed.addFields({
        name: 'Download Links',
        value: links.join(' • ')
    });

    if (user.displayAvatarURL().includes('embed/avatars')) {
        embed.setFooter({ text: 'This user is using a default Discord avatar' });
    }

    return embed;
}

module.exports = {
    buildAvatarEmbed
};
