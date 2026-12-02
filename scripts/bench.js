const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { copyFileSync, mkdtempSync, rmSync, symlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const root = path.resolve(__dirname, '..');
const iterations = 2000;

async function benchmarkLoad() {
    const client = Object.assign(new EventEmitter(), {
        commands: new Map(),
        contextMenus: new Map(),
    });
    // The handlers really load and register listeners, but never log in or deploy.
    process.argv.push('--deploy-all');
    const start = performance.now();
    await require('../src/handlers/eventHandler')(client);
    await require('../src/handlers/commandHandler')(client);
    const handlersMs = performance.now() - start;
    assert.ok(client.commands.size && client.contextMenus.size && client.listenerCount('messageCreate'));

    const { glob } = require('glob');
    const services = await glob('src/services/**/*.js');
    assert.ok(services.length);
    for (const file of services) require(path.resolve(file));
    return { handlersMs, handlersAndServicesMs: performance.now() - start };
}

async function benchmarkDatabase() {
    const start = performance.now();
    const { db, sqlite, runMigrations } = require('../src/database');
    await runMigrations();
    const databaseMs = performance.now() - start;

    const { and, eq, sql } = require('drizzle-orm');
    const { bytepodActiveSessions, bytepodVoiceStats, users } = require('../src/database/schema');
    const { clearAfk } = require('../src/services/personalUtilityService');
    const defaultGuild = { id: 'guild', ownerId: 'owner', members: {} };
    const client = { user: { id: 'bot' } };
    const messages = Array.from({ length: iterations }, (_, i) => {
        const author = { id: `user-${i}`, bot: false };
        return {
            author, client, guild: defaultGuild, channelId: 'text-channel', channel: {},
            member: { id: author.id, user: author, guild: defaultGuild },
            content: 'A normal guild message', type: 0, deletable: false,
        };
    });
    // Voice session and history lookups should hit representative populated tables.
    sqlite.exec(`
        WITH RECURSIVE ids(n) AS (VALUES (0) UNION ALL SELECT n + 1 FROM ids WHERE n < 19999)
        INSERT INTO bytepod_voice_stats (user_id, guild_id)
        SELECT 'user-' || (n % 2000), 'guild-' || (n / 2000) FROM ids;
        WITH RECURSIVE ids(n) AS (VALUES (0) UNION ALL SELECT n + 1 FROM ids WHERE n < 4999)
        INSERT INTO bytepod_active_sessions (pod_id, user_id, guild_id, start_time)
        SELECT 'pod-' || (n % 100), 'user-' || n, 'guild', 0 FROM ids;
    `);

    async function queryBatch(index) {
        const userId = messages[index].author.id;
        await clearAfk(userId);
        const session = db.select().from(bytepodActiveSessions).where(and(
            eq(bytepodActiveSessions.podId, `pod-${index % 100}`),
            eq(bytepodActiveSessions.userId, userId)
        )).get();
        const stats = db.select().from(bytepodVoiceStats).where(and(
            eq(bytepodVoiceStats.userId, userId), eq(bytepodVoiceStats.guildId, 'guild-9')
        )).get();
        db.insert(users).values({ id: userId, guildId: 'guild', commandsRun: 1, lastSeen: new Date() })
            .onConflictDoUpdate({
                target: users.id,
                set: { commandsRun: sql`${users.commandsRun} + 1`, lastSeen: new Date() },
            }).run();
        return Boolean(session && stats);
    }

    assert.ok(await queryBatch(0));
    for (let i = 0; i < 200; i++) await queryBatch(i);
    const queryStart = performance.now();
    for (let i = 0; i < iterations; i++) await queryBatch(i);
    const queryBatchUs = (performance.now() - queryStart) * 1000 / iterations;
    assert.equal(sqlite.prepare('SELECT count(*) AS count FROM users').get().count, iterations);

    const messageHandler = require('../src/events/messageCreate');
    require('../src/utils/logger').error = (label, error) => { throw new Error(label, { cause: error }); };
    for (let i = 0; i < 200; i++) await messageHandler.execute(messages[i], client);
    const messageStart = performance.now();
    for (const message of messages) await messageHandler.execute(message, client);
    const messageUs = (performance.now() - messageStart) * 1000 / iterations;
    sqlite.close();
    return { databaseMs, queryBatchUs, messageUs };
}

function sample(mode) {
    const cwd = mkdtempSync(path.join(tmpdir(), 'bytebot-bench-'));
    try {
        for (const dir of ['src', 'drizzle']) symlinkSync(path.join(root, dir), path.join(cwd, dir), 'junction');
        copyFileSync(path.join(root, 'config.json'), path.join(cwd, 'config.json'));
        const output = execFileSync(process.execPath, [__filename, mode], {
            cwd,
            env: { DATABASE_URL: path.join(cwd, 'bench.sqlite'), PATH: process.env.PATH },
            encoding: 'utf8',
            timeout: 30000,
        });
        return JSON.parse(output.trim().split('\n').at(-1));
    } finally {
        rmSync(cwd, { recursive: true, force: true });
    }
}

async function main() {
    if (process.argv[2] === 'load') return console.log(JSON.stringify(await benchmarkLoad()));
    if (process.argv[2] === 'database') return console.log(JSON.stringify(await benchmarkDatabase()));

    const samples = Array.from({ length: 7 }, () => ({ ...sample('load'), ...sample('database') }));
    const median = Object.fromEntries(Object.keys(samples[0]).map(metric => {
        const values = samples.map(result => result[metric]).sort((a, b) => a - b);
        return [metric, Number(values[Math.floor(values.length / 2)].toFixed(2))];
    }));
    console.log(JSON.stringify({ node: process.version, samples: samples.length, iterations, median }, null, 2));
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
