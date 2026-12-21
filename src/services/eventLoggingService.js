const crypto = require('crypto');
const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelSelectMenuBuilder,
    MessageFlags, PermissionFlagsBits, StringSelectMenuBuilder
} = require('discord.js');
const config = require('../utils/config');
const embeds = require('../utils/embeds');

const MODULES = [
    'messages', 'members', 'moderation', 'server', 'voice', 'channels',
    'roles', 'invites', 'emojis', 'stickers', 'integrations', 'soundboard'
];
const ALIASES = Object.fromEntries(MODULES.flatMap(name => [[name, name], [name.replace(/s$/, ''), name]]));
const MAX_GUILD_OUTBOX_ROWS = 5000;
const MAX_OUTBOX_ROWS = 20000;
const BACKLOG_STATS_TTL_MS = 5000;
const MAX_GUILD_OUTBOX_BYTES = 16 * 1024 * 1024;
const MAX_OUTBOX_BYTES = 64 * 1024 * 1024;
const UNDELIVERED = "status IN ('pending', 'claimed', 'sending', 'uncertain')";

class EventLoggingService {
    constructor({ sqlite, client, now = Date.now }) {
        this.sqlite = sqlite;
        this.client = client;
        this.now = now;
        this.pending = new Map();
        this.confirmations = new Map();
        this.interactiveTimer = setInterval(() => this.pruneInteractiveState(), 60000);
        this.interactiveTimer.unref?.();
        this.lastOutboxPrune = 0;
        this.sqlite.prepare(`UPDATE event_log_outbox SET status = 'pending' WHERE status = 'claimed'`).run();
        this.sqlite.prepare(`
            UPDATE event_log_outbox
            SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'uncertain' END
            WHERE status = 'sending'
        `).run();
        this.pruneOutbox();
    }

    pruneOutbox(limit = 1000) {
        const terminalCutoff = this.now() - 30 * 86400000;
        const uncertainCutoff = this.now() - 30 * 86400000;
        const statement = this.sqlite.prepare(`DELETE FROM event_log_outbox WHERE id IN (
            SELECT id FROM event_log_outbox
            WHERE (status IN ('sent', 'failed') AND created_at < ?)
               OR (status = 'uncertain' AND created_at < ?)
            ORDER BY id LIMIT ?
        )`);
        let total = 0;
        let removed;
        do {
            removed = statement.run(terminalCutoff, uncertainCutoff, limit).changes;
            total += removed;
        } while (removed === limit);
        const trim = guildId => {
            const where = guildId ? 'WHERE guild_id = ?' : '';
            const values = guildId ? [guildId] : [];
            const maxRows = guildId ? MAX_GUILD_OUTBOX_ROWS : MAX_OUTBOX_ROWS;
            const maxBytes = guildId ? MAX_GUILD_OUTBOX_BYTES : MAX_OUTBOX_BYTES;
            let stats = this.sqlite.prepare(`SELECT COUNT(*) AS rows, COALESCE(SUM(length(CAST(payload AS BLOB))), 0) AS bytes FROM event_log_outbox ${where}`).get(...values);
            while (stats.rows > maxRows || stats.bytes > maxBytes) {
                const removedTerminal = this.sqlite.prepare(`DELETE FROM event_log_outbox WHERE id IN (
                    SELECT id FROM event_log_outbox ${where ? `${where} AND` : 'WHERE'} status IN ('sent','failed') ORDER BY id LIMIT ?
                )`).run(...values, limit).changes;
                if (!removedTerminal) break;
                total += removedTerminal;
                stats = this.sqlite.prepare(`SELECT COUNT(*) AS rows, COALESCE(SUM(length(CAST(payload AS BLOB))), 0) AS bytes FROM event_log_outbox ${where}`).get(...values);
            }
        };
        for (const { guild_id: guildId } of this.sqlite.prepare('SELECT DISTINCT guild_id FROM event_log_outbox').all()) trim(guildId);
        trim(null);
        this.lastOutboxPrune = this.now();
        return total;
    }

    pruneInteractiveState() {
        const now = this.now();
        for (const [key, value] of this.pending) if (value.expiresAt < now) this.pending.delete(key);
        for (const [key, value] of this.confirmations) if (value.expiresAt < now) this.confirmations.delete(key);
    }

