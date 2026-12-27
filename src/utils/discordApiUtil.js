const { PermissionFlagsBits } = require('discord.js');

// Permissions a member must never be able to grant themselves through reaction, button or autoresponder roles.
const SELF_ASSIGN_BLOCKED_PERMISSIONS = ['Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'ManageWebhooks',
    'BanMembers', 'KickMembers', 'ModerateMembers', 'ManageMessages', 'MentionEveryone'];

function dangerousSelfAssignPermission(role) {
    return SELF_ASSIGN_BLOCKED_PERMISSIONS.find(permission => role?.permissions?.has?.(PermissionFlagsBits[permission], false)) || null;
}
const { eq } = require('drizzle-orm');
const { db } = require('../database');
const { deniedRolePermissions } = require('../database/schema');
const logger = require('./logger');

async function fetchMember(guild, userId, options = {}) {
    const { cache = true, force = false, logContext = 'fetchMember', throwOnError = false } = options;

    try {
        return await guild.members.fetch({ user: userId, cache, force });
    } catch (error) {
        if (error.code === 10007) {
            // Unknown Member - not in guild (expected)
            logger.debug(`[${logContext}] User ${userId} not found in guild ${guild.name}`);
        } else {
            logger.warn(`[${logContext}] Failed to fetch member ${userId} in guild ${guild.name}:`, error.message);
            if (throwOnError) throw error;
        }
        return null;
    }
}

async function fetchChannel(clientOrGuild, channelId, options = {}) {
    const { logContext = 'fetchChannel' } = options;

    try {
        return await clientOrGuild.channels.fetch(channelId);
    } catch (error) {
        if (error.code === 10003) {
            // Unknown Channel - deleted or bot lacks access
            logger.debug(`[${logContext}] Channel ${channelId} not found or inaccessible`);
        } else {
            logger.warn(`[${logContext}] Failed to fetch channel ${channelId}:`, error.message);
        }
        return null;
    }
}

async function safeDMUser(user, messageOptions, options = {}) {
    const { logContext = 'safeDMUser' } = options;

    try {
        return await user.send(messageOptions);
    } catch (error) {
        // DM failed - user has DMs disabled or blocked the bot
        logger.debug(`[${logContext}] Failed to DM user ${user.tag}:`, error.message);
        return null;
    }
}

async function safeMessageFetch(channel, messageId, options = {}) {
    const { logContext = 'safeMessageFetch' } = options;

    try {
        return await channel.messages.fetch(messageId);
    } catch (error) {
        if (error.code === 10008) {
            // Unknown Message - deleted
            logger.debug(`[${logContext}] Message ${messageId} not found in channel ${channel.id}`);
        } else {
            logger.warn(`[${logContext}] Failed to fetch message ${messageId}:`, error.message);
        }
        return null;
    }
}

async function safeChannelSend(channel, messageOptions, options = {}) {
    const { logContext = 'safeChannelSend' } = options;

    try {
        return await channel.send(messageOptions);
    } catch (error) {
        if (error.code === 10003) {
            // Unknown Channel - deleted
            logger.debug(`[${logContext}] Channel ${channel.id} not found or inaccessible`);
        } else if (error.code === 50013) {
            // Missing Permissions
            logger.warn(`[${logContext}] Missing permissions to send message in channel ${channel.id}`);
        } else {
            logger.warn(`[${logContext}] Failed to send message to channel ${channel.id}:`, error.message);
        }
        return null;
    }
}

class RoleManager {
    static async addRole(member, role, options = {}) {
        const { reason = 'Role assigned by bot', validateHierarchy = true, logContext = 'addRole', selfAssign = false } = options;

        try {
            const roleObject = typeof role === 'string' ? member.guild.roles.cache.get(role) : role;

            if (!roleObject) {
                return { success: false, error: 'Role not found' };
            }
            if (roleObject.managed || roleObject.id === member.guild.id) {
                return { success: false, error: `Cannot assign managed role ${roleObject.name}` };
            }

            if (member.roles.cache.has(roleObject.id)) {
                logger.debug(`[${logContext}] Member ${member.user.tag} already has role ${roleObject.name}`);
                return { success: true }; // Not an error, just already has it
            }

            const deniedPermissions = await db.select().from(deniedRolePermissions)
                .where(eq(deniedRolePermissions.guildId, member.guild.id));
            const blocked = deniedPermissions.find(({ permission }) =>
                roleObject.permissions?.has(PermissionFlagsBits[permission]));
            if (blocked) {
                return {
                    success: false,
                    error: `Cannot assign ${roleObject.name} because it carries the blocked permission ${blocked.permission}`
                };
            }
            const dangerous = selfAssign && dangerousSelfAssignPermission(roleObject);
            if (dangerous) {
                return {
                    success: false,
                    error: `Cannot self assign ${roleObject.name} because it carries the ${dangerous} permission`
                };
            }

            // Validate hierarchy
            if (validateHierarchy) {
                const botMember = member.guild.members.me;
                if (roleObject.position >= botMember.roles.highest.position) {
                    return {
                        success: false,
                        error: `Cannot manage role ${roleObject.name} - it is higher than or equal to bot's highest role`
                    };
                }
            }

            await member.roles.add(roleObject, reason);
            logger.debug(`[${logContext}] Added role ${roleObject.name} to ${member.user.tag}`);
            return { success: true };

        } catch (error) {
            logger.error(`[${logContext}] Failed to add role to ${member.user.tag}:`, error);
            return { success: false, error: error.message };
        }
    }

