const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { getTableConfig } = require('drizzle-orm/sqlite-core');
const { readMigrationFiles } = require('drizzle-orm/migrator');
const schema = require('../src/database/schema');

const srcRoot = path.join(__dirname, '..', 'src');

function sourceFiles(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) return sourceFiles(file);
        return entry.name.endsWith('.js') ? [file] : [];
    });
}

// Every targeted upsert in src/: raw `INSERT INTO t ... ON CONFLICT (cols)` and drizzle
// `onConflictDo*({ target })`. Target-less `ON CONFLICT DO NOTHING` never needs a matching key.
function conflictTargets() {
    const targets = new Map();
    const add = (file, table, columns) => {
        const key = `${table}(${columns.join(', ')})`;
        if (!targets.has(key)) targets.set(key, { file: path.relative(srcRoot, file), table, columns });
    };
    for (const file of sourceFiles(srcRoot)) {
        const text = fs.readFileSync(file, 'utf8');
        for (const match of text.matchAll(/ON\s+CONFLICT\s*\(([^)]*)\)/gi)) {
            const insert = [...text.slice(0, match.index).matchAll(/INSERT\s+(?:OR\s+\w+\s+)?INTO\s+([A-Za-z_]\w*)/gi)].at(-1);
            add(file, insert?.[1], match[1].split(',').map(column => column.trim()));
        }
        for (const match of text.matchAll(/onConflictDo(?:Update|Nothing)\(\{\s*target:\s*(\[[^\]]*\]|[\w.]+)/g)) {
            const refs = match[1].replace(/[[\]\s]/g, '').split(',').filter(Boolean).map(ref => ref.split('.'));
            const table = schema[refs[0][0]];
            add(file, table && getTableConfig(table).name, refs.map(([name, column]) => schema[name]?.[column]?.name));
        }
    }
    return [...targets.values()];
}