    cleanup() {
        clearInterval(this.interactiveTimer);
        this.pending.clear();
        this.confirmations.clear();
    }

    purgeGuild(guildId) {
        this.sqlite.transaction(() => {
            this.sqlite.prepare('DELETE FROM event_log_outbox WHERE guild_id = ?').run(guildId);
            this.sqlite.prepare('DELETE FROM event_log_ignores WHERE guild_id = ?').run(guildId);
            this.sqlite.prepare('DELETE FROM event_log_channels WHERE guild_id = ?').run(guildId);
        })();
        for (const [key, value] of this.pending) {
            if (key.startsWith(`${guildId}:`) || value.guildId === guildId) this.pending.delete(key);
        }
        for (const [key, value] of this.confirmations) {
            if (value.guildId === guildId) this.confirmations.delete(key);
        }
    }

    module(value) {
        const normalized = ALIASES[String(value || '').toLowerCase()];
        if (!normalized) throw new Error('Choose a valid logging module.');
        return normalized;
    }

    response(title, description, extra = {}) {
        return { embeds: [embeds.brand(title, description)], allowedMentions: { parse: [] }, ...extra };
    }

    preflight(guild, channel) {
        if (!channel?.send || !guild.members.me.permissionsIn(channel).has([
            PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks
        ])) throw new Error('I need View Channel, Send Messages, and Embed Links in that log channel.');
    }

    add(guild, channel, module) {
        module = this.module(module);
        this.preflight(guild, channel);
        if (module === 'moderation' && !guild.members.me.permissions.has(PermissionFlagsBits.ViewAuditLog)) {
            throw new Error('I need View Audit Log for moderation event logs.');
        }
        const exists = this.sqlite.prepare(`
            SELECT 1 FROM event_log_channels WHERE guild_id = ? AND module = ? AND channel_id = ?
        `).get(guild.id, module, channel.id);
        const count = this.sqlite.prepare(`
            SELECT COUNT(DISTINCT channel_id) AS count FROM event_log_channels WHERE guild_id = ?
        `).get(guild.id).count;
        const channelKnown = this.sqlite.prepare(`
            SELECT 1 FROM event_log_channels WHERE guild_id = ? AND channel_id = ? LIMIT 1
        `).get(guild.id, channel.id);
        if (!exists && !channelKnown && count >= 15) throw new Error('A server can configure at most 15 logging channels.');
        this.sqlite.prepare(`
            INSERT OR IGNORE INTO event_log_channels (guild_id, module, channel_id, created_at)
            VALUES (?, ?, ?, ?)
        `).run(guild.id, module, channel.id, this.now());
        return !exists;
    }

