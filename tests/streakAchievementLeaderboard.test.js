const fs = require('fs');
const os = require('os');
const path = require('path');

describe('/streak leaderboard achievement boards', () => {
    let tempDir;
    let database;
    let streakCommand;

    beforeEach(async () => {
        jest.resetModules();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bytebot-streak-leaderboard-'));
        process.env.DATABASE_URL = path.join(tempDir, 'sqlite.db');
        database = require('../src/database');
        await database.runMigrations();
        streakCommand = require('../src/commands/utility/streak');

        const definition = database.sqlite.prepare(`INSERT INTO achievement_definitions
            (id, title, description, emoji, category, rarity, check_type, criteria, points)
            VALUES (?, ?, 'test', ?, 'special', ?, 'manual', '{}', ?)`);
        definition.run('lb_common', 'Common One', '🙂', 'common', 10);
        definition.run('lb_rare', 'Rare One', '💎', 'rare', 50);

        const award = database.sqlite.prepare(`INSERT INTO activity_achievements
            (user_id, guild_id, achievement_id, points) VALUES (?, ?, ?, ?)`);
        award.run('user-a', 'guild-1', 'lb_common', 10);
        award.run('user-a', 'guild-1', 'lb_rare', 50);
        award.run('user-b', 'guild-1', 'lb_common', 10);
        award.run('user-c', 'guild-1', 'lb_common', 10);
        award.run('user-z', 'guild-2', 'lb_rare', 50);
    });

    afterEach(() => {
        database?.sqlite.close();
        delete process.env.DATABASE_URL;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    async function leaderboard(type) {
        const editReply = jest.fn();
        const interaction = {
            guild: { id: 'guild-1' },
            options: { getSubcommand: () => 'leaderboard', getString: () => type },
            deferReply: jest.fn(),
            editReply
        };
        const client = {
            activityStreakService: {},
            users: { fetch: jest.fn(async id => ({ username: id })) }
        };
        await streakCommand.execute(interaction, client);
        return editReply.mock.calls[0][0].embeds[0].toJSON();
    }

    test('ranks members by points within the guild', async () => {
        const embed = await leaderboard('points');
        expect(embed.title).toContain('by Points');
        expect(embed.description.split('\n')[0]).toContain('user-a - **60 pts**');
        expect(embed.description).not.toContain('user-z');
    });

    test('ranks members by achievement count', async () => {
        const embed = await leaderboard('achievements');
        expect(embed.description.split('\n')[0]).toContain('user-a - **2 achievements**');
        expect(embed.description).toContain('user-b - **1 achievement**');
    });

    test('lists the rarest achievements first', async () => {
        const embed = await leaderboard('rare');
        const lines = embed.description.split('\n').filter(Boolean);
        expect(lines[0]).toContain('Rare One');
        expect(lines[1]).toContain('1 member • rare');
        expect(embed.description).toContain('3 members • common');
    });
});