    static async removeRole(member, role, options = {}) {
        const { reason = 'Role removed by bot', validateHierarchy = true, logContext = 'removeRole' } = options;

        try {
            const roleObject = typeof role === 'string' ? member.guild.roles.cache.get(role) : role;

            if (!roleObject) {
                return { success: false, error: 'Role not found' };
            }

            if (!member.roles.cache.has(roleObject.id)) {
                logger.debug(`[${logContext}] Member ${member.user.tag} doesn't have role ${roleObject.name}`);
                return { success: true }; // Not an error, just doesn't have it
            }

            // Validate hierarchy
            if (validateHierarchy) {
                const botMember = member.guild.members.me;
                if (roleObject.position >= botMember.roles.highest.position) {
                    return {
                        success: false,
                        error: `Cannot manage role ${roleObject.name} - it is higher than or equal to bot's highest role`
                    };
                }
            }

            await member.roles.remove(roleObject, reason);
            logger.debug(`[${logContext}] Removed role ${roleObject.name} from ${member.user.tag}`);
            return { success: true };

        } catch (error) {
            logger.error(`[${logContext}] Failed to remove role from ${member.user.tag}:`, error);
            return { success: false, error: error.message };
        }
    }

    static canManageRole(guild, role) {
        const roleObject = typeof role === 'string' ? guild.roles.cache.get(role) : role;
        if (!roleObject) return false;

        const botMember = guild.members.me;
        return roleObject.position < botMember.roles.highest.position;
    }
}

// ============================================================
// PERMISSION OVERWRITE MANAGER
// ============================================================

/**
 * Permission Overwrite Manager - Simplifies permission overwrite operations
 */
class PermissionOverwriteManager {
    /**
     * Set permission overwrites for a target (user, role, or everyone)
     * @param {Channel} channel - Discord channel object
     * @param {string|User|Role} target - User ID, Role ID, User object, Role object, or guild ID for @everyone
     * @param {Object} permissions - Permission overwrites object
     * @param {Object} options - Optional parameters
     * @param {string} options.reason - Audit log reason
     * @param {string} options.logContext - Optional context for error logging
     * @returns {Promise<{success: boolean, error?: string}>}
     */
    static async setPermissions(channel, target, permissions, options = {}) {
        const { reason = 'Permission overwrite by bot', logContext = 'setPermissions' } = options;

        try {
            // Resolve target to ID
            const targetId = target?.id || target;

            await channel.permissionOverwrites.edit(targetId, permissions, { reason });
            logger.debug(`[${logContext}] Updated permissions for ${targetId} in channel ${channel.name}`);
            return { success: true };

        } catch (error) {
            logger.error(`[${logContext}] Failed to set permissions in channel ${channel.name}:`, error);
            return { success: false, error: error.message };
        }
    }

    /**
     * Lock a channel for a target (deny SendMessages, Connect based on channel type)
     * @param {Channel} channel - Discord channel object
     * @param {string|User|Role} target - User ID, Role ID, User object, Role object, or guild ID for @everyone
     * @param {Object} options - Optional parameters
     * @param {string} options.reason - Audit log reason
     * @param {string} options.logContext - Optional context for error logging
     * @returns {Promise<{success: boolean, error?: string}>}
     */
    static async lockChannel(channel, target, options = {}) {
        const { reason = 'Channel locked by bot', logContext = 'lockChannel' } = options;

        const permissions = {};

        // Voice channel - deny Connect
        if (channel.type === 2) { // ChannelType.GuildVoice
            permissions.Connect = false;
        }
        // Text channel - deny SendMessages
        else {
            permissions.SendMessages = false;
        }

        return await this.setPermissions(channel, target, permissions, { reason, logContext });
    }

    /**
     * Unlock a channel for a target (reset SendMessages, Connect based on channel type)
     * @param {Channel} channel - Discord channel object
     * @param {string|User|Role} target - User ID, Role ID, User object, Role object, or guild ID for @everyone
     * @param {Object} options - Optional parameters
     * @param {string} options.reason - Audit log reason
     * @param {string} options.logContext - Optional context for error logging
     * @returns {Promise<{success: boolean, error?: string}>}
     */
    static async unlockChannel(channel, target, options = {}) {
        const { reason = 'Channel unlocked by bot', logContext = 'unlockChannel' } = options;

        const permissions = {};

        // Voice channel - reset Connect
        if (channel.type === 2) { // ChannelType.GuildVoice
            permissions.Connect = null;
        }
        // Text channel - reset SendMessages
        else {
            permissions.SendMessages = null;
        }

        return await this.setPermissions(channel, target, permissions, { reason, logContext });
    }
}

module.exports = {
    fetchMember,
    fetchChannel,

    safeDMUser,
    safeMessageFetch,
    safeChannelSend,

    RoleManager,
    PermissionOverwriteManager,
    dangerousSelfAssignPermission
};
