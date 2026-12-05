const { drizzle } = require('drizzle-orm/better-sqlite3');
const { getTableConfig } = require('drizzle-orm/sqlite-core');
const { readMigrationFiles } = require('drizzle-orm/migrator');
const Database = require('better-sqlite3');
const schema = require('./schema');
const { drizzleClient } = require('../utils/runtime/drizzleClient');
const { isValidSQLIdentifier, isValidSQLType } = require('../utils/validationUtil');
require('dotenv').config();

const { migrate } = require('drizzle-orm/better-sqlite3/migrator');

const sqlite = new Database(process.env.DATABASE_URL || 'sqlite.db');

// SECURITY & PERFORMANCE: Enable database hardening
sqlite.pragma('journal_mode = WAL'); // Write-Ahead Logging for better concurrency
sqlite.pragma('synchronous = NORMAL'); // WAL remains consistent after a crash, but power loss can roll back recent writes.
sqlite.pragma('temp_store = MEMORY');
sqlite.pragma('mmap_size = 33554432');
sqlite.pragma('cache_size = -8192');
sqlite.pragma('busy_timeout = 5000'); // Wait up to 5s for locks instead of failing immediately
sqlite.pragma('foreign_keys = ON'); // Enforce referential integrity

const db = drizzle(drizzleClient(sqlite), { schema });
db.$client = sqlite;
const tableLookup = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?");

/**
 * Get current columns for a table from SQLite
 */
function getTableColumns(tableName) {
    try {
        const result = sqlite.prepare(`PRAGMA table_info(${tableName})`).all();
        return result.map(col => col.name);
    } catch (e) {
        return []; // Table doesn't exist
    }
}

/**
 * Check if a table exists
 */
function tableExists(tableName) {
    return Boolean(tableLookup.get(tableName));
}

function sqlIdentifier(identifier) {
    return `"${identifier.replace(/"/g, '""')}"`;
}

function sqlDefault(value) {
    if (value instanceof Date) return String(value.getTime());
    if (typeof value === 'boolean') return value ? '1' : '0';
    if (typeof value === 'number') return String(value);
    return `'${String(value).replace(/'/g, "''")}'`;
}

function createFreshSchema() {
    const tables = Object.values(schema).map(table => getTableConfig(table));
    const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });

    sqlite.transaction(() => {
        for (const table of tables) {
            const compositePrimaryKeys = table.primaryKeys.map(key => key.columns);
            const definitions = table.columns.map(column => {
                const parts = [sqlIdentifier(column.name), column.getSQLType()];
                if (column.primary) parts.push('PRIMARY KEY');
                if (column.autoIncrement) parts.push('AUTOINCREMENT');
                if (column.notNull) parts.push('NOT NULL');
                if (column.default !== undefined) parts.push('DEFAULT', sqlDefault(column.default));
                return parts.join(' ');
            });

            for (const columns of compositePrimaryKeys) {
                definitions.push(`PRIMARY KEY (${columns.map(column => sqlIdentifier(column.name)).join(', ')})`);
            }
            for (const constraint of table.uniqueConstraints) {
                definitions.push(`UNIQUE (${constraint.columns.map(column => sqlIdentifier(column.name)).join(', ')})`);
            }
            for (const constraint of table.checks) {
                const query = db.dialect.sqlToQuery(constraint.value);
                if (query.params.length) throw new Error(`Fresh-schema check ${constraint.name} must not use parameters`);
                definitions.push(`CONSTRAINT ${sqlIdentifier(constraint.name)} CHECK (${query.sql.replaceAll(`${sqlIdentifier(table.name)}.`, '')})`);
            }
            for (const foreignKey of table.foreignKeys) {
                const reference = foreignKey.reference();
                const foreignTableName = reference.foreignTable[Symbol.for('drizzle:Name')];
                const onDelete = foreignKey.onDelete ? ` ON DELETE ${foreignKey.onDelete.toUpperCase()}` : '';
                const onUpdate = foreignKey.onUpdate ? ` ON UPDATE ${foreignKey.onUpdate.toUpperCase()}` : '';
                definitions.push(`CONSTRAINT ${sqlIdentifier(foreignKey.getName())} FOREIGN KEY (${reference.columns.map(column => sqlIdentifier(column.name)).join(', ')}) REFERENCES ${sqlIdentifier(foreignTableName)} (${reference.foreignColumns.map(column => sqlIdentifier(column.name)).join(', ')})${onDelete}${onUpdate}`);
            }

            sqlite.exec(`CREATE TABLE ${sqlIdentifier(table.name)} (${definitions.join(', ')})`);
        }

        for (const table of tables) {
            for (const index of table.indexes) {
                const unique = index.config.unique ? 'UNIQUE ' : '';
                const columns = index.config.columns.map(column => sqlIdentifier(column.name)).join(', ');
                let where = '';
                if (index.config.where) {
                    const query = db.dialect.sqlToQuery(index.config.where);
                    if (query.params.length) throw new Error(`Fresh-schema index ${index.config.name} must not use parameters`);
                    where = ` WHERE ${query.sql.replaceAll(`${sqlIdentifier(table.name)}.`, '')}`;
                }
                sqlite.exec(`CREATE ${unique}INDEX ${sqlIdentifier(index.config.name)} ON ${sqlIdentifier(table.name)} (${columns})${where}`);
            }
        }

        sqlite.exec(`CREATE TABLE "__drizzle_migrations" (
            id SERIAL PRIMARY KEY,
            hash TEXT NOT NULL,
            created_at NUMERIC
        )`);
        const recordMigration = sqlite.prepare(
            'INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)'
        );
        for (const migration of migrations) {
            recordMigration.run(migration.hash, migration.folderMillis);
        }
    })();
}

function hasApplicationTables() {
    return sqlite.prepare(`
        SELECT 1
        FROM sqlite_master
        WHERE type = 'table'
          AND name NOT LIKE 'sqlite_%'
          AND name != '__drizzle_migrations'
        LIMIT 1
    `).get() !== undefined;
}

/**
 * Expected schema definition - maps table names to their columns and types
 * This must be kept in sync with schema.js
 */
