const { randomUUID } = require('node:crypto');
const { db } = require('../database');
const { birthdays, birthdayConfig, birthdayRoleGrants } = require('../database/schema');
const { eq, and, inArray, lte } = require('drizzle-orm');
const logger = require('../utils/logger');
const embeds = require('../utils/embeds');
const { dbLog } = require('../utils/dbLogger');
const { scheduleDailyUtc } = require('../utils/dailySchedule');
const { fetchMember, fetchChannel, RoleManager } = require('../utils/discordApiUtil');

class BirthdayService {
    constructor(client) {
        this.client = client;
        this.dailyCheck = null;
        this.roleCleanupInterval = null;
        this.roleCleanupRunning = false;
    }

    startDailyCheck() {
        this.dailyCheck = scheduleDailyUtc(() => this.checkAllGuilds());
        logger.info(`Birthday system initialized. First check in ${Math.round(this.dailyCheck.msUntilMidnight / 60000)} minutes (at midnight UTC)`);

        // Recover role-removal timers lost while the bot was offline.
        this.cleanupExpiredBirthdayRoles().then(() => this.checkMissedBirthdays());
        this.roleCleanupInterval = setInterval(() => this.cleanupExpiredBirthdayRoles(), 60000);
    }

    async cleanupExpiredBirthdayRoles() {
        if (this.roleCleanupRunning) return;
        this.roleCleanupRunning = true;
        try {
            const grants = await db.select().from(birthdayRoleGrants)
                .where(lte(birthdayRoleGrants.expiresAt, Date.now()));
            for (const grant of grants) {
                try {
                    if (grant.state === 'pending') {
                        // An interrupted or failed add cannot establish ownership from membership.
                        logger.warn(`Unconfirmed birthday role grant ${grant.id} expired; leaving role membership unchanged`);
                    } else {
                        const guild = await this.client.guilds.fetch(grant.guildId);
                        const member = await fetchMember(guild, grant.userId, {
                            force: true, throwOnError: true, logContext: 'birthday-role-recovery'
                        });
                        if (member && member.joinedTimestamp === grant.joinedAt && member.roles.cache.has(grant.roleId)) {
                            const role = await guild.roles.fetch(grant.roleId);
                            if (role) {
                                const result = await RoleManager.removeRole(member, role, {
                                    reason: 'Birthday role expired (24h)',
                                    logContext: 'birthday-role-recovery'
                                });
                                if (!result.success) continue;
                            }
                        }
                    }
                    await db.delete(birthdayRoleGrants).where(eq(birthdayRoleGrants.id, grant.id));
                } catch (error) {
                    logger.error(`Error recovering birthday role grant ${grant.id}:`, error);
                }
            }
        } catch (error) {
            logger.error('Error recovering expired birthday roles:', error);
        } finally {
            this.roleCleanupRunning = false;
        }
    }

    async assignBirthdayRole(guild, member, role) {
        const currentMember = await fetchMember(guild, member.id, {
            force: true, throwOnError: true, logContext: 'birthday-role-assign'
        });
        if (!currentMember || currentMember.roles.cache.has(role.id) || !Number.isFinite(currentMember.joinedTimestamp)) return;

        const grant = await db.insert(birthdayRoleGrants).values({
            id: randomUUID(), guildId: guild.id, userId: member.id, roleId: role.id,
            joinedAt: currentMember.joinedTimestamp, expiresAt: Date.now() + 86400000,
            state: 'pending'
        }).onConflictDoNothing().returning().get();
        if (!grant) return;
        if (currentMember.roles.cache.has(role.id)) {
            await db.delete(birthdayRoleGrants).where(eq(birthdayRoleGrants.id, grant.id));
            return;
        }

        const result = await RoleManager.addRole(currentMember, role, {
            reason: 'Birthday role assigned', logContext: 'birthday-role-assign'
        });
        if (!result.success) {
            logger.error(`Birthday role grant ${grant.id} was not confirmed: ${result.error}`);
            return;
        }
        await db.update(birthdayRoleGrants).set({ state: 'granted' })
            .where(eq(birthdayRoleGrants.id, grant.id));
    }

    async purgeGuild(guildId) {
        await db.transaction(tx => {
            tx.delete(birthdayRoleGrants).where(eq(birthdayRoleGrants.guildId, guildId)).run();
            tx.delete(birthdays).where(eq(birthdays.guildId, guildId)).run();
            tx.delete(birthdayConfig).where(eq(birthdayConfig.guildId, guildId)).run();
        });
    }

    /**
     * Run today's check for any guild that has not had it yet (the bot was offline at midnight)
     */
    async checkMissedBirthdays() {
        const { checked } = await this.checkEnabledGuilds({ onlyUnchecked: true });
        if (checked > 0) logger.success(`Processed ${checked} missed birthday check(s)`);
    }

    async checkAllGuilds() {
        logger.info('Running daily birthday check...');
        const { announced } = await this.checkEnabledGuilds();
        logger.success(`Birthday check complete: ${announced} announcement(s) sent`);
    }

    async checkEnabledGuilds({ onlyUnchecked = false } = {}) {
        let checked = 0;
        let announced = 0;
        try {
            const configs = await dbLog.select('birthdayConfig',
                () => db.select()
                    .from(birthdayConfig)
                    .where(eq(birthdayConfig.enabled, 1)),
                { enabled: 1 }
            );

            // Anything not checked since today's UTC midnight missed today's run, even after a short outage.
            const todayMidnight = new Date();
            todayMidnight.setUTCHours(0, 0, 0, 0);

            for (const config of configs) {
                if (onlyUnchecked) {
                    if (config.lastCheck && new Date(config.lastCheck) >= todayMidnight) continue;
                    logger.info(`Missed birthday check for guild ${config.guildId}, running now`);
                }
                if (await this.checkBirthdaysForGuild(config.guildId)) announced++;
                checked++;
            }
        } catch (error) {
            logger.error('Error checking birthdays:', error);
        }
        return { checked, announced };
    }