    selector(actorId) {
        return [
            new ActionRowBuilder().addComponents(new ChannelSelectMenuBuilder()
                .setCustomId(`eventlogs:add:channel:${actorId}`).setPlaceholder('Choose a log channel')),
            new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
                .setCustomId(`eventlogs:add:module:${actorId}`).setPlaceholder('Choose an event module')
                .addOptions(MODULES.map(value => ({ label: value, value }))))
        ];
    }

    async execute(interaction) {
        const action = interaction.options.getSubcommand();
        if (action !== 'view' && !interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
            throw new Error('You need Manage Server to configure event logs.');
        }
        if (action === 'recover') {
            const recovery = interaction.options.getString('action', true);
            if (recovery === 'list') {
                const rows = this.sqlite.prepare(`
                    SELECT id, module, channel_id FROM event_log_outbox
                    WHERE guild_id = ? AND status = 'uncertain' ORDER BY id LIMIT 20
                `).all(interaction.guildId);
                return interaction.reply(this.response('Uncertain Event Logs', rows.length
                    ? rows.map(row => {
                        const channel = interaction.guild.channels.cache.get(row.channel_id);
                        const visible = channel && interaction.member.permissionsIn?.(channel).has(PermissionFlagsBits.ViewChannel);
                        return `**#${row.id}** · ${row.module} · ${visible ? `<#${row.channel_id}>` : '*inaccessible channel*'}`;
                    }).join('\n')
                    : 'No event-log deliveries need recovery.', { flags: [MessageFlags.Ephemeral] }));
            }
            const id = interaction.options.getInteger('id');
            if (!id || interaction.options.getBoolean('confirm') !== true) {
                throw new Error('Choose a delivery ID and confirm this recovery action.');
            }
            const status = recovery === 'retry' ? 'pending' : 'failed';
            const changed = this.sqlite.prepare(`
                UPDATE event_log_outbox SET status = ?, next_attempt_at = ?
                WHERE id = ? AND guild_id = ? AND status = 'uncertain'
            `).run(status, this.now(), id, interaction.guildId).changes;
            if (!changed) throw new Error('That delivery does not need recovery.');
            return interaction.reply(this.response('Event Log Recovery', recovery === 'retry'
                ? `Delivery **#${id}** will be retried.`
                : `Delivery **#${id}** was abandoned.`, { flags: [MessageFlags.Ephemeral] }));
        }
        if (action === 'view') {
            const rows = this.sqlite.prepare(`
                SELECT module, channel_id, color FROM event_log_channels
                WHERE guild_id = ? ORDER BY module, channel_id
            `).all(interaction.guildId);
            const content = rows.length
                ? rows.map(row => {
                    const channel = interaction.guild.channels.cache.get(row.channel_id);
                    const visible = channel && interaction.member.permissionsIn(channel).has(PermissionFlagsBits.ViewChannel);
                    return `**${row.module}** → ${visible ? `<#${row.channel_id}>` : '*inaccessible channel*'}${row.color ? ` · ${row.color}` : ''}`;
                }).join('\n')
                : 'No event log destinations are configured.';
            return interaction.reply(this.response('Event Logs', content, {
                flags: interaction.options.getBoolean('private') ? [MessageFlags.Ephemeral] : []
            }));
        }
        if (action === 'add') {
            const channel = interaction.options.getChannel('channel');
            const module = interaction.options.getString('module');
            if (Boolean(channel) !== Boolean(module)) throw new Error('Choose both a channel and module, or leave both empty for interactive setup.');
            if (!channel) {
                this.pending.set(`${interaction.guildId}:${interaction.user.id}`, { expiresAt: this.now() + 10 * 60 * 1000 });
                return interaction.reply(this.response('Add Event Log', 'Choose a log channel and event module.', {
                    components: this.selector(interaction.user.id), flags: [MessageFlags.Ephemeral]
                }));
            }
            this.add(interaction.guild, channel, module);
            return interaction.reply(this.response('Event Log Added', `Added **${this.module(module)}** logs in <#${channel.id}>.`, {
                flags: [MessageFlags.Ephemeral]
            }));
        }
        if (action === 'remove') {
            const channel = interaction.options.getChannel('channel');
            const rawModule = interaction.options.getString('module');
            if (!channel && !rawModule) {
                for (const [key, value] of this.confirmations) {
                    if (value.expiresAt < this.now()
                        || (value.guildId === interaction.guildId && value.actorId === interaction.user.id)) {
                        this.confirmations.delete(key);
                    }
                }
                const token = crypto.randomBytes(8).toString('hex');
                const plan = this.sqlite.prepare(`
                    SELECT module, channel_id FROM event_log_channels
                    WHERE guild_id = ? ORDER BY module, channel_id
                `).all(interaction.guildId);
                this.confirmations.set(token, {
                    guildId: interaction.guildId, actorId: interaction.user.id,
                    plan, expiresAt: this.now() + 10 * 60 * 1000
                });
                return interaction.reply(this.response('Remove Event Logs', 'Remove all event log destinations from this server?', {
                    components: [new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`eventlogs:confirm:${token}`).setLabel('Remove All Logs').setStyle(ButtonStyle.Danger),
                        new ButtonBuilder().setCustomId(`eventlogs:cancel:${token}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
                    )], flags: [MessageFlags.Ephemeral]
                }));
            }
            const clauses = ['guild_id = ?'];
            const values = [interaction.guildId];
            if (channel) { clauses.push('channel_id = ?'); values.push(channel.id); }
            if (rawModule) { clauses.push('module = ?'); values.push(this.module(rawModule)); }
            const removed = this.sqlite.prepare(`DELETE FROM event_log_channels WHERE ${clauses.join(' AND ')}`).run(...values).changes;
            return interaction.reply(this.response('Event Logs Removed', `Removed **${removed}** event log destination${removed === 1 ? '' : 's'}.`, {
                flags: [MessageFlags.Ephemeral]
            }));
        }
        if (action === 'color') {
            const channel = interaction.options.getChannel('channel', true);
            const module = this.module(interaction.options.getString('module', true));
            const input = interaction.options.getString('hex', true).toUpperCase();
            const color = input.startsWith('#') ? input : `#${input}`;
            if (!/^#[0-9A-F]{6}$/.test(color)) throw new Error('Use a six-digit hex color.');
            this.preflight(interaction.guild, channel);
            const changed = this.sqlite.prepare(`
                UPDATE event_log_channels SET color = ? WHERE guild_id = ? AND module = ? AND channel_id = ?
            `).run(color, interaction.guildId, module, channel.id).changes;
            if (!changed) throw new Error('That logging destination is not configured.');
            return interaction.reply(this.response('Event Log Color', `Set **${module}** logs in <#${channel.id}> to **${color}**.`, {
                flags: [MessageFlags.Ephemeral]
            }));
        }
        if (action === 'ignore') {
            const member = interaction.options.getUser('member');
            const channel = interaction.options.getChannel('channel');
            if (Boolean(member) === Boolean(channel)) throw new Error('Choose exactly one member or channel.');
            const type = member ? 'member' : 'channel';
            const target = member || channel;
            const exists = this.sqlite.prepare(`
                SELECT 1 FROM event_log_ignores WHERE guild_id = ? AND target_type = ? AND target_id = ?
            `).get(interaction.guildId, type, target.id);
            if (exists) this.sqlite.prepare(`DELETE FROM event_log_ignores WHERE guild_id = ? AND target_type = ? AND target_id = ?`)
                .run(interaction.guildId, type, target.id);
            else this.sqlite.prepare(`INSERT INTO event_log_ignores (guild_id, target_type, target_id, created_at) VALUES (?, ?, ?, ?)`)
                .run(interaction.guildId, type, target.id, this.now());
            const rows = this.sqlite.prepare(`SELECT target_type, target_id FROM event_log_ignores WHERE guild_id = ? ORDER BY target_type, target_id`)
                .all(interaction.guildId);
            return interaction.reply(this.response('Event Log Ignores', `${type === 'member' ? `<@${target.id}>` : `<#${target.id}>`} is ${exists ? 'no longer' : 'now'} ignored.\n${rows.length ? rows.map(row => row.target_type === 'member' ? `<@${row.target_id}>` : `<#${row.target_id}>`).join(', ') : '*None*'}`, {
                flags: [MessageFlags.Ephemeral]
            }));
        }
    }

    async handleInteraction(interaction) {
        this.pruneInteractiveState();
        if (interaction.customId.startsWith('eventlogs:confirm:') || interaction.customId.startsWith('eventlogs:cancel:')) {
            const [, decision, token] = interaction.customId.split(':');
            const confirmation = this.confirmations.get(token);
            this.confirmations.delete(token);
            if (!confirmation || confirmation.expiresAt < this.now()
                || confirmation.guildId !== interaction.guildId || confirmation.actorId !== interaction.user.id) {
                throw new Error('That confirmation has expired or is not yours.');
            }
            await this.assertRbac(interaction, 'remove');
            if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) throw new Error('You need Manage Server.');
            if (decision === 'confirm') this.sqlite.transaction(() => {
                const remove = this.sqlite.prepare(`
                    DELETE FROM event_log_channels WHERE guild_id = ? AND module = ? AND channel_id = ?
                `);
                for (const row of confirmation.plan) remove.run(interaction.guildId, row.module, row.channel_id);
            })();
            return interaction.update(this.response('Event Logs', decision === 'confirm' ? 'Removed all event log destinations.' : 'Removal cancelled.', { components: [] }));
        }
        const [, action, field, actorId] = interaction.customId.split(':');
        const key = `${interaction.guildId}:${interaction.user.id}`;
        const pending = this.pending.get(key);
        if (action !== 'add' || actorId !== interaction.user.id || !pending) {
            throw new Error('That event-log setup has expired or is not yours.');
        }
        await this.assertRbac(interaction, 'add');
        if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) throw new Error('You need Manage Server.');
        if (field === 'channel') pending.channel = interaction.channels.first();
        else pending.module = this.module(interaction.values[0]);
        if (!pending.channel || !pending.module) return interaction.update(this.response(
            'Add Event Log', 'Choose a log channel and event module.', { components: this.selector(actorId) }
        ));
        this.add(interaction.guild, pending.channel, pending.module);
        this.pending.delete(key);
        return interaction.update(this.response('Event Log Added', `Added **${pending.module}** logs in <#${pending.channel.id}>.`, { components: [] }));
    }

    async assertRbac(interaction, subcommand) {
        const command = this.client?.commands?.get?.('server');
        if (!command) return;
        const { checkUserPermissions } = require('../utils/permissions');
        const { allowed } = await checkUserPermissions({
            guild: interaction.guild, member: interaction.member, user: interaction.user,
            channel: interaction.channel, channelId: interaction.channelId, commandName: 'server',
            options: { getSubcommandGroup: () => 'logs', getSubcommand: () => subcommand }
        }, command);
        if (!allowed) throw new Error('This event-log action is disabled for you here.');
    }

    // Backlog size for the caps, cached briefly so a busy server does not sum the whole outbox on every
    // event. log() adds its own inserts to the cached object; deliveries only shrink the backlog, so a stale
    // value can only be too high.
    backlogStats(guildId) {
        this.backlogCache ??= new Map();
        const key = guildId ?? '*';
        const cached = this.backlogCache.get(key);
        // Near a cap the answer matters, so the cache is only trusted while the backlog is well below it.
        const [maxRows, maxBytes] = guildId ? [MAX_GUILD_OUTBOX_ROWS, MAX_GUILD_OUTBOX_BYTES] : [MAX_OUTBOX_ROWS, MAX_OUTBOX_BYTES];
        if (cached && this.now() - cached.at < BACKLOG_STATS_TTL_MS
            && cached.stats.rows < maxRows * 0.8 && cached.stats.bytes < maxBytes * 0.8) return cached.stats;
        const stats = guildId
            ? this.sqlite.prepare(`SELECT COUNT(*) AS rows, COALESCE(SUM(length(CAST(payload AS BLOB))), 0) AS bytes FROM event_log_outbox WHERE guild_id = ? AND ${UNDELIVERED}`).get(guildId)
            : this.sqlite.prepare(`SELECT COUNT(*) AS rows, COALESCE(SUM(length(CAST(payload AS BLOB))), 0) AS bytes FROM event_log_outbox WHERE ${UNDELIVERED}`).get();
        if (this.backlogCache.size > 1000) this.backlogCache.clear();
        this.backlogCache.set(key, { at: this.now(), stats });
        return stats;
    }

    async log(guild, module, eventKey, { title, description, actorId = null, channelId = null } = {}) {
        if (!guild?.id || !eventKey) return 0;
        module = this.module(module);
        const ignored = this.sqlite.prepare(`
            SELECT 1 FROM event_log_ignores WHERE guild_id = ? AND (
                (target_type = 'member' AND target_id = ?) OR (target_type = 'channel' AND target_id = ?)
            ) LIMIT 1
        `).get(guild.id, actorId, channelId);
        if (ignored) return 0;
        const now = this.now();
        if (now - this.lastOutboxPrune >= 3600000) this.pruneOutbox();
        const rows = this.sqlite.prepare(`SELECT channel_id, color FROM event_log_channels WHERE guild_id = ? AND module = ?`)
            .all(guild.id, module);
        const inserted = this.sqlite.transaction(() => {
            if (!rows.length) return 0;
            // Sent and failed rows stay only as a replay guard, so they never count against the backlog caps.
            const guildStats = this.backlogStats(guild.id);
            const globalStats = this.backlogStats(null);
            let count = 0;
            for (const row of rows) {
                const duplicate = this.sqlite.prepare(`SELECT 1 FROM event_log_outbox WHERE guild_id = ? AND event_key = ? AND channel_id = ?`)
                    .get(guild.id, eventKey, row.channel_id);
                if (duplicate) continue;
                const payload = JSON.stringify({
                    title: String(title || `${module} event`).slice(0, 256),
                    description: String(description || 'No details available.').slice(0, 4096),
                    color: row.color || config.brand.color
                });
                const payloadBytes = Buffer.byteLength(payload);
                if (guildStats.rows >= MAX_GUILD_OUTBOX_ROWS || globalStats.rows >= MAX_OUTBOX_ROWS
                    || guildStats.bytes + payloadBytes > MAX_GUILD_OUTBOX_BYTES
                    || globalStats.bytes + payloadBytes > MAX_OUTBOX_BYTES) break;
                const changes = this.sqlite.prepare(`
                    INSERT INTO event_log_outbox
                        (guild_id, event_key, channel_id, module, payload, attempts, next_attempt_at, status, created_at)
                    VALUES (?, ?, ?, ?, ?, 0, ?, 'pending', ?)
                `).run(guild.id, eventKey, row.channel_id, module, payload, now, now).changes;
                count += changes;
                guildStats.rows += changes;
                globalStats.rows += changes;
                guildStats.bytes += payloadBytes * changes;
                globalStats.bytes += payloadBytes * changes;
            }
            return count;
        })();
        await this.processOutbox();
        return inserted;
    }

    async processOutbox(limit = 50) {
        if (this.now() - this.lastOutboxPrune >= 3600000) this.pruneOutbox();
        const rows = this.sqlite.prepare(`
            SELECT * FROM event_log_outbox WHERE status = 'pending' AND next_attempt_at <= ?
            ORDER BY id LIMIT ?
        `).all(this.now(), limit);
        for (const row of rows) {
            const claimed = this.sqlite.prepare(`
                UPDATE event_log_outbox SET status = 'claimed', attempts = attempts + 1
                WHERE id = ? AND status = 'pending'
            `).run(row.id);
            if (!claimed.changes) continue;
            let channel;
            let message;
            try {
                const guild = this.client.guilds.cache.get(row.guild_id);
                channel = guild?.channels.cache.get(row.channel_id)
                    || await guild?.channels.fetch(row.channel_id).catch(() => null);
                if (!channel?.send) throw new Error('channel unavailable');
                const payload = JSON.parse(row.payload);
                const nonce = crypto.createHash('sha256')
                    .update(`${row.guild_id}:${row.event_key}:${row.channel_id}`)
                    .digest('hex').slice(0, 24);
                message = {
                    embeds: [embeds.base(payload.title, payload.description).setColor(payload.color)],
                    allowedMentions: { parse: [] }, nonce, enforceNonce: true
                };
            } catch {
                const attempts = row.attempts + 1;
                this.sqlite.prepare(`UPDATE event_log_outbox SET attempts = ?, status = ?, next_attempt_at = ? WHERE id = ?`)
                    .run(attempts, attempts >= 3 ? 'failed' : 'pending', this.now() + 1000 * 2 ** (attempts - 1), row.id);
                continue;
            }
            try {
                const sending = this.sqlite.prepare(`
                    UPDATE event_log_outbox SET status = 'sending' WHERE id = ? AND status = 'claimed'
                `).run(row.id);
                if (!sending.changes) continue;
                await channel.send(message);
                this.sqlite.prepare(`UPDATE event_log_outbox SET status = 'sent' WHERE id = ?`).run(row.id);
            } catch (error) {
                const attempts = row.attempts + 1;
                const status = Number(error?.status || error?.httpStatus);
                if (status >= 400 && status < 500) {
                    this.sqlite.prepare(`UPDATE event_log_outbox SET attempts = ?, status = ?, next_attempt_at = ? WHERE id = ?`)
                        .run(attempts, attempts >= 3 ? 'failed' : 'pending', this.now() + 1000 * 2 ** (attempts - 1), row.id);
                } else {
                    this.sqlite.prepare(`UPDATE event_log_outbox SET status = 'uncertain' WHERE id = ?`).run(row.id);
                }
            }
        }
        return rows.length;
    }
}

module.exports = EventLoggingService;
module.exports.MODULES = MODULES;
