const crypto = require('crypto');
const { ChannelType, PermissionFlagsBits, PermissionsBitField } = require('discord.js');

const { isTrustedManager } = require('./antinukeService');
const { FILTER_THRESHOLDS } = require('./automodService');
const { canonicalizeCommandRows } = require('../utils/commandPathAliases');

// Version 2: command rules use the /security and /greet paths split out of /server.
// Version 3: the data repairs in migration 0003 (see repairSettings).
// Version 4: /autorespond rules use the /autoresponder paths it was merged into.
const SCHEMA_VERSION = 4;
const MAX_BACKUPS = 5;
const RESTORE_PREVIEW_TTL = 10 * 60 * 1000;
const SECTIONS = ['roles', 'channels', 'emojis', 'stickers', 'bytebot'];
const RESTORABLE_CHANNEL_TYPES = new Set([0, 2, 4, 13, 15]);
const BYTEBOT_TABLES = [
    { name: 'guilds', guild: 'id', keys: ['id'], preserveId: true, omit: ['joined_at'] },
    { name: 'lifecycle_messages', keys: ['guild_id', 'type'] },
    { name: 'moderation_config', keys: ['guild_id'], omit: ['next_case_number'] },
    { name: 'lockdown_ignores', keys: ['guild_id', 'channel_id'] },
    { name: 'antinuke_config', keys: ['guild_id'] },
    { name: 'antinuke_modules', keys: ['guild_id', 'module'] },
    { name: 'antinuke_admins', keys: ['guild_id', 'user_id'] },
    { name: 'antinuke_whitelist', keys: ['guild_id', 'user_id'] },
    { name: 'antiraid_config', keys: ['guild_id'] },
    { name: 'antiraid_modules', keys: ['guild_id', 'module'] },
    { name: 'antiraid_username_patterns', keys: ['guild_id', 'pattern'] },
    { name: 'antiraid_exemptions', keys: ['guild_id', 'target_type', 'target_id'] },
    { name: 'automod_config', keys: ['guild_id'], omit: ['native_rule_id', 'native_nsfw_rule_id'] },
    { name: 'automod_filters', keys: ['guild_id', 'filter'] },
    { name: 'automod_rules', keys: ['guild_id', 'kind', 'name'] },
    { name: 'automod_exemptions', keys: ['guild_id', 'target_type', 'target_id'] },
    { name: 'automod_strike_levels', keys: ['guild_id', 'level'] },
    { name: 'moderation_templates', keys: ['guild_id', 'action', 'message_type'] },
    { name: 'moderation_staff_roles', keys: ['guild_id', 'role_id'] },
    { name: 'warning_punishments', keys: ['guild_id', 'threshold'] },
    { name: 'command_permissions', keys: ['guild_id', 'command_name', 'role_id'] },
    { name: 'command_access_rules', keys: ['guild_id', 'command_path', 'effect', 'scope_type', 'scope_id'] },
    { name: 'fake_permissions', keys: ['guild_id', 'role_id', 'permission'] },
    { name: 'denied_role_permissions', keys: ['guild_id', 'permission'] },
    { name: 'protected_targets', keys: ['guild_id', 'target_type', 'target_id'] },
    { name: 'birthday_config', keys: ['guild_id'], omit: ['last_check'] },
    { name: 'auto_responses', keys: ['guild_id', 'trigger', 'match_type', 'channel_id', 'channel_ids', 'require_role_id', 'role_ids'] },
    { name: 'automation_rules', keys: ['guild_id', 'kind', 'key'], omit: ['last_run_at', 'last_message_id', 'run_count', 'lease_token', 'lease_expires_at'],
        where: "kind NOT IN ('delete-message', 'temp-role', 'booster-lost')" },
    { name: 'starboard_config', keys: ['guild_id'] },
    { name: 'honeypot_config', keys: ['guild_id'] },
    { name: 'honeypot_exempt_users', keys: ['guild_id', 'user_id'] },
    { name: 'honeypot_exempt_roles', keys: ['guild_id', 'role_id'] },
    { name: 'suggestion_config', keys: ['guild_id'] },
    { name: 'achievement_role_config', keys: ['guild_id'] },
    { name: 'custom_achievements', keys: ['guild_id', 'achievement_id'] },
    { name: 'ticket_configs', keys: ['guild_id'], omit: ['next_number'] },
    { name: 'giveaway_configs', keys: ['guild_id'] },
    { name: 'giveaway_presets', keys: ['guild_id', 'name'] },
    { name: 'giveaway_blacklist', keys: ['guild_id', 'role_id'] },
    { name: 'giveaway_role_limits', keys: ['guild_id', 'role_id'] },
    { name: 'customization_presets', keys: ['guild_id', 'name'] }
];
const BYTEBOT_TABLE_NAMES = new Set(BYTEBOT_TABLES.map(table => table.name));
const AUTOMATION_ROLE_FIELDS = {
    autorole: 'roleId', vanity: 'roleIds', 'button-role': 'roleId', 'reaction-role': 'roleId', 'booster-role': 'roleId'
};
const restorePreviews = new Map();