const expectedSchema = {
    guilds: {
        id: 'TEXT PRIMARY KEY',
        prefix: 'TEXT DEFAULT "!"',
        log_channel: 'TEXT',
        welcome_channel: 'TEXT',
        welcome_message: 'TEXT',
        welcome_enabled: 'INTEGER DEFAULT 0',
        welcome_use_embed: 'INTEGER DEFAULT 1',
        joined_at: 'INTEGER',
        voice_hub_channel_id: 'TEXT',
        voice_hub_category_id: 'TEXT',
        achievements_enabled: 'INTEGER DEFAULT 1'
    },
    music_config: {
        guild_id: 'TEXT PRIMARY KEY',
        dj_role_id: 'TEXT',
        autoplay: 'INTEGER DEFAULT 0 NOT NULL'
    },
    lifecycle_messages: {
        guild_id: 'TEXT NOT NULL',
        type: 'TEXT NOT NULL',
        channel_id: 'TEXT',
        template: 'TEXT',
        enabled: 'INTEGER DEFAULT 0 NOT NULL',
        format: "TEXT DEFAULT 'embed' NOT NULL",
        delete_after_seconds: 'INTEGER',
        updated_at: 'INTEGER NOT NULL'
    },
    lifecycle_message_channels: {
        guild_id: 'TEXT NOT NULL',
        type: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL',
        template: 'TEXT'
    },
    join_dm_deliveries: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        sent_at: 'INTEGER NOT NULL'
    },
    users: {
        id: 'TEXT PRIMARY KEY',
        guild_id: 'TEXT NOT NULL',
        commands_run: 'INTEGER DEFAULT 0',
        last_seen: 'INTEGER',
        wt_nickname: 'TEXT',
        ephemeral_preference: 'TEXT DEFAULT "default"',
        achievements_opted_out: 'INTEGER DEFAULT 0'
    },
    moderation_logs: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        target_id: 'TEXT NOT NULL',
        executor_id: 'TEXT NOT NULL',
        action: 'TEXT NOT NULL',
        reason: 'TEXT',
        timestamp: 'INTEGER'
    },
    moderation_cases: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        case_number: 'INTEGER NOT NULL',
        target_id: 'TEXT NOT NULL',
        executor_id: 'TEXT NOT NULL',
        action: 'TEXT NOT NULL',
        reason: 'TEXT',
        status: 'TEXT NOT NULL',
        duration_ms: 'INTEGER',
        metadata: 'TEXT',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL',
        undone_by: 'TEXT',
        undo_reason: 'TEXT'
    },
    moderation_config: {
        guild_id: 'TEXT PRIMARY KEY',
        next_case_number: 'INTEGER DEFAULT 1 NOT NULL',
        log_channel_id: 'TEXT',
        image_mute_role_id: 'TEXT',
        reaction_mute_role_id: 'TEXT',
        jail_role_id: 'TEXT',
        jail_channel_id: 'TEXT',
        managed_resources: 'TEXT',
        setup_status: 'TEXT',
        lock_role_id: 'TEXT'
    },
    moderation_hardbans: {
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        case_number: 'INTEGER NOT NULL',
        reason: 'TEXT',
        state: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    moderation_jail_state: {
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        case_number: 'INTEGER NOT NULL',
        previous_role_ids: 'TEXT NOT NULL',
        state: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    lockdown_ignores: {
        guild_id: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL'
    },
    lockdown_states: {
        guild_id: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL',
        role_id: 'TEXT NOT NULL',
        prior_send_messages: 'INTEGER NOT NULL',
        state: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    forced_nicknames: {
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        nickname: 'TEXT NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    member_role_snapshots: {
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        role_ids: 'TEXT NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    antinuke_config: {
        guild_id: 'TEXT PRIMARY KEY',
        enabled: 'INTEGER DEFAULT 0 NOT NULL',
        punishment: "TEXT DEFAULT 'strip' NOT NULL",
        window_seconds: 'INTEGER DEFAULT 60 NOT NULL',
        log_channel_id: 'TEXT'
    },
    antinuke_modules: {
        guild_id: 'TEXT NOT NULL',
        module: 'TEXT NOT NULL',
        enabled: 'INTEGER DEFAULT 0 NOT NULL',
        threshold: 'INTEGER DEFAULT 3 NOT NULL',
        punishment: 'TEXT'
    },
    antinuke_admins: {
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        added_by: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    antinuke_whitelist: {
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        added_by: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    antinuke_actions: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        actor_id: 'TEXT NOT NULL',
        module: 'TEXT NOT NULL',
        audit_entry_id: 'TEXT NOT NULL',
        consumed: 'INTEGER DEFAULT 0 NOT NULL',
        occurred_at: 'INTEGER NOT NULL'
    },
    antinuke_incidents: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        actor_id: 'TEXT NOT NULL',
        module: 'TEXT NOT NULL',
        action_count: 'INTEGER NOT NULL',
        punishment: 'TEXT NOT NULL',
        status: 'TEXT NOT NULL',
        applying_at: 'INTEGER',
        applying_token: 'TEXT',
        error: 'TEXT',
        audit_entry_id: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    antiraid_config: {
        guild_id: 'TEXT PRIMARY KEY',
        enabled: 'INTEGER DEFAULT 0 NOT NULL',
        punishment: 'TEXT DEFAULT "kick" NOT NULL',
        username_punishment: 'TEXT DEFAULT "kick" NOT NULL',
        unverifiedbot_punishment: 'TEXT DEFAULT "kick" NOT NULL',
        massmention_threshold: 'INTEGER DEFAULT 5 NOT NULL',
        massmention_punishment: 'TEXT DEFAULT "timeout" NOT NULL',
        massmention_lockdown_seconds: 'INTEGER DEFAULT 0 NOT NULL',
        lockdown_enabled: 'INTEGER DEFAULT 0 NOT NULL',
        lockdown_expires_at: 'INTEGER'
    },
    antiraid_modules: {
        guild_id: 'TEXT NOT NULL',
        module: 'TEXT NOT NULL',
        enabled: 'INTEGER DEFAULT 0 NOT NULL',
        threshold: 'INTEGER DEFAULT 5 NOT NULL',
        window_seconds: 'INTEGER DEFAULT 60 NOT NULL',
        punishment: 'TEXT',
        lock_channels: 'INTEGER DEFAULT 0 NOT NULL',
        punish_members: 'INTEGER DEFAULT 0 NOT NULL'
    },
    antiraid_username_patterns: {
        guild_id: 'TEXT NOT NULL',
        pattern: 'TEXT NOT NULL',
        punishment: 'TEXT',
        created_at: 'INTEGER DEFAULT 0 NOT NULL'
    },
    antiraid_exemptions: {
        guild_id: 'TEXT NOT NULL',
        target_type: 'TEXT NOT NULL',
        target_id: 'TEXT NOT NULL',
        created_at: 'INTEGER DEFAULT 0 NOT NULL'
    },
    antiraid_incidents: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        module: 'TEXT NOT NULL',
        action_count: 'INTEGER DEFAULT 1 NOT NULL',
        punishment: 'TEXT NOT NULL',
        status: 'TEXT NOT NULL',
        error: 'TEXT',
        created_at: 'INTEGER NOT NULL'
    },
    automod_config: {
        guild_id: 'TEXT PRIMARY KEY',
        enabled: 'INTEGER DEFAULT 0 NOT NULL',
        timeout_ms: 'INTEGER DEFAULT 300000 NOT NULL',
        strikes_enabled: 'INTEGER DEFAULT 0 NOT NULL',
        strike_decay_hours: 'INTEGER DEFAULT 24 NOT NULL',
        strike_cap: 'INTEGER DEFAULT 10 NOT NULL',
        native_rule_id: 'TEXT',
        native_nsfw_rule_id: 'TEXT'
    },
    automod_filters: {
        guild_id: 'TEXT NOT NULL',
        filter: 'TEXT NOT NULL',
        enabled: 'INTEGER DEFAULT 0 NOT NULL',
        threshold: 'INTEGER DEFAULT 5 NOT NULL',
        secondary_threshold: 'INTEGER DEFAULT 0 NOT NULL',
        action: 'TEXT DEFAULT "delete" NOT NULL'
    },
    automod_rules: {
        guild_id: 'TEXT NOT NULL',
        kind: 'TEXT NOT NULL',
        name: 'TEXT NOT NULL',
        value: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    automod_exemptions: {
        guild_id: 'TEXT NOT NULL',
        target_type: 'TEXT NOT NULL',
        target_id: 'TEXT NOT NULL',
        created_at: 'INTEGER DEFAULT 0 NOT NULL'
    },
    automod_strike_levels: {
        guild_id: 'TEXT NOT NULL',
        level: 'INTEGER NOT NULL',
        action: 'TEXT NOT NULL',
        duration_ms: 'INTEGER'
    },
    automod_strikes: {
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        count: 'INTEGER DEFAULT 0 NOT NULL',
        last_strike_at: 'INTEGER NOT NULL'
    },
    automod_incidents: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        message_id: 'TEXT NOT NULL',
        filter: 'TEXT NOT NULL',
        action: 'TEXT NOT NULL',
        status: 'TEXT NOT NULL',
        error: 'TEXT',
        created_at: 'INTEGER NOT NULL'
    },
    moderation_templates: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        action: 'TEXT NOT NULL',
        message_type: 'TEXT NOT NULL',
        template: 'TEXT NOT NULL'
    },
    moderation_staff_roles: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        role_id: 'TEXT NOT NULL'
    },
    warning_punishments: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        threshold: 'INTEGER NOT NULL',
        action: 'TEXT NOT NULL',
        duration_ms: 'INTEGER'
    },
    command_permissions: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        command_name: 'TEXT NOT NULL',
        role_id: 'TEXT NOT NULL'
    },
    command_access_rules: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        command_path: 'TEXT NOT NULL',
        effect: 'TEXT NOT NULL',
        scope_type: 'TEXT NOT NULL',
        scope_id: 'TEXT NOT NULL'
    },
    fake_permissions: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        role_id: 'TEXT NOT NULL',
        permission: 'TEXT NOT NULL'
    },
    denied_role_permissions: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        permission: 'TEXT NOT NULL'
    },
    protected_targets: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        target_type: 'TEXT NOT NULL',
        target_id: 'TEXT NOT NULL'
    },
    uwu_lock_members: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        state: 'TEXT NOT NULL'
    },
    uwu_roulette_configs: {
        guild_id: 'TEXT PRIMARY KEY',
        percentage: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    bytepods: {
        channel_id: 'TEXT PRIMARY KEY',
        guild_id: 'TEXT NOT NULL',
        owner_id: 'TEXT NOT NULL',
        original_owner_id: 'TEXT',
        owner_left_at: 'INTEGER',
        reclaim_request_pending: 'INTEGER DEFAULT 0',
        panel_message_id: 'TEXT',
        source_channel_id: 'TEXT',
        state: "TEXT DEFAULT 'active' NOT NULL",
        generation: 'INTEGER DEFAULT 0 NOT NULL',
        cleanup_after: 'INTEGER',
        bot_owned: 'INTEGER DEFAULT 1 NOT NULL',
        pending_owner_id: 'TEXT',
        claim_snapshot: 'TEXT',
        created_at: 'INTEGER'
    },
    voice_master_configs: {
        guild_id: 'TEXT PRIMARY KEY',
        state: "TEXT DEFAULT 'active' NOT NULL",
        generation: 'INTEGER DEFAULT 0 NOT NULL',
        category_id: 'TEXT',
        primary_channel_id: 'TEXT',
        interface_message_id: 'TEXT',
        name_template: "TEXT DEFAULT '{owner}''s channel' NOT NULL",
        default_role_id: 'TEXT',
        default_bitrate: 'INTEGER',
        default_region: 'TEXT',
        send_interface: 'INTEGER DEFAULT 1 NOT NULL',
        temporary_enabled: 'INTEGER DEFAULT 1 NOT NULL',
        join_role_id: 'TEXT',
        updated_at: 'INTEGER NOT NULL'
    },
    voice_master_sources: {
        channel_id: 'TEXT PRIMARY KEY',
        guild_id: 'TEXT NOT NULL',
        category_id: 'TEXT',
        interface_message_id: 'TEXT',
        state: "TEXT DEFAULT 'active' NOT NULL",
        is_primary: 'INTEGER DEFAULT 0 NOT NULL',
        owned: 'INTEGER DEFAULT 0 NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    voice_master_creations: {
        guild_id: 'TEXT NOT NULL',
        source_channel_id: 'TEXT NOT NULL',
        member_id: 'TEXT NOT NULL',
        channel_id: 'TEXT',
        state: 'TEXT NOT NULL',
        generation: 'INTEGER DEFAULT 0 NOT NULL',
        error: 'TEXT',
        updated_at: 'INTEGER NOT NULL'
    },
    voice_master_access: {
        guild_id: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        effect: 'TEXT NOT NULL',
        state: "TEXT DEFAULT 'active' NOT NULL",
        generation: 'INTEGER DEFAULT 0 NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    voice_master_join_roles: {
        guild_id: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL',
        member_id: 'TEXT NOT NULL',
        role_id: 'TEXT NOT NULL',
        state: "TEXT DEFAULT 'active' NOT NULL",
        added_by_bot: 'INTEGER DEFAULT 0 NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    bytepod_autowhitelist: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        user_id: 'TEXT NOT NULL',
        target_user_id: 'TEXT NOT NULL',
        guild_id: 'TEXT'
    },
    bytepod_user_settings: {
        user_id: 'TEXT NOT NULL',
        guild_id: 'TEXT NOT NULL',
        auto_lock: 'INTEGER DEFAULT 0',
        summary_enabled: 'INTEGER DEFAULT 0',
        pod_name_style: 'TEXT DEFAULT "username"'
        // Note: Composite primary key (user_id, guild_id) - handled by Drizzle migrations
    },
    bytepod_active_sessions: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        pod_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        guild_id: 'TEXT NOT NULL',
        start_time: 'INTEGER NOT NULL'
    },
    bytepod_voice_stats: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        user_id: 'TEXT NOT NULL',
        guild_id: 'TEXT NOT NULL',
        total_seconds: 'INTEGER DEFAULT 0',
        session_count: 'INTEGER DEFAULT 0'
    },
    bytepod_templates: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        user_id: 'TEXT NOT NULL',
        guild_id: 'TEXT NOT NULL',
        name: 'TEXT NOT NULL',
        user_limit: 'INTEGER DEFAULT 0',
        auto_lock: 'INTEGER DEFAULT 0',
        whitelist_user_ids: 'TEXT'
    },
    bytepod_session_history: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        pod_id: 'TEXT NOT NULL',
        guild_id: 'TEXT NOT NULL',
        owner_id: 'TEXT NOT NULL',
        pod_name: 'TEXT',
        started_at: 'INTEGER NOT NULL',
        ended_at: 'INTEGER NOT NULL',
        peak_users: 'INTEGER DEFAULT 1',
        unique_visitors: 'INTEGER DEFAULT 1',
        total_voice_minutes: 'INTEGER DEFAULT 0',
        visitor_data: 'TEXT'
    },
    birthdays: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        user_id: 'TEXT NOT NULL',
        guild_id: 'TEXT NOT NULL',
        month: 'INTEGER NOT NULL',
        day: 'INTEGER NOT NULL',
        created_at: 'INTEGER'
    },
    birthday_config: {
        guild_id: 'TEXT PRIMARY KEY',
        channel_id: 'TEXT NOT NULL',
        role_id: 'TEXT',
        enabled: 'INTEGER DEFAULT 1 NOT NULL',
        last_check: 'INTEGER'
    },
    birthday_role_grants: {
        id: 'TEXT PRIMARY KEY',
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        role_id: 'TEXT NOT NULL',
        joined_at: 'INTEGER NOT NULL',
        expires_at: 'INTEGER NOT NULL',
        state: 'TEXT NOT NULL'
    },
    bookmarks: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        user_id: 'TEXT NOT NULL',
        guild_id: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL',
        message_id: 'TEXT NOT NULL',
        content: 'TEXT NOT NULL',
        author_id: 'TEXT NOT NULL',
        attachment_urls: 'TEXT',
        saved_at: 'INTEGER',
        message_deleted: 'INTEGER DEFAULT 0 NOT NULL'
    },
    auto_responses: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        trigger: 'TEXT NOT NULL',
        response: 'TEXT NOT NULL',
        channel_id: 'TEXT',
        creator_id: 'TEXT NOT NULL',
        enabled: 'INTEGER DEFAULT 1 NOT NULL',
        cooldown: 'INTEGER DEFAULT 60',
        match_type: 'TEXT DEFAULT contains NOT NULL',
        require_role_id: 'TEXT',
        reply: 'INTEGER DEFAULT 0 NOT NULL',
        delete_trigger: 'INTEGER DEFAULT 0 NOT NULL',
        self_destruct_seconds: 'INTEGER',
        mention_policy: "TEXT DEFAULT 'none' NOT NULL",
        action_role_id: 'TEXT',
        action_role_mode: 'TEXT',
        channel_ids: "TEXT DEFAULT '[]' NOT NULL",
        role_ids: "TEXT DEFAULT '[]' NOT NULL",
        action_roles: "TEXT DEFAULT '[]' NOT NULL",
        use_count: 'INTEGER DEFAULT 0',
        created_at: 'INTEGER',
        last_used: 'INTEGER'
    },
    automation_rules: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        kind: 'TEXT NOT NULL',
        key: 'TEXT NOT NULL',
        config: "TEXT DEFAULT '{}' NOT NULL",
        enabled: 'INTEGER DEFAULT 1 NOT NULL',
        next_run_at: 'INTEGER',
        last_run_at: 'INTEGER',
        last_message_id: 'TEXT',
        run_count: 'INTEGER DEFAULT 0 NOT NULL',
        lease_token: 'TEXT',
        lease_expires_at: 'INTEGER',
        created_by: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    starboard_config: {
        guild_id: 'TEXT PRIMARY KEY',
        channel_id: 'TEXT NOT NULL',
        threshold: 'INTEGER DEFAULT 5 NOT NULL',
        emoji: 'TEXT DEFAULT ⭐ NOT NULL',
        enabled: 'INTEGER DEFAULT 1 NOT NULL'
    },
    starboard_messages: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        original_message_id: 'TEXT NOT NULL',
        original_channel_id: 'TEXT NOT NULL',
        starboard_message_id: 'TEXT',
        author_id: 'TEXT NOT NULL',
        star_count: 'INTEGER DEFAULT 0 NOT NULL',
        content: 'TEXT',
        image_url: 'TEXT',
        posted_at: 'INTEGER NOT NULL'
    },
    honeypot_config: {
        guild_id: 'TEXT PRIMARY KEY',
        category_id: 'TEXT',
        channel_id: 'TEXT',
        warning_message_id: 'TEXT',
        shame_board_message_id: 'TEXT',
        enabled: 'INTEGER DEFAULT 0 NOT NULL',
        pin_warning_failed: 'INTEGER DEFAULT 0 NOT NULL',
        created_at: 'INTEGER',
        updated_at: 'INTEGER'
    },
    honeypot_exempt_users: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL'
    },
    honeypot_exempt_roles: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        role_id: 'TEXT NOT NULL'
    },
    honeypot_incidents: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        username: 'TEXT',
        display_name: 'TEXT',
        message_id: 'TEXT',
        channel_id: 'TEXT NOT NULL',
        snippet: 'TEXT',
        attachment_summary: 'TEXT',
        status: 'TEXT NOT NULL',
        failure_reason: 'TEXT',
        account_created_at: 'INTEGER',
        joined_at: 'INTEGER',
        triggered_at: 'INTEGER'
    },
    reminders: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        user_id: 'TEXT NOT NULL',
        guild_id: 'TEXT',
        channel_id: 'TEXT',
        message: 'TEXT NOT NULL',
        trigger_at: 'INTEGER NOT NULL',
        created_at: 'INTEGER NOT NULL',
        active: 'INTEGER DEFAULT 1 NOT NULL'
    },
    personal_settings: {
        user_id: 'TEXT PRIMARY KEY',
        timezone: 'TEXT',
        afk_template: 'TEXT',
        updated_at: 'INTEGER NOT NULL'
    },
    afk_statuses: {
        user_id: 'TEXT PRIMARY KEY',
        status: 'TEXT NOT NULL',
        set_at: 'INTEGER NOT NULL'
    },
    diary_entries: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        user_id: 'TEXT NOT NULL',
        entry_date: 'TEXT NOT NULL',
        content: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    suggestion_config: {
        guild_id: 'TEXT PRIMARY KEY',
        channel_id: 'TEXT NOT NULL',
        review_role_id: 'TEXT',
        enabled: 'INTEGER DEFAULT 1 NOT NULL',
        allow_anonymous: 'INTEGER DEFAULT 0 NOT NULL'
    },
    suggestions: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        content: 'TEXT NOT NULL',
        message_id: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL',
        status: 'TEXT DEFAULT pending NOT NULL',
        upvotes: 'INTEGER DEFAULT 0',
        downvotes: 'INTEGER DEFAULT 0',
        reviewed_by: 'TEXT',
        reviewed_at: 'INTEGER',
        review_reason: 'TEXT',
        created_at: 'INTEGER',
        anonymous: 'INTEGER DEFAULT 0 NOT NULL'
    },
    activity_streaks: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        user_id: 'TEXT NOT NULL',
        guild_id: 'TEXT NOT NULL',
        current_streak: 'INTEGER DEFAULT 0 NOT NULL',
        longest_streak: 'INTEGER DEFAULT 0 NOT NULL',
        last_activity_date: 'TEXT',
        streak_covered_through: 'TEXT',
        total_active_days: 'INTEGER DEFAULT 0 NOT NULL',
        freezes_available: 'INTEGER DEFAULT 1 NOT NULL',
        last_freeze_reset: 'INTEGER',
        created_at: 'INTEGER',
        updated_at: 'INTEGER'
    },
    activity_achievements: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        user_id: 'TEXT NOT NULL',
        guild_id: 'TEXT NOT NULL',
        achievement_id: 'TEXT NOT NULL',
        notified: 'INTEGER DEFAULT 0 NOT NULL',
        points: 'INTEGER DEFAULT 0 NOT NULL',
        awarded_by: 'TEXT',
        earned_at: 'INTEGER'
    },
    activity_logs: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        user_id: 'TEXT NOT NULL',
        guild_id: 'TEXT NOT NULL',
        activity_date: 'TEXT NOT NULL',
        message_count: 'INTEGER DEFAULT 0 NOT NULL',
        voice_minutes: 'INTEGER DEFAULT 0 NOT NULL',
        text_xp_awarded: 'INTEGER DEFAULT 0 NOT NULL',
        voice_seconds: 'INTEGER DEFAULT 0 NOT NULL',
        commands_run: 'INTEGER DEFAULT 0 NOT NULL',
        reactions_given: 'INTEGER DEFAULT 0 NOT NULL',
        channels_joined: 'INTEGER DEFAULT 0 NOT NULL',
        bytepods_created: 'INTEGER DEFAULT 0 NOT NULL',
        unique_commands_used: 'TEXT',
        active_hours: 'TEXT',
        first_activity_time: 'INTEGER',
        last_activity_time: 'INTEGER',
        updated_at: 'INTEGER'
    },
    achievement_definitions: {
        id: 'TEXT PRIMARY KEY',
        title: 'TEXT NOT NULL',
        description: 'TEXT NOT NULL',
        emoji: 'TEXT NOT NULL',
        category: 'TEXT NOT NULL',
        rarity: 'TEXT NOT NULL',
        check_type: 'TEXT NOT NULL',
        criteria: 'TEXT NOT NULL',
        grant_role: 'INTEGER DEFAULT 0 NOT NULL',
        points: 'INTEGER DEFAULT 0 NOT NULL',
        start_date: 'INTEGER',
        end_date: 'INTEGER',
        seasonal: 'INTEGER DEFAULT 0 NOT NULL',
        seasonal_event: 'TEXT',
        created_at: 'INTEGER'
    },
    achievement_role_config: {
        guild_id: 'TEXT PRIMARY KEY',
        enabled: 'INTEGER DEFAULT 1 NOT NULL',
        role_prefix: 'TEXT DEFAULT 🏆 NOT NULL',
        use_rarity_colors: 'INTEGER DEFAULT 1 NOT NULL',
        cleanup_orphaned: 'INTEGER DEFAULT 1 NOT NULL',
        notify_on_earn: 'INTEGER DEFAULT 1 NOT NULL',
        created_at: 'INTEGER',
        updated_at: 'INTEGER'
    },
    achievement_roles: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        achievement_id: 'TEXT NOT NULL',
        guild_id: 'TEXT NOT NULL',
        role_id: 'TEXT NOT NULL',
        created_at: 'INTEGER'
    },
    custom_achievements: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        achievement_id: 'TEXT NOT NULL',
        title: 'TEXT NOT NULL',
        description: 'TEXT NOT NULL',
        emoji: 'TEXT NOT NULL',
        category: 'TEXT DEFAULT custom NOT NULL',
        rarity: 'TEXT NOT NULL',
        check_type: 'TEXT NOT NULL',
        criteria: 'TEXT',
        grant_role: 'INTEGER DEFAULT 0 NOT NULL',
        points: 'INTEGER NOT NULL',
        created_by: 'TEXT NOT NULL',
        created_at: 'INTEGER',
        enabled: 'INTEGER DEFAULT 1 NOT NULL'
    },
    ticket_configs: {
        guild_id: 'TEXT PRIMARY KEY',
        next_number: 'INTEGER DEFAULT 1 NOT NULL',
        default_category_id: 'TEXT',
        support_role_id: 'TEXT',
        opening_message: "TEXT DEFAULT 'Thanks for contacting support.' NOT NULL",
        button_label: "TEXT DEFAULT 'Create ticket' NOT NULL",
        button_style: "TEXT DEFAULT 'primary' NOT NULL",
        dms_enabled: 'INTEGER DEFAULT 0 NOT NULL',
        inactivity_hours: 'INTEGER',
        limit_mode: "TEXT DEFAULT 'one_total' NOT NULL",
        log_channel_id: 'TEXT',
        ratings_enabled: 'INTEGER DEFAULT 0 NOT NULL',
        vouch_channel_id: 'TEXT',
        updated_at: 'INTEGER NOT NULL'
    },
    ticket_panels: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        name: 'TEXT NOT NULL',
        mode: "TEXT DEFAULT 'dropdown' NOT NULL",
        default_category_id: 'TEXT',
        message_script: 'TEXT',
        channel_id: 'TEXT',
        message_id: 'TEXT',
        enabled: 'INTEGER DEFAULT 1 NOT NULL',
        created_by: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    ticket_topics: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        name: 'TEXT NOT NULL',
        description: 'TEXT',
        category_id: 'TEXT',
        embed_script: 'TEXT',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    ticket_topic_roles: {
        topic_id: 'INTEGER NOT NULL',
        role_id: 'TEXT NOT NULL'
    },
    ticket_forms: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        panel_id: 'INTEGER NOT NULL',
        name: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    ticket_form_fields: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        form_id: 'INTEGER NOT NULL',
        label: 'TEXT NOT NULL',
        type: "TEXT DEFAULT 'short' NOT NULL",
        placeholder: 'TEXT',
        required: 'INTEGER DEFAULT 1 NOT NULL',
        position: 'INTEGER NOT NULL'
    },
    ticket_options: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        panel_id: 'INTEGER NOT NULL',
        label: 'TEXT NOT NULL',
        description: 'TEXT',
        emoji: 'TEXT',
        style: "TEXT DEFAULT 'primary' NOT NULL",
        category_id: 'TEXT',
        topic_id: 'INTEGER',
        form_id: 'INTEGER',
        close_on_leave: 'INTEGER DEFAULT 0 NOT NULL',
        trainee_claim: 'INTEGER DEFAULT 0 NOT NULL',
        enabled: 'INTEGER DEFAULT 1 NOT NULL',
        position: 'INTEGER NOT NULL'
    },
    ticket_option_roles: {
        option_id: 'INTEGER NOT NULL',
        role_id: 'TEXT NOT NULL',
        kind: 'TEXT NOT NULL'
    },
    ticket_blacklist: {
        guild_id: 'TEXT NOT NULL',
        target_type: 'TEXT NOT NULL',
        target_id: 'TEXT NOT NULL',
        created_by: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    ticket_profiles: {
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        greeting: 'TEXT NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    tickets: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        number: 'INTEGER NOT NULL',
        opener_id: 'TEXT NOT NULL',
        panel_id: 'INTEGER',
        option_id: 'INTEGER',
        topic_id: 'INTEGER',
        topic_name: 'TEXT',
        channel_id: 'TEXT',
        status: "TEXT DEFAULT 'pending' NOT NULL",
        claimer_id: 'TEXT',
        reason: 'TEXT',
        form_snapshot: 'TEXT',
        access_snapshot: 'TEXT',
        inactivity_deadline: 'INTEGER',
        warned_at: 'INTEGER',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL',
        closed_at: 'INTEGER',
        deleted_at: 'INTEGER'
    },
    ticket_members: {
        ticket_id: 'INTEGER NOT NULL',
        target_type: 'TEXT NOT NULL',
        target_id: 'TEXT NOT NULL',
        added_by: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    ticket_actions: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        ticket_id: 'INTEGER NOT NULL',
        actor_id: 'TEXT NOT NULL',
        action: 'TEXT NOT NULL',
        detail: 'TEXT',
        created_at: 'INTEGER NOT NULL'
    },
    ticket_transcripts: {
        ticket_id: 'INTEGER PRIMARY KEY',
        html: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    ticket_ratings: {
        ticket_id: 'INTEGER PRIMARY KEY',
        user_id: 'TEXT NOT NULL',
        stars: 'INTEGER NOT NULL',
        comment: 'TEXT',
        created_at: 'INTEGER NOT NULL'
    },
    giveaway_configs: {
        guild_id: 'TEXT PRIMARY KEY',
        dm_creator: 'INTEGER DEFAULT 0 NOT NULL',
        dm_winners: 'INTEGER DEFAULT 0 NOT NULL',
        template: 'TEXT',
        updated_at: 'INTEGER NOT NULL'
    },
    giveaway_presets: {
        guild_id: 'TEXT NOT NULL',
        name: 'TEXT NOT NULL',
        script: 'TEXT NOT NULL',
        created_by: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    giveaway_blacklist: {
        guild_id: 'TEXT NOT NULL',
        role_id: 'TEXT NOT NULL',
        created_by: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    giveaway_role_limits: {
        guild_id: 'TEXT NOT NULL',
        role_id: 'TEXT NOT NULL',
        max_entries: 'INTEGER NOT NULL',
        created_by: 'TEXT NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    member_levels: {
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        xp: 'INTEGER DEFAULT 0 NOT NULL',
        level: 'INTEGER DEFAULT 0 NOT NULL',
        text_xp: 'INTEGER DEFAULT 0 NOT NULL',
        voice_xp: 'INTEGER DEFAULT 0 NOT NULL',
        manual_adjustment: 'INTEGER DEFAULT 0 NOT NULL',
        level_floor: 'INTEGER DEFAULT 0 NOT NULL',
        message_count: 'INTEGER DEFAULT 0 NOT NULL',
        voice_seconds: 'INTEGER DEFAULT 0 NOT NULL',
        last_text_xp_at: 'INTEGER',
        updated_at: 'INTEGER NOT NULL'
    },
    level_configs: {
        guild_id: 'TEXT PRIMARY KEY',
        text_enabled: 'INTEGER DEFAULT 1 NOT NULL',
        voice_enabled: 'INTEGER DEFAULT 1 NOT NULL',
        award_channel_id: 'TEXT',
        award_message: 'TEXT',
        message_enabled: 'INTEGER DEFAULT 0 NOT NULL',
        dm_enabled: 'INTEGER DEFAULT 0 NOT NULL',
        antiafk_enabled: 'INTEGER DEFAULT 1 NOT NULL',
        text_cooldown_seconds: 'INTEGER DEFAULT 60 NOT NULL',
        voice_xp_per_minute: 'INTEGER DEFAULT 5 NOT NULL',
        voice_min_seconds: 'INTEGER DEFAULT 60 NOT NULL',
        voice_session_xp_cap: 'INTEGER DEFAULT 3600 NOT NULL',
        base_multiplier: 'REAL DEFAULT 1 NOT NULL',
        stack_roles: 'INTEGER DEFAULT 0 NOT NULL',
        baseline_at: 'INTEGER',
        updated_at: 'INTEGER NOT NULL'
    },
    level_role_rewards: {
        guild_id: 'TEXT NOT NULL',
        level: 'INTEGER NOT NULL',
        role_id: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    level_ignores: {
        guild_id: 'TEXT NOT NULL',
        target_type: 'TEXT NOT NULL',
        target_id: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    level_boosts: {
        guild_id: 'TEXT NOT NULL',
        target_type: 'TEXT NOT NULL',
        target_id: 'TEXT NOT NULL',
        multiplier: 'REAL NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    level_live_boards: {
        guild_id: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL',
        metric: 'TEXT NOT NULL',
        message_id: 'TEXT',
        create_token: 'TEXT',
        create_status: "TEXT DEFAULT 'active' NOT NULL",
        create_started_at: 'INTEGER',
        revision: 'INTEGER DEFAULT 0 NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    level_rank_cards: {
        user_id: 'TEXT PRIMARY KEY',
        accent: 'TEXT',
        layout: "TEXT DEFAULT 'classic' NOT NULL",
        background_data: 'BLOB',
        background_mime: 'TEXT',
        avatar_border: 'INTEGER DEFAULT 4 NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    server_daily_metrics: {
        guild_id: 'TEXT NOT NULL',
        activity_date: 'TEXT NOT NULL',
        message_count: 'INTEGER DEFAULT 0 NOT NULL',
        reaction_count: 'INTEGER DEFAULT 0 NOT NULL',
        voice_seconds: 'INTEGER DEFAULT 0 NOT NULL',
        joins: 'INTEGER DEFAULT 0 NOT NULL',
        leaves: 'INTEGER DEFAULT 0 NOT NULL',
        member_count: 'INTEGER',
        baseline_at: 'INTEGER',
        updated_at: 'INTEGER NOT NULL'
    },
    analytics_events: {
        guild_id: 'TEXT NOT NULL',
        event_type: 'TEXT NOT NULL',
        event_id: 'TEXT NOT NULL',
        occurred_at: 'INTEGER NOT NULL'
    },
    reaction_placements: {
        guild_id: 'TEXT NOT NULL',
        message_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        emoji: 'TEXT NOT NULL',
        added_at: 'INTEGER NOT NULL'
    },
    level_voice_sessions: {
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL',
        eligible_since: 'INTEGER',
        last_observed_at: 'INTEGER NOT NULL',
        remainder_seconds: 'INTEGER DEFAULT 0 NOT NULL',
        awarded_xp: 'INTEGER DEFAULT 0 NOT NULL',
        eligible_seconds: 'INTEGER DEFAULT 0 NOT NULL',
        xp_seconds_consumed: 'INTEGER DEFAULT 0 NOT NULL'
    },
    level_role_jobs: {
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        attempts: 'INTEGER DEFAULT 0 NOT NULL',
        generation: 'INTEGER DEFAULT 1 NOT NULL',
        claim_token: 'TEXT',
        claim_expires_at: 'INTEGER',
        next_attempt_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    member_presence: {
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        present: 'INTEGER NOT NULL',
        last_observed_at: 'INTEGER NOT NULL'
    },
    event_log_channels: {
        guild_id: 'TEXT NOT NULL',
        module: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL',
        color: 'TEXT',
        created_at: 'INTEGER NOT NULL'
    },
    event_log_ignores: {
        guild_id: 'TEXT NOT NULL',
        target_type: 'TEXT NOT NULL',
        target_id: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    event_log_outbox: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        event_key: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL',
        module: 'TEXT NOT NULL',
        payload: 'TEXT NOT NULL',
        attempts: 'INTEGER DEFAULT 0 NOT NULL',
        next_attempt_at: 'INTEGER NOT NULL',
        status: "TEXT DEFAULT 'pending' NOT NULL",
        created_at: 'INTEGER NOT NULL'
    },
    giveaways: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL',
        message_id: 'TEXT',
        host_id: 'TEXT NOT NULL',
        prize: 'TEXT NOT NULL',
        description: 'TEXT',
        required_role_id: 'TEXT',
        image_url: 'TEXT',
        thumbnail_url: 'TEXT',
        winner_count: 'INTEGER NOT NULL',
        min_level: 'INTEGER',
        max_level: 'INTEGER',
        template_snapshot: 'TEXT',
        status: "TEXT DEFAULT 'pending' NOT NULL",
        ends_at: 'INTEGER NOT NULL',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL',
        ended_at: 'INTEGER'
    },
    giveaway_entries: {
        giveaway_id: 'INTEGER NOT NULL',
        user_id: 'TEXT NOT NULL',
        entries: 'INTEGER DEFAULT 1 NOT NULL',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    giveaway_rounds: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        giveaway_id: 'INTEGER NOT NULL',
        round_number: 'INTEGER NOT NULL',
        candidates_snapshot: 'TEXT NOT NULL',
        exclusions_snapshot: 'TEXT NOT NULL',
        winners_snapshot: 'TEXT NOT NULL',
        actor_id: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL',
        delivery_token: 'TEXT',
        delivery_lease_until: 'INTEGER',
        announced_at: 'INTEGER'
    },
    giveaway_actions: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        giveaway_id: 'INTEGER NOT NULL',
        actor_id: 'TEXT NOT NULL',
        action: 'TEXT NOT NULL',
        detail: 'TEXT',
        created_at: 'INTEGER NOT NULL'
    },
    guild_backups: {
        id: 'TEXT PRIMARY KEY',
        guild_id: 'TEXT NOT NULL',
        creator_id: 'TEXT NOT NULL',
        name: 'TEXT NOT NULL',
        description: 'TEXT',
        schema_version: 'INTEGER NOT NULL',
        payload: 'TEXT NOT NULL',
        digest: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    customization_presets: {
        id: 'TEXT PRIMARY KEY',
        guild_id: 'TEXT NOT NULL',
        name: 'TEXT NOT NULL',
        nickname: 'TEXT',
        avatar_url: 'TEXT',
        banner_url: 'TEXT',
        bio: 'TEXT',
        created_by: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    server_listings: {
        guild_id: 'TEXT PRIMARY KEY',
        name: 'TEXT NOT NULL',
        icon_url: 'TEXT',
        description: 'TEXT',
        member_count: 'INTEGER NOT NULL',
        invite_url: 'TEXT NOT NULL',
        tags: "TEXT DEFAULT '[]' NOT NULL",
        banner_url: 'TEXT',
        bumped_at: 'INTEGER NOT NULL',
        updated_by: 'TEXT NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    economy_configs: {
        guild_id: 'TEXT PRIMARY KEY',
        enabled: 'INTEGER DEFAULT 0 NOT NULL',
        currency_name: "TEXT DEFAULT 'coins' NOT NULL",
        currency_emoji: "TEXT DEFAULT '🪙' NOT NULL",
        starting_balance: 'INTEGER DEFAULT 0 NOT NULL',
        daily_cap: 'INTEGER DEFAULT 50000 NOT NULL',
        preset: "TEXT DEFAULT 'standard' NOT NULL",
        updated_by: 'TEXT NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    economy_modes: {
        user_id: 'TEXT PRIMARY KEY',
        scope_type: "TEXT DEFAULT 'guild' NOT NULL",
        updated_at: 'INTEGER NOT NULL'
    },
    economy_scope_totals: {
        scope_type: 'TEXT NOT NULL',
        scope_id: 'TEXT NOT NULL',
        minted_text: "TEXT DEFAULT '0' NOT NULL",
        destroyed_text: "TEXT DEFAULT '0' NOT NULL",
        updated_at: 'INTEGER NOT NULL'
    },
    economy_accounts: {
        scope_type: 'TEXT NOT NULL',
        scope_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        wallet: 'INTEGER DEFAULT 0 NOT NULL',
        bank: 'INTEGER DEFAULT 0 NOT NULL',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    economy_ledger: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        transaction_id: 'TEXT NOT NULL',
        scope_type: 'TEXT NOT NULL',
        scope_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        wallet_delta: 'INTEGER DEFAULT 0 NOT NULL',
        bank_delta: 'INTEGER DEFAULT 0 NOT NULL',
        supply_delta: 'INTEGER DEFAULT 0 NOT NULL',
        wallet_balance: 'INTEGER NOT NULL',
        bank_balance: 'INTEGER NOT NULL',
        kind: 'TEXT NOT NULL',
        actor_id: 'TEXT NOT NULL',
        counterparty_id: 'TEXT',
        reason: 'TEXT',
        created_at: 'INTEGER NOT NULL'
    },
    economy_earned_totals: {
        user_id: 'TEXT NOT NULL',
        utc_day: 'TEXT NOT NULL',
        amount: 'INTEGER DEFAULT 0 NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    economy_earning_guilds: {
        user_id: 'TEXT NOT NULL',
        utc_day: 'TEXT NOT NULL',
        guild_id: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    economy_action_cooldowns: {
        user_id: 'TEXT NOT NULL',
        action: 'TEXT NOT NULL',
        scope_type: 'TEXT NOT NULL',
        scope_id: 'TEXT NOT NULL',
        subject_id: 'TEXT NOT NULL',
        available_at: 'INTEGER NOT NULL'
    },
    economy_jobs: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        name: 'TEXT NOT NULL',
        minimum: 'INTEGER NOT NULL',
        maximum: 'INTEGER NOT NULL',
        cooldown_seconds: 'INTEGER NOT NULL',
        created_by: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    economy_shop_items: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        role_id: 'TEXT NOT NULL',
        role_name: 'TEXT NOT NULL',
        price: 'INTEGER NOT NULL',
        created_by: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    economy_shop_purchases: {
        id: 'TEXT PRIMARY KEY',
        transaction_id: 'TEXT NOT NULL',
        reversal_transaction_id: 'TEXT',
        guild_id: 'TEXT NOT NULL',
        item_id: 'INTEGER NOT NULL',
        user_id: 'TEXT NOT NULL',
        scope_type: 'TEXT NOT NULL',
        scope_id: 'TEXT NOT NULL',
        role_id: 'TEXT NOT NULL',
        price: 'INTEGER NOT NULL',
        status: "TEXT DEFAULT 'pending' NOT NULL",
        error: 'TEXT',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL',
        delivered_at: 'INTEGER',
        reversed_at: 'INTEGER'
    },
    economy_game_sessions: {
        id: 'TEXT PRIMARY KEY',
        guild_id: 'TEXT NOT NULL',
        scope_type: "TEXT DEFAULT 'guild' NOT NULL",
        scope_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        game: 'TEXT NOT NULL',
        bet: 'INTEGER NOT NULL',
        state_json: "TEXT DEFAULT '{}' NOT NULL",
        status: 'TEXT NOT NULL',
        nonce: 'TEXT NOT NULL',
        transaction_id: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL',
        expires_at: 'INTEGER NOT NULL',
        settled_at: 'INTEGER',
        settlement_amount: 'INTEGER'
    },
    economy_gangs: {
        id: 'TEXT PRIMARY KEY',
        guild_id: 'TEXT NOT NULL',
        name: 'TEXT NOT NULL',
        owner_id: 'TEXT NOT NULL',
        banner_url: 'TEXT',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    economy_gang_members: {
        guild_id: 'TEXT NOT NULL',
        gang_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        role: 'TEXT NOT NULL',
        joined_at: 'INTEGER NOT NULL'
    },
    economy_gang_invites: {
        id: 'TEXT PRIMARY KEY',
        guild_id: 'TEXT NOT NULL',
        gang_id: 'TEXT',
        inviter_id: 'TEXT NOT NULL',
        invitee_id: 'TEXT NOT NULL',
        status: "TEXT DEFAULT 'pending' NOT NULL",
        nonce: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL',
        expires_at: 'INTEGER NOT NULL',
        acted_at: 'INTEGER'
    },
    economy_labs: {
        id: 'TEXT PRIMARY KEY',
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        level: 'INTEGER DEFAULT 1 NOT NULL',
        ampoules: 'INTEGER DEFAULT 1 NOT NULL',
        stored_amount: 'INTEGER DEFAULT 0 NOT NULL',
        storage_cap: 'INTEGER DEFAULT 1000 NOT NULL',
        last_accrual_at: 'INTEGER NOT NULL',
        paused_at: 'INTEGER',
        created_at: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    economy_lab_operations: {
        operation_id: 'TEXT PRIMARY KEY',
        lab_id: 'TEXT',
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        kind: 'TEXT NOT NULL',
        input_amount: 'INTEGER DEFAULT 0 NOT NULL',
        result_amount: 'INTEGER DEFAULT 0 NOT NULL',
        result_json: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    confession_configs: {
        guild_id: 'TEXT PRIMARY KEY',
        channel_id: 'TEXT NOT NULL',
        panel_message_id: 'TEXT',
        up_emoji: "TEXT DEFAULT '👍' NOT NULL",
        down_emoji: "TEXT DEFAULT '👎' NOT NULL",
        next_number: 'INTEGER DEFAULT 1 NOT NULL',
        enabled: 'INTEGER DEFAULT 1 NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    confession_categories: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        name: 'TEXT NOT NULL',
        name_key: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    confession_blacklist: {
        guild_id: 'TEXT NOT NULL',
        phrase: 'TEXT NOT NULL',
        phrase_key: 'TEXT NOT NULL',
        created_by: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    confession_mutes: {
        guild_id: 'TEXT NOT NULL',
        user_id: 'TEXT NOT NULL',
        muted_by: 'TEXT NOT NULL',
        reason: 'TEXT',
        created_at: 'INTEGER NOT NULL'
    },
    confessions: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        number: 'INTEGER NOT NULL',
        category_id: 'INTEGER',
        channel_id: 'TEXT NOT NULL',
        message_id: 'TEXT',
        author_id: 'TEXT NOT NULL',
        content: 'TEXT NOT NULL',
        status: "TEXT DEFAULT 'pending' NOT NULL",
        created_at: 'INTEGER NOT NULL'
    },
    confession_replies: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        confession_id: 'INTEGER NOT NULL',
        replier_id: 'TEXT NOT NULL',
        content: 'TEXT NOT NULL',
        delivered: 'INTEGER DEFAULT 0 NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    community_polls: {
        id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
        guild_id: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL',
        message_id: 'TEXT',
        creator_id: 'TEXT NOT NULL',
        question: 'TEXT NOT NULL',
        options_json: 'TEXT NOT NULL',
        status: "TEXT DEFAULT 'pending' NOT NULL",
        ends_at: 'INTEGER',
        created_at: 'INTEGER NOT NULL',
        ended_at: 'INTEGER'
    },
    community_poll_votes: {
        poll_id: 'INTEGER NOT NULL',
        user_id: 'TEXT NOT NULL',
        option_index: 'INTEGER NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    image_only_channels: {
        guild_id: 'TEXT NOT NULL',
        channel_id: 'TEXT NOT NULL',
        created_by: 'TEXT NOT NULL',
        created_at: 'INTEGER NOT NULL'
    },
    snipe_protections: {
        user_id: 'TEXT PRIMARY KEY',
        updated_at: 'INTEGER NOT NULL'
    },
    roleplay_disabled: {
        guild_id: 'TEXT NOT NULL',
        action: 'TEXT NOT NULL',
        updated_by: 'TEXT NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    roleplay_counts: {
        guild_id: 'TEXT NOT NULL',
        actor_id: 'TEXT NOT NULL',
        target_id: 'TEXT NOT NULL',
        action: 'TEXT NOT NULL',
        count: 'INTEGER DEFAULT 0 NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    fun_blunts: {
        user_id: 'TEXT PRIMARY KEY',
        sparked_at: 'INTEGER',
        last_sparked_at: 'INTEGER',
        taps: 'INTEGER DEFAULT 0 NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    fun_vapes: {
        guild_id: 'TEXT PRIMARY KEY',
        holder_id: 'TEXT NOT NULL',
        flavor: "TEXT DEFAULT 'mint' NOT NULL",
        hits: 'INTEGER DEFAULT 0 NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    lastfm_accounts: {
        user_id: 'TEXT PRIMARY KEY',
        username: 'TEXT NOT NULL',
        session_key: 'TEXT',
        presentation: 'TEXT',
        reactions: 'TEXT',
        command_alias: 'TEXT',
        linked_at: 'INTEGER NOT NULL',
        refreshed_at: 'INTEGER NOT NULL'
    },
    lastfm_artists: {
        user_id: 'TEXT NOT NULL',
        artist: 'TEXT NOT NULL',
        playcount: 'INTEGER NOT NULL',
        updated_at: 'INTEGER NOT NULL'
    },
    lastfm_oauth_states: {
        state: 'TEXT PRIMARY KEY',
        user_id: 'TEXT NOT NULL',
        expires_at: 'INTEGER NOT NULL'
    }
};

const compatibilityUniqueKeys = {
    birthday_role_grants: ['guild_id', 'user_id', 'role_id'],
    lifecycle_messages: ['guild_id', 'type'],
    lockdown_ignores: ['guild_id', 'channel_id'],
    lockdown_states: ['guild_id', 'channel_id'],
    forced_nicknames: ['guild_id', 'user_id'],
    member_role_snapshots: ['guild_id', 'user_id'],
    antinuke_modules: ['guild_id', 'module'],
    antinuke_admins: ['guild_id', 'user_id'],
    antinuke_whitelist: ['guild_id', 'user_id'],
    antinuke_actions: ['guild_id', 'audit_entry_id'],
    antinuke_incidents: ['guild_id', 'audit_entry_id'],
    antiraid_modules: ['guild_id', 'module'],
    antiraid_username_patterns: ['guild_id', 'pattern'],
    antiraid_exemptions: ['guild_id', 'target_type', 'target_id'],
    automod_filters: ['guild_id', 'filter'],
    automod_rules: ['guild_id', 'kind', 'name'],
    automod_exemptions: ['guild_id', 'target_type', 'target_id'],
    automod_strike_levels: ['guild_id', 'level'],
    automod_strikes: ['guild_id', 'user_id'],
    automod_incidents: ['guild_id', 'message_id'],
    automation_rules: ['guild_id', 'kind', 'key'],
    ticket_panels: ['guild_id', 'name'],
    ticket_topics: ['guild_id', 'name'],
    ticket_topic_roles: ['topic_id', 'role_id'],
    ticket_forms: ['panel_id', 'name'],
    ticket_form_fields: ['form_id', 'position'],
    ticket_options: ['panel_id', 'position'],
    ticket_option_roles: ['option_id', 'role_id', 'kind'],
    ticket_blacklist: ['guild_id', 'target_type', 'target_id'],
    ticket_profiles: ['guild_id', 'user_id'],
    tickets: ['guild_id', 'number'],
    ticket_members: ['ticket_id', 'target_type', 'target_id'],
    giveaway_presets: ['guild_id', 'name'],
    giveaway_blacklist: ['guild_id', 'role_id'],
    giveaway_role_limits: ['guild_id', 'role_id'],
    member_levels: ['guild_id', 'user_id'],
    level_role_rewards: ['guild_id', 'level'],
    level_ignores: ['guild_id', 'target_type', 'target_id'],
    level_boosts: ['guild_id', 'target_type', 'target_id'],
    level_live_boards: ['guild_id', 'channel_id', 'metric'],
    server_daily_metrics: ['guild_id', 'activity_date'],
    analytics_events: ['guild_id', 'event_type', 'event_id'],
    reaction_placements: ['guild_id', 'message_id', 'user_id', 'emoji'],
    level_voice_sessions: ['guild_id', 'user_id'],
    level_role_jobs: ['guild_id', 'user_id'],
    member_presence: ['guild_id', 'user_id'],
    event_log_channels: ['guild_id', 'module', 'channel_id'],
    event_log_ignores: ['guild_id', 'target_type', 'target_id'],
    event_log_outbox: ['guild_id', 'event_key', 'channel_id'],
    giveaway_entries: ['giveaway_id', 'user_id'],
    giveaway_rounds: ['giveaway_id', 'round_number'],
    confession_categories: ['guild_id', 'name_key'],
    confession_blacklist: ['guild_id', 'phrase_key'],
    confession_mutes: ['guild_id', 'user_id'],
    confessions: ['guild_id', 'number'],
    community_polls: ['guild_id', 'message_id'],
    community_poll_votes: ['poll_id', 'user_id'],
    image_only_channels: ['guild_id', 'channel_id'],
    guild_backups: ['guild_id', 'creator_id', 'name'],
    customization_presets: ['guild_id', 'name'],
    economy_scope_totals: ['scope_type', 'scope_id'],
    economy_accounts: ['scope_type', 'scope_id', 'user_id'],
    economy_earned_totals: ['user_id', 'utc_day'],
    economy_earning_guilds: ['user_id', 'utc_day', 'guild_id'],
    economy_action_cooldowns: ['user_id', 'action', 'scope_type', 'scope_id', 'subject_id'],
    economy_jobs: ['guild_id', 'name'],
    economy_shop_items: ['guild_id', 'role_id'],
    economy_gang_members: ['guild_id', 'user_id'],
    economy_labs: ['guild_id', 'user_id'],
    roleplay_disabled: ['guild_id', 'action'],
    roleplay_counts: ['guild_id', 'actor_id', 'target_id', 'action'],
    lastfm_artists: ['user_id', 'artist']
};

// Unique keys added after legacy installs had been running without them, so their tables can already
// hold duplicate rows. `merge` marks pure per-key state (settings, counters, flags, link rows) that no
// other table points at: duplicates merge into the newest row, listed columns aggregated across the group.
// Every other key covers independent records, so its duplicates are kept and only that key is skipped.
const compatibilityLateUniqueKeys = [
    { table: 'moderation_templates', columns: ['guild_id', 'action', 'message_type'], merge: {} },
    { table: 'warning_punishments', columns: ['guild_id', 'threshold'], merge: {} },
    // previous_role_ids is the only copy of a jailed member's roles.
    { table: 'moderation_jail_state', columns: ['guild_id', 'user_id'] },
    { table: 'bytepod_user_settings', columns: ['user_id', 'guild_id'], merge: {} },
    {
        table: 'activity_logs',
        columns: ['user_id', 'guild_id', 'activity_date'],
        merge: {
            message_count: 'SUM', voice_minutes: 'SUM', text_xp_awarded: 'SUM', voice_seconds: 'SUM',
            commands_run: 'SUM', reactions_given: 'SUM', channels_joined: 'SUM', bytepods_created: 'SUM',
            first_activity_time: 'EARLIEST', last_activity_time: 'LATEST',
            unique_commands_used: 'JSON_UNION', active_hours: 'JSON_UNION'
        }
    },
    { table: 'activity_streaks', columns: ['user_id', 'guild_id'], merge: { longest_streak: 'MAX', total_active_days: 'MAX' } },
    { table: 'voice_master_creations', columns: ['guild_id', 'source_channel_id', 'member_id'], merge: {} },
    { table: 'voice_master_join_roles', columns: ['guild_id', 'channel_id', 'member_id'], merge: {} },
    { table: 'voice_master_access', columns: ['guild_id', 'channel_id', 'user_id'], merge: {} },
    { table: 'uwu_lock_members', columns: ['guild_id', 'user_id'], merge: {} },
    { table: 'lifecycle_message_channels', columns: ['guild_id', 'type', 'channel_id'], merge: {} },
    // Case numbers identify distinct records; jail state and hardbans refer to them.
    { table: 'moderation_cases', columns: ['guild_id', 'case_number'] },
    { table: 'moderation_hardbans', columns: ['guild_id', 'user_id'], merge: {} },
    { table: 'moderation_staff_roles', columns: ['guild_id', 'role_id'], merge: {} },
    { table: 'command_access_rules', columns: ['guild_id', 'command_path', 'effect', 'scope_type', 'scope_id'], merge: {} },
    { table: 'fake_permissions', columns: ['guild_id', 'role_id', 'permission'], merge: {} },
    { table: 'denied_role_permissions', columns: ['guild_id', 'permission'], merge: {} },
    { table: 'protected_targets', columns: ['guild_id', 'target_type', 'target_id'], merge: {} },
    { table: 'bytepod_templates', columns: ['user_id', 'guild_id', 'name'], merge: {} },
    { table: 'birthdays', columns: ['user_id', 'guild_id'], merge: {} },
    // The survivor keeps its own star count: a higher count on an older copy may be reactions since removed.
    { table: 'starboard_messages', columns: ['original_message_id'], merge: {} },
    // Keyed by channel alone while each row is one guild's config, so duplicates can belong to different guilds.
    { table: 'honeypot_config', columns: ['channel_id'] },
    { table: 'honeypot_exempt_users', columns: ['guild_id', 'user_id'], merge: {} },
    { table: 'honeypot_exempt_roles', columns: ['guild_id', 'role_id'], merge: {} },
    { table: 'activity_achievements', columns: ['user_id', 'guild_id', 'achievement_id'], merge: { earned_at: 'EARLIEST', notified: 'MAX' } },
    { table: 'achievement_roles', columns: ['achievement_id', 'guild_id'], merge: {} },
    // Guild-authored achievement definitions.
    { table: 'custom_achievements', columns: ['guild_id', 'achievement_id'] },
    // Entries and rounds point at giveaways by id; members and invites point at gangs by id.
    { table: 'giveaways', columns: ['message_id'] },
    { table: 'economy_gangs', columns: ['guild_id', 'name'] },
    // One role rewarded at two levels.
    { table: 'level_role_rewards', columns: ['guild_id', 'role_id'] }
];

// Shipped migrations stored quoted ISO text ('"2026-01-02T22:29:33.684Z"') in integer timestamp columns, and
// timestamp columns hold Unix seconds or milliseconds. Compare every form as milliseconds.
function timestampMs(value) {
    const text = `trim(${value}, '"')`;
    const number = `(CASE WHEN typeof(${value}) IN ('integer', 'real') THEN ${value}
        WHEN ${text} <> '' AND ${text} NOT GLOB '*[^0-9.]*' THEN CAST(${text} AS REAL) END)`;
    // shortcut: numbers under 1e11 are read as seconds (1e11 ms is 1973), fine for every Discord-era timestamp.
    return `(CASE WHEN ${number} IS NULL THEN (julianday(${text}) - 2440587.5) * 86400000
        WHEN abs(${number}) < 100000000000 THEN ${number} * 1000 ELSE ${number} END)`;
}

function hasRowid(tableName) {
    try {
        sqlite.prepare(`SELECT rowid FROM ${sqlIdentifier(tableName)} LIMIT 0`);
        return true;
    } catch {
        return false; // WITHOUT ROWID table
    }
}

function primaryKeyColumns(tableName) {
    return sqlite.prepare(`PRAGMA table_info(${sqlIdentifier(tableName)})`).all()
        .filter(column => column.pk)
        .sort((a, b) => a.pk - b.pk)
        .map(column => column.name);
}

// SQLite matches ON CONFLICT targets against a key's column set, in any order and case-insensitively.
function sameColumns(left, right) {
    const normalize = columns => columns.map(column => String(column).toLowerCase()).sort().join(',');
    return left.length === right.length && normalize(left) === normalize(right);
}

function unusedIndexName(baseName) {
    const taken = sqlite.prepare('SELECT 1 FROM sqlite_master WHERE name = ? COLLATE NOCASE');
    let name = baseName;
    for (let suffix = 2; taken.get(name); suffix++) name = `${baseName}_${suffix}`;
    return name;
}

function rowReference(tableName) {
    return hasRowid(tableName) ? ['rowid'] : primaryKeyColumns(tableName).map(sqlIdentifier);
}

// "Newest" means newest by data first; rowid (or the primary key) only breaks ties.
function recencyOrder(tableName) {
    const columns = getTableColumns(tableName);
    return [
        ...(columns.includes('generation') ? [sqlIdentifier('generation')] : []),
        ...(columns.includes('updated_at') ? [timestampMs(sqlIdentifier('updated_at'))] : []),
        ...rowReference(tableName)
    ].map(term => `${term} DESC`).join(', ');
}

// Rows beyond the first in each group sharing a non-NULL key.
function duplicateRowCount(tableName, keyColumns) {
    const keys = keyColumns.map(sqlIdentifier);
    return sqlite.prepare(`SELECT COALESCE(SUM(copies - 1), 0) AS extra FROM (
        SELECT COUNT(*) AS copies FROM ${sqlIdentifier(tableName)}
        WHERE ${keys.map(key => `${key} IS NOT NULL`).join(' AND ')}
        GROUP BY ${keys.join(', ')} HAVING COUNT(*) > 1)`).get().extra;
}

function referencedByForeignKey(tableName) {
    return Boolean(sqlite.prepare(`SELECT 1 FROM sqlite_master AS master, pragma_foreign_key_list(master.name) AS reference
        WHERE master.type = 'table' AND reference."table" = ? COLLATE NOCASE LIMIT 1`).get(tableName));
}

function mergeDuplicateRows(tableName, keyColumns, aggregates) {
    const table = sqlIdentifier(tableName);
    const keys = keyColumns.map(sqlIdentifier);
    const rowRef = rowReference(tableName);
    const ref = alias => `(${rowRef.map(column => `${alias}.${column}`).join(', ')})`;
    // NULL keys never collide in a unique index, so those rows are left alone.
    const keyed = keys.map(key => `${table}.${key} IS NOT NULL`).join(' AND ');
    const sameKey = keys.map(key => `duplicate.${key} = ${table}.${key}`).join(' AND ');
    const refs = rowRef.map((_, index) => `ref_${index}`).join(', ');
    const ranked = position => `(SELECT ${refs} FROM temp.merge_ranked WHERE ${position})`;
    const aggregate = (column, kind) => {
        const value = `duplicate.${sqlIdentifier(column)}`;
        // Union of every valid JSON array in the group; unparsable values are ignored.
        if (kind === 'JSON_UNION') {
            return `(SELECT json_group_array(DISTINCT item.value) FROM ${table} AS duplicate,
                json_each(CASE WHEN json_valid(${value}) THEN CASE WHEN json_type(${value}) = 'array'
                    THEN ${value} ELSE '[]' END ELSE '[]' END) AS item
                WHERE ${sameKey})`;
        }
        // The stored value of the earliest or latest row, comparing mixed timestamp formats as milliseconds.
        if (kind === 'EARLIEST' || kind === 'LATEST') {
            return `(SELECT ${value} FROM ${table} AS duplicate WHERE ${sameKey} AND ${value} IS NOT NULL
                ORDER BY ${timestampMs(value)} IS NULL, ${timestampMs(value)} ${kind === 'EARLIEST' ? 'ASC' : 'DESC'} LIMIT 1)`;
        }
        return `(SELECT ${kind}(${value}) FROM ${table} AS duplicate WHERE ${sameKey})`;
    };
    const sets = Object.entries(aggregates).map(([column, kind]) => `${sqlIdentifier(column)} = ${aggregate(column, kind)}`);

    // Rank every keyed row once (position 1 is the survivor) so large duplicate groups stay linear.
    sqlite.exec(`DROP TABLE IF EXISTS temp.merge_ranked`);
    sqlite.exec(`CREATE TEMP TABLE merge_ranked AS
        SELECT ${rowRef.map((column, index) => `${column} AS ref_${index}`).join(', ')},
            ROW_NUMBER() OVER (PARTITION BY ${keys.join(', ')} ORDER BY ${recencyOrder(tableName)}) AS position,
            COUNT(*) OVER (PARTITION BY ${keys.join(', ')}) AS copies
        FROM ${table} WHERE ${keyed}`);
    // Legacy tables have no index on the key; without one every correlated aggregate is a full scan.
    const lookupIndex = sqlIdentifier(unusedIndexName(`${tableName}_merge_lookup`));
    sqlite.exec(`CREATE INDEX ${lookupIndex} ON ${table} (${keys.join(', ')})`);
    if (sets.length) {
        sqlite.exec(`UPDATE ${table} SET ${sets.join(', ')} WHERE ${ref(table)} IN ${ranked('position = 1 AND copies > 1')}`);
    }
    const changes = sqlite.prepare(`DELETE FROM ${table} WHERE ${ref(table)} IN ${ranked('position > 1')}`).run().changes;
    sqlite.exec(`DROP INDEX ${lookupIndex}`);
    sqlite.exec(`DROP TABLE temp.merge_ranked`);
    return changes;
}

function addUniqueKey(tableName, columns) {
    const indexName = unusedIndexName(`${tableName}_guild_target_unique`);
    sqlite.exec(`CREATE UNIQUE INDEX ${sqlIdentifier(indexName)} ON ${sqlIdentifier(tableName)} (${columns.map(sqlIdentifier).join(', ')})`);
}

function hasUniqueKey(tableName, columns) {
    const keys = [
        primaryKeyColumns(tableName),
        ...sqlite.prepare(`PRAGMA index_list(${sqlIdentifier(tableName)})`).all()
            // A partial index only satisfies ON CONFLICT targets that repeat its WHERE clause.
            .filter(index => index.unique && !index.partial)
            .map(index => sqlite.prepare(`PRAGMA index_info(${sqlIdentifier(index.name)})`).all()
                .map(column => column.name))
    ];
    return keys.some(key => key.every(Boolean) && sameColumns(key, columns));
}

/**
 * Fix bytepod_user_settings table to use composite primary key
 * This is a one-time fix for the migration issue
 */
function fixBytepodUserSettingsTable() {
    const logger = require('../utils/logger');

    try {
        // Check if table exists first
        if (!tableExists('bytepod_user_settings')) {
            // Table doesn't exist yet - will be created by migrations
            return null;
        }

        // Every historical shape whose primary key is not (user_id, guild_id) blocks per-guild upserts:
        // 0000 keyed by user_id alone, 0009 by an id column.
        if (sameColumns(primaryKeyColumns('bytepod_user_settings'), ['user_id', 'guild_id'])) {
            return null;
        }
        const existingColumns = getTableColumns('bytepod_user_settings');
        const copied = (column, fallback) => existingColumns.includes(column) ? `COALESCE(${column}, ${fallback})` : fallback;

        logger.info('Fixing bytepod_user_settings table structure...', 'Database');

        // Begin transaction
        sqlite.exec('BEGIN TRANSACTION');

        // Create new table with composite primary key
        sqlite.exec(`
            CREATE TABLE bytepod_user_settings_new (
                user_id TEXT NOT NULL,
                guild_id TEXT NOT NULL,
                auto_lock INTEGER DEFAULT 0,
                summary_enabled INTEGER DEFAULT 0,
                pod_name_style TEXT DEFAULT "username",
                PRIMARY KEY (user_id, guild_id)
            )
        `);

        const hasGuild = existingColumns.includes('guild_id');
        const values = `${copied('auto_lock', '0')}, ${copied('summary_enabled', '0')}, ${copied('pod_name_style', "'username'")}`;
        const newest = (partition, where) => `SELECT *, ROW_NUMBER() OVER (PARTITION BY ${partition}
            ORDER BY ${recencyOrder('bytepod_user_settings')}) AS position FROM bytepod_user_settings WHERE ${where}`;

        // Copy the newest row per (user_id, guild_id).
        if (hasGuild) {
            sqlite.exec(`
                INSERT INTO bytepod_user_settings_new (user_id, guild_id, auto_lock, summary_enabled, pod_name_style)
                SELECT user_id, guild_id, ${values}
                FROM (${newest('user_id, guild_id', 'user_id IS NOT NULL AND guild_id IS NOT NULL')})
                WHERE position = 1
            `);
        }

        // 0000-era rows have no guild_id: one preference for every guild. Keep it applying in every guild
        // the bot knows of where the user has no per-guild row; settings are only read per (user, guild).
        const guildless = hasGuild ? 'user_id IS NOT NULL AND guild_id IS NULL' : 'user_id IS NOT NULL';
        const knownGuilds = [
            tableExists('guilds') && 'SELECT id FROM guilds',
            tableExists('bytepods') && 'SELECT guild_id AS id FROM bytepods'
        ].filter(Boolean);
        if (knownGuilds.length) {
            sqlite.exec(`
                INSERT OR IGNORE INTO bytepod_user_settings_new (user_id, guild_id, auto_lock, summary_enabled, pod_name_style)
                SELECT settings.user_id, known.id, ${values}
                FROM (${newest('user_id', guildless)}) AS settings
                JOIN (${knownGuilds.join(' UNION ')}) AS known
                WHERE settings.position = 1 AND known.id IS NOT NULL
            `);
        }
        const unplaced = sqlite.prepare(`SELECT COUNT(DISTINCT user_id) AS count FROM bytepod_user_settings
            WHERE ${guildless} AND user_id NOT IN (SELECT user_id FROM bytepod_user_settings_new)`).get().count;

        const totalRows = sqlite.prepare('SELECT COUNT(*) as count FROM bytepod_user_settings').get().count;
        const copiedRows = sqlite.prepare('SELECT COUNT(*) as count FROM bytepod_user_settings_new').get().count;

        // Drop old table and rename new one
        sqlite.exec('DROP TABLE bytepod_user_settings');
        sqlite.exec('ALTER TABLE bytepod_user_settings_new RENAME TO bytepod_user_settings');

        // Commit transaction
        sqlite.exec('COMMIT');

        if (unplaced > 0) {
            logger.warn(`bytepod_user_settings: ${unplaced} users' guild-less settings had no known guild to apply to`, 'Database');
        }
        const message = `Fixed bytepod_user_settings table (${totalRows} legacy rows became ${copiedRows} per-guild rows)`;
        logger.success(message, 'Database');
        return message;

    } catch (error) {
        // Rollback on error
        try {
            sqlite.exec('ROLLBACK');
        } catch (e) {
            // Ignore rollback errors
        }
        logger.error(`Failed to fix bytepod_user_settings: ${error.message}`, 'Database');
        throw error;
    }
}

/**
 * Validate and fix database schema before running Drizzle migrations
 * This ensures missing columns are added to prevent migration failures
 */
function validateAndFixSchema() {
    const fixes = [];

    // First, fix the bytepod_user_settings table if needed
    const tableFixResult = fixBytepodUserSettingsTable();
    if (tableFixResult) {
        fixes.push(tableFixResult);
    }

    for (const [tableName, columns] of Object.entries(expectedSchema)) {
        // SECURITY: Validate table name to prevent SQL injection
        if (!isValidSQLIdentifier(tableName)) {
            const logger = require('../utils/logger');
            logger.error(`Invalid table name in expectedSchema: ${tableName}`);
            continue;
        }

        if (!tableExists(tableName)) {
            // Create the entire table if it doesn't exist
            const columnDefs = Object.entries(columns)
                .map(([col, type]) => {
                    // SECURITY: Validate column names and types
                    if (!isValidSQLIdentifier(col)) {
                        const logger = require('../utils/logger');
                        logger.error(`Invalid column name: ${col} in table ${tableName}`);
                        return null;
                    }
                    if (!isValidSQLType(type)) {
                        const logger = require('../utils/logger');
                        logger.error(`Invalid column type: ${type} for ${tableName}.${col}`);
                        return null;
                    }
                    return `${col} ${type}`;
                })
                .filter(def => def !== null)
                .join(', ');

            if (columnDefs) {
                sqlite.exec(`CREATE TABLE IF NOT EXISTS ${tableName} (${columnDefs})`);
                fixes.push(`Created table: ${tableName}`);
            }
            continue;
        }

        // Check for missing columns
        const existingColumns = getTableColumns(tableName);

        for (const [columnName, columnType] of Object.entries(columns)) {
            // SECURITY: Validate column name and type before SQL execution
            if (!isValidSQLIdentifier(columnName)) {
                const logger = require('../utils/logger');
                logger.error(`Invalid column name: ${columnName} in table ${tableName}`);
                continue;
            }
            if (!isValidSQLType(columnType)) {
                const logger = require('../utils/logger');
                logger.error(`Invalid column type: ${columnType} for ${tableName}.${columnName}`);
                continue;
            }

            if (!existingColumns.includes(columnName)) {
                // SQLite accepts constant defaults when adding columns; retain them so
                // compatibility-created rows behave like migrated rows.
                const simpleType = columnType.split(' ')[0];
                const addType = columnType.includes('DEFAULT') && !columnType.includes('PRIMARY KEY')
                    ? columnType
                    : simpleType;
                try {
                    sqlite.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${addType}`);
                    fixes.push(`Added column: ${tableName}.${columnName}`);
                } catch (e) {
                    // Column might already exist or other error - silently ignore duplicates
                    if (!e.message.includes('duplicate column')) {
                        // Will be logged by runMigrations if dbLoggingEnabled
                        throw new Error(`Failed to add column ${tableName}.${columnName}: ${e.message}`);
                    }
                }
            }
        }
    }

    // Original keys: a duplicate here rejects startup for manual review, as it always has.
    for (const [tableName, columns] of Object.entries(compatibilityUniqueKeys)) {
        if (!tableExists(tableName) || hasUniqueKey(tableName, columns)) continue;
        addUniqueKey(tableName, columns);
        fixes.push(`Added unique key: ${tableName}(${columns.join(', ')})`);
    }

    for (const { table: tableName, columns, merge } of compatibilityLateUniqueKeys) {
        if (!tableExists(tableName) || hasUniqueKey(tableName, columns)) continue;
        const duplicates = duplicateRowCount(tableName, columns);
        if (duplicates && (!merge || referencedByForeignKey(tableName))) {
            // Never delete independent records or block startup: keep every row and skip only this key.
            require('../utils/logger').warn(`Kept ${duplicates} duplicate rows in ${tableName}(${columns.join(', ')}); `
                + 'its unique key was not added, so upserts on it fail until the duplicates are resolved by hand', 'Database');
            continue;
        }
        const merged = sqlite.transaction(() => {
            const changes = duplicates ? mergeDuplicateRows(tableName, columns, merge) : 0;
            addUniqueKey(tableName, columns);
            return changes;
        })();
        if (merged) fixes.push(`Merged ${merged} duplicate rows: ${tableName}`);
        fixes.push(`Added unique key: ${tableName}(${columns.join(', ')})`);
    }

    if (tableExists('birthday_role_grants')) {
        sqlite.exec('CREATE INDEX IF NOT EXISTS birthday_role_grants_expiry_idx ON birthday_role_grants (expires_at)');
    }
    if (tableExists('bytepod_autowhitelist')) {
        sqlite.exec('CREATE INDEX IF NOT EXISTS bytepod_autowhitelist_owner_idx ON bytepod_autowhitelist (user_id, guild_id, id)');
    }
    if (tableExists('automation_rules')) {
        sqlite.exec('CREATE INDEX IF NOT EXISTS automation_due_idx ON automation_rules (enabled, next_run_at)');
        sqlite.exec('CREATE INDEX IF NOT EXISTS automation_guild_kind_idx ON automation_rules (guild_id, kind)');
    }
    if (tableExists('tickets')) {
        sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS tickets_channel_unique ON tickets (channel_id) WHERE channel_id IS NOT NULL');
        sqlite.exec('CREATE INDEX IF NOT EXISTS tickets_guild_opener_status_idx ON tickets (guild_id, opener_id, status)');
        sqlite.exec('CREATE INDEX IF NOT EXISTS tickets_inactivity_deadline_idx ON tickets (inactivity_deadline, status)');
    }
    if (tableExists('ticket_actions')) sqlite.exec('CREATE INDEX IF NOT EXISTS ticket_actions_ticket_idx ON ticket_actions (ticket_id, id)');
    if (tableExists('bytepods')) sqlite.exec('CREATE INDEX IF NOT EXISTS bytepods_guild_state_idx ON bytepods (guild_id, state)');
    if (tableExists('bytepod_active_sessions')) {
        sqlite.exec('CREATE INDEX IF NOT EXISTS bytepod_active_sessions_user_pod_idx ON bytepod_active_sessions (user_id, pod_id)');
        sqlite.exec('CREATE INDEX IF NOT EXISTS bytepod_active_sessions_pod_idx ON bytepod_active_sessions (pod_id)');
    }
    if (tableExists('bytepod_voice_stats')) {
        sqlite.exec('CREATE INDEX IF NOT EXISTS bytepod_voice_stats_user_guild_idx ON bytepod_voice_stats (user_id, guild_id)');
    }
    if (tableExists('diary_entries')) {
        sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS diary_entries_user_date_unique ON diary_entries (user_id, entry_date)');
        sqlite.exec('CREATE INDEX IF NOT EXISTS diary_entries_user_date_idx ON diary_entries (user_id, entry_date)');
    }

    return fixes;
}

function backfillLegacyWelcome() {
    if (!tableExists('guilds') || !tableExists('lifecycle_messages')) return 0;
    return sqlite.prepare(`
        INSERT INTO lifecycle_messages (guild_id, type, channel_id, template, enabled, format, updated_at)
        SELECT id, 'welcome', welcome_channel, welcome_message, welcome_enabled,
               CASE WHEN welcome_use_embed = 1 THEN 'embed' ELSE 'text' END, ?
        FROM guilds
        WHERE welcome_channel IS NOT NULL OR welcome_message IS NOT NULL OR welcome_enabled = 1
        ON CONFLICT (guild_id, type) DO NOTHING
    `).run(Date.now()).changes;
}

const runMigrations = async () => {
    const logger = require('../utils/logger');
    const config = require('../utils/config');

    const dbLoggingEnabled = config.logging?.database !== false;

    if (!hasApplicationTables()) {
        createFreshSchema();
        if (dbLoggingEnabled) {
            logger.info('Fresh database schema created successfully', 'Database');
        }
        return;
    }

    // Run authoritative migrations before compatibility repairs so fresh databases
    // receive every primary key, unique constraint, and index from the SQL files.
    try {
        await migrate(db, { migrationsFolder: './drizzle' });
        if (dbLoggingEnabled) {
            logger.info('Database migrations completed successfully', 'Database');
        }
    } catch (error) {
        if (dbLoggingEnabled) {
            logger.warn(`Drizzle migration warning; applying compatibility repairs: ${error.message}`, 'Database');
        }
    }

    // Older installations may predate the migration journal. Preserve their data by
    // adding missing tables/columns after the migration attempt instead of rebuilding.
    try {
        const fixes = validateAndFixSchema();
        backfillLegacyWelcome();
        if (fixes.length > 0) {
            if (dbLoggingEnabled) {
                logger.info('Database schema fixes applied:', 'Database');
                fixes.forEach(fix => logger.info(`  → ${fix}`, 'Database'));
            }
        } else if (dbLoggingEnabled) {
            logger.debug('Database schema is up to date', 'Database');
        }
    } catch (error) {
        if (dbLoggingEnabled) {
            logger.error(`Schema validation error: ${error.message}`, 'Database');
        }
        throw error;
    }
};

module.exports = { db, sqlite, runMigrations };
