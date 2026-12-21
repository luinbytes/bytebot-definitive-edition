const fs = require('fs');
const path = require('path');
const { drizzle } = require('drizzle-orm/better-sqlite3');
const { getTableConfig } = require('drizzle-orm/sqlite-core');
const { readMigrationFiles } = require('drizzle-orm/migrator');
const Database = require('better-sqlite3');
const schema = require('./schema');
const { buildExpectedSchema } = require('./expectedSchema');
const { drizzleClient } = require('../utils/runtime/drizzleClient');
const { isValidSQLIdentifier, isValidSQLType } = require('../utils/validationUtil');
require('dotenv').config();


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

// What the compatibility repair checks for, generated from schema.js (see expectedSchema.js).
const expectedSchema = buildExpectedSchema(schema);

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

// Keys schema.js declares that legacy installs ran without (one table can need several, so a list).
const compatibilityAddedUniqueKeys = [
    ['moderation_templates', ['guild_id', 'action', 'message_type']],
    ['warning_punishments', ['guild_id', 'threshold']],
    ['moderation_jail_state', ['guild_id', 'user_id']],
    ['bytepod_user_settings', ['user_id', 'guild_id']],
    ['activity_logs', ['user_id', 'guild_id', 'activity_date']],
    ['activity_streaks', ['user_id', 'guild_id']],
    ['voice_master_creations', ['guild_id', 'source_channel_id', 'member_id']],
    ['voice_master_join_roles', ['guild_id', 'channel_id', 'member_id']],
    ['voice_master_access', ['guild_id', 'channel_id', 'user_id']],
    ['uwu_lock_members', ['guild_id', 'user_id']],
    ['lifecycle_message_channels', ['guild_id', 'type', 'channel_id']],
    ['moderation_cases', ['guild_id', 'case_number']],
    ['moderation_hardbans', ['guild_id', 'user_id']],
    ['moderation_staff_roles', ['guild_id', 'role_id']],
    ['command_access_rules', ['guild_id', 'command_path', 'effect', 'scope_type', 'scope_id']],
    ['fake_permissions', ['guild_id', 'role_id', 'permission']],
    ['denied_role_permissions', ['guild_id', 'permission']],
    ['protected_targets', ['guild_id', 'target_type', 'target_id']],
    ['bytepod_templates', ['user_id', 'guild_id', 'name']],
    ['birthdays', ['user_id', 'guild_id']],
    ['starboard_messages', ['original_message_id']],
    ['honeypot_config', ['channel_id']],
    ['honeypot_exempt_users', ['guild_id', 'user_id']],
    ['honeypot_exempt_roles', ['guild_id', 'role_id']],
    ['activity_achievements', ['user_id', 'guild_id', 'achievement_id']],
    ['achievement_roles', ['achievement_id', 'guild_id']],
    ['custom_achievements', ['guild_id', 'achievement_id']],
    ['giveaways', ['message_id']],
    ['economy_gangs', ['guild_id', 'name']],
    ['level_role_rewards', ['guild_id', 'role_id']]
];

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