function configuredRoleIds(bytebot) {
    const ids = [];
    for (const row of bytebot.moderation_config || []) {
        ids.push(row.image_mute_role_id, row.reaction_mute_role_id, row.jail_role_id);
    }
    for (const row of bytebot.birthday_config || []) ids.push(row.role_id);
    for (const row of bytebot.auto_responses || []) {
        if (row.action_role_mode !== 'remove') ids.push(row.action_role_id);
        for (const action of JSON.parse(row.action_roles || '[]')) {
            if (action.mode !== 'remove') ids.push(action.roleId);
        }
    }
    for (const rule of bytebot.automation_rules || []) {
        if (!Object.hasOwn(AUTOMATION_ROLE_FIELDS, rule.kind)) continue;
        const value = JSON.parse(rule.config || '{}')[AUTOMATION_ROLE_FIELDS[rule.kind]];
        ids.push(...(Array.isArray(value) ? value : [value]));
    }
    return new Set(ids.filter(Boolean));
}

function sqlIdentifier(value) {
    return `"${value.replaceAll('"', '""')}"`;
}

function digest(payload) {
    return crypto.createHash('sha256').update(payload).digest('hex');
}

function serializeRoles(guild) {
    return [...guild.roles.cache.values()]
        .filter(role => role.id !== guild.id && !role.managed)
        .sort((left, right) => left.position - right.position || left.id.localeCompare(right.id))
        .map(role => ({
            sourceId: role.id,
            name: role.name,
            color: role.color,
            permissions: role.permissions.bitfield.toString(),
            position: role.position,
            hoist: Boolean(role.hoist),
            mentionable: Boolean(role.mentionable),
            icon: role.iconURL?.() || null
        }));
}

function serializeOverwrites(channel) {
    return [...(channel.permissionOverwrites?.cache?.values() || [])]
        .sort((left, right) => left.id.localeCompare(right.id))
        .map(overwrite => ({
            sourceId: overwrite.id,
            type: overwrite.type,
            allow: overwrite.allow.bitfield.toString(),
            deny: overwrite.deny.bitfield.toString()
        }));
}

function serializeChannels(guild) {
    return [...guild.channels.cache.values()]
        .filter(channel => RESTORABLE_CHANNEL_TYPES.has(channel.type))
        .sort((left, right) => Number(right.type === 4) - Number(left.type === 4)
            || left.position - right.position || left.id.localeCompare(right.id))
        .map(channel => ({
            sourceId: channel.id,
            type: channel.type,
            name: channel.name,
            position: channel.position,
            parentSourceId: channel.parentId || null,
            topic: channel.topic || null,
            slowmode: channel.rateLimitPerUser || 0,
            nsfw: Boolean(channel.nsfw),
            overwrites: serializeOverwrites(channel)
        }));
}

function serializeEmojis(guild) {
    return [...guild.emojis.cache.values()]
        .filter(emoji => !emoji.managed)
        .sort((left, right) => left.id.localeCompare(right.id))
        .map(emoji => ({
            sourceId: emoji.id,
            name: emoji.name,
            animated: Boolean(emoji.animated),
            url: emoji.url,
            roleSourceIds: [...(emoji.roles?.cache?.keys() || [])].sort()
        }));
}

function serializeStickers(guild) {
    return [...guild.stickers.cache.values()]
        .sort((left, right) => left.id.localeCompare(right.id))
        .map(sticker => ({
            sourceId: sticker.id,
            name: sticker.name,
            description: sticker.description || null,
            tags: sticker.tags,
            url: sticker.url
        }));
}

function serializeBytebot(sqlite, guildId) {
    return Object.fromEntries(BYTEBOT_TABLES.map(table => {
        const guildColumn = table.guild || 'guild_id';
        const extra = table.where ? ` AND ${table.where}` : '';
        const rows = sqlite.prepare(`SELECT * FROM ${sqlIdentifier(table.name)} WHERE ${sqlIdentifier(guildColumn)} = ?${extra}`)
            .all(guildId).map(row => {
                const copy = { ...row };
                if (!table.preserveId) delete copy.id;
                for (const column of table.omit || []) delete copy[column];
                return copy;
            }).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
        return [table.name, rows];
    }));
}

function countBytebot(bytebot) {
    return Object.values(bytebot).reduce((total, rows) => total + rows.length, 0);
}

// Same repairs as migration 0003, so restoring an older backup does not bring the broken settings back.
function repairSettings(bytebot) {
    for (const row of bytebot.automod_filters || []) {
        if (FILTER_THRESHOLDS[row.filter] && row.threshold === 5) row.threshold = FILTER_THRESHOLDS[row.filter];
    }
    for (const row of bytebot.automation_rules || []) {
        if (row.kind === 'stickymessage') row.kind = 'sticky';
    }
    const guild = bytebot.guilds?.[0];
    if (!guild?.log_channel) return;
    const config = bytebot.moderation_config?.[0];
    if (config) config.log_channel_id ||= guild.log_channel;
    else bytebot.moderation_config = [{ guild_id: guild.id, log_channel_id: guild.log_channel }];
}

