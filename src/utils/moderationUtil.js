const { PermissionFlagsBits } = require('discord.js');
const { sqlite } = require('../database');
const logger = require('./logger');
const embeds = require('./embeds');
const { handleDMError } = require('./errorHandlerUtil');

const DM_TEMPLATES = {
    warn: ['warn', 'Warning', 'warned'],
    kick: ['error', 'Kicked', 'kicked'],
    ban: ['error', 'Banned', 'banned']
};

/**
 * Notify a user of a moderation action via DM
 * @param {User} user - Discord user to notify
 * @param {string} action - Action type (warn, kick, ban)
 * @param {string} guildName - Name of the guild
 * @param {string} reason - Reason for the action
 * @param {string} executorTag - Tag of the moderator who executed the action
 * @returns {Promise<boolean>} - true if DM sent successfully, false otherwise
 */
async function notifyUser(user, action, guildName, reason, executorTag) {
    const template = DM_TEMPLATES[action.toLowerCase()];
    if (!template) {
        logger.error(`Unknown action type for DM notification: ${action}`);
        return false;
    }

    const [style, title, verb] = template;
    try {
        await user.send({ embeds: [embeds[style](
            `${title} from ${guildName}`,
            `You have been ${verb}${executorTag ? ` by ${executorTag}` : ''}.\n\n**Reason:** ${reason}`
        )] });
        logger.debug(`DM sent to ${user.tag} for ${action} in ${guildName}`);
        return true;
    } catch (error) {
        handleDMError(error, user.id, `${action} notification`);
        return false;
    }
}

/**
 * Check persisted member and role protection without requiring a live member.
 * @param {string} guildId
 * @param {string} targetId
 * @param {Iterable<string>} roleIds
 * @returns {Object} - { valid: boolean, error?: string }
 */
function validateProtectedTarget(guildId, targetId, roleIds = []) {
    try {
        const memberProtected = sqlite.prepare(`
            SELECT 1 FROM protected_targets
            WHERE guild_id = ? AND target_type = 'member' AND target_id = ?
        `).get(guildId, targetId);
        const protectedRoles = sqlite.prepare(`
            SELECT target_id FROM protected_targets
            WHERE guild_id = ? AND target_type = 'role'
        `).all(guildId);
        const memberRoleIds = new Set(roleIds);

        return memberProtected || protectedRoles.some(role => memberRoleIds.has(role.target_id))
            ? { valid: false, error: 'This member is protected from moderation.' }
            : { valid: true };
    } catch (error) {
        logger.error(`Protected-target check failed in ${guildId}: ${error.message}`);
        return { valid: false, error: 'Protection state is unavailable, so moderation is blocked.' };
    }
}

const DANGEROUS_ROLE_PERMISSIONS = [
    PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild,
    PermissionFlagsBits.ManageRoles, PermissionFlagsBits.ManageChannels,
    PermissionFlagsBits.BanMembers, PermissionFlagsBits.KickMembers,
    PermissionFlagsBits.ModerateMembers, PermissionFlagsBits.ManageWebhooks,
    PermissionFlagsBits.MentionEveryone
];

function validateManageableRole(executor, guild, role, { adding = false } = {}) {
    if (!role || role.id === guild.id || role.managed) throw new Error('That role cannot be managed.');
    if (role.position >= guild.members.me.roles.highest.position) throw new Error('That role is higher than or equal to my highest role.');
    // Discord's own hierarchy has no Administrator exemption, and the bot acts with its higher role, so only the owner skips this.
    if (executor.id !== guild.ownerId && role.position >= executor.roles.highest.position) {
        throw new Error('That role is higher than or equal to your highest role.');
    }
    const protection = validateProtectedTarget(guild.id, '', [role.id]);
    if (!protection.valid) throw new Error(protection.error);
    if (adding && DANGEROUS_ROLE_PERMISSIONS.some(permission => role.permissions?.has(permission))) {
        throw new Error('Roles with administrator, moderation, or management permissions cannot be assigned.');
    }
}

/**
 * Validate role hierarchy for moderation actions.
 * @param {GuildMember} executor - The moderator performing the action
 * @param {GuildMember} target - The member being moderated
 * @returns {Object} - { valid: boolean, error?: string }
 */
function validateHierarchy(executor, target, { allowBots = false } = {}) {
    if (executor.id === target.id) {
        return {
            valid: false,
            error: 'You cannot moderate yourself.'
        };
    }

    if (target.user.bot && !allowBots && !executor.permissions.has(PermissionFlagsBits.Administrator)) {
        return {
            valid: false,
            error: 'Only administrators can moderate bots.'
        };
    }

    if (target.id === target.guild.ownerId) {
        return {
            valid: false,
            error: 'You cannot moderate the server owner.'
        };
    }

    const protection = validateProtectedTarget(target.guild.id, target.id, target.roles.cache?.keys() || []);
    if (!protection.valid) return protection;

    // Only the owner bypasses actor hierarchy, never the bot's hierarchy. Administrator does not, as in Discord itself.
    if (executor.id !== target.guild.ownerId && executor.roles.highest.position <= target.roles.highest.position) {
        return {
            valid: false,
            error: 'You cannot moderate users with equal or higher roles than you.'
        };
    }

    const botMember = target.guild.members.me;
    if (botMember.roles.highest.position <= target.roles.highest.position) {
        return {
            valid: false,
            error: 'I cannot moderate this user. They have a higher or equal role than me.'
        };
    }

    return { valid: true };
}

module.exports = {
    DANGEROUS_ROLE_PERMISSIONS,
    notifyUser,
    validateProtectedTarget,
    validateHierarchy,
    validateManageableRole
};
