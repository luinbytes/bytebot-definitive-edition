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


    function seedLegacy(setup = '') {
        // Old installs whose drizzle migrations failed get every table from the compatibility path.
        const seed = new Database(process.env.DATABASE_URL);
        seed.exec(`
            CREATE TABLE legacy_sentinel (value TEXT NOT NULL);
            CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL, created_at NUMERIC);
            ${setup}
        `);
        const record = seed.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
        for (const migration of readMigrationFiles({ migrationsFolder: './drizzle/legacy' })) record.run(migration.hash, migration.folderMillis);
        return seed;
    }

    async function boot() {
        database = require('../src/database');
        await database.runMigrations();
        return database.sqlite;
    }

    async function bootLegacy(setup = '') {
        seedLegacy(setup).close();
        return boot();
    }

    async function reboot() {
        database.sqlite.close();
        jest.resetModules();
        return boot();
    }

    // Warnings must reach the log even with database logging turned off.
    function captureWarnings() {
        const config = require('../src/utils/config');
        config.logging = { ...config.logging, database: false };
        return jest.spyOn(require('../src/utils/logger'), 'warn').mockImplementation(() => {});
    }
    const warned = (warn, text) => warn.mock.calls.some(([message]) => message.includes(text));
    const skippedKey = (key, groups) => `Unique key ${key} not added (${groups} duplicate key groups`;
    const keptSettings = 'Kept the legacy bytepod_user_settings table unchanged';

    // Every stored value with its type (quote() keeps integer, real, text and blob apart), in a stable order.
    function snapshot(sqlite, table, columns = sqlite.prepare(`PRAGMA table_info("${table}")`).all().map(column => column.name)) {
        const values = columns.map(column => `quote("${column}") AS "${column}"`).join(', ');
        return { columns, rows: sqlite.prepare(`SELECT ${values} FROM "${table}" ORDER BY ${columns.map((_, i) => i + 1).join(', ')}`).all() };
    }
    const indexes = sqlite => sqlite.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' ORDER BY name").all();

    // Boots a legacy database and checks every listed table still holds exactly the rows it was seeded with.
    async function bootKeepingRows(setup, tables) {
        const seed = seedLegacy(setup);
        const before = tables.map(table => snapshot(seed, table));
        seed.close();
        const sqlite = await boot();
        tables.forEach((table, index) => expect(snapshot(sqlite, table, before[index].columns)).toEqual(before[index]));
        return sqlite;
    }

    test('a clean legacy database gets every upsert key and keeps it across restarts', async () => {
        const sqlite = await bootLegacy();
        expect(unpreparableTargets(sqlite)).toEqual([]);
        const repaired = indexes(sqlite);

        const restarted = await reboot();
        expect(indexes(restarted)).toEqual(repaired);
        expect(unpreparableTargets(restarted)).toEqual([]);
    });

    test('legacy repair gives every table the unique keys schema.js declares', async () => {
        const sqlite = await bootLegacy();
        const missing = declaredUniqueKeys().filter(({ table, columns }) =>
            !databaseUniqueKeys(sqlite, table).includes(columns.slice().sort().join(',')));

        // Legacy installs keep the original partial ticket channel index, and the baseline adds the declared key.
        expect(missing).toEqual([]);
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

    test('duplicate rows on a key are kept byte-identical with a warning, and a restart changes nothing', async () => {
        const tables = ['activity_logs', 'voice_master_access', 'activity_streaks'];
        let warn = captureWarnings();
        let sqlite = await bootKeepingRows(`
            CREATE TABLE activity_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, guild_id TEXT,
                activity_date TEXT NOT NULL, message_count INTEGER DEFAULT 0 NOT NULL, first_activity_time INTEGER, active_hours TEXT);
            INSERT INTO activity_logs (user_id, guild_id, activity_date, message_count, first_activity_time, active_hours) VALUES
                ('user1', 'guild1', '2026-12-01', 3, '"2026-01-02T22:29:33.684Z"', '[9,10]'),
                ('user1', 'guild1', '2026-12-01', 4, 1780000000, 'not json'),
                ('user1', 'guild1', '2026-12-02', 7, 2.5, x'00ff'),
                ('user1', NULL, '2026-12-01', 1, NULL, NULL);
            CREATE TABLE voice_master_access (guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, user_id TEXT NOT NULL,
                effect TEXT NOT NULL, generation INTEGER DEFAULT 0 NOT NULL, updated_at INTEGER NOT NULL,
                PRIMARY KEY (guild_id, channel_id, user_id, effect)) WITHOUT ROWID;
            INSERT INTO voice_master_access VALUES ('guild1', 'channel1', 'user1', 'reject', 9, 100),
                ('guild1', 'channel1', 'user1', 'permit', 8, 200), ('guild1', 'channel2', 'user1', 'permit', 1, 1);
            CREATE TABLE activity_streaks (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, guild_id TEXT NOT NULL,
                current_streak INTEGER DEFAULT 0 NOT NULL, longest_streak INTEGER DEFAULT 0 NOT NULL);
            INSERT INTO activity_streaks (user_id, guild_id, current_streak, longest_streak) VALUES
                ('user1', 'guild1', 9, 30), ('user1', 'guild1', 2, 5), ('user2', 'guild1', 1, 1), ('user2', 'guild1', 1, 1);
        `, tables);

        // NULL keys never collide, so only one activity_logs group counts.
        expect(warned(warn, skippedKey('activity_logs(user_id, guild_id, activity_date)', 1))).toBe(true);
        expect(warned(warn, skippedKey('voice_master_access(guild_id, channel_id, user_id)', 1))).toBe(true);
        expect(warned(warn, skippedKey('activity_streaks(user_id, guild_id)', 2))).toBe(true);
        // The rest of the repair still ran: only upserts on the skipped keys fail.
        expect(unpreparableTargets(sqlite).filter(target => !/^(activity_logs|voice_master_access|activity_streaks)\(/.test(target)))
            .toEqual([]);
        const repaired = indexes(sqlite);
        const contents = tables.map(table => snapshot(sqlite, table));

        database.sqlite.close();
        jest.resetModules();
        warn = captureWarnings();
        sqlite = await boot();
        expect(indexes(sqlite)).toEqual(repaired);
        tables.forEach((table, index) => expect(snapshot(sqlite, table)).toEqual(contents[index]));
        expect(warned(warn, skippedKey('activity_streaks(user_id, guild_id)', 2))).toBe(true);
    });

    test('duplicate hardbans keep both the active and the removing case', async () => {
        const warn = captureWarnings();
        await bootKeepingRows(`
            CREATE TABLE moderation_hardbans (guild_id TEXT NOT NULL, user_id TEXT NOT NULL, case_number INTEGER NOT NULL,
                reason TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL);
            INSERT INTO moderation_hardbans VALUES ('guild1', 'user1', 7, 'raid', 'active', 1),
                ('guild1', 'user1', 8, NULL, 'removing', 2);
        `, ['moderation_hardbans']);

        expect(warned(warn, skippedKey('moderation_hardbans(guild_id, user_id)', 1))).toBe(true);
    });

    test.each([
        ['an explicit id', `CREATE TABLE birthdays (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, guild_id TEXT NOT NULL,
                month INTEGER NOT NULL, day INTEGER NOT NULL);
            INSERT INTO birthdays VALUES (5, 'user1', 'guild1', 1, 2), (9, 'user1', 'guild1', 3, 4), (12, 'user2', 'guild1', 5, 6);`],
        ['a column shadowing rowid', `CREATE TABLE birthdays (rowid TEXT, user_id TEXT NOT NULL, guild_id TEXT NOT NULL,
                month INTEGER NOT NULL, day INTEGER NOT NULL);
            INSERT INTO birthdays VALUES ('b', 'user1', 'guild1', 1, 2), ('a', 'user1', 'guild1', 3, 4), ('a', 'user2', 'guild1', 5, 6);`]
    ])('duplicate birthdays with %s are all kept', async (_, setup) => {
        const warn = captureWarnings();
        await bootKeepingRows(`${setup}
            CREATE TABLE birthday_cards (birthday_id INTEGER NOT NULL, note TEXT);
            INSERT INTO birthday_cards VALUES (5, 'first'), (9, 'second');`, ['birthdays', 'birthday_cards']);

        expect(warned(warn, skippedKey('birthdays(user_id, guild_id)', 1))).toBe(true);
    });

    test('legacy activity logs whose CHECK constraint rejects summed counters boot with duplicates intact', async () => {
        const warn = captureWarnings();
        await bootKeepingRows(`
            CREATE TABLE activity_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, guild_id TEXT NOT NULL,
                activity_date TEXT NOT NULL, message_count INTEGER DEFAULT 0 NOT NULL CHECK (message_count < 5));
            INSERT INTO activity_logs (user_id, guild_id, activity_date, message_count) VALUES
                ('user1', 'guild1', '2026-12-01', 3), ('user1', 'guild1', '2026-12-01', 4);
        `, ['activity_logs']);

        expect(warned(warn, skippedKey('activity_logs(user_id, guild_id, activity_date)', 1))).toBe(true);
    });

    test('rows that a partial forced nickname index allows boot with every row kept', async () => {
        const warn = captureWarnings();
        const sqlite = await bootKeepingRows(`
            CREATE TABLE forced_nicknames (guild_id TEXT, user_id TEXT, nickname TEXT, updated_at INTEGER);
            CREATE UNIQUE INDEX forced_nicknames_partial ON forced_nicknames (guild_id, user_id) WHERE nickname IS NOT NULL;
            INSERT INTO forced_nicknames VALUES ('guild1', 'user1', NULL, 1), ('guild1', 'user1', NULL, 2), ('guild1', 'user2', 'nick', 3);
        `, ['forced_nicknames']);

        expect(warned(warn, skippedKey('forced_nicknames(guild_id, user_id)', 1))).toBe(true);
        expect(sqlite.prepare("SELECT name FROM pragma_index_list('forced_nicknames')").all()).toEqual([{ name: 'forced_nicknames_partial' }]);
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

        // Repair adds no key of its own; only the primary key and the baseline's declared indexes remain.
        const declared = [...fs.readFileSync(path.join(__dirname, '../drizzle/0000_baseline.sql'), 'utf8')
            .matchAll(/INDEX `([^`]+)` ON `uwu_lock_members`/g)].map(match => match[1]);
        expect(sqlite.prepare('PRAGMA index_list(uwu_lock_members)').all()
            .filter(index => index.origin !== 'pk').map(index => index.name).sort()).toEqual(declared.sort());
        expect(sqlite.prepare('SELECT user_id, guild_id, state FROM uwu_lock_members').all())
            .toEqual([{ user_id: 'user1', guild_id: 'guild1', state: 'locked' }]);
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

    test('duplicate records are kept with their dependents and only that key is skipped', async () => {
        const warn = captureWarnings();
        const sqlite = await bootKeepingRows(`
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
            CREATE TABLE starboard_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL,
                original_message_id TEXT NOT NULL, original_channel_id TEXT NOT NULL, author_id TEXT NOT NULL,
                star_count INTEGER DEFAULT 0 NOT NULL, posted_at INTEGER NOT NULL);
            INSERT INTO starboard_messages (guild_id, original_message_id, original_channel_id, author_id, star_count, posted_at) VALUES
                ('guild1', 'message1', 'channel1', 'user1', 9, 1), ('guild1', 'message1', 'channel1', 'user1', 2, 2);
        `, ['economy_gangs', 'economy_gang_members', 'economy_gang_invites', 'giveaways', 'giveaway_entries', 'honeypot_config',
            'starboard_messages']);

        expect(warned(warn, skippedKey('economy_gangs(guild_id, name)', 1))).toBe(true);
        expect(warned(warn, skippedKey('giveaways(message_id)', 1))).toBe(true);
        expect(warned(warn, skippedKey('honeypot_config(channel_id)', 1))).toBe(true);
        expect(warned(warn, skippedKey('starboard_messages(original_message_id)', 1))).toBe(true);
        expect(databaseUniqueKeys(sqlite, 'activity_logs')).toContain('activity_date,guild_id,user_id');
    });

    test('duplicate case numbers and a reward role at two levels boot with a warning and keep every row', async () => {
        const warn = captureWarnings();
        const sqlite = await bootKeepingRows(`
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
        `, ['moderation_cases', 'level_role_rewards', 'tickets']);

        expect(warned(warn, skippedKey('moderation_cases(guild_id, case_number)', 1))).toBe(true);
        expect(warned(warn, skippedKey('level_role_rewards(guild_id, role_id)', 1))).toBe(true);
        // Only the original partial channel index; no full channel_id key that NULL-channel tickets could trip.
        expect(sqlite.prepare("SELECT name, partial FROM pragma_index_list('tickets') WHERE name LIKE '%channel%'").all())
            .toEqual([{ name: 'tickets_channel_unique', partial: 1 }]);
    });

    const upsertSettings = sqlite => sqlite.prepare(`INSERT INTO bytepod_user_settings (user_id, guild_id, summary_enabled)
        VALUES ('user1', ?, 1) ON CONFLICT (user_id, guild_id) DO UPDATE SET summary_enabled = excluded.summary_enabled`);

    test.each([
        ['empty 0000', 'CREATE TABLE bytepod_user_settings (user_id TEXT PRIMARY KEY NOT NULL, auto_lock INTEGER DEFAULT false);', []],
        ['0009', `CREATE TABLE bytepod_user_settings (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, user_id TEXT NOT NULL,
                guild_id TEXT NOT NULL, auto_lock INTEGER DEFAULT false);
            CREATE UNIQUE INDEX bytepod_user_settings_user_id_guild_id_unique ON bytepod_user_settings (user_id, guild_id);
            INSERT INTO bytepod_user_settings (user_id, guild_id, auto_lock) VALUES ('user1', 'guild1', 1);`,
        [{ user_id: 'user1', guild_id: 'guild1', auto_lock: 1, summary_enabled: 0, pod_name_style: 'username' }]],
        ['0009 with compatibility columns', `CREATE TABLE bytepod_user_settings (id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT, guild_id TEXT, auto_lock INTEGER, summary_enabled INTEGER, pod_name_style TEXT);
            INSERT INTO bytepod_user_settings (user_id, guild_id, auto_lock, summary_enabled, pod_name_style) VALUES
                ('user1', 'guild1', 1, NULL, 'random');`,
        [{ user_id: 'user1', guild_id: 'guild1', auto_lock: 1, summary_enabled: null, pod_name_style: 'random' }]],
        ['0010', `CREATE TABLE bytepod_user_settings (user_id TEXT NOT NULL, guild_id TEXT NOT NULL, auto_lock INTEGER DEFAULT false,
                PRIMARY KEY(user_id, guild_id));
            INSERT INTO bytepod_user_settings VALUES ('user1', 'guild1', 1);`,
        [{ user_id: 'user1', guild_id: 'guild1', auto_lock: 1, summary_enabled: 0, pod_name_style: 'username' }]]
    ])('bytepod_user_settings from the %s shape accepts one user\'s settings in two guilds', async (shape, setup, repaired) => {
        const sqlite = await bootLegacy(setup);
        const rows = () => sqlite.prepare(`SELECT user_id, guild_id, auto_lock, summary_enabled, pod_name_style
            FROM bytepod_user_settings ORDER BY guild_id`).all();
        expect(rows()).toEqual(repaired);

        upsertSettings(sqlite).run('guild1');
        upsertSettings(sqlite).run('guild2');
        expect(rows().map(row => [row.guild_id, row.summary_enabled])).toEqual([['guild1', 1], ['guild2', 1]]);
    });

    test('a BytePod settings rebuild carries every legacy column except the old id', async () => {
        const sqlite = await bootLegacy(`
            CREATE TABLE bytepod_user_settings (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, guild_id TEXT NOT NULL,
                auto_lock INTEGER, updated_at INTEGER);
            INSERT INTO bytepod_user_settings (user_id, guild_id, auto_lock, updated_at) VALUES ('user1', 'guild1', 1, 1780000000);
        `);

        expect(sqlite.prepare('SELECT user_id, guild_id, auto_lock, updated_at FROM bytepod_user_settings').all())
            .toEqual([{ user_id: 'user1', guild_id: 'guild1', auto_lock: 1, updated_at: 1780000000 }]);
        expect(sqlite.prepare("SELECT name FROM pragma_table_info('bytepod_user_settings') WHERE pk > 0 ORDER BY pk").all())
            .toEqual([{ name: 'user_id' }, { name: 'guild_id' }]);
    });

    test.each([
        ['0000 rows without a guild', `CREATE TABLE bytepod_user_settings (user_id TEXT PRIMARY KEY NOT NULL, auto_lock INTEGER DEFAULT false);
            INSERT INTO bytepod_user_settings VALUES ('user1', 1);`],
        ['0000 rows referenced by a cascading child', `CREATE TABLE bytepod_user_settings (user_id TEXT PRIMARY KEY NOT NULL, auto_lock INTEGER);
            CREATE TABLE bytepod_setting_notes (user_id TEXT REFERENCES bytepod_user_settings(user_id) ON DELETE CASCADE, note TEXT);
            INSERT INTO bytepod_user_settings VALUES ('user1', 1);
            INSERT INTO bytepod_setting_notes VALUES ('user1', 'keep me');`],
        ['a clean 0009 table referenced by a cascading child', `CREATE TABLE bytepod_user_settings (id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL, guild_id TEXT NOT NULL, auto_lock INTEGER);
            CREATE TABLE bytepod_setting_notes (setting_id INTEGER REFERENCES bytepod_user_settings(id) ON DELETE CASCADE, note TEXT);
            INSERT INTO bytepod_user_settings (user_id, guild_id, auto_lock) VALUES ('user1', 'guild1', 1);
            INSERT INTO bytepod_setting_notes VALUES (1, 'keep me');`],
        ['0009 rows with duplicates and a NULL user', `CREATE TABLE bytepod_user_settings (id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT, guild_id TEXT, auto_lock INTEGER, summary_enabled INTEGER, pod_name_style TEXT);
            INSERT INTO bytepod_user_settings (user_id, guild_id, auto_lock, summary_enabled, pod_name_style) VALUES
                ('user1', 'guild1', 0, 0, 'username'), ('user1', 'guild1', 1, 1, 'random'), (NULL, 'guild1', 1, 1, 'random');`],
        ['guild-less rows', `CREATE TABLE bytepod_user_settings (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, guild_id TEXT,
                auto_lock INTEGER);
            INSERT INTO bytepod_user_settings (user_id, guild_id, auto_lock) VALUES ('user1', NULL, 1), ('user1', 'guild1', 0);`],
        ['WITHOUT ROWID duplicates', `CREATE TABLE bytepod_user_settings (user_id TEXT NOT NULL, guild_id TEXT NOT NULL,
                auto_lock INTEGER NOT NULL, PRIMARY KEY (user_id, guild_id, auto_lock)) WITHOUT ROWID;
            INSERT INTO bytepod_user_settings VALUES ('user1', 'guild1', 0), ('user1', 'guild1', 1);`]
    ])('BytePod settings with %s keep the old table and boot with a warning', async (_, setup) => {
        const warn = captureWarnings();
        const seed = seedLegacy(setup);
        const primaryKey = db => db.prepare("SELECT name FROM pragma_table_info('bytepod_user_settings') WHERE pk > 0 ORDER BY pk").all();
        const legacyKey = primaryKey(seed);
        const children = seed.prepare("SELECT name FROM sqlite_master WHERE name = 'bytepod_setting_notes'").get();
        const before = ['bytepod_user_settings', ...(children ? ['bytepod_setting_notes'] : [])].map(table => [table, snapshot(seed, table)]);
        seed.close();

        const sqlite = await boot();
        before.forEach(([table, rows]) => expect(snapshot(sqlite, table, rows.columns)).toEqual(rows));
        // Columns may be added, but the table is never rebuilt into the new primary key.
        expect(primaryKey(sqlite)).toEqual(legacyKey);
        expect(warned(warn, keptSettings)).toBe(true);
    });

    test('legacy bytepods without a guild column boot and keep every settings row', async () => {
        const warn = captureWarnings();
        await bootKeepingRows(`
            CREATE TABLE bytepods (channel_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL);
            INSERT INTO bytepods VALUES ('pod1', 'user1');
            CREATE TABLE bytepod_user_settings (user_id TEXT PRIMARY KEY NOT NULL, auto_lock INTEGER DEFAULT false);
            INSERT INTO bytepod_user_settings VALUES ('user1', 1);
        `, ['bytepods', 'bytepod_user_settings']);

        expect(warned(warn, keptSettings)).toBe(true);
    });
});
