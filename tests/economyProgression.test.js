const fs = require('fs');
const os = require('os');
const path = require('path');

describe('economy games and progression', () => {
    let tempDir;
    let database;
    let service;
    let now;
    let draws;
    let timers;

    beforeEach(async () => {
        jest.resetModules();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bytebot-economy-progression-'));
        process.env.DATABASE_URL = path.join(tempDir, 'sqlite.db');
        database = require('../src/database');
        await database.runMigrations();
        const { EconomyService } = require('../src/services/economyService');
        now = Date.UTC(2026, 0, 1, 12);
        draws = [];
        timers = [];
        let id = 0;
        service = new EconomyService({
            sqlite: database.sqlite,
            now: () => now,
            randomUUID: () => `id-${++id}`,
            randomInt: (minimum) => draws.length ? draws.shift() : minimum,
            randomBytes: () => Buffer.from('progression'),
            setTimeout: (callback, delay) => {
                timers.push({ callback, delay });
                return { unref() {} };
            }
        });
        service.enable('guild1', 'admin1');
        service.configure('guild1', 'admin1', { startingBalance: 20000 });
        service.open({ guildId: 'guild1', userId: 'user1' });
        service.open({ guildId: 'guild1', userId: 'user2' });
    });

    afterEach(() => {
        database?.sqlite.close();
        delete process.env.DATABASE_URL;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('settles one-shot games once through the shared ledger at the table payout', () => {
        draws.push(0);
        expect(service.playGame({ guildId: 'guild1', userId: 'user1', game: 'coinflip', bet: 100, choice: 'heads' }))
            .toMatchObject({ status: 'won', bet: 100, credit: 200, net: 100 });
        expect(service.balance({ guildId: 'guild1', userId: 'user1' }).wallet).toBe(20100);
        expect(service.history({ guildId: 'guild1', userId: 'user1' }).slice(-2).map(row => [row.kind, row.walletDelta]))
            .toEqual([['game_bet', -100], ['game_settlement', 200]]);
        expect(service.circulation({ guildId: 'guild1', userId: 'user1' }))
            .toMatchObject({ minted: 40200n, destroyed: 100n, circulation: 40100 });
    });

    test('rolls back an invalid choice without consuming a wager, session or payout draw', () => {
        const player = { guildId: 'guild1', userId: 'user1' };
        const history = service.history(player);
        const totals = service.circulation(player);
        draws.push(1);
        expect(() => service.playGame({ ...player, game: 'coinflip', bet: 100, choice: 'invalid' }))
            .toThrow('Choose heads or tails.');
        expect(service.balance(player).wallet).toBe(20000);
        expect(service.history(player)).toEqual(history);
        expect(service.circulation(player)).toEqual(totals);
        expect(database.sqlite.prepare('SELECT COUNT(*) AS count FROM economy_game_sessions').get().count).toBe(0);
        expect(draws).toEqual([1]);
    });

    test('covers every public game with bounded bets and one active interactive session', () => {
        const games = [
            ['coinflip', 'heads'], ['dice'], ['gamble'], ['roulette', 'green'],
            ['highlow', 'higher'], ['slots'], ['plinko'], ['scratch']
        ];
        for (const [game, choice] of games) {
            expect(service.playGame({ guildId: 'guild1', userId: 'user1', game, bet: 10, choice }).status)
                .not.toBe('active');
        }
        expect(() => service.playGame({ guildId: 'guild1', userId: 'user1', game: 'coinflip', bet: 9, choice: 'heads' }))
            .toThrow('between 10 and 1,000,000');

        const ladder = service.playGame({ guildId: 'guild1', userId: 'user1', game: 'ladder', bet: 10 });
        expect(() => service.playGame({ guildId: 'guild1', userId: 'user1', game: 'crash', bet: 10 })).toThrow('active');
        const climbed = service.actGame({
            guildId: 'guild1', userId: 'user1', sessionId: ladder.id, nonce: ladder.nonce, action: 'climb'
        });
        expect(service.actGame({
            guildId: 'guild1', userId: 'user1', sessionId: ladder.id, nonce: ladder.nonce, action: 'cashout'
        }).status).toBe('cashed_out');
        expect(climbed.state.rung).toBe(1);

        const bombs = service.playGame({ guildId: 'guild1', userId: 'user1', game: 'bombs', bet: 10 });
        expect(service.gameComponents(bombs)[0].toJSON().components[0].options).toHaveLength(25);
        const safe = Array.from({ length: 25 }, (_, cell) => cell).find(cell => !bombs.state.bombs.includes(cell));
        service.actGame({ guildId: 'guild1', userId: 'user1', sessionId: bombs.id, nonce: bombs.nonce, action: 'reveal', value: safe });
        expect(service.actGame({ guildId: 'guild1', userId: 'user1', sessionId: bombs.id, nonce: bombs.nonce, action: 'cashout' }).status)
            .toBe('cashed_out');

        const crash = service.playGame({ guildId: 'guild1', userId: 'user1', game: 'crash', bet: 10 });
        expect(service.actGame({ guildId: 'guild1', userId: 'user1', sessionId: crash.id, nonce: crash.nonce, action: 'cashout' }).status)
            .toBe('cashed_out');

    });

    function play(game, bet = 100) {
        const session = service.playGame({ guildId: 'guild1', userId: 'user1', game, bet });
        return {
            session,
            act: (action, value) => service.actGame({
                guildId: 'guild1', userId: 'user1', sessionId: session.id, nonce: session.nonce, action, value
            })
        };
    }

    test.each([
        ['won', 200, [[10, 'S'], [9, 'S']], [[10, 'H'], [7, 'H']], []],
        ['lost', 0, [[10, 'S'], [7, 'S']], [[10, 'H'], [8, 'H']], []],
        ['cashed_out', 100, [[10, 'S'], [8, 'S']], [[10, 'H'], [8, 'H']], []],
        ['won', 200, [[10, 'S'], [2, 'S']], [[10, 'H'], [6, 'H']], [[10, 'D']]],
        ['lost', 0, [[10, 'S'], [9, 'S']], [[10, 'H'], [6, 'H']], [[5, 'D']]]
    ])('blackjack stand is %s and credits %i when the dealer draws to 17', (status, credit, player, dealer, deck) => {
        jest.spyOn(service, 'interactiveState').mockReturnValue({ deck, player, dealer });
        expect(play('blackjack').act('stand')).toMatchObject({ status, credit });
    });

    test('ladder climbs and pays by the published survival and return tables', () => {
        const { GAME_TABLES: { LADDER_SURVIVAL, LADDER_RETURNS } } = require('../src/services/economyService');
        LADDER_SURVIVAL.forEach((survival, index) => {
            const climbTo = lastDraw => {
                const game = play('ladder');
                draws.push(...LADDER_SURVIVAL.slice(0, index), lastDraw);
                let result;
                for (let rung = 0; rung <= index; rung++) result = game.act('climb');
                return { game, result };
            };
            const safe = climbTo(survival);
            const paid = index === LADDER_RETURNS.length - 1 ? safe.result : safe.game.act('cashout');
            expect(paid.credit).toBe(Math.floor(100 * LADDER_RETURNS[index]));
            expect(climbTo(survival + 1).result).toMatchObject({ status: 'lost', credit: 0 });
        });
    });

    test('crash busts at the drawn point and pays the last step reached', () => {
        const { GAME_TABLES: { CRASH_POINTS, CRASH_STEPS } } = require('../src/services/economyService');
        let previous = 0;
        for (const [limit, point] of CRASH_POINTS) {
            const reachable = CRASH_STEPS.filter(step => step < point);
            for (const draw of [previous + 1, limit]) {
                draws.push(draw);
                const bust = play('crash');
                reachable.forEach(step => expect(bust.act('advance')).toMatchObject({ status: 'active', state: { current: step } }));
                expect(bust.act('advance')).toMatchObject({ status: 'lost', credit: 0 });
            }
            draws.push(limit);
            const cashed = play('crash');
            reachable.forEach(() => cashed.act('advance'));
            expect(cashed.act('cashout').credit).toBe(reachable.at(-1) || 100);
            previous = limit;
        }
    });

    test('bombs hides three bombs and pays the published return for each safe cell', () => {
        const { GAME_TABLES: { bombsReturn } } = require('../src/services/economyService');
        const start = () => {
            const game = play('bombs');
            const { bombs } = game.session.state;
            expect(new Set(bombs).size).toBe(3);
            return { ...game, bombs, safe: Array.from({ length: 25 }, (_, cell) => cell).filter(cell => !bombs.includes(cell)) };
        };
        const bust = start();
        expect(bust.act('reveal', bust.bombs[0])).toMatchObject({ status: 'lost', credit: 0 });
        for (const count of [1, 2, 10]) {
            const game = start();
            game.safe.slice(0, count).forEach(cell => game.act('reveal', cell));
            expect(game.act('cashout')).toMatchObject({ status: 'cashed_out', credit: Math.floor(100 * bombsReturn(count)) });
        }
        const cleared = start();
        expect(cleared.safe.map(cell => cleared.act('reveal', cell)).at(-1)).toMatchObject({ status: 'won', credit: 1200 });
    });

    test('binds interactive sessions to one actor and refunds an expired wager once', () => {
        const session = service.playGame({ guildId: 'guild1', userId: 'user1', game: 'ladder', bet: 100 });
        expect(session).toMatchObject({ status: 'active', game: 'ladder', bet: 100 });
        expect(() => service.actGame({ guildId: 'guild1', userId: 'user2', sessionId: session.id, nonce: session.nonce, action: 'climb' }))
            .toThrow('does not belong');
        now += 600001;
        expect(service.reconcileGameSessions()).toEqual({ refunded: 1 });
        expect(service.reconcileGameSessions()).toEqual({ refunded: 0 });
        expect(service.balance({ guildId: 'guild1', userId: 'user1' }).wallet).toBe(20000);
    });

    test('applies persisted crime and robbery outcomes without exposing bank balances', () => {
        const ages = { guildCreatedAt: now - 21600000, memberJoinedAt: now - 21600000 };
        draws.push(1, 100);
        expect(service.crime({ guildId: 'guild1', userId: 'user1', ...ages }))
            .toMatchObject({ status: 'won', amount: 150 });
        draws.push(1);
        expect(service.rob({ guildId: 'guild1', userId: 'user1', targetId: 'user2' }))
            .toMatchObject({ status: 'won', amount: 5000 });
        expect(service.balance({ guildId: 'guild1', userId: 'user1' }).wallet).toBe(25150);
        expect(service.balance({ guildId: 'guild1', userId: 'user2' }).wallet).toBe(15000);
        expect(() => service.rob({ guildId: 'guild1', userId: 'user1', targetId: 'user2' })).toThrow('cooldown');
    });

    test('keeps gang membership and ownership transitions race-safe', () => {
        const gang = service.createGang({ guildId: 'guild1', userId: 'user1', name: 'ALPHA' });
        const invite = service.inviteToGang({ guildId: 'guild1', userId: 'user1', targetId: 'user2' });
        expect(service.respondGangInvite({ guildId: 'guild1', userId: 'user2', inviteId: invite.id, nonce: invite.nonce, accept: true }))
            .toMatchObject({ status: 'accepted', gangId: gang.id });
        expect(service.respondGangInvite({ guildId: 'guild1', userId: 'user2', inviteId: invite.id, nonce: invite.nonce, accept: true }))
            .toMatchObject({ status: 'accepted', gangId: gang.id });
        expect(service.promoteGang({ guildId: 'guild1', userId: 'user1', targetId: 'user2' }).role).toBe('admin');
        expect(service.transferGang({ guildId: 'guild1', userId: 'user1', targetId: 'user2' }))
            .toMatchObject({ ownerId: 'user2' });
        expect(service.gangInfo({ guildId: 'guild1', userId: 'user1' }).members)
            .toEqual(expect.arrayContaining([
                expect.objectContaining({ userId: 'user1', role: 'admin' }),
                expect.objectContaining({ userId: 'user2', role: 'owner' })
            ]));
        expect(service.setGangBanner({
            guildId: 'guild1', userId: 'user2', url: 'https://example.com/banner.png'
        }).bannerUrl).toBe('https://example.com/banner.png');
        service.open({ guildId: 'guild1', userId: 'user3' });
        const pending = service.inviteToGang({ guildId: 'guild1', userId: 'user2', targetId: 'user3' });
        expect(service.leaveGang({ guildId: 'guild1', userId: 'user1' })).toBe(true);
        expect(service.disbandGang({ guildId: 'guild1', userId: 'user2' })).toBe(true);
        expect(database.sqlite.prepare('SELECT status, gang_id FROM economy_gang_invites WHERE id = ?').get(pending.id))
            .toEqual({ status: 'revoked', gang_id: null });
        expect(() => service.gangInfo({ guildId: 'guild1', userId: 'user2' })).toThrow('not in a gang');
    });

    test('accrues, collects, and replays laboratory operations durably', () => {
        expect(service.buyLab({ guildId: 'guild1', userId: 'user1', operationId: 'op-buy' }))
            .toMatchObject({ level: 1, ampoules: 1, wallet: 10000 });
        expect(service.buyLab({ guildId: 'guild1', userId: 'user1', operationId: 'op-buy' }))
            .toMatchObject({ level: 1, ampoules: 1, wallet: 10000 });
        now += 3600000;
        expect(service.labStatus({ guildId: 'guild1', userId: 'user1' })).toMatchObject({ stored: 100, hourly: 100 });
        expect(service.collectLab({ guildId: 'guild1', userId: 'user1', operationId: 'op-collect' }))
            .toMatchObject({ collected: 150, stored: 0 });
        expect(service.collectLab({ guildId: 'guild1', userId: 'user1', operationId: 'op-collect' }))
            .toMatchObject({ collected: 150, stored: 0 });
        expect(service.balance({ guildId: 'guild1', userId: 'user1' }).wallet).toBe(10150);
    });

    test('crime and laboratory collection count toward the daily earning cap', () => {
        service.configure('guild1', 'admin1', { dailyCap: 200 });
        const ages = { guildCreatedAt: now - 21600000, memberJoinedAt: now - 21600000 };
        service.buyLab({ guildId: 'guild1', userId: 'user1', operationId: 'op-buy' });
        draws.push(1, 500);
        expect(service.crime({ guildId: 'guild1', userId: 'user1', ...ages })).toMatchObject({ status: 'won', amount: 200 });
        now += 3600000;
        expect(() => service.crime({ guildId: 'guild1', userId: 'user1', ...ages })).toThrow('daily earning cap');
        expect(() => service.collectLab({ guildId: 'guild1', userId: 'user1', operationId: 'op-collect' })).toThrow('daily earning cap');
        expect(service.labStatus({ guildId: 'guild1', userId: 'user1' })).toMatchObject({ stored: 100 });
    });

    test('applies the fixed laboratory upgrade and ampoule tables atomically', () => {
        service.grant({ guildId: 'guild1', actorId: 'admin1', targetId: 'user1', amount: 20000, reason: 'Test funds' });
        service.buyLab({ guildId: 'guild1', userId: 'user1', operationId: 'op-buy' });
        expect(service.buyAmpoules({
            guildId: 'guild1', userId: 'user1', operationId: 'op-ampoules', amount: 2
        })).toMatchObject({ ampoules: 3, wallet: 26000 });
        expect(service.upgradeLab({ guildId: 'guild1', userId: 'user1', operationId: 'op-upgrade' }))
            .toMatchObject({ level: 2, storage: 2000, wallet: 16000 });
        expect(service.labStatus({ guildId: 'guild1', userId: 'user1' })).toMatchObject({ hourly: 300, nextUpgrade: 15000 });
    });

    test('orders the committed guild leaderboard with a stable tie break', () => {
        expect(service.leaderboard({ guildId: 'guild1' }).rows.map(row => row.userId)).toEqual(['user1', 'user2']);
        service.transfer({ guildId: 'guild1', userId: 'user2', targetId: 'user1', amount: 1 });
        expect(service.leaderboard({ guildId: 'guild1' }).rows.map(row => row.userId)).toEqual(['user1', 'user2']);
        expect(service.leaderboard({ guildId: 'guild1', offset: 25 }).rows).toEqual([]);
    });

    test('binds leaderboard pages to the requesting member', async () => {
        for (let index = 3; index <= 27; index++) service.open({ guildId: 'guild1', userId: `user${index}` });
        const first = service.leaderboardView('guild1', 'user1');
        const nextId = first.components[0].toJSON().components[1].custom_id;
        const update = jest.fn(async payload => payload);
        const reply = jest.fn(async payload => payload);

        await service.handleInteraction({
            customId: nextId, guildId: 'guild1', user: { id: 'user1' }, update, reply
        });
        expect(update.mock.calls[0][0].embeds[0].data.description).toContain('26.');

        await service.handleInteraction({
            customId: nextId, guildId: 'guild1', user: { id: 'user2' }, update, reply
        });
        expect(reply.mock.calls[0][0].embeds[0].data.description).toContain('does not belong');

        const oldToken = nextId.split(':')[3];
        now += 600001;
        await service.handleInteraction({
            customId: nextId, guildId: 'guild1', user: { id: 'user1' }, update, reply
        });
        expect(service.pageTokens.has(oldToken)).toBe(false);
        service.leaderboardView('guild1', 'user1');
        expect(service.pageTokens.size).toBe(1);
        now += 600001;
        timers.at(-1).callback();
        expect(service.pageTokens.size).toBe(0);
    });

    test('refunds active games and pauses laboratories while the economy is disabled', () => {
        const session = service.playGame({ guildId: 'guild1', userId: 'user1', game: 'ladder', bet: 100 });
        service.buyLab({ guildId: 'guild1', userId: 'user1', operationId: 'op-buy' });
        const preview = service.issueConfirmation({ action: 'disable', guildId: 'guild1', actorId: 'admin1', reason: 'Maintenance' });

        service.disable({ guildId: 'guild1', actorId: 'admin1', reason: 'Maintenance', confirmationCode: preview.confirmationCode });
        expect(database.sqlite.prepare('SELECT status FROM economy_game_sessions WHERE id = ?').get(session.id).status).toBe('refunded');
        now += 7200000;
        service.enable('guild1', 'admin1');
        now += 3600000;
        expect(service.labStatus({ guildId: 'guild1', userId: 'user1' }).stored).toBe(100);
    });

    test('forfeits active games on reset while preserving laboratory replay records', () => {
        const session = service.playGame({ guildId: 'guild1', userId: 'user1', game: 'ladder', bet: 100 });
        service.buyLab({ guildId: 'guild1', userId: 'user1', operationId: 'op-buy' });
        const preview = service.issueConfirmation({
            action: 'reset', guildId: 'guild1', actorId: 'admin1', targetId: 'user1', reason: 'Fresh start'
        });

        service.reset({
            guildId: 'guild1', actorId: 'admin1', targetId: 'user1', reason: 'Fresh start', confirmationCode: preview.confirmationCode
        });
        expect(database.sqlite.prepare('SELECT status FROM economy_game_sessions WHERE id = ?').get(session.id).status).toBe('forfeited');
        expect(database.sqlite.prepare('SELECT COUNT(*) AS count FROM economy_labs WHERE user_id = ?').get('user1').count).toBe(0);
        expect(database.sqlite.prepare('SELECT lab_id FROM economy_lab_operations WHERE operation_id = ?').get('op-buy').lab_id).toBeNull();
    });
});