    birthdaysOn(guildId, month, days) {
        return dbLog.select('birthdays',
            () => db.select()
                .from(birthdays)
                .where(and(
                    eq(birthdays.guildId, guildId),
                    eq(birthdays.month, month),
                    inArray(birthdays.day, days)
                )),
            { guildId, month, days }
        );
    }

    markChecked(guildId, operation) {
        return dbLog.update('birthdayConfig',
            () => db.update(birthdayConfig)
                .set({ lastCheck: new Date() })
                .where(eq(birthdayConfig.guildId, guildId)),
            { guildId, operation }
        );
    }

    async checkBirthdaysForGuild(guildId) {
        try {
            const config = await dbLog.select('birthdayConfig',
                () => db.select()
                    .from(birthdayConfig)
                    .where(eq(birthdayConfig.guildId, guildId))
                    .get(),
                { guildId }
            );

            if (!config || !config.enabled) {
                return false;
            }

            const today = new Date();
            const month = today.getUTCMonth() + 1;
            const day = today.getUTCDate();

            const year = today.getUTCFullYear();
            const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0);

            // Feb 28 in non-leap years also celebrates Feb 29 birthdays
            const days = month === 2 && day === 28 && !isLeapYear ? [28, 29] : [day];
            const birthdayQuery = await this.birthdaysOn(guildId, month, days);

            if (birthdayQuery.length === 0) {
                await this.markChecked(guildId, 'noBirthdays');
                return false;
            }

            const guild = await this.client.guilds.fetch(guildId).catch(() => null);

            if (!guild) {
                logger.warn(`Guild ${guildId} not found, skipping birthday check`);
                return false;
            }

            const validMembers = [];
            for (const birthday of birthdayQuery) {
                const member = await fetchMember(guild, birthday.userId, { logContext: 'birthday-check' });
                if (member) {
                    validMembers.push(member);
                }
            }

            if (validMembers.length === 0) {
                logger.debug(`No valid birthday members in guild ${guild.name}`);
                await this.markChecked(guildId, 'noValidMembers');
                return false;
            }

            const channel = await fetchChannel(this.client, config.channelId, { logContext: 'birthday-announcement-channel' });

            if (!channel) {
                await dbLog.update('birthdayConfig',
                    () => db.update(birthdayConfig)
                        .set({ enabled: 0 })
                        .where(eq(birthdayConfig.guildId, guildId)),
                    { guildId, operation: 'channelDeleted' }
                );

                const owner = await guild.fetchOwner().catch(() => null);
                if (owner) {
                    await owner.send({
                        embeds: [embeds.warn(
                            'Birthday Announcements Disabled',
                            `The birthday announcement channel in **${guild.name}** was deleted. The birthday system has been disabled.\n\nUse \`/server birthday setup\` to reconfigure.`
                        )]
                    }).catch(() => {
                        logger.warn(`Could not DM owner of ${guild.name} about birthday channel deletion`);
                    });
                }

                return false;
            }

            const birthdayEmbed = this.createBirthdayEmbed(validMembers);

            await channel.send({
                content: validMembers.map(m => `<@${m.id}>`).join(' '),
                embeds: [birthdayEmbed]
            });

            logger.success(`🎂 Birthday announcement sent in ${guild.name} for ${validMembers.length} member(s)`);

            if (config.roleId) {
                const role = guild.roles.cache.get(config.roleId);

                if (!role) {
                    logger.warn(`Birthday role ${config.roleId} not found in guild ${guild.name}`);
                } else {
                    for (const member of validMembers) {
                        await this.assignBirthdayRole(guild, member, role);
                    }
                }
            }

            await this.markChecked(guildId, 'success');

            return true;

        } catch (error) {
            logger.error(`Error checking birthdays for guild ${guildId}:`, error);
            return false;
        }
    }

    createBirthdayEmbed(members) {
        const randomMessages = [
            'Hope your special day is filled with joy!',
            'Another year older, another year wiser! 🎈',
            'May your birthday be as awesome as you are!',
            'Cheers to another trip around the sun! ☀️',
            'Have a fantastic birthday! 🥳',
            'Wishing you all the best on your special day!',
            'Time to celebrate another amazing year! 🎊',
            'Hope your day is filled with cake and happiness! 🍰'
        ];

        const randomMessage = randomMessages[Math.floor(Math.random() * randomMessages.length)];

        const embed = embeds.brand(
            '🎂 Happy Birthday! 🎉',
            `${randomMessage}\n\n${members.length > 1 ? 'Let\'s celebrate these wonderful members:' : 'Let\'s celebrate this wonderful member:'}`
        );

        embed.setFooter({ text: '🎈 Wishing you all the best!' });
        embed.setColor('#8A2BE2'); // Neon purple branding

        return embed;
    }

    async getUpcomingBirthdays(guildId, days = 7) {
        const today = new Date();
        const upcoming = [];

        for (let i = 1; i <= days; i++) {
            const checkDate = new Date(today);
            checkDate.setUTCDate(checkDate.getUTCDate() + i);

            const month = checkDate.getUTCMonth() + 1;
            const day = checkDate.getUTCDate();

            for (const birthday of await this.birthdaysOn(guildId, month, [day])) {
                upcoming.push({
                    ...birthday,
                    daysUntil: i,
                    date: checkDate
                });
            }
        }

        return upcoming;
    }

    cleanup() {
        logger.info('Cleaning up birthday service...');

        this.dailyCheck?.stop();
        clearInterval(this.roleCleanupInterval);
    }
}

module.exports = BirthdayService;