// Groups of rows sharing a key; rows with a NULL key column never collide in a unique index.
function duplicateKeyGroups(tableName, keyColumns) {
    const keys = keyColumns.map(sqlIdentifier);
    return sqlite.prepare(`SELECT COUNT(*) AS groups FROM (SELECT 1 FROM ${sqlIdentifier(tableName)}
        WHERE ${keys.map(key => `${key} IS NOT NULL`).join(' AND ')}
        GROUP BY ${keys.join(', ')} HAVING COUNT(*) > 1)`).get().groups;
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

// Never rewrites rows: duplicates, or any failure, skip only this key with a warning so startup continues.
function addCompatibilityUniqueKey(tableName, columns) {
    const key = `${tableName}(${columns.join(', ')})`;
    let groups = 0;
    try {
        if (!tableExists(tableName) || hasUniqueKey(tableName, columns)) return null;
        groups = duplicateKeyGroups(tableName, columns);
        if (groups > 0) return warnSkippedKey(key, groups, 'rows share this key');
        const indexName = unusedIndexName(`${tableName}_guild_target_unique`);
        sqlite.exec(`CREATE UNIQUE INDEX ${sqlIdentifier(indexName)} ON ${sqlIdentifier(tableName)} (${columns.map(sqlIdentifier).join(', ')})`);
        return `Added unique key: ${key}`;
    } catch (error) {
        return warnSkippedKey(key, groups, error.message);
    }
}

function warnSkippedKey(key, groups, reason) {
    // Unconditional: database logging may be off, and this needs a manual fix.
    require('../utils/logger').warn(`Unique key ${key} not added (${groups} duplicate key groups; ${reason}). `
        + 'Every row was kept; upserts on this key fail until the duplicates are resolved by hand', 'Database');
    return null;
}

function referencedByForeignKey(tableName) {
    const inDatabase = sqlite.prepare(`SELECT 1 FROM sqlite_master AS master, pragma_foreign_key_list(master.name) AS reference
        WHERE master.type = 'table' AND reference."table" = ? COLLATE NOCASE LIMIT 1`).get(tableName);
    const inSchema = Object.values(schema).some(table => getTableConfig(table).foreignKeys
        .some(foreignKey => getTableConfig(foreignKey.reference().foreignTable).name === tableName));
    return Boolean(inDatabase) || inSchema;
}

/**
 * Rebuild a legacy bytepod_user_settings into the (user_id, guild_id) primary key per-guild upserts need.
 * Only rebuilds when every row carries over unchanged; otherwise the old table stays as it is.
 */
function fixBytepodUserSettingsTable() {
    const logger = require('../utils/logger');
    const table = 'bytepod_user_settings';
    if (!tableExists(table) || sameColumns(primaryKeyColumns(table), ['user_id', 'guild_id'])) return null;

    const keep = reason => {
        logger.warn(`Kept the legacy ${table} table unchanged (${reason}); `
            + 'upserts for one user in a second guild fail until it is rebuilt by hand', 'Database');
        return null;
    };
    try {
        const existing = sqlite.prepare(`PRAGMA table_info(${table})`).all();
        const has = column => existing.some(info => info.name === column);
        const rowCount = () => sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
        if (referencedByForeignKey(table)) return keep('another table references it by foreign key');
        if (rowCount() > 0 && !(has('user_id') && has('guild_id'))) return keep('rows have no guild_id');
        if (has('user_id') && has('guild_id')) {
            if (sqlite.prepare(`SELECT 1 FROM ${table} WHERE user_id IS NULL OR guild_id IS NULL LIMIT 1`).get()) {
                return keep('rows with a NULL user_id or guild_id');
            }
            if (duplicateKeyGroups(table, ['user_id', 'guild_id']) > 0) return keep('duplicate (user_id, guild_id) rows');
        }

        const declared = ['user_id', 'guild_id', 'auto_lock', 'summary_enabled', 'pod_name_style'];
        // Carry any other legacy column along; only the old surrogate id is dropped.
        const extra = existing.filter(info => !declared.includes(info.name) && info.name !== 'id');
        const copied = [...declared.filter(has), ...extra.map(info => info.name)].map(sqlIdentifier).join(', ');
        sqlite.transaction(() => {
            const before = rowCount();
            sqlite.exec(`
                CREATE TABLE bytepod_user_settings_new (
                    user_id TEXT NOT NULL,
                    guild_id TEXT NOT NULL,
                    auto_lock INTEGER DEFAULT 0,
                    summary_enabled INTEGER DEFAULT 0,
                    pod_name_style TEXT DEFAULT "username",
                    ${extra.map(info => `${sqlIdentifier(info.name)} ${info.type}, `).join('')}PRIMARY KEY (user_id, guild_id)
                )
            `);
            if (before > 0) sqlite.exec(`INSERT INTO bytepod_user_settings_new (${copied}) SELECT ${copied} FROM ${table}`);
            const after = sqlite.prepare('SELECT COUNT(*) AS count FROM bytepod_user_settings_new').get().count;
            if (after !== before) throw new Error(`copied ${after} of ${before} rows`);
            sqlite.exec(`DROP TABLE ${table}`);
            sqlite.exec(`ALTER TABLE bytepod_user_settings_new RENAME TO ${table}`);
        })();
        const message = `Fixed ${table} table structure (${rowCount()} rows)`;
        logger.success(message, 'Database');
        return message;
    } catch (error) {
        return keep(`rebuild failed: ${error.message}`);
    }
}

/**
 * Validate and fix database schema before running Drizzle migrations
 * This ensures missing columns are added to prevent migration failures
 */
// Legacy XP becomes the manual adjustment on rows the level tracks have not touched (same as migration 0029).
const BACKFILL_LEVEL_TRACKS = `UPDATE member_levels SET manual_adjustment = xp, level_floor = level
    WHERE text_xp = 0 AND voice_xp = 0 AND manual_adjustment = 0 AND level_floor = 0`;

function validateAndFixSchema() {
    const fixes = [];
    const levelTracksMissing = tableExists('member_levels') && !getTableColumns('member_levels').includes('manual_adjustment');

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

    if (levelTracksMissing) {
        const backfilled = sqlite.prepare(BACKFILL_LEVEL_TRACKS).run().changes;
        if (backfilled) fixes.push(`Kept legacy XP for ${backfilled} member level rows`);
    }

    // After the column pass, so a table that pass just created gets its primary key in the same startup.
    const tableFixResult = fixBytepodUserSettingsTable();
    if (tableFixResult) fixes.push(tableFixResult);

    for (const [tableName, columns] of [...Object.entries(compatibilityUniqueKeys), ...compatibilityAddedUniqueKeys]) {
        const fix = addCompatibilityUniqueKey(tableName, columns);
        if (fix) fixes.push(fix);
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
    if (tableExists('member_levels')) {
        const columns = new Set(sqlite.prepare("PRAGMA table_info('member_levels')").all().map(column => column.name));
        sqlite.exec('CREATE INDEX IF NOT EXISTS member_levels_guild_xp_idx ON member_levels (guild_id, xp, user_id)');
        if (columns.has('text_xp')) sqlite.exec('CREATE INDEX IF NOT EXISTS member_levels_guild_text_xp_idx ON member_levels (guild_id, text_xp, xp, user_id)');
        if (columns.has('voice_xp')) sqlite.exec('CREATE INDEX IF NOT EXISTS member_levels_guild_voice_xp_idx ON member_levels (guild_id, voice_xp, xp, user_id)');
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

// A statement that only re-adds what an earlier compatibility repair already created.
const ALREADY_APPLIED = /duplicate column name|already exists/i;
// History up to migration 0046, still run for installs that are behind it.
const LEGACY_MIGRATIONS = './drizzle/legacy';
// One baseline generated from schema.js: builds every fresh database, and on an upgraded one creates
// only what is missing. New migrations go here.
const BASELINE_MIGRATIONS = './drizzle';
// Drizzle's table rebuild: copy the listed columns into __new_<table>, then drop the original.
const TABLE_REBUILD = /^\s*INSERT INTO `__new_([^`]+)`\s*\(([^)]*)\)\s*SELECT[\s\S]*FROM `([^`]+)`/i;

function columnsDroppedByRebuild(statement) {
    const rebuild = TABLE_REBUILD.exec(statement);
    if (!rebuild) return null;
    const copied = new Set(rebuild[2].split(',').map(column => column.trim().replace(/^["`]|["`]$/g, '')));
    // Only a column the current schema still has is data loss; history may drop columns on purpose.
    const current = new Set(Object.keys(expectedSchema[rebuild[3]] || {}));
    const dropped = sqlite.prepare(`PRAGMA table_info(${sqlIdentifier(rebuild[3])})`).all()
        .map(column => column.name)
        .filter(column => !copied.has(column) && current.has(column));
    return dropped.length ? { table: rebuild[3], dropped } : null;
}

/**
 * Apply pending Drizzle migrations one at a time, in the same journal format as drizzle-orm's migrator.
 * Drizzle runs the whole batch in one transaction, so a single failure rolled back every later migration,
 * and once compatibility repair had added a column, that migration failed on "duplicate column" every boot.
 * Each migration now commits on its own and tolerates objects a repair already created, so the journal
 * converges. Any other failure stops at that migration and is reported with its tag.
 */
function applyMigrations(migrationsFolder = LEGACY_MIGRATIONS, { legacy = migrationsFolder === LEGACY_MIGRATIONS } = {}) {
    const tags = JSON.parse(fs.readFileSync(path.join(migrationsFolder, 'meta', '_journal.json'), 'utf8'))
        .entries.map(entry => entry.tag);
    const migrations = readMigrationFiles({ migrationsFolder });
    sqlite.exec(`CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at numeric
    )`);
    const last = sqlite.prepare('SELECT created_at FROM "__drizzle_migrations" ORDER BY created_at DESC LIMIT 1').get();
    // A populated database with no journal predates migrations; replaying history over it would rebuild
    // newer tables from old column lists. Compatibility repair brings it up to date instead.
    if (legacy && !last && hasApplicationTables()) return { applied: [], failed: null, unjournalled: true };
    const record = sqlite.prepare('INSERT INTO "__drizzle_migrations" ("hash", "created_at") VALUES (?, ?)');
    const applied = [];
    for (const [index, migration] of migrations.entries()) {
        if (last && Number(last.created_at) >= migration.folderMillis) continue;
        const tag = tags[index] || String(migration.folderMillis);
        try {
            sqlite.transaction(() => {
                for (const statement of migration.sql) {
                    if (!statement.trim()) continue;
                    const rebuild = columnsDroppedByRebuild(statement);
                    if (rebuild) {
                        throw new Error(`rebuilding ${rebuild.table} would drop ${rebuild.dropped.join(', ')}`);
                    }
                    try {
                        sqlite.exec(statement);
                    } catch (error) {
                        if (!ALREADY_APPLIED.test(error.message)) throw error;
                    }
                }
                record.run(migration.hash, migration.folderMillis);
            })();
            applied.push(tag);
        } catch (error) {
            error.message = `Migration ${tag} failed: ${error.message}`;
            return { applied, failed: error };
        }
    }
    return { applied, failed: null };
}

const runMigrations = async () => {
    const logger = require('../utils/logger');
    const config = require('../utils/config');

    const dbLoggingEnabled = config.logging?.database !== false;

    if (!hasApplicationTables()) {
        const created = applyMigrations(BASELINE_MIGRATIONS, { legacy: false });
        if (created.failed) throw created.failed;
        if (dbLoggingEnabled) logger.info('Fresh database schema created successfully', 'Database');
        return;
    }

    const legacy = applyMigrations(LEGACY_MIGRATIONS);
    if (legacy.failed) {
        // Always reported: later migrations wait for this one, so the schema stays behind until it is fixed.
        logger.error('Database migration stopped; applying compatibility repairs and retrying on next start:', legacy.failed);
    } else if (legacy.unjournalled) {
        if (dbLoggingEnabled) logger.info('Database has no migration journal; relying on compatibility repairs', 'Database');
    } else if (dbLoggingEnabled) {
        logger.info(`Database migrations completed successfully (${legacy.applied.length} applied)`, 'Database');
    }

    // The baseline waits for history: recording it would mark the rest of history as applied.
    // Tried before repair so tables it creates keep their constraints, and again after repair
    // when an index needed a column only repair adds.
    let baseline = legacy.failed ? null : applyMigrations(BASELINE_MIGRATIONS, { legacy: false });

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

    if (baseline?.failed) baseline = applyMigrations(BASELINE_MIGRATIONS, { legacy: false });
    if (baseline?.failed) logger.error('Database baseline migration failed; retrying on next start:', baseline.failed);
};

module.exports = { db, sqlite, runMigrations, applyMigrations, LEGACY_MIGRATIONS, BASELINE_MIGRATIONS };