function rowToBackup(row) {
    if (!row) return null;
    const payload = JSON.parse(row.payload);
    if (digest(row.payload) !== row.digest) throw new Error('Backup integrity check failed.');
    if (!Number.isInteger(row.schema_version) || row.schema_version < 1 || row.schema_version > SCHEMA_VERSION) throw new Error(`Unsupported backup schema version ${row.schema_version}.`);
    if (!payload || !['roles', 'channels', 'emojis', 'stickers'].every(section => Array.isArray(payload[section]))
        || !payload.bytebot || typeof payload.bytebot !== 'object'
        || Object.entries(payload.bytebot).some(([table, rows]) => !BYTEBOT_TABLE_NAMES.has(table) || !Array.isArray(rows))) {
        throw new Error('Backup payload is invalid.');
    }
    // Older backups still name the command paths of their time.
    if (row.schema_version < SCHEMA_VERSION) {
        for (const [table, column] of [['command_access_rules', 'command_path'], ['command_permissions', 'command_name']]) {
            if (payload.bytebot[table]) payload.bytebot[table] = canonicalizeCommandRows(payload.bytebot[table], column, row.schema_version);
        }
    }
    if (row.schema_version < 3) repairSettings(payload.bytebot);
    return {
        id: row.id,
        guildId: row.guild_id,
        creatorId: row.creator_id,
        name: row.name,
        description: row.description,
        schemaVersion: row.schema_version,
        payload,
        digest: row.digest,
        size: Buffer.byteLength(row.payload),
        createdAt: row.created_at,
        updatedAt: row.updated_at
    };
}

const SERIALIZERS = { roles: serializeRoles, channels: serializeChannels, emojis: serializeEmojis, stickers: serializeStickers };

// When a backup is restored into the server it came from, items that still exist are reused instead of
// recreated, so members keep their roles and channels keep their message history.
function liveMatch(guild, backup, section, item) {
    if (backup.guildId !== guild.id) return null;
    const live = guild[section]?.cache?.get(item.sourceId);
    if (!live) return null;
    if (section === 'roles') {
        if (live.managed || live.id === guild.id) return null;
        // ByteBot can neither change nor grant a role above it, so that one is simply left alone.
        if (live.editable === false) return live;
        // A role that gained permissions since the backup is not the same role any more.
        const gained = BigInt(live.permissions?.bitfield ?? 0n) & ~BigInt(item.permissions ?? 0);
        if (gained !== 0n) return null;
    }
    if (section === 'emojis' && live.managed) return null;
    return live;
}

// Only reuse a live role the actor could still manage, so grants never point above them.
function reusableRole(guild, backup, role, actor) {
    const match = liveMatch(guild, backup, 'roles', role);
    return match && (actor.id === guild.ownerId || match.position < actor.roles?.highest?.position) ? match : null;
}

// Discord's maximum number of guild roles / channels reached.
const CAPACITY_CODES = { roles: 30005, channels: 30013 };

class GuildBackupService {
    constructor(options) {
        this.sqlite = options.sqlite;
        this.botOwnerIds = options.botOwnerIds || [];
        this.now = options.now || Date.now;
        this.randomUUID = options.randomUUID || crypto.randomUUID;
        this.sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
        this.setTimeout = options.setTimeout || setTimeout;
    }

