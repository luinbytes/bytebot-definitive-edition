const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

describe('0002 split server command paths migration', () => {
    let tempDir;
    let database;

    beforeEach(async () => {
        jest.resetModules();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bytebot-paths-'));
        process.env.DATABASE_URL = path.join(tempDir, 'sqlite.db');
        database = require('../src/database');
        await database.runMigrations();
    });

    afterEach(() => {
        database.sqlite.close();
        delete process.env.DATABASE_URL;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('moves saved rules to the new /security and /greet paths', () => {
        const { sqlite, applyMigrations, BASELINE_MIGRATIONS } = database;
        const rule = sqlite.prepare(`INSERT INTO command_access_rules (guild_id, command_path, effect, scope_type, scope_id) VALUES ('g', ?, 'deny', 'member', 'm')`);
        const role = sqlite.prepare(`INSERT INTO command_permissions (guild_id, command_name, role_id) VALUES ('g', ?, 'r')`);
        for (const commandPath of ['server security antinuke-whitelist', 'server antiraid cleanup', 'server automod', 'server welcome setup', 'server system channel', 'server', 'server logs add', 'server boosted']) {
            rule.run(commandPath);
        }
        for (const commandPath of ['server security antinuke-toggle', 'server goodbye test', 'server']) role.run(commandPath);

        // Pretend 0002 has not run yet, then apply it.
        const journal = JSON.parse(fs.readFileSync(path.join(BASELINE_MIGRATIONS, 'meta', '_journal.json'), 'utf8'));
        const { when } = journal.entries.find(entry => entry.tag === '0002_split_server_command_paths');
        sqlite.prepare('DELETE FROM "__drizzle_migrations" WHERE created_at >= ?').run(when);
        expect(applyMigrations(BASELINE_MIGRATIONS, { legacy: false }).failed).toBeNull();

        const rules = sqlite.prepare('SELECT command_path FROM command_access_rules ORDER BY command_path').all().map(row => row.command_path);
        expect(rules).toEqual([
            'greet', 'greet system channel', 'greet welcome setup',
            'security', 'security antinuke whitelist', 'security antiraid cleanup', 'security automod',
            'server', 'server boosted', 'server logs add'
        ]);
        const roles = sqlite.prepare('SELECT command_name FROM command_permissions ORDER BY command_name').all().map(row => row.command_name);
        expect(roles).toEqual(['greet', 'greet goodbye test', 'security', 'security antinuke toggle', 'server']);
    });
});
