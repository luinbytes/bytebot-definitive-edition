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
                commands_run INTEGER DEFAULT 0 NOT NULL, first_activity_time INTEGER, last_activity_time INTEGER, active_hours TEXT);
            INSERT INTO activity_logs (user_id, guild_id, activity_date, message_count, voice_minutes, commands_run,
                first_activity_time, last_activity_time, active_hours) VALUES
                ('user1', 'guild1', '2026-12-01', 3, 10, 1, 100, 200, 'old'),
                ('user1', 'guild1', '2026-12-01', 4, 5, 2, 50, 300, 'new'),
                ('user1', 'guild1', '2026-12-02', 7, 0, 0, 400, 400, 'other day');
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
        expect(database.sqlite.prepare(`
            SELECT activity_date, message_count, voice_minutes, commands_run, first_activity_time, last_activity_time, active_hours
            FROM activity_logs ORDER BY activity_date
        `).all()).toEqual([
            { activity_date: '2026-12-01', message_count: 7, voice_minutes: 15, commands_run: 3,
                first_activity_time: 50, last_activity_time: 300, active_hours: 'new' },
            { activity_date: '2026-12-02', message_count: 7, voice_minutes: 0, commands_run: 0,
                first_activity_time: 400, last_activity_time: 400, active_hours: 'other day' }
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
});