    create({ guild, creatorId, name, description = null, automatic = false }) {
        const cleanName = String(name || '').trim();
        const cleanDescription = description == null ? null : String(description).trim();
        if (!cleanName || cleanName.length > 100) throw new Error('Backup names must be 1-100 characters.');
        if (cleanDescription?.length > 500) throw new Error('Backup descriptions cannot exceed 500 characters.');
        return this.sqlite.transaction(() => {
            const count = this.sqlite.prepare('SELECT COUNT(*) count FROM guild_backups WHERE guild_id = ? AND creator_id = ?')
                .get(guild.id, creatorId).count;
            // Automatic pre restore snapshots may go past the cap; the creator can delete them afterwards.
            if (count >= MAX_BACKUPS && !automatic) throw new Error('You can keep at most five backups for this server.');
            const payloadText = JSON.stringify({
                roles: serializeRoles(guild),
                channels: serializeChannels(guild),
                emojis: serializeEmojis(guild),
                stickers: serializeStickers(guild),
                bytebot: serializeBytebot(this.sqlite, guild.id)
            });
            const now = this.now();
            const id = this.randomUUID();
            this.sqlite.prepare(`INSERT INTO guild_backups
                (id, guild_id, creator_id, name, description, schema_version, payload, digest, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(id, guild.id, creatorId, cleanName, cleanDescription, SCHEMA_VERSION, payloadText, digest(payloadText), now, now);
            return this.view(guild.id, creatorId, id);
        }).immediate();
    }

    list(guildId, creatorId) {
        return this.sqlite.prepare(`SELECT * FROM guild_backups WHERE guild_id = ? AND creator_id = ?
            ORDER BY created_at DESC, id`).all(guildId, creatorId).map(rowToBackup);
    }

    view(guildId, creatorId, id) {
        return rowToBackup(this.sqlite.prepare(
            'SELECT * FROM guild_backups WHERE id = ? AND guild_id = ? AND creator_id = ?'
        ).get(id, guildId, creatorId));
    }

    rename(guildId, creatorId, id, name) {
        const cleanName = String(name || '').trim();
        if (!cleanName || cleanName.length > 100) throw new Error('Backup names must be 1-100 characters.');
        const row = this.sqlite.prepare(`UPDATE guild_backups SET name = ?, updated_at = ?
            WHERE id = ? AND guild_id = ? AND creator_id = ? RETURNING *`)
            .get(cleanName, this.now(), id, guildId, creatorId);
        return rowToBackup(row);
    }

    delete(guildId, creatorId, id) {
        return Boolean(this.sqlite.prepare(
            'DELETE FROM guild_backups WHERE id = ? AND guild_id = ? AND creator_id = ?'
        ).run(id, guildId, creatorId).changes);
    }

    preview({ guild, creatorId, id, mode = 'merge', sections = SECTIONS }) {
        if (!['merge', 'destructive'].includes(mode)) throw new Error('Restore mode must be merge or destructive.');
        const selected = [...new Set(sections)];
        if (!selected.length || selected.some(section => !SECTIONS.includes(section))) throw new Error('Select valid backup sections.');
        const backup = this.view(guild.id, creatorId, id);
        if (!backup) throw new Error('Backup not found.');
        const counts = Object.fromEntries(SECTIONS.map(section => [section, 0]));
        const keep = Object.fromEntries(SECTIONS.map(section => [section, 0]));
        const remove = Object.fromEntries(SECTIONS.map(section => [section, 0]));
        for (const section of selected) {
            if (section === 'bytebot') {
                counts.bytebot = countBytebot(backup.payload.bytebot);
                continue;
            }
            const matched = backup.payload[section].filter(item => liveMatch(guild, backup, section, item));
            counts[section] = backup.payload[section].length - matched.length;
            keep[section] = matched.length;
            if (mode === 'destructive') {
                const kept = new Set(matched.map(item => item.sourceId));
                remove[section] = SERIALIZERS[section](guild).filter(item => !kept.has(item.sourceId)).length;
            }
        }
        return { backupId: backup.id, mode, sections: selected, create: counts, keep, remove };
    }

    issuePreview(values) {
        const plan = this.preview(values);
        const code = crypto.randomBytes(5).toString('hex');
        const key = `${values.guild.id}:${values.creatorId}:${values.id}`;
        restorePreviews.set(key, {
            code,
            expiresAt: this.now() + RESTORE_PREVIEW_TTL,
            fingerprint: digest(JSON.stringify(plan))
        });
        const timer = this.setTimeout(() => {
            if (restorePreviews.get(key)?.code === code) restorePreviews.delete(key);
        }, RESTORE_PREVIEW_TTL);
        timer.unref?.();
        return { ...plan, confirmationCode: code };
    }

    consumePreview(values, code) {
        const key = `${values.guild.id}:${values.creatorId}:${values.id}`;
        const issued = restorePreviews.get(key);
        if (!issued || issued.expiresAt < this.now() || issued.code !== String(code || '')) {
            throw new Error('Preview this exact restore again to get a valid confirmation code.');
        }
        const plan = this.preview(values);
        if (issued.fingerprint !== digest(JSON.stringify(plan))) {
            restorePreviews.delete(key);
            throw new Error('The restore plan changed. Preview it again before restoring.');
        }
        restorePreviews.delete(key);
        return plan;
    }

    requireConfigRolePermissions(guild, sections, mode, backup, actor) {
        const bytebot = backup.payload.bytebot;
        const roleIds = configuredRoleIds(bytebot);
        const changesAchievementConfig = Boolean(bytebot.achievement_role_config?.length
            || (mode === 'destructive' && this.sqlite.prepare('SELECT 1 FROM achievement_role_config WHERE guild_id = ?').get(guild.id)));
        const achievementIds = new Set((bytebot.custom_achievements || []).filter(row => row.grant_role).map(row => row.achievement_id));
        if (!roleIds.size && !changesAchievementConfig && !achievementIds.size) return;
        const owner = actor.id === guild.ownerId;
        if (!owner && !actor.permissions?.has(PermissionFlagsBits.ManageRoles)) {
            throw new Error('You need Manage Roles to restore role-grant configuration.');
        }
        const bot = guild.members.me;
        if (!bot?.permissions?.has(PermissionFlagsBits.ManageRoles)) {
            throw new Error('I need Manage Roles to restore role-grant configuration.');
        }
        const savedRoles = new Map(sections.includes('roles')
            ? backup.payload.roles.map(role => [role.sourceId, { ...role, id: role.sourceId }]) : []);
        const denied = [
            ...this.sqlite.prepare('SELECT permission FROM denied_role_permissions WHERE guild_id = ?').all(guild.id),
            ...(bytebot.denied_role_permissions || [])
        ];
        const roles = [...roleIds].map(id => {
            const live = guild.roles.cache.get(id);
            return { id, role: live?.editable === false ? live : savedRoles.get(id) || live };
        });
        if (changesAchievementConfig || achievementIds.size) {
            const rewards = this.sqlite.prepare('SELECT achievement_id, role_id FROM achievement_roles WHERE guild_id = ?').all(guild.id);
            for (const reward of rewards) {
                const role = guild.roles.cache.get(reward.role_id);
                if (role && (changesAchievementConfig || achievementIds.has(reward.achievement_id))) roles.push({ id: role.id, role });
            }
        }
        for (const { id, role } of roles) {
            if (!role || role.id === guild.id || role.managed || role.editable === false) {
                throw new Error(`Role ${id} is missing, managed or above ByteBot.`);
            }
            if (!owner && (!Number.isFinite(actor.roles?.highest?.position) || role.position >= actor.roles.highest.position)) {
                throw new Error(`Role ${role.name} is at or above your highest role.`);
            }
            if (!Number.isFinite(bot.roles?.highest?.position) || role.position >= bot.roles.highest.position) {
                throw new Error(`Role ${role.name} is above ByteBot's highest role.`);
            }
            const permissions = new PermissionsBitField(role.permissions.bitfield ?? role.permissions);
            const blocked = denied.find(({ permission }) => PermissionFlagsBits[permission] !== undefined
                && permissions.has(PermissionFlagsBits[permission]));
            if (blocked) throw new Error(`Role ${role.name} carries the blocked permission ${blocked.permission}.`);
        }
    }

    requirePermissions(guild, sections, mode, backup, actor) {
        const owner = actor.id === guild.ownerId;
        if (!owner && !actor.permissions?.has(PermissionFlagsBits.ManageGuild)) {
            throw new Error('You need Manage Server to restore backups.');
        }
        if (sections.includes('bytebot') && !isTrustedManager(guild, actor.id, this.botOwnerIds)) {
            throw new Error('Only a trusted AntiNuke manager can restore ByteBot configuration.');
        }
        const required = [
            ['roles', PermissionFlagsBits.ManageRoles, 'Manage Roles'],
            ['channels', PermissionFlagsBits.ManageChannels, 'Manage Channels'],
            ['emojis', PermissionFlagsBits.ManageGuildExpressions, 'Manage Expressions'],
            ['stickers', PermissionFlagsBits.ManageGuildExpressions, 'Manage Expressions']
        ];
        for (const [section, permission, name] of required) {
            if (sections.includes(section) && !owner && !actor.permissions?.has(permission)) {
                throw new Error(`You need ${name} to restore ${section}.`);
            }
            if (sections.includes(section) && !guild.members.me?.permissions?.has(permission)) {
                throw new Error(`I need ${name} to restore ${section}.`);
            }
        }
        if (sections.includes('channels')) {
            for (const channel of backup.payload.channels) {
                if (channel.overwrites.length && !owner && !actor.permissions?.has(PermissionFlagsBits.ManageRoles)) {
                    throw new Error('You need Manage Roles to restore channel permission overwrites.');
                }
                if (channel.overwrites.length && !guild.members.me?.permissions?.has(PermissionFlagsBits.ManageRoles)) {
                    throw new Error('I need Manage Roles to restore channel permission overwrites.');
                }
                for (const overwrite of channel.overwrites) {
                    const permissions = BigInt(overwrite.allow) | BigInt(overwrite.deny);
                    if (!owner && !actor.permissions?.has(permissions)) {
                        throw new Error(`You cannot restore all permission overwrites on channel ${channel.name}.`);
                    }
                    if (!guild.members.me?.permissions?.has(permissions)) {
                        throw new Error(`ByteBot cannot restore all permission overwrites on channel ${channel.name}.`);
                    }
                }
            }
        }
        if (mode === 'destructive' && sections.includes('roles')) {
            if (!owner) {
                const blocked = [...guild.roles.cache.values()].find(role => role.id !== guild.id && !role.managed
                    && (!Number.isFinite(actor.roles?.highest?.position) || role.position >= actor.roles.highest.position));
                if (blocked) throw new Error(`Role ${blocked.name} is at or above your highest role and cannot be removed.`);
            }
            const kept = new Set(backup.guildId === guild.id ? backup.payload.roles.map(role => role.sourceId) : []);
            const blocked = [...guild.roles.cache.values()].find(role => role.id !== guild.id && !role.managed
                && role.editable === false && !kept.has(role.id));
            if (blocked) throw new Error(`Role ${blocked.name} is above ByteBot and cannot be removed.`);
        }
        if (mode === 'destructive' && sections.includes('channels')) {
            if (!owner) {
                const blocked = [...guild.channels.cache.values()].find(channel => {
                    if (!RESTORABLE_CHANNEL_TYPES.has(channel.type)) return false;
                    const permissions = channel.permissionsFor(actor);
                    if (permissions?.has(PermissionFlagsBits.Administrator, false)) return false;
                    const required = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageChannels];
                    if ([ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(channel.type)) required.push(PermissionFlagsBits.Connect);
                    return actor.communicationDisabledUntilTimestamp > Date.now() || !permissions?.has(required, false);
                });
                if (blocked) throw new Error(`To remove ${blocked.name}, you need View Channel and Manage Channels, Connect for voice channels, and no active timeout.`);
            }
            const blocked = [...guild.channels.cache.values()].find(channel =>
                RESTORABLE_CHANNEL_TYPES.has(channel.type) && channel.deletable === false);
            if (blocked) throw new Error(`Channel ${blocked.name} cannot be removed by ByteBot.`);
        }
        if (sections.includes('roles')) {
            const denied = this.sqlite.prepare('SELECT permission FROM denied_role_permissions WHERE guild_id = ?').all(guild.id);
            for (const role of backup.payload.roles) {
                // Left alone below, so it does not have to be within ByteBot's reach.
                if (reusableRole(guild, backup, role, actor)?.editable === false) continue;
                const permissions = BigInt(role.permissions);
                if (!owner && (!Number.isFinite(actor.roles?.highest?.position) || role.position >= actor.roles.highest.position)) {
                    throw new Error(`Role ${role.name} is at or above your highest role.`);
                }
                if (!owner && !actor.permissions?.has(permissions)) {
                    throw new Error(`You cannot recreate all permissions on role ${role.name}.`);
                }
                if (!guild.members.me.permissions.has(permissions)) {
                    throw new Error(`ByteBot cannot recreate all permissions on role ${role.name}.`);
                }
                const blocked = denied.find(({ permission }) => {
                    const flag = PermissionFlagsBits[permission];
                    return flag !== undefined && new PermissionsBitField(permissions).has(flag);
                });
                if (blocked) throw new Error(`Role ${role.name} carries the blocked permission ${blocked.permission}.`);
                if (!guild.members.me.roles?.highest || role.position >= guild.members.me.roles.highest.position) {
                    throw new Error(`Role ${role.name} is above ByteBot's highest role.`);
                }
            }
        }
        if (sections.includes('bytebot')) this.requireConfigRolePermissions(guild, sections, mode, backup, actor);
    }

    async restore({ guild, creatorId, id, mode = 'merge', sections = SECTIONS, confirmed = false }) {
        if (!confirmed) throw new Error('Restore requires explicit confirmation.');
        const plan = this.preview({ guild, creatorId, id, mode, sections });
        const backup = this.view(guild.id, creatorId, id);
        let actor;
        try {
            actor = await guild.members.fetch({ user: creatorId, force: true });
        } catch {
            throw new Error('Your current server member state could not be verified.');
        }
        if (!actor?.id || actor.id !== creatorId) throw new Error('Your current server member state could not be verified.');
        this.requirePermissions(guild, plan.sections, mode, backup, actor);
        const created = Object.fromEntries(SECTIONS.map(section => [section, 0]));
        const removed = Object.fromEntries(SECTIONS.map(section => [section, 0]));
        const failures = [];
        const roleIds = new Map([[backup.guildId, guild.roles.everyone.id]]);
        const channelIds = new Map();

        const updated = Object.fromEntries(SECTIONS.map(section => [section, 0]));
        // Everything that should survive the restore: reused live items plus anything just created.
        const reused = Object.fromEntries(SECTIONS.map(section => [section, new Set()]));
        const reason = `ByteBot backup ${backup.id}`;
        const removeStale = async section => {
            const stale = SERIALIZERS[section](guild).filter(item => !reused[section].has(item.sourceId));
            for (const item of [...stale].reverse()) {
                try {
                    await guild[section].cache.get(item.sourceId).delete(`ByteBot destructive restore ${backup.id}`);
                    removed[section]++;
                } catch (error) {
                    failures.push({ section, name: item.name, error: `Remove failed: ${error.message}` });
                }
                if (section === 'roles' || section === 'channels') await this.sleep(250);
            }
        };
        let snapshotId = null;
        if (mode === 'destructive') {
            // Take a fresh snapshot first so a destructive restore can always be rolled back.
            const baseName = `Before restore ${new Date(this.now()).toISOString().slice(0, 16).replace('T', ' ')}`;
            const taken = new Set(this.list(guild.id, creatorId).map(item => item.name));
            let name = baseName;
            for (let suffix = 2; taken.has(name); suffix++) name = `${baseName} #${suffix}`;
            snapshotId = this.create({
                guild, creatorId, name,
                description: `Automatic snapshot taken before restoring ${backup.id}.`, automatic: true
            }).id;
        }

        if (plan.sections.includes('roles')) {
            const waiting = [];
            const restoreOne = async (role, retrying = false) => {
                const live = reusableRole(guild, backup, role, actor);
                try {
                    if (live) {
                        roleIds.set(role.sourceId, live.id);
                        reused.roles.add(live.id);
                        if (mode === 'destructive' && live.editable !== false) {
                            const edit = {
                                name: role.name, color: role.color, permissions: role.permissions,
                                hoist: role.hoist, mentionable: role.mentionable, position: role.position, reason
                            };
                            // Clearing an icon is only valid where the server can have role icons at all.
                            if (role.icon || guild.features?.includes?.('ROLE_ICONS')) edit.icon = role.icon || null;
                            await live.edit(edit);
                            updated.roles++;
                            await this.sleep(250);
                        }
                        return;
                    }
                    const restored = await guild.roles.create({
                        name: role.name,
                        color: role.color,
                        permissions: role.permissions,
                        position: role.position,
                        hoist: role.hoist,
                        mentionable: role.mentionable,
                        icon: role.icon,
                        reason
                    });
                    roleIds.set(role.sourceId, restored.id);
                    reused.roles.add(restored.id);
                    created.roles++;
                } catch (error) {
                    if (mode === 'destructive' && !retrying && error.code === CAPACITY_CODES.roles) waiting.push(role);
                    else failures.push({ section: 'roles', name: role.name, error: error.message });
                }
                await this.sleep(250);
            };
            for (const role of backup.payload.roles) await restoreOne(role);
            // At the server's roles limit: clear the stale ones now (the snapshot has them) and try once more.
            if (waiting.length) {
                if (failures.some(failure => failure.section === 'roles')) {
                    for (const role of waiting) failures.push({ section: 'roles', name: role.name, error: 'Server is at its limit.' });
                } else {
                    await removeStale('roles');
                    for (const role of waiting) await restoreOne(role, true);
                }
            }
        }

        if (plan.sections.includes('channels')) {
            // Every surviving saved channel is protected up front, so a capacity cleanup below can never
            // delete one (and its message history) just because it was still waiting on its category.
            for (const channel of backup.payload.channels) {
                const live = liveMatch(guild, backup, 'channels', channel);
                if (live) reused.channels.add(live.id);
            }
            const waiting = [];
            const restoreOne = async (channel, retrying = false) => {
                const live = liveMatch(guild, backup, 'channels', channel);
                try {
                    const permissionOverwrites = channel.overwrites.map(overwrite => {
                        const mappedId = overwrite.type === 0
                            ? (roleIds.get(overwrite.sourceId) || guild.roles.cache.get(overwrite.sourceId)?.id)
                            : overwrite.sourceId;
                        if (!mappedId) throw new Error(`Referenced role ${overwrite.sourceId} was not restored.`);
                        return { id: mappedId, type: overwrite.type, allow: overwrite.allow, deny: overwrite.deny };
                    });
                    const parent = channel.parentSourceId ? channelIds.get(channel.parentSourceId) : null;
                    if (channel.parentSourceId && !parent) {
                        // Its category is waiting for room, so this one waits with it.
                        if (!retrying && waiting.some(item => item.sourceId === channel.parentSourceId)) {
                            waiting.push(channel);
                            return;
                        }
                        throw new Error(`Parent category ${channel.parentSourceId} was not restored.`);
                    }
                    const options = { name: channel.name, parent, permissionOverwrites, reason };
                    if (channel.type !== 4) {
                        options.nsfw = channel.nsfw;
                        options.rateLimitPerUser = channel.slowmode;
                    }
                    if ([0, 15].includes(channel.type)) options.topic = channel.topic;
                    if (live) {
                        channelIds.set(channel.sourceId, live.id);
                        reused.channels.add(live.id);
                        if (mode === 'destructive') {
                            const edit = { ...options, position: channel.position };
                            // Text and announcement channels convert into each other; other types cannot change.
                            if (live.type !== channel.type && [0, 5].includes(live.type) && [0, 5].includes(channel.type)) {
                                edit.type = channel.type;
                            }
                            await live.edit(edit);
                            updated.channels++;
                            await this.sleep(250);
                        }
                        return;
                    }
                    const restored = await guild.channels.create({ ...options, type: channel.type, position: channel.position });
                    channelIds.set(channel.sourceId, restored.id);
                    reused.channels.add(restored.id);
                    created.channels++;
                } catch (error) {
                    if (mode === 'destructive' && !retrying && error.code === CAPACITY_CODES.channels) waiting.push(channel);
                    else failures.push({ section: 'channels', name: channel.name, error: error.message });
                }
                await this.sleep(250);
            };
            for (const channel of backup.payload.channels) await restoreOne(channel);
            // At the server's channels limit: clear the stale ones now (the snapshot has them) and try once more.
            if (waiting.length) {
                if (failures.some(failure => failure.section === 'channels')) {
                    for (const channel of waiting) failures.push({ section: 'channels', name: channel.name, error: 'Server is at its limit.' });
                } else {
                    await removeStale('channels');
                    for (const channel of waiting) await restoreOne(channel, true);
                }
            }
        }

        if (plan.sections.includes('emojis')) {
            const kept = [];
            const missing = backup.payload.emojis.filter(emoji => {
                const live = liveMatch(guild, backup, 'emojis', emoji);
                if (live) {
                    reused.emojis.add(live.id);
                    kept.push([emoji, live]);
                }
                return !live;
            });
            // Expression slots are capped, so stale ones are cleared first. They are in the snapshot.
            if (mode === 'destructive') {
                await removeStale('emojis');
                // Kept emojis get their saved name and role restrictions back, pointing at any recreated roles.
                for (const [emoji, live] of kept) {
                    try {
                        const roles = emoji.roleSourceIds.map(sourceId => roleIds.get(sourceId) || guild.roles.cache.get(sourceId)?.id);
                        if (roles.some(role => !role)) throw new Error('A restricted role was not restored.');
                        await live.edit({ name: emoji.name, roles, reason });
                        updated.emojis++;
                    } catch (error) {
                        failures.push({ section: 'emojis', name: emoji.name, error: error.message });
                    }
                }
            }
            for (const emoji of missing) {
                try {
                    const roles = emoji.roleSourceIds.map(sourceId => roleIds.get(sourceId) || guild.roles.cache.get(sourceId)?.id)
                        .filter(Boolean);
                    await guild.emojis.create({
                        attachment: emoji.url,
                        name: emoji.name,
                        roles,
                        reason
                    });
                    created.emojis++;
                } catch (error) {
                    failures.push({ section: 'emojis', name: emoji.name, error: error.message });
                }
            }
        }

        if (plan.sections.includes('stickers')) {
            const kept = [];
            const missing = backup.payload.stickers.filter(sticker => {
                const live = liveMatch(guild, backup, 'stickers', sticker);
                if (live) {
                    reused.stickers.add(live.id);
                    kept.push([sticker, live]);
                }
                return !live;
            });
            // Expression slots are capped, so stale ones are cleared first. They are in the snapshot.
            if (mode === 'destructive') {
                await removeStale('stickers');
                for (const [sticker, live] of kept) {
                    try {
                        await live.edit({ name: sticker.name, description: sticker.description, tags: sticker.tags, reason });
                        updated.stickers++;
                    } catch (error) {
                        failures.push({ section: 'stickers', name: sticker.name, error: error.message });
                    }
                }
            }
            for (const sticker of missing) {
                try {
                    await guild.stickers.create({
                        file: sticker.url,
                        name: sticker.name,
                        tags: sticker.tags,
                        description: sticker.description,
                        reason
                    });
                    created.stickers++;
                } catch (error) {
                    failures.push({ section: 'stickers', name: sticker.name, error: error.message });
                }
            }
        }

        if (mode === 'destructive') {
            // Old roles and channels only go once their replacements exist, and a section with any failure keeps what it had.
            for (const section of ['channels', 'roles']) {
                if (!plan.sections.includes(section)) continue;
                if (failures.some(failure => failure.section === section)) {
                    failures.push({ section, name: 'removal', error: 'Skipped removing old items because restoring this section had failures.' });
                    continue;
                }
                await removeStale(section);
            }
        }

        if (plan.sections.includes('bytebot')) {
            const remap = value => {
                if (typeof value === 'string') {
                    if (roleIds.has(value)) return roleIds.get(value);
                    if (channelIds.has(value)) return channelIds.get(value);
                    if (/^[{[]/.test(value)) {
                        try { return JSON.stringify(remap(JSON.parse(value))); } catch { return value; }
                    }
                    return value;
                }
                if (Array.isArray(value)) return value.map(remap);
                if (value && typeof value === 'object') {
                    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, remap(child)]));
                }
                return value;
            };
            let restoredRows = 0;
            const restoreConfig = this.sqlite.transaction(() => {
                if (plan.sections.includes('roles')) {
                    const savedRoles = new Set(backup.payload.roles.map(role => role.sourceId));
                    const missing = [...configuredRoleIds(backup.payload.bytebot)].find(id => savedRoles.has(id) && !roleIds.has(id));
                    if (missing) throw new Error(`Referenced grant role ${missing} was not restored.`);
                }
                for (const table of BYTEBOT_TABLES) {
                    const guildColumn = table.guild || 'guild_id';
                    // Backups leave runtime columns out, so the live values have to survive the delete.
                    const omit = table.omit || [];
                    const liveRows = omit.length ? this.sqlite.prepare(
                        `SELECT * FROM ${sqlIdentifier(table.name)} WHERE ${sqlIdentifier(guildColumn)} = ?`
                    ).all(guild.id) : [];
                    if (mode === 'destructive') {
                        const extra = table.where ? ` AND ${table.where}` : '';
                        removed.bytebot += this.sqlite.prepare(
                            `DELETE FROM ${sqlIdentifier(table.name)} WHERE ${sqlIdentifier(guildColumn)} = ?${extra}`
                        ).run(guild.id).changes;
                    }
                    for (const original of backup.payload.bytebot[table.name] || []) {
                        const row = remap(original);
                        const live = liveRows.find(item => table.keys.every(column => item[column] === row[column]));
                        if (live) for (const column of omit) row[column] = live[column];
                        if (mode === 'merge') {
                            const where = table.keys.map(column => `${sqlIdentifier(column)} IS ?`).join(' AND ');
                            this.sqlite.prepare(`DELETE FROM ${sqlIdentifier(table.name)} WHERE ${where}`)
                                .run(...table.keys.map(column => row[column]));
                        }
                        const columns = Object.keys(row);
                        this.sqlite.prepare(`INSERT INTO ${sqlIdentifier(table.name)}
                            (${columns.map(sqlIdentifier).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
                            .run(...columns.map(column => row[column]));
                        restoredRows++;
                    }
                }
            });
            try {
                restoreConfig.immediate();
                created.bytebot += restoredRows;
            } catch (error) {
                failures.push({ section: 'bytebot', name: 'configuration', error: error.message });
            }
        }

        return { backupId: backup.id, mode, created, updated, removed, failures, snapshotId };
    }
}

module.exports = { BYTEBOT_TABLES, GuildBackupService, RESTORE_PREVIEW_TTL, SCHEMA_VERSION, SECTIONS };
