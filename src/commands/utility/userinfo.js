const { SlashCommandBuilder } = require('discord.js');
const embeds = require('../../utils/embeds');
const logger = require('../../utils/logger');
const { getRarityEmoji } = require('../../utils/achievementUtils');

module.exports = {
    register: false,
    data: new SlashCommandBuilder()
        .setName('userinfo')
        .setDescription('Displays information about a user.')
        .addUserOption(option =>
            option.setName('target')
                .setDescription('The user to get info about')),

    longRunning: true,
    deferEphemeral: true,

    async execute(interaction) {
        const user = interaction.options.getUser('target') ?? interaction.user;
        const member = await interaction.guild.members.fetch(user.id);

        const roles = member.roles.cache
            .filter(role => role.name !== '@everyone')
            .sort((a, b) => b.position - a.position)
            .first(20);

        const roleDisplay = roles.length > 0 ? roles.join(', ') + (member.roles.cache.size > 21 ? ` (+${member.roles.cache.size - 21} more)` : '') : 'No roles';

        const embed = embeds.brand(`${user.username}'s Info`, null)
            .setThumbnail(user.displayAvatarURL({ dynamic: true }))
            .addFields(
                { name: 'ID', value: user.id, inline: true },
                { name: 'Tag', value: user.tag, inline: true },
                { name: 'Bot', value: user.bot ? 'Yes' : 'No', inline: true },
                { name: 'Joined Discord', value: `<t:${Math.floor(user.createdTimestamp / 1000)}:R>`, inline: true },
                { name: 'Joined Server', value: `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>`, inline: true },
                { name: 'Roles', value: roleDisplay.length > 1024 ? roleDisplay.substring(0, 1021) + '...' : roleDisplay, inline: false }
            );

        let achievementText = 'None yet';
        let achievementCount = 0;
        let totalPoints = 0;

        try {
            const { db } = require('../../database');
            const { activityAchievements } = require('../../database/schema');
            const { eq, and, desc } = require('drizzle-orm');

            const userAchievements = await db.select()
                .from(activityAchievements)
                .where(and(
                    eq(activityAchievements.userId, user.id),
                    eq(activityAchievements.guildId, interaction.guild.id)
                ))
                .orderBy(desc(activityAchievements.earnedAt));

            if (userAchievements.length > 0 && interaction.client.activityStreakService) {
                const achievementManager = interaction.client.activityStreakService.achievementManager;
                await achievementManager.loadDefinitions();

                const achievementLines = [];
                for (const achievement of userAchievements.slice(0, 6)) {
                    const def = achievementManager.achievements.get(achievement.achievementId);
                    if (def) {
                        totalPoints += achievement.points;
                        const rarityEmoji = getRarityEmoji(def.rarity);
                        achievementLines.push(`${def.emoji} ${def.title} ${rarityEmoji}`);
                    }
                }

                if (achievementLines.length > 0) {
                    achievementText = achievementLines.join('\n');

                    achievementCount = userAchievements.length;
                    if (achievementCount > 6) {
                        achievementText += `\n\n*...and ${achievementCount - 6} more*`;
                    }
                }
            }
        } catch (error) {
            logger.error('Failed to load achievements for userinfo:', error);
        }

        embed.addFields({
            name: `🏅 Achievements (${achievementCount}) • ${totalPoints.toLocaleString()} pts`,
            value: achievementText,
            inline: false
        });

        await interaction.editReply({
            embeds: [embed]
        });
    },
};
