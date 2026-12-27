const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { readMigrationFiles } = require('drizzle-orm/migrator');
const { entries: migrationJournal } = require('../drizzle/legacy/meta/_journal.json');
const { entries: baselineJournal } = require('../drizzle/meta/_journal.json');

// Make a database look like an install whose history stopped just before cutoff.
function rewindToLegacy(sqlite, cutoff) {
    sqlite.exec('DELETE FROM __drizzle_migrations');
    const record = sqlite.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
    for (const migration of readMigrationFiles({ migrationsFolder: './drizzle/legacy' })) {
        if (migration.folderMillis < cutoff) record.run(migration.hash, migration.folderMillis);
    }
}

describe('database migrations', () => {
    let tempDir;
    let database;

    beforeEach(() => {
        jest.resetModules();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bytebot-migrations-'));
        process.env.DATABASE_URL = path.join(tempDir, 'sqlite.db');
    });

    afterEach(() => {
        database?.sqlite.close();
        database = null;
        delete process.env.DATABASE_URL;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test.each(['fresh', 'legacy', 'missing-table'])(
        '%s startup separates actual activity from freeze coverage durably', async mode => {
            const migrations = readMigrationFiles({ migrationsFolder: './drizzle/legacy' });
            let previousRow;
            if (mode !== 'fresh') {
                const seed = new Database(process.env.DATABASE_URL);
                seed.exec(`CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY,
                    hash TEXT NOT NULL, created_at NUMERIC);
                    CREATE TABLE legacy_sentinel (value TEXT NOT NULL);
                    INSERT INTO legacy_sentinel VALUES ('keep me');`);
                const record = seed.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
                for (const migration of migrations.filter(entry => entry.folderMillis < 1787745600000)) {
                    record.run(migration.hash, migration.folderMillis);
                }
                if (mode === 'legacy') {
                    seed.exec(`CREATE TABLE activity_streaks (
                        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, user_id TEXT NOT NULL, guild_id TEXT NOT NULL,
                        current_streak INTEGER NOT NULL DEFAULT 0, longest_streak INTEGER NOT NULL DEFAULT 0,
                        last_activity_date TEXT, total_active_days INTEGER NOT NULL DEFAULT 0,
                        freezes_available INTEGER NOT NULL DEFAULT 1, last_freeze_reset INTEGER,
                        created_at INTEGER DEFAULT 123, updated_at INTEGER DEFAULT 456,
                        UNIQUE (user_id, guild_id));
                        INSERT INTO activity_streaks VALUES
                            (7, 'legacy-user', 'guild1', 3, 10, '2022-10-21', 25, 1, 100, 200, 300);`);
                    previousRow = seed.prepare('SELECT * FROM activity_streaks').get();
                }
                seed.close();
            }

            database = require('../src/database');
            await database.runMigrations();

            expect(database.sqlite.prepare('SELECT MAX(created_at) AS applied FROM __drizzle_migrations').get().applied)
                .toBe(baselineJournal.at(-1).when);
            // A fresh database starts from the baseline; the others must have run the streak migration itself.
            const streakMigration = migrations.find(migration => migration.folderMillis === 1787745600000);
            expect(database.sqlite.prepare('SELECT hash FROM __drizzle_migrations WHERE created_at = ?')
                .get(1787745600000)).toEqual(mode === 'fresh' ? undefined : { hash: streakMigration.hash });
            expect(database.sqlite.prepare("PRAGMA table_info('activity_streaks')").all())
                .toEqual(expect.arrayContaining([
                    expect.objectContaining({ name: 'last_activity_date', notnull: 0 }),
                    expect.objectContaining({ name: 'streak_covered_through', notnull: 0, dflt_value: null })
                ]));
            const insert = database.sqlite.prepare(`INSERT INTO activity_streaks (user_id, guild_id)
                VALUES ('new-user', 'guild1')`);
            insert.run();
            expect(() => insert.run()).toThrow('UNIQUE constraint failed');
            expect(database.sqlite.prepare("PRAGMA index_list('activity_streaks')").all().map(index => index.name))
                .toEqual(expect.arrayContaining([
                    'streaks_guild_current_idx', 'streaks_guild_longest_idx', 'streaks_user_guild_idx'
                ]));

            database.sqlite.close();
            database = null;
            jest.resetModules();
            database = require('../src/database');
            await database.runMigrations();
            if (mode === 'legacy') {
                expect(database.sqlite.prepare("SELECT * FROM activity_streaks WHERE user_id = 'legacy-user'").get())
                    .toEqual({ ...previousRow, streak_covered_through: null });
                expect(database.sqlite.prepare("PRAGMA table_info('activity_streaks')").all())
                    .toEqual(expect.arrayContaining([
                        expect.objectContaining({ name: 'created_at', dflt_value: '123' }),
                        expect.objectContaining({ name: 'updated_at', dflt_value: '456' })
                    ]));
            }
            if (mode !== 'fresh') {
                expect(database.sqlite.prepare('SELECT * FROM legacy_sentinel').all()).toEqual([{ value: 'keep me' }]);
            }
        });

    test('a fresh database preserves migration constraints', async () => {
        database = require('../src/database');

        await database.runMigrations();

        const achievementIndexes = database.sqlite
            .prepare("PRAGMA index_list('activity_achievements')")
            .all();
        const settingsPrimaryKey = database.sqlite
            .prepare("PRAGMA table_info('bytepod_user_settings')")
            .all()
            .filter(column => column.pk > 0)
            .sort((left, right) => left.pk - right.pk)
            .map(column => column.name);

        expect(achievementIndexes.some(index => index.unique === 1)).toBe(true);
        expect(settingsPrimaryKey).toEqual(['user_id', 'guild_id']);
        expect(database.sqlite.prepare("PRAGMA table_info('economy_accounts')").all()
            .filter(column => column.pk > 0).map(column => column.name))
            .toEqual(['scope_type', 'scope_id', 'user_id']);
        expect(database.sqlite.prepare("PRAGMA index_list('economy_shop_purchases')").all())
            .toContainEqual(expect.objectContaining({ name: 'economy_shop_purchases_one_pending_item', unique: 1, partial: 1 }));
        expect(database.sqlite.prepare("PRAGMA index_list('economy_game_sessions')").all())
            .toContainEqual(expect.objectContaining({ name: 'economy_game_sessions_one_active', unique: 1, partial: 1 }));
        expect(database.sqlite.prepare("PRAGMA index_list('economy_gang_members')").all())
            .toContainEqual(expect.objectContaining({ name: 'economy_gang_members_one_owner', unique: 1, partial: 1 }));
        expect(database.sqlite.prepare("PRAGMA foreign_key_list('economy_lab_operations')").all())
            .toContainEqual(expect.objectContaining({ table: 'economy_labs', on_delete: 'SET NULL' }));
        expect(database.sqlite.prepare("PRAGMA foreign_key_list('economy_gang_invites')").all())
            .toContainEqual(expect.objectContaining({ table: 'economy_gangs', on_delete: 'SET NULL' }));
        expect(database.sqlite.prepare("PRAGMA table_info('music_config')").all())
            .toEqual(expect.arrayContaining([
                expect.objectContaining({ name: 'guild_id', pk: 1, notnull: 1 }),
                expect.objectContaining({ name: 'dj_role_id' }),
                expect.objectContaining({ name: 'autoplay', notnull: 1, dflt_value: 'false' })
            ]));
        expect(database.sqlite.prepare("PRAGMA index_list('diary_entries')").all()
            .some(index => index.unique === 1)).toBe(true);
        expect(() => database.sqlite.prepare(`INSERT INTO afk_statuses (user_id, status, set_at)
            VALUES ('user1', ?, 1)`).run('x'.repeat(26))).toThrow();
        expect(database.sqlite.prepare("PRAGMA foreign_key_list('lastfm_artists')").all())
            .toContainEqual(expect.objectContaining({ table: 'lastfm_accounts', on_delete: 'CASCADE' }));
        expect(database.sqlite.prepare("PRAGMA index_list('lastfm_artists')").all())
            .toContainEqual(expect.objectContaining({ name: 'sqlite_autoindex_lastfm_artists_1', unique: 1 }));
        expect(() => database.sqlite.prepare(`INSERT INTO economy_accounts
            (scope_type, scope_id, user_id, wallet, bank, created_at, updated_at)
            VALUES ('guild', 'guild1', 'user1', -1, 0, 1, 1)`).run()).toThrow();
        expect(() => database.sqlite.prepare(`INSERT INTO economy_game_sessions
            (id, guild_id, scope_type, scope_id, user_id, game, bet, status, nonce, transaction_id, created_at, expires_at)
            VALUES ('bad', 'guild1', 'global', 'global', 'user1', 'coinflip', 9, 'active', 'n', 't', 1, 2)`).run()).toThrow();
    });

    test.each(['fresh', 'journalled', 'unjournalled'])(
        '%s startup preserves durable birthday grants and legacy birthdays', async mode => {
            if (mode !== 'fresh') {
                const seed = new Database(process.env.DATABASE_URL);
                seed.exec(`CREATE TABLE birthdays (id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id TEXT NOT NULL, guild_id TEXT NOT NULL, month INTEGER NOT NULL,
                    day INTEGER NOT NULL, created_at INTEGER);
                    INSERT INTO birthdays (user_id, guild_id, month, day) VALUES ('legacy-user', 'guild1', 7, 31);`);
                if (mode === 'journalled') {
                    seed.exec(`CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY,
                        hash TEXT NOT NULL, created_at NUMERIC);`);
                    const record = seed.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
                    for (const migration of readMigrationFiles({ migrationsFolder: './drizzle/legacy' }).slice(0, -1)) {
                        record.run(migration.hash, migration.folderMillis);
                    }
                }
                seed.close();
            }
            database = require('../src/database');
            await database.runMigrations();
            const insert = database.sqlite.prepare(`INSERT INTO birthday_role_grants
                (id, guild_id, user_id, role_id, joined_at, expires_at, state)
                VALUES (?, 'guild1', 'user1', 'role1', 1000, 86400001, 'granted')`);
            insert.run('grant1');
            expect(() => insert.run('duplicate')).toThrow('UNIQUE constraint failed');
            expect(database.sqlite.prepare("PRAGMA index_list('birthday_role_grants')").all())
                .toContainEqual(expect.objectContaining({ name: 'birthday_role_grants_expiry_idx' }));
            database.sqlite.close();
            database = null;
            jest.resetModules();
            database = require('../src/database');
            await database.runMigrations();
            expect(database.sqlite.prepare('SELECT * FROM birthday_role_grants').all()).toEqual([{
                id: 'grant1', guild_id: 'guild1', user_id: 'user1', role_id: 'role1',
                joined_at: 1000, expires_at: 86400001, state: 'granted'
            }]);
            if (mode !== 'fresh') {
                expect(database.sqlite.prepare('SELECT user_id FROM birthdays').all()).toEqual([{ user_id: 'legacy-user' }]);
            }
        });

    test('migrations whose columns a repair already added still apply instead of wedging later ones', async () => {
        database = require('../src/database');
        await database.runMigrations();
        const cutoff = migrationJournal.find(entry => entry.tag === '0040_lifecycle_source_drift').when;
        rewindToLegacy(database.sqlite, cutoff);
        database.sqlite.exec('DROP INDEX IF EXISTS bytepod_active_sessions_pod_idx');

        await database.runMigrations();

        expect(database.sqlite.prepare('SELECT COUNT(*) AS count FROM __drizzle_migrations').get().count)
            .toBe(migrationJournal.length + baselineJournal.length);
        expect(database.sqlite.prepare("PRAGMA index_list('bytepod_active_sessions')").all().map(index => index.name))
            .toContain('bytepod_active_sessions_pod_idx');
    });

    test('a populated database without a migration journal is repaired, not replayed', async () => {
        const seed = new Database(process.env.DATABASE_URL);
        seed.exec(`CREATE TABLE bytepods (channel_id text PRIMARY KEY NOT NULL, guild_id text NOT NULL,
            owner_id text NOT NULL, original_owner_id text, created_at integer)`);
        seed.prepare('INSERT INTO bytepods VALUES (?, ?, ?, ?, ?)').run('c1', 'g1', 'owner', 'original', 1);
        seed.close();

        database = require('../src/database');
        await database.runMigrations();

        expect(database.sqlite.prepare('SELECT owner_id, original_owner_id FROM bytepods').get())
            .toEqual({ owner_id: 'owner', original_owner_id: 'original' });
        const replayed = database.sqlite.prepare('SELECT COUNT(*) FROM __drizzle_migrations WHERE hash = ?').pluck();
        for (const migration of readMigrationFiles({ migrationsFolder: './drizzle/legacy' })) {
            expect(replayed.get(migration.hash)).toBe(0);
        }
        expect(database.sqlite.prepare("PRAGMA index_list('member_levels')").all().map(index => index.name))
            .toEqual(expect.arrayContaining(['member_levels_guild_xp_idx', 'member_levels_guild_text_xp_idx', 'member_levels_guild_voice_xp_idx']));
    });

    test('a table rebuild that would drop existing columns stops instead of losing data', async () => {
        const [first, rebuild] = readMigrationFiles({ migrationsFolder: './drizzle/legacy' });
        const seed = new Database(process.env.DATABASE_URL);
        for (const statement of first.sql) seed.exec(statement);
        seed.exec('ALTER TABLE bytepods ADD original_owner_id text');
        seed.prepare('INSERT INTO bytepods (channel_id, guild_id, owner_id, original_owner_id) VALUES (?, ?, ?, ?)')
            .run('c1', 'g1', 'owner', 'original');
        seed.exec('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric)');
        seed.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(first.hash, first.folderMillis);
        seed.close();

        database = require('../src/database');
        const result = database.applyMigrations();

        expect(result.applied).toEqual([]);
        expect(result.failed.message).toContain(`Migration ${migrationJournal[1].tag} failed`);
        expect(result.failed.message).toContain('original_owner_id');
        expect(database.sqlite.prepare('SELECT MAX(created_at) AS applied FROM __drizzle_migrations').get().applied)
            .toBe(first.folderMillis);
        expect(database.sqlite.prepare('SELECT original_owner_id FROM bytepods').get().original_owner_id).toBe('original');
        expect(rebuild.sql.some(statement => statement.includes('__new_bytepods'))).toBe(true);
    });

    test('resuming level tracks keeps XP a member already earned on them', async () => {
        database = require('../src/database');
        await database.runMigrations();
        const tracks = migrationJournal.find(entry => entry.tag === '0029_level_tracks').when;
        database.sqlite.prepare(`INSERT INTO member_levels (guild_id, user_id, xp, level, text_xp, voice_xp, updated_at)
            VALUES ('g1', 'tracked', 100, 1, 80, 20, 1), ('g1', 'legacy', 500, 3, 0, 0, 1)`).run();
        rewindToLegacy(database.sqlite, tracks);

        await database.runMigrations();

        expect(database.sqlite.prepare('SELECT user_id, manual_adjustment, level_floor FROM member_levels ORDER BY user_id').all())
            .toEqual([
                { user_id: 'legacy', manual_adjustment: 500, level_floor: 3 },
                { user_id: 'tracked', manual_adjustment: 0, level_floor: 0 }
            ]);
    });

    test('repair that adds level tracks keeps legacy XP as the manual adjustment', async () => {
        const seed = new Database(process.env.DATABASE_URL);
        seed.exec(`CREATE TABLE member_levels (guild_id text NOT NULL, user_id text NOT NULL, xp integer DEFAULT 0 NOT NULL,
            level integer DEFAULT 0 NOT NULL, updated_at integer NOT NULL, PRIMARY KEY (guild_id, user_id))`);
        seed.prepare('INSERT INTO member_levels VALUES (?, ?, ?, ?, ?)').run('g1', 'legacy', 500, 3, 1);
        seed.close();

        database = require('../src/database');
        await database.runMigrations();

        expect(database.sqlite.prepare('SELECT xp, text_xp, manual_adjustment, level_floor FROM member_levels').get())
            .toEqual({ xp: 500, text_xp: 0, manual_adjustment: 500, level_floor: 3 });
    });

    test('the legacy history replays on an empty database', () => {
        const replay = new Database(':memory:');
        const failures = [];
        for (const migration of readMigrationFiles({ migrationsFolder: './drizzle/legacy' })) {
            for (const statement of migration.sql) {
                if (!statement.trim()) continue;
                try {
                    replay.exec(statement);
                } catch (error) {
                    // 0045 re-adds columns 0029 created, as it must for repaired installs.
                    if (!/duplicate column name/.test(error.message)) failures.push(error.message);
                }
            }
        }
        replay.close();
        expect(failures).toEqual([]);
    });

    test('the newest snapshot matches schema.js, so drizzle-kit generate starts from the real schema', async () => {
        const { generateSQLiteDrizzleJson } = require('drizzle-kit/api');
        const latest = baselineJournal.at(-1);
        const snapshot = JSON.parse(fs.readFileSync(path.join('drizzle', 'meta', `${String(latest.idx).padStart(4, '0')}_snapshot.json`), 'utf8'));
        const current = await generateSQLiteDrizzleJson(require('../src/database/schema'));
        expect(current.tables).toEqual(snapshot.tables);
    });

    test('a fresh database keeps column-level unique constraints', async () => {
        database = require('../src/database');
        await database.runMigrations();
        const uniqueColumns = table => database.sqlite.prepare(`SELECT name FROM pragma_index_list('${table}') WHERE "unique" = 1`).all()
            .flatMap(({ name }) => database.sqlite.prepare(`SELECT name FROM pragma_index_info('${name}')`).all().map(column => column.name));
        expect(uniqueColumns('starboard_messages')).toContain('original_message_id');
        expect(uniqueColumns('honeypot_config')).toContain('channel_id');
    });

    test('an install at the end of history gains tables it is missing with their constraints', async () => {
        database = require('../src/database');
        await database.runMigrations();
        rewindToLegacy(database.sqlite, Infinity);
        database.sqlite.exec('DROP TABLE economy_gang_invites');

        await database.runMigrations();

        expect(database.sqlite.prepare("PRAGMA foreign_key_list('economy_gang_invites')").all())
            .toContainEqual(expect.objectContaining({ table: 'economy_gangs', on_delete: 'SET NULL' }));
        expect(database.sqlite.prepare('SELECT MAX(created_at) AS applied FROM __drizzle_migrations').get().applied)
            .toBe(baselineJournal.at(-1).when);
    });

    test('the baseline waits while history is stuck, so the rest of history still runs later', async () => {
        database = require('../src/database');
        await database.runMigrations();
        const tracks = migrationJournal.find(entry => entry.tag === '0029_level_tracks').when;
        rewindToLegacy(database.sqlite, tracks);
        database.sqlite.exec("CREATE TABLE IF NOT EXISTS probe_block (id integer); DROP TABLE member_levels; CREATE VIEW member_levels AS SELECT 1 AS guild_id");

        await database.runMigrations();

        expect(database.sqlite.prepare('SELECT MAX(created_at) AS applied FROM __drizzle_migrations').get().applied)
            .toBeLessThan(tracks);
    });

    test('a migration that genuinely fails stops there and is reported by name', async () => {
        database = require('../src/database');
        await database.runMigrations();
        const folder = fs.mkdtempSync(path.join(tempDir, 'drizzle-'));
        fs.mkdirSync(path.join(folder, 'meta'));
        const entries = [
            { idx: 0, version: '6', when: 4102444800000, tag: '9000_broken', breakpoints: true },
            { idx: 1, version: '6', when: 4102444800001, tag: '9001_after', breakpoints: true }
        ];
        fs.writeFileSync(path.join(folder, 'meta', '_journal.json'), JSON.stringify({ version: '7', dialect: 'sqlite', entries }));
        fs.writeFileSync(path.join(folder, '9000_broken.sql'), 'CREATE TABLE probe_one (id integer);\n--> statement-breakpoint\nINSERT INTO missing_table VALUES (1);');
        fs.writeFileSync(path.join(folder, '9001_after.sql'), 'CREATE TABLE probe_two (id integer);');

        const result = database.applyMigrations(folder);

        expect(result.applied).toEqual([]);
        expect(result.failed.message).toContain('Migration 9000_broken failed: no such table: missing_table');
        expect(database.sqlite.prepare("SELECT name FROM sqlite_master WHERE name IN ('probe_one', 'probe_two')").all()).toEqual([]);
    });

    test('timestamps left out of an insert are the insert time, not the time the bot started', async () => {
        database = require('../src/database');
        const { activityAchievements } = require('../src/database/schema');
        await database.runMigrations();
        const loadedAt = Math.floor(Date.now() / 1000);
        await new Promise(resolve => setTimeout(resolve, 1100));

        await database.db.insert(activityAchievements).values({ userId: 'user1', guildId: 'guild1', achievementId: 'drizzle' });
        database.sqlite.prepare("INSERT INTO activity_achievements (user_id, guild_id, achievement_id) VALUES ('user1', 'guild1', 'raw')").run();

        const rows = database.sqlite.prepare('SELECT achievement_id, earned_at FROM activity_achievements ORDER BY achievement_id').all();
        for (const row of rows) {
            expect(row.earned_at).toBeGreaterThan(loadedAt);
            expect(row.earned_at).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
        }
    });

    test.each(['fresh', 'upgraded'])('%s databases index level leaderboards by guild and XP', async mode => {
        database = require('../src/database');
        await database.runMigrations();
        if (mode === 'upgraded') {
            const leaderboardMigration = migrationJournal.find(entry => entry.tag === '0045_member_level_leaderboards');
            database.sqlite.exec(`DROP INDEX member_levels_guild_xp_idx; DROP INDEX member_levels_guild_text_xp_idx;
                DROP INDEX member_levels_guild_voice_xp_idx;`);
            database.sqlite.prepare('DELETE FROM __drizzle_migrations WHERE created_at = ?').run(leaderboardMigration.when);
            await database.runMigrations();
        }

        const plan = database.sqlite.prepare(`EXPLAIN QUERY PLAN
            SELECT user_id, xp FROM member_levels WHERE guild_id = ? ORDER BY xp DESC LIMIT 10`).all('guild1');
        expect(plan.map(step => step.detail).join(' ')).toContain('member_levels_guild_xp_idx');
        expect(database.sqlite.prepare("PRAGMA index_list('member_levels')").all().map(index => index.name))
            .toEqual(expect.arrayContaining([
                'member_levels_guild_xp_idx', 'member_levels_guild_text_xp_idx', 'member_levels_guild_voice_xp_idx'
            ]));
    });

    test('an existing database gains economy scope constraints without data loss', async () => {
        const seed = new Database(process.env.DATABASE_URL);
        seed.exec(`
            CREATE TABLE legacy_sentinel (value TEXT NOT NULL);
            INSERT INTO legacy_sentinel (value) VALUES ('keep me');
            CREATE TABLE __drizzle_migrations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                hash TEXT NOT NULL,
                created_at NUMERIC
            );
        `);
        const appliedMigration = seed.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
        readMigrationFiles({ migrationsFolder: './drizzle/legacy' })
            .filter(migration => migration.folderMillis < 1787605200000)
            .forEach(migration => appliedMigration.run(migration.hash, migration.folderMillis));
        seed.close();

        database = require('../src/database');
        await database.runMigrations();

        expect(database.sqlite.prepare('SELECT value FROM legacy_sentinel').get().value).toBe('keep me');
        expect(database.sqlite.prepare("PRAGMA table_info('economy_accounts')").all()
            .filter(column => column.pk > 0).map(column => column.name))
            .toEqual(['scope_type', 'scope_id', 'user_id']);
        expect(database.sqlite.prepare("PRAGMA index_list('economy_ledger')").all().map(index => index.name))
            .toEqual(expect.arrayContaining(['economy_ledger_transaction_idx', 'economy_ledger_account_idx']));
        expect(database.sqlite.prepare("PRAGMA index_list('economy_shop_purchases')").all())
            .toContainEqual(expect.objectContaining({ name: 'economy_shop_purchases_one_pending_item', unique: 1, partial: 1 }));
        expect(database.sqlite.prepare("PRAGMA table_info('economy_gang_members')").all()
            .find(column => column.name === 'gang_id').notnull).toBe(1);
        expect(database.sqlite.prepare("PRAGMA table_info('economy_gang_invites')").all()
            .find(column => column.name === 'gang_id').notnull).toBe(0);
        database.sqlite.prepare(`INSERT INTO economy_gangs
            (id, guild_id, name, owner_id, created_at, updated_at)
            VALUES ('gang1', 'guild1', 'TEST', 'owner1', 1, 1)`).run();
        database.sqlite.prepare(`INSERT INTO economy_gang_invites
            (id, guild_id, gang_id, inviter_id, invitee_id, status, nonce, created_at, expires_at)
            VALUES ('invite1', 'guild1', 'gang1', 'owner1', 'user1', 'revoked', 'nonce', 1, 2)`).run();
        database.sqlite.prepare("DELETE FROM economy_gangs WHERE id = 'gang1'").run();
        expect(database.sqlite.prepare("SELECT gang_id FROM economy_gang_invites WHERE id = 'invite1'").get().gang_id).toBeNull();
        const insert = database.sqlite.prepare(`INSERT INTO economy_jobs
            (guild_id, name, minimum, maximum, cooldown_seconds, created_by, created_at, updated_at)
            VALUES ('guild1', 'worker2', 1, 2, 60, 'admin1', 1, 1)`);
        insert.run();
        expect(() => insert.run()).toThrow();
    });

    test('an existing database gains indexed guild-scoped UwU Lock state without data loss', async () => {
        const seed = new Database(process.env.DATABASE_URL);
        seed.exec(`
            CREATE TABLE legacy_sentinel (value TEXT NOT NULL);
            CREATE TABLE moderation_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                target_id TEXT NOT NULL,
                executor_id TEXT NOT NULL,
                action TEXT NOT NULL,
                reason TEXT,
                timestamp INTEGER
            );
            CREATE TABLE __drizzle_migrations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                hash TEXT NOT NULL,
                created_at NUMERIC
            );
        `);
        seed.prepare('INSERT INTO legacy_sentinel (value) VALUES (?)').run('keep me');
        const appliedMigration = seed.prepare(
            'INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)'
        );
        const migrations = readMigrationFiles({ migrationsFolder: './drizzle/legacy' });
        migrations.filter(migration => migration.folderMillis < 1787445064215).forEach(migration => {
            appliedMigration.run(migration.hash, migration.folderMillis);
        });
        seed.close();

        database = require('../src/database');
        await database.runMigrations();

        const indexes = database.sqlite.prepare("PRAGMA index_list('uwu_lock_members')").all();
        database.sqlite.prepare(
            "INSERT INTO uwu_lock_members (guild_id, user_id, state) VALUES ('guild1', 'user1', 'target')"
        ).run();

        expect(database.sqlite.prepare('SELECT value FROM legacy_sentinel').get().value).toBe('keep me');
        expect(indexes.some(index => index.unique === 1)).toBe(true);
        expect(indexes.some(index => index.name === 'uwu_lock_members_guild_state_idx')).toBe(true);
        expect(() => database.sqlite.prepare(
            "INSERT INTO uwu_lock_members (guild_id, user_id, state) VALUES ('guild1', 'user1', 'protected')"
        ).run()).toThrow();
        expect(() => database.sqlite.prepare(
            "INSERT INTO uwu_lock_members (guild_id, user_id, state) VALUES ('guild2', 'user1', 'target')"
        ).run()).not.toThrow();
    });

    test('access-control state is guild-scoped and rejects duplicate rules', async () => {
        database = require('../src/database');
        await database.runMigrations();

        database.sqlite.prepare(`
            INSERT INTO command_access_rules
                (guild_id, command_path, effect, scope_type, scope_id)
            VALUES ('guild1', 'mod user ban', 'deny', 'role', 'role1')
        `).run();
        database.sqlite.prepare(`
            INSERT INTO fake_permissions (guild_id, role_id, permission)
            VALUES ('guild1', 'role1', 'BanMembers')
        `).run();
        database.sqlite.prepare(`
            INSERT INTO protected_targets (guild_id, target_type, target_id)
            VALUES ('guild1', 'member', 'user1')
        `).run();
        database.sqlite.prepare(`
            INSERT INTO denied_role_permissions (guild_id, permission)
            VALUES ('guild1', 'Administrator')
        `).run();

        expect(() => database.sqlite.prepare(`
            INSERT INTO command_access_rules
                (guild_id, command_path, effect, scope_type, scope_id)
            VALUES ('guild1', 'mod user ban', 'deny', 'role', 'role1')
        `).run()).toThrow();
        expect(() => database.sqlite.prepare(`
            INSERT INTO fake_permissions (guild_id, role_id, permission)
            VALUES ('guild1', 'role1', 'BanMembers')
        `).run()).toThrow();
        expect(() => database.sqlite.prepare(`
            INSERT INTO protected_targets (guild_id, target_type, target_id)
            VALUES ('guild1', 'member', 'user1')
        `).run()).toThrow();
        expect(() => database.sqlite.prepare(`
            INSERT INTO denied_role_permissions (guild_id, permission)
            VALUES ('guild1', 'Administrator')
        `).run()).toThrow();
    });

    test.each([
        ['forced_nicknames', `CREATE TABLE forced_nicknames (guild_id TEXT, user_id TEXT, nickname TEXT, updated_at INTEGER);
            INSERT INTO forced_nicknames VALUES ('guild1', 'user1', 'first', 1), ('guild1', 'user1', 'second', 2);`,
        'Unique key forced_nicknames(guild_id, user_id) not added (1 duplicate key groups'],
        ['bytepod_user_settings', `CREATE TABLE bytepod_user_settings (id INTEGER PRIMARY KEY, user_id TEXT, guild_id TEXT,
            auto_lock INTEGER, summary_enabled INTEGER, pod_name_style TEXT);
            INSERT INTO bytepod_user_settings VALUES (1, 'user1', 'guild1', 0, 0, 'username'), (2, 'user1', 'guild1', 1, 1, 'random');`,
        'Kept the legacy bytepod_user_settings table unchanged (duplicate (user_id, guild_id) rows)']
    ])('duplicate %s rows keep startup running, keep every row and warn', async (table, setup, warning) => {
        const seed = new Database(process.env.DATABASE_URL);
        seed.exec(`${setup}
            CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL, created_at NUMERIC);`);
        const record = seed.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
        for (const migration of readMigrationFiles({ migrationsFolder: './drizzle/legacy' })) record.run(migration.hash, migration.folderMillis);
        const columns = seed.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name).join(', ');
        const existing = seed.prepare(`SELECT ${columns} FROM ${table} ORDER BY rowid`).all();
        seed.close();
        // The warning must be logged even with database logging turned off.
        const config = require('../src/utils/config');
        config.logging = { ...config.logging, database: false };
        const warn = jest.spyOn(require('../src/utils/logger'), 'warn').mockImplementation(() => {});

        database = require('../src/database');
        await expect(database.runMigrations()).resolves.toBeUndefined();
        expect(database.sqlite.prepare(`SELECT ${columns} FROM ${table} ORDER BY rowid`).all()).toEqual(existing);
        expect(warn.mock.calls.some(([message]) => message.includes(warning))).toBe(true);
        expect(database.sqlite.inTransaction).toBe(false);
    });

    test('compatibility-created moderation state keeps composite uniqueness', async () => {
        const seed = new Database(process.env.DATABASE_URL);
        seed.exec(`
            CREATE TABLE legacy_sentinel (value TEXT NOT NULL);
            CREATE TABLE __drizzle_migrations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                hash TEXT NOT NULL,
                created_at NUMERIC
            );
        `);
        const appliedMigration = seed.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
        // With every migration on record, only the compatibility repair can create the missing tables.
        for (const migrationsFolder of ['./drizzle/legacy', './drizzle']) {
            for (const migration of readMigrationFiles({ migrationsFolder })) {
                appliedMigration.run(migration.hash, migration.folderMillis);
            }
        }
        seed.close();

        database = require('../src/database');
        await database.runMigrations();
        const insert = database.sqlite.prepare(`
            INSERT INTO forced_nicknames (guild_id, user_id, nickname, updated_at)
            VALUES ('guild1', 'user1', ?, 1)
        `);

        insert.run('first');
        expect(() => insert.run('duplicate')).toThrow();

        const automationInsert = database.sqlite.prepare(`
            INSERT INTO automation_rules
                (guild_id, kind, key, config, enabled, run_count, created_by, created_at, updated_at)
            VALUES ('guild1', 'timer', 'channel1', '{}', 1, 0, 'admin1', 1, 1)
        `);
        automationInsert.run();
        expect(() => automationInsert.run()).toThrow();
        const automationIndexes = database.sqlite.prepare("PRAGMA index_list('automation_rules')").all().map(index => index.name);
        expect(automationIndexes).toEqual(expect.arrayContaining(['automation_due_idx', 'automation_guild_kind_idx']));
    });

    test('antinuke state is guild-scoped and audit entries are idempotent', async () => {
        database = require('../src/database');
        await database.runMigrations();

        const moduleInsert = database.sqlite.prepare(`
            INSERT INTO antinuke_modules (guild_id, module) VALUES (?, 'ban')
        `);
        moduleInsert.run('guild1');
        expect(() => moduleInsert.run('guild1')).toThrow();
        expect(() => moduleInsert.run('guild2')).not.toThrow();

        const actionInsert = database.sqlite.prepare(`
            INSERT INTO antinuke_actions (guild_id, actor_id, module, audit_entry_id, occurred_at)
            VALUES (?, 'actor1', 'ban', 'audit1', 1)
        `);
        actionInsert.run('guild1');
        expect(() => actionInsert.run('guild1')).toThrow();
        expect(() => actionInsert.run('guild2')).not.toThrow();
    });

    test('antiraid and automod rules are guild scoped and duplicate safe', async () => {
        database = require('../src/database');
        await database.runMigrations();

        const moduleInsert = database.sqlite.prepare(`
            INSERT INTO antiraid_modules (guild_id, module) VALUES (?, 'massjoin')
        `);
        moduleInsert.run('guild1');
        expect(() => moduleInsert.run('guild1')).toThrow();
        expect(() => moduleInsert.run('guild2')).not.toThrow();

        const ruleInsert = database.sqlite.prepare(`
            INSERT INTO automod_rules (guild_id, kind, name, value, created_at)
            VALUES (?, 'keyword', 'blocked', 'blocked', 1)
        `);
        ruleInsert.run('guild1');
        expect(() => ruleInsert.run('guild1')).toThrow();
        expect(() => ruleInsert.run('guild2')).not.toThrow();
    });

    test('compatibility repair preserves the AntiNuke consumed default', async () => {
        const seed = new Database(process.env.DATABASE_URL);
        seed.exec(`
            CREATE TABLE antinuke_actions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                actor_id TEXT NOT NULL,
                module TEXT NOT NULL,
                audit_entry_id TEXT NOT NULL,
                occurred_at INTEGER NOT NULL
            );
            CREATE TABLE __drizzle_migrations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                hash TEXT NOT NULL,
                created_at NUMERIC
            );
            INSERT INTO antinuke_actions
                (guild_id, actor_id, module, audit_entry_id, occurred_at)
            VALUES ('guild1', 'actor1', 'ban', 'audit1', 1);
        `);
        const appliedMigration = seed.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
        readMigrationFiles({ migrationsFolder: './drizzle/legacy' }).forEach(migration => {
            appliedMigration.run(migration.hash, migration.folderMillis);
        });
        seed.close();

        database = require('../src/database');
        await database.runMigrations();

        const consumed = database.sqlite.prepare("PRAGMA table_info('antinuke_actions')").all()
            .find(column => column.name === 'consumed');
        expect(consumed).toEqual(expect.objectContaining({ notnull: 1, dflt_value: '0' }));
        expect(database.sqlite.prepare("SELECT consumed FROM antinuke_actions WHERE audit_entry_id = 'audit1'").get().consumed).toBe(0);
        database.sqlite.prepare(`
            INSERT INTO antinuke_actions (guild_id, actor_id, module, audit_entry_id, occurred_at)
            VALUES ('guild1', 'actor1', 'ban', 'audit2', 2)
        `).run();
        expect(database.sqlite.prepare("SELECT consumed FROM antinuke_actions WHERE audit_entry_id = 'audit2'").get().consumed).toBe(0);
    });

    test('moderation cases and configuration preserve guild-local numbering', async () => {
        database = require('../src/database');
        await database.runMigrations();

        const insertCase = database.sqlite.prepare(`
            INSERT INTO moderation_cases
                (guild_id, case_number, target_id, executor_id, action, status, created_at, updated_at)
            VALUES (?, 1, 'user1', 'mod1', 'WARN', 'completed', 1, 1)
        `);
        insertCase.run('guild1');

        expect(() => insertCase.run('guild1')).toThrow();
        expect(() => insertCase.run('guild2')).not.toThrow();
    });
});