function unpreparableTargets(sqlite) {
    return conflictTargets().flatMap(({ file, table, columns }) => {
        try {
            sqlite.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
                ON CONFLICT (${columns.join(', ')}) DO NOTHING`);
            return [];
        } catch (error) {
            return [`${table}(${columns.join(', ')}) in ${file}: ${error.message}`];
        }
    });
}

// Every key schema.js declares: primary keys, unique columns, unique constraints and full unique indexes.
function declaredUniqueKeys() {
    return Object.values(schema).flatMap(table => {
        const config = getTableConfig(table);
        const names = columns => columns.map(column => column.name);
        return [
            ...config.columns.filter(column => column.primary || column.isUnique).map(column => [column.name]),
            ...config.primaryKeys.map(key => names(key.columns)),
            ...config.uniqueConstraints.map(constraint => names(constraint.columns)),
            ...config.indexes.filter(index => index.config.unique && !index.config.where).map(index => names(index.config.columns))
        ].map(columns => ({ table: config.name, columns }));
    });
}

// Keys an ON CONFLICT target can use: the primary key and every full (non-partial) unique index.
function databaseUniqueKeys(sqlite, table) {
    const normalize = columns => columns.slice().sort().join(',');
    const primaryKey = sqlite.prepare(`PRAGMA table_info("${table}")`).all().filter(column => column.pk).map(column => column.name);
    return [primaryKey, ...sqlite.prepare(`PRAGMA index_list("${table}")`).all()
        .filter(index => index.unique && !index.partial)
        .map(index => sqlite.prepare(`PRAGMA index_info("${index.name}")`).all().map(column => column.name))]
        .map(normalize);
}

describe('upsert conflict targets', () => {
    let tempDir;
    let database;

    beforeEach(() => {
        jest.resetModules();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bytebot-upserts-'));
        process.env.DATABASE_URL = path.join(tempDir, 'sqlite.db');
    });

    afterEach(() => {
        database?.sqlite.close();
        database = null;
        delete process.env.DATABASE_URL;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('the scanner resolves every targeted upsert in src to a table and columns', () => {
        const targets = conflictTargets();
        expect(targets.length).toBeGreaterThan(50);
        expect(targets.filter(({ table, columns }) => !table || columns.some(column => !column))).toEqual([]);
        expect(targets).toEqual(expect.arrayContaining([
            expect.objectContaining({ table: 'activity_logs', columns: ['user_id', 'guild_id', 'activity_date'] }),
            expect.objectContaining({ table: 'voice_master_access', columns: ['guild_id', 'channel_id', 'user_id'] }),
            expect.objectContaining({ table: 'bytepod_user_settings', columns: ['user_id', 'guild_id'] })
        ]));
    });

    test('every upsert target matches a key on a fresh database', async () => {
        database = require('../src/database');
        await database.runMigrations();

        expect(unpreparableTargets(database.sqlite)).toEqual([]);
    });

    test('compatibility repair adds every upsert key to a legacy database and merges duplicate rows', async () => {
        // Old installs whose drizzle migrations failed get every table from the compatibility path.
        const seed = new Database(process.env.DATABASE_URL);
        seed.exec(`
            CREATE TABLE legacy_sentinel (value TEXT NOT NULL);
            CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL, created_at NUMERIC);
            CREATE TABLE activity_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, guild_id TEXT NOT NULL,
                activity_date TEXT NOT NULL, message_count INTEGER DEFAULT 0 NOT NULL, voice_minutes INTEGER DEFAULT 0 NOT NULL,
                commands_run INTEGER DEFAULT 0 NOT NULL, first_activity_time INTEGER, last_activity_time INTEGER, active_hours TEXT,
                unique_commands_used TEXT);
            INSERT INTO activity_logs (user_id, guild_id, activity_date, message_count, voice_minutes, commands_run,
                first_activity_time, last_activity_time, active_hours, unique_commands_used) VALUES
                ('user1', 'guild1', '2026-12-01', 3, 10, 1, 100, 200, '[9,10]', 'not json'),
                ('user1', 'guild1', '2026-12-01', 4, 5, 2, 50, 300, '[10,11]', '["ping","help"]'),
                ('user1', 'guild1', '2026-12-02', 7, 0, 0, 400, 400, 'other day', NULL);
            CREATE TABLE voice_master_access (guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, user_id TEXT NOT NULL,
                effect TEXT NOT NULL, state TEXT DEFAULT 'active' NOT NULL, generation INTEGER DEFAULT 0 NOT NULL, updated_at INTEGER NOT NULL);
            INSERT INTO voice_master_access VALUES
                ('guild1', 'channel1', 'user1', 'permit', 'active', 1, 1),
                ('guild1', 'channel1', 'user1', 'reject', 'active', 2, 2);
            CREATE TABLE activity_streaks (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, guild_id TEXT NOT NULL,
                current_streak INTEGER DEFAULT 0 NOT NULL, longest_streak INTEGER DEFAULT 0 NOT NULL,
                total_active_days INTEGER DEFAULT 0 NOT NULL, last_activity_date TEXT);
            INSERT INTO activity_streaks (user_id, guild_id, current_streak, longest_streak, total_active_days, last_activity_date) VALUES
                ('user1', 'guild1', 9, 30, 40, '2026-11-01'),
                ('user1', 'guild1', 2, 5, 12, '2026-12-01');
        `);
        const record = seed.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
        for (const migration of readMigrationFiles({ migrationsFolder: './drizzle' })) record.run(migration.hash, migration.folderMillis);
        seed.close();

        database = require('../src/database');
        await database.runMigrations();

        expect(unpreparableTargets(database.sqlite)).toEqual([]);
        const sorted = json => JSON.parse(json).sort();
        expect(database.sqlite.prepare(`
            SELECT activity_date, message_count, voice_minutes, commands_run, first_activity_time, last_activity_time,
                active_hours, unique_commands_used
            FROM activity_logs ORDER BY activity_date
        `).all().map(row => row.activity_date === '2026-12-01'
            ? { ...row, active_hours: sorted(row.active_hours), unique_commands_used: sorted(row.unique_commands_used) }
            : row)).toEqual([
            // Duplicate days keep the union of every valid JSON array; unparsable values are dropped.
            { activity_date: '2026-12-01', message_count: 7, voice_minutes: 15, commands_run: 3,
                first_activity_time: 50, last_activity_time: 300, active_hours: [10, 11, 9], unique_commands_used: ['help', 'ping'] },
            { activity_date: '2026-12-02', message_count: 7, voice_minutes: 0, commands_run: 0,
                first_activity_time: 400, last_activity_time: 400, active_hours: 'other day', unique_commands_used: null }
        ]);
        expect(database.sqlite.prepare('SELECT effect, generation FROM voice_master_access').all())
            .toEqual([{ effect: 'reject', generation: 2 }]);
        expect(database.sqlite.prepare(`
            SELECT current_streak, longest_streak, total_active_days, last_activity_date FROM activity_streaks
        `).all()).toEqual([{ current_streak: 2, longest_streak: 30, total_active_days: 40, last_activity_date: '2026-12-01' }]);

        const upsert = database.sqlite.prepare(`
            INSERT INTO activity_logs (user_id, guild_id, activity_date, message_count) VALUES ('user1', 'guild1', '2026-12-01', 1)
            ON CONFLICT (user_id, guild_id, activity_date) DO UPDATE SET message_count = message_count + 1
        `);
        upsert.run();
        expect(database.sqlite.prepare(`SELECT COUNT(*) AS rows, SUM(message_count) AS messages FROM activity_logs
            WHERE activity_date = '2026-12-01'`).get()).toEqual({ rows: 1, messages: 8 });

        // A restart must find the repaired keys and leave them alone.
        database.sqlite.close();
        jest.resetModules();
        database = require('../src/database');
        await database.runMigrations();
        expect(unpreparableTargets(database.sqlite)).toEqual([]);
    });

    async function bootLegacy(setup = '') {
        const seed = new Database(process.env.DATABASE_URL);
        seed.exec(`
            CREATE TABLE legacy_sentinel (value TEXT NOT NULL);
            CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL, created_at NUMERIC);
            ${setup}
        `);
        const record = seed.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
        for (const migration of readMigrationFiles({ migrationsFolder: './drizzle' })) record.run(migration.hash, migration.folderMillis);
        seed.close();
        database = require('../src/database');
        await database.runMigrations();
        return database.sqlite;
    }

    test('legacy repair gives every table the unique keys schema.js declares', async () => {
        const sqlite = await bootLegacy();
        const missing = declaredUniqueKeys().filter(({ table, columns }) =>
            !databaseUniqueKeys(sqlite, table).includes(columns.slice().sort().join(',')));

        // Legacy installs keep the original partial ticket channel index; no upsert targets it.
        expect(missing).toEqual([{ table: 'tickets', columns: ['channel_id'] }]);
        expect(sqlite.prepare("SELECT partial FROM pragma_index_list('tickets') WHERE name = 'tickets_channel_unique'").get())
            .toEqual({ partial: 1 });
    });

    test.each([
        ['activity_achievements', "(user_id, guild_id, achievement_id, points) VALUES ('user1', 'guild1', 'first_message', 5)"],
        ['moderation_staff_roles', "(guild_id, role_id) VALUES ('guild1', 'role1')"],
        ['command_access_rules', "(guild_id, command_path, effect, scope_type, scope_id) VALUES ('guild1', 'mod ban', 'deny', 'role', 'role1')"],
        ['fake_permissions', "(guild_id, role_id, permission) VALUES ('guild1', 'role1', 'BanMembers')"],
        ['denied_role_permissions', "(guild_id, permission) VALUES ('guild1', 'Administrator')"],
        ['protected_targets', "(guild_id, target_type, target_id) VALUES ('guild1', 'member', 'user1')"]
    ])('targetless conflict handling ignores a repeated %s insert after legacy repair', async (table, values) => {
        const sqlite = await bootLegacy();
        const insert = sqlite.prepare(`INSERT INTO ${table} ${values} ON CONFLICT DO NOTHING`);

        expect(insert.run().changes).toBe(1);
        expect(insert.run().changes).toBe(0);
        expect(sqlite.prepare(`INSERT OR IGNORE INTO ${table} ${values}`).run().changes).toBe(0);
    });

    test.each([
        ['0000', `CREATE TABLE bytepod_user_settings (user_id TEXT PRIMARY KEY NOT NULL, auto_lock INTEGER DEFAULT false);
            INSERT INTO bytepod_user_settings VALUES ('user1', 1);`, []],
        ['0009', `CREATE TABLE bytepod_user_settings (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, user_id TEXT NOT NULL,
                guild_id TEXT NOT NULL, auto_lock INTEGER DEFAULT false);
            CREATE UNIQUE INDEX bytepod_user_settings_user_id_guild_id_unique ON bytepod_user_settings (user_id, guild_id);
            INSERT INTO bytepod_user_settings (user_id, guild_id, auto_lock) VALUES ('user1', 'guild1', 1);`,
        [{ user_id: 'user1', guild_id: 'guild1', auto_lock: 1, summary_enabled: 0, pod_name_style: 'username' }]],
        ['0009 with compatibility columns and duplicates', `CREATE TABLE bytepod_user_settings (id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT, guild_id TEXT, auto_lock INTEGER, summary_enabled INTEGER, pod_name_style TEXT);
            INSERT INTO bytepod_user_settings (user_id, guild_id, auto_lock, summary_enabled, pod_name_style) VALUES
                ('user1', 'guild1', 0, 0, 'username'), ('user1', 'guild1', 1, 1, 'random'), (NULL, 'guild1', 1, 1, 'random');`,
        [{ user_id: 'user1', guild_id: 'guild1', auto_lock: 1, summary_enabled: 1, pod_name_style: 'random' }]],
        ['0010', `CREATE TABLE bytepod_user_settings (user_id TEXT NOT NULL, guild_id TEXT NOT NULL, auto_lock INTEGER DEFAULT false,
                PRIMARY KEY(user_id, guild_id));
            INSERT INTO bytepod_user_settings VALUES ('user1', 'guild1', 1);`,
        [{ user_id: 'user1', guild_id: 'guild1', auto_lock: 1, summary_enabled: 0, pod_name_style: 'username' }]]
    ])('bytepod_user_settings from the %s shape accepts one user\'s settings in two guilds', async (shape, setup, repaired) => {
        const sqlite = await bootLegacy(setup);
        const rows = () => sqlite.prepare(`SELECT user_id, guild_id, auto_lock, summary_enabled, pod_name_style
            FROM bytepod_user_settings ORDER BY guild_id`).all();
        expect(rows()).toEqual(repaired);

        const upsert = sqlite.prepare(`INSERT INTO bytepod_user_settings (user_id, guild_id, summary_enabled) VALUES ('user1', ?, 1)
            ON CONFLICT (user_id, guild_id) DO UPDATE SET summary_enabled = excluded.summary_enabled`);
        upsert.run('guild1');
        upsert.run('guild2');
        expect(rows().map(row => [row.guild_id, row.summary_enabled])).toEqual([['guild1', 1], ['guild2', 1]]);
    });

    test('merges keep the newest row by generation then updated_at, not by insertion order', async () => {
        const sqlite = await bootLegacy(`
            CREATE TABLE voice_master_access (guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, user_id TEXT NOT NULL,
                effect TEXT NOT NULL, state TEXT DEFAULT 'active' NOT NULL, generation INTEGER DEFAULT 0 NOT NULL, updated_at INTEGER NOT NULL);
            INSERT INTO voice_master_access VALUES
                ('guild1', 'channel1', 'user1', 'reject', 'active', 9, 100),
                ('guild1', 'channel1', 'user1', 'permit', 'pending', 8, 200),
                ('guild1', 'channel2', 'user1', 'reject', 'active', 5, 300),
                ('guild1', 'channel2', 'user1', 'permit', 'active', 5, 200);
        `);

        expect(sqlite.prepare('SELECT channel_id, effect, generation FROM voice_master_access ORDER BY channel_id').all()).toEqual([
            { channel_id: 'channel1', effect: 'reject', generation: 9 },
            { channel_id: 'channel2', effect: 'reject', generation: 5 }
        ]);
    });

    test('a partial unique index does not count as the upsert key', async () => {
        const sqlite = await bootLegacy(`
            CREATE TABLE forced_nicknames (guild_id TEXT, user_id TEXT, nickname TEXT, updated_at INTEGER);
            CREATE UNIQUE INDEX forced_nicknames_partial ON forced_nicknames (guild_id, user_id) WHERE nickname IS NOT NULL;
        `);

        expect(() => sqlite.prepare(`INSERT INTO forced_nicknames (guild_id, user_id, nickname, updated_at) VALUES (?, ?, ?, ?)
            ON CONFLICT (guild_id, user_id) DO UPDATE SET nickname = excluded.nickname`)).not.toThrow();
    });

    test('a reversed composite primary key on a WITHOUT ROWID table is recognised', async () => {
        const sqlite = await bootLegacy(`
            CREATE TABLE uwu_lock_members (user_id TEXT NOT NULL, guild_id TEXT NOT NULL, state TEXT NOT NULL,
                PRIMARY KEY (user_id, guild_id)) WITHOUT ROWID;
            INSERT INTO uwu_lock_members VALUES ('user1', 'guild1', 'locked');
        `);

        expect(sqlite.prepare('PRAGMA index_list(uwu_lock_members)').all().map(index => index.origin)).toEqual(['pk']);
        expect(sqlite.prepare('SELECT user_id, guild_id, state FROM uwu_lock_members').all())
            .toEqual([{ user_id: 'user1', guild_id: 'guild1', state: 'locked' }]);
    });

    test('duplicates in a WITHOUT ROWID table merge by primary key instead of rowid', async () => {
        const sqlite = await bootLegacy(`
            CREATE TABLE voice_master_access (guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, user_id TEXT NOT NULL,
                effect TEXT NOT NULL, state TEXT DEFAULT 'active' NOT NULL, generation INTEGER DEFAULT 0 NOT NULL, updated_at INTEGER NOT NULL,
                PRIMARY KEY (guild_id, channel_id, user_id, effect)) WITHOUT ROWID;
            INSERT INTO voice_master_access VALUES
                ('guild1', 'channel1', 'user1', 'reject', 'active', 9, 100),
                ('guild1', 'channel1', 'user1', 'permit', 'pending', 8, 200);
        `);

        expect(sqlite.prepare('SELECT effect, generation FROM voice_master_access').all()).toEqual([{ effect: 'reject', generation: 9 }]);
    });

    test('a nonunique index holding the generated name does not block the unique key', async () => {
        const sqlite = await bootLegacy(`
            CREATE TABLE forced_nicknames (guild_id TEXT, user_id TEXT, nickname TEXT, updated_at INTEGER);
            CREATE INDEX forced_nicknames_guild_target_unique ON forced_nicknames (guild_id);
        `);

        expect(databaseUniqueKeys(sqlite, 'forced_nicknames')).toContain('guild_id,user_id');
        expect(sqlite.prepare("SELECT \"unique\" FROM pragma_index_list('forced_nicknames') WHERE name = 'forced_nicknames_guild_target_unique'")
            .get()).toEqual({ unique: 0 });
    });

    test('merging large legacy tables stays fast', async () => {
        // 3,000 duplicate pairs plus one 3,000-row group, all aggregated.
        const rows = Array.from({ length: 9000 }, (_, index) => index < 6000
            ? `('user${index % 3000}', 'guild1', '2026-12-01', 1, '[${index % 24}]')`
            : `('busy', 'guild1', '2026-12-01', 1, '[${index % 24}]')`);
        const started = Date.now();
        const sqlite = await bootLegacy(`
            CREATE TABLE activity_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, guild_id TEXT NOT NULL,
                activity_date TEXT NOT NULL, message_count INTEGER DEFAULT 0 NOT NULL, active_hours TEXT);
            INSERT INTO activity_logs (user_id, guild_id, activity_date, message_count, active_hours) VALUES ${rows.join(', ')};
        `);

        expect(sqlite.prepare('SELECT COUNT(*) AS rows, SUM(message_count) AS messages FROM activity_logs').get())
            .toEqual({ rows: 3001, messages: 9000 });
        expect(JSON.parse(sqlite.prepare("SELECT active_hours FROM activity_logs WHERE user_id = 'busy'").get().active_hours))
            .toHaveLength(24);
        // About 0.3s with one ranking pass; per-row correlated scans took tens of seconds at this size.
        expect(Date.now() - started).toBeLessThan(5000);
    });

    // Duplicate warnings must reach the log even with database logging turned off.
    function captureWarnings() {
        const config = require('../src/utils/config');
        config.logging = { ...config.logging, database: false };
        return jest.spyOn(require('../src/utils/logger'), 'warn').mockImplementation(() => {});
    }
    const warned = (warn, text) => warn.mock.calls.some(([message]) => message.includes(text));

    test('duplicate records are kept with their dependents and only that key is skipped', async () => {
        const warn = captureWarnings();
        const sqlite = await bootLegacy(`
            CREATE TABLE economy_gangs (id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, name TEXT NOT NULL, owner_id TEXT NOT NULL,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            CREATE TABLE economy_gang_members (guild_id TEXT NOT NULL,
                gang_id TEXT NOT NULL REFERENCES economy_gangs(id) ON DELETE CASCADE, user_id TEXT NOT NULL, role TEXT NOT NULL,
                joined_at INTEGER NOT NULL, PRIMARY KEY (guild_id, user_id));
            CREATE TABLE economy_gang_invites (id TEXT PRIMARY KEY, guild_id TEXT NOT NULL,
                gang_id TEXT REFERENCES economy_gangs(id) ON DELETE SET NULL, inviter_id TEXT NOT NULL, invitee_id TEXT NOT NULL,
                status TEXT DEFAULT 'pending' NOT NULL, nonce TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
            INSERT INTO economy_gangs VALUES ('gang1', 'guild1', 'Crew', 'user1', 1, 1), ('gang2', 'guild1', 'Crew', 'user2', 2, 2);
            INSERT INTO economy_gang_members VALUES ('guild1', 'gang1', 'user1', 'owner', 1), ('guild1', 'gang2', 'user2', 'owner', 2);
            INSERT INTO economy_gang_invites (id, guild_id, gang_id, inviter_id, invitee_id, nonce, created_at, expires_at)
                VALUES ('invite1', 'guild1', 'gang1', 'user1', 'user3', 'n', 1, 9);
            CREATE TABLE giveaways (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL,
                message_id TEXT, host_id TEXT NOT NULL, prize TEXT NOT NULL, winner_count INTEGER NOT NULL, ends_at INTEGER NOT NULL,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            CREATE TABLE giveaway_entries (giveaway_id INTEGER NOT NULL, user_id TEXT NOT NULL, entries INTEGER DEFAULT 1 NOT NULL,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            INSERT INTO giveaways (guild_id, channel_id, message_id, host_id, prize, winner_count, ends_at, created_at, updated_at) VALUES
                ('guild1', 'channel1', 'message1', 'host1', 'Nitro', 1, 9, 1, 1),
                ('guild1', 'channel1', 'message1', 'host1', 'Badge', 1, 9, 2, 2);
            INSERT INTO giveaway_entries VALUES (1, 'user1', 1, 1, 1), (2, 'user2', 1, 2, 2);
            CREATE TABLE honeypot_config (guild_id TEXT PRIMARY KEY, channel_id TEXT, enabled INTEGER DEFAULT 0 NOT NULL);
            INSERT INTO honeypot_config VALUES ('guild1', 'trap', 1), ('guild2', 'trap', 1);
        `);

        expect(sqlite.prepare('SELECT g.id, m.user_id FROM economy_gangs g JOIN economy_gang_members m ON m.gang_id = g.id ORDER BY g.id').all())
            .toEqual([{ id: 'gang1', user_id: 'user1' }, { id: 'gang2', user_id: 'user2' }]);
        expect(sqlite.prepare('SELECT gang_id FROM economy_gang_invites').get()).toEqual({ gang_id: 'gang1' });
        expect(sqlite.prepare('SELECT g.prize, e.user_id FROM giveaways g JOIN giveaway_entries e ON e.giveaway_id = g.id ORDER BY g.id').all())
            .toEqual([{ prize: 'Nitro', user_id: 'user1' }, { prize: 'Badge', user_id: 'user2' }]);
        expect(sqlite.prepare('SELECT guild_id FROM honeypot_config ORDER BY guild_id').all())
            .toEqual([{ guild_id: 'guild1' }, { guild_id: 'guild2' }]);
        expect(warned(warn, 'Kept 1 duplicate rows in economy_gangs(guild_id, name)')).toBe(true);
        expect(warned(warn, 'Kept 1 duplicate rows in giveaways(message_id)')).toBe(true);
        expect(warned(warn, 'Kept 1 duplicate rows in honeypot_config(channel_id)')).toBe(true);
        // The rest of the repair still ran.
        expect(databaseUniqueKeys(sqlite, 'activity_logs')).toContain('activity_date,guild_id,user_id');
    });

    test('a mergeable table that another table references by foreign key keeps its duplicates', async () => {
        const warn = captureWarnings();
        const sqlite = await bootLegacy(`
            CREATE TABLE birthdays (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, guild_id TEXT NOT NULL,
                month INTEGER NOT NULL, day INTEGER NOT NULL);
            CREATE TABLE birthday_cards (birthday_id INTEGER NOT NULL REFERENCES birthdays(id) ON DELETE CASCADE, note TEXT);
            INSERT INTO birthdays (user_id, guild_id, month, day) VALUES ('user1', 'guild1', 1, 2), ('user1', 'guild1', 3, 4);
            INSERT INTO birthday_cards VALUES (1, 'first'), (2, 'second');
        `);

        expect(sqlite.prepare('SELECT COUNT(*) AS count FROM birthday_cards').get()).toEqual({ count: 2 });
        expect(sqlite.prepare('SELECT COUNT(*) AS count FROM birthdays').get()).toEqual({ count: 2 });
        expect(warned(warn, 'Kept 1 duplicate rows in birthdays(user_id, guild_id)')).toBe(true);
    });

    test('duplicate case numbers and a reward role at two levels boot with a warning and keep every row', async () => {
        const warn = captureWarnings();
        const sqlite = await bootLegacy(`
            CREATE TABLE moderation_cases (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, case_number INTEGER NOT NULL,
                target_id TEXT NOT NULL, executor_id TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            INSERT INTO moderation_cases (guild_id, case_number, target_id, executor_id, action, status, created_at, updated_at) VALUES
                ('guild1', 1, 'user1', 'mod1', 'warn', 'active', 1, 1), ('guild1', 1, 'user2', 'mod1', 'ban', 'active', 2, 2);
            CREATE TABLE level_role_rewards (guild_id TEXT NOT NULL, level INTEGER NOT NULL, role_id TEXT NOT NULL, created_at INTEGER NOT NULL,
                PRIMARY KEY (guild_id, level));
            INSERT INTO level_role_rewards VALUES ('guild1', 5, 'role1', 1), ('guild1', 10, 'role1', 2);
            CREATE TABLE tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, number INTEGER NOT NULL, channel_id TEXT);
            INSERT INTO tickets (guild_id, number, channel_id) VALUES ('guild1', 1, NULL), ('guild1', 2, NULL), ('guild1', 3, 'channel1');
        `);

        expect(sqlite.prepare('SELECT target_id FROM moderation_cases ORDER BY id').all()).toEqual([{ target_id: 'user1' }, { target_id: 'user2' }]);
        expect(sqlite.prepare('SELECT level FROM level_role_rewards ORDER BY level').all()).toEqual([{ level: 5 }, { level: 10 }]);
        expect(sqlite.prepare('SELECT COUNT(*) AS count FROM tickets').get()).toEqual({ count: 3 });
        expect(warned(warn, 'Kept 1 duplicate rows in moderation_cases(guild_id, case_number)')).toBe(true);
        expect(warned(warn, 'Kept 1 duplicate rows in level_role_rewards(guild_id, role_id)')).toBe(true);
        // Only the original partial channel index; no full channel_id key that NULL-channel tickets could trip.
        expect(sqlite.prepare("SELECT name, partial FROM pragma_index_list('tickets') WHERE name LIKE '%channel%'").all())
            .toEqual([{ name: 'tickets_channel_unique', partial: 1 }]);
    });

    test('survivors and earliest timestamps compare quoted ISO text and numeric timestamps by time', async () => {
        const sqlite = await bootLegacy(`
            CREATE TABLE activity_streaks (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, guild_id TEXT NOT NULL,
                current_streak INTEGER DEFAULT 0 NOT NULL, longest_streak INTEGER DEFAULT 0 NOT NULL,
                total_active_days INTEGER DEFAULT 0 NOT NULL, created_at INTEGER, updated_at INTEGER);
            -- 0011 stored quoted ISO text; later writes store Unix seconds (1780000000 is 2026-05-28).
            INSERT INTO activity_streaks (user_id, guild_id, current_streak, longest_streak, total_active_days, updated_at) VALUES
                ('user1', 'guild1', 20, 20, 50, 1780000000),
                ('user1', 'guild1', 1, 5, 10, '"2026-01-02T22:29:33.684Z"');
            CREATE TABLE activity_achievements (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, guild_id TEXT NOT NULL,
                achievement_id TEXT NOT NULL, notified INTEGER DEFAULT 0 NOT NULL, points INTEGER DEFAULT 0 NOT NULL, earned_at INTEGER);
            INSERT INTO activity_achievements (user_id, guild_id, achievement_id, earned_at) VALUES
                ('user1', 'guild1', 'streak_7', '"2025-12-26T21:14:16.517Z"'),
                ('user1', 'guild1', 'streak_7', 1780000000);
        `);

        expect(sqlite.prepare('SELECT current_streak, longest_streak FROM activity_streaks').all())
            .toEqual([{ current_streak: 20, longest_streak: 20 }]);
        expect(sqlite.prepare('SELECT earned_at FROM activity_achievements').all())
            .toEqual([{ earned_at: '"2025-12-26T21:14:16.517Z"' }]);
    });

    test('a merged starboard message keeps the newest row\'s own star count', async () => {
        const sqlite = await bootLegacy(`
            CREATE TABLE starboard_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL,
                original_message_id TEXT NOT NULL, original_channel_id TEXT NOT NULL, author_id TEXT NOT NULL,
                star_count INTEGER DEFAULT 0 NOT NULL, posted_at INTEGER NOT NULL);
            INSERT INTO starboard_messages (guild_id, original_message_id, original_channel_id, author_id, star_count, posted_at) VALUES
                ('guild1', 'message1', 'channel1', 'user1', 9, 1), ('guild1', 'message1', 'channel1', 'user1', 2, 2);
        `);

        expect(sqlite.prepare('SELECT star_count FROM starboard_messages').all()).toEqual([{ star_count: 2 }]);
    });

    test('guild-less BytePod settings keep applying in every known guild without overriding per-guild rows', async () => {
        const sqlite = await bootLegacy(`
            CREATE TABLE guilds (id TEXT PRIMARY KEY);
            INSERT INTO guilds VALUES ('guild1'), ('guild2');
            CREATE TABLE bytepods (channel_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, owner_id TEXT NOT NULL);
            INSERT INTO bytepods VALUES ('pod1', 'guild3', 'user1');
            CREATE TABLE bytepod_user_settings (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, guild_id TEXT,
                auto_lock INTEGER, summary_enabled INTEGER, pod_name_style TEXT);
            INSERT INTO bytepod_user_settings (user_id, guild_id, auto_lock, summary_enabled, pod_name_style) VALUES
                ('user1', NULL, 1, 1, 'random'), ('user1', 'guild1', 0, 0, 'username'), ('user2', NULL, 1, 0, 'username');
        `);

        expect(sqlite.prepare(`SELECT user_id, guild_id, auto_lock, summary_enabled, pod_name_style FROM bytepod_user_settings
            ORDER BY user_id, guild_id`).all()).toEqual([
            { user_id: 'user1', guild_id: 'guild1', auto_lock: 0, summary_enabled: 0, pod_name_style: 'username' },
            { user_id: 'user1', guild_id: 'guild2', auto_lock: 1, summary_enabled: 1, pod_name_style: 'random' },
            { user_id: 'user1', guild_id: 'guild3', auto_lock: 1, summary_enabled: 1, pod_name_style: 'random' },
            { user_id: 'user2', guild_id: 'guild1', auto_lock: 1, summary_enabled: 0, pod_name_style: 'username' },
            { user_id: 'user2', guild_id: 'guild2', auto_lock: 1, summary_enabled: 0, pod_name_style: 'username' },
            { user_id: 'user2', guild_id: 'guild3', auto_lock: 1, summary_enabled: 0, pod_name_style: 'username' }
        ]);
    });

    test('a 0000-shape BytePod preference applies in every known guild', async () => {
        const sqlite = await bootLegacy(`
            CREATE TABLE guilds (id TEXT PRIMARY KEY);
            INSERT INTO guilds VALUES ('guild1'), ('guild2');
            CREATE TABLE bytepod_user_settings (user_id TEXT PRIMARY KEY NOT NULL, auto_lock INTEGER DEFAULT false);
            INSERT INTO bytepod_user_settings VALUES ('user1', 1);
        `);

        expect(sqlite.prepare('SELECT guild_id, auto_lock FROM bytepod_user_settings ORDER BY guild_id').all())
            .toEqual([{ guild_id: 'guild1', auto_lock: 1 }, { guild_id: 'guild2', auto_lock: 1 }]);
    });

    test('a WITHOUT ROWID BytePod settings table rebuilds by data recency', async () => {
        const sqlite = await bootLegacy(`
            CREATE TABLE bytepod_user_settings (user_id TEXT NOT NULL, guild_id TEXT NOT NULL, auto_lock INTEGER NOT NULL,
                updated_at INTEGER, PRIMARY KEY (user_id, guild_id, auto_lock)) WITHOUT ROWID;
            INSERT INTO bytepod_user_settings VALUES ('user1', 'guild1', 0, 1780000000), ('user1', 'guild1', 1, '"2026-01-02T22:29:33.684Z"');
        `);

        expect(sqlite.prepare('SELECT user_id, guild_id, auto_lock FROM bytepod_user_settings').all())
            .toEqual([{ user_id: 'user1', guild_id: 'guild1', auto_lock: 0 }]);
    });
});
