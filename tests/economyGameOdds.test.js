const { EconomyService, GAME_TABLES } = require('../src/services/economyService');

const BET = 1000000;

// Walks every sequence of randomInt draws gameOutcome can make and weights each by its probability.
function expectedReturn(game, choice) {
    let total = 0;
    const path = [];
    for (;;) {
        let depth = 0;
        let weight = 1;
        const service = new EconomyService({
            sqlite: {},
            randomInt: (minimum, maximum) => {
                if (depth === path.length) path.push({ value: minimum, minimum, maximum });
                const draw = path[depth++];
                weight /= draw.maximum - draw.minimum;
                return draw.value;
            }
        });
        const { baseReturn } = service.gameOutcome(game, choice);
        total += weight * service.gameCredit(BET, baseReturn) / BET;
        path.length = depth;
        while (path.length && ++path.at(-1).value === path.at(-1).maximum) path.pop();
        if (!path.length) return total;
    }
}

describe('economy game odds', () => {
    test.each([
        ['coinflip', 'heads'], ['dice'], ['gamble'], ['roulette', 'red'], ['roulette', 'green'],
        ['roulette', 'odd'], ['highlow', 'higher'], ['highlow', 'lower'], ['slots'], ['plinko'], ['scratch']
    ])('%s %s returns at most 1x per coin on average', (game, choice = undefined) => {
        expect(expectedReturn(game, choice)).toBeLessThanOrEqual(1 + 1e-9);
    });

    test('a win pays the table return without a bonus on top', () => {
        const service = new EconomyService({ sqlite: {} });
        expect(service.gameCredit(100, 2)).toBe(200);
    });

    test('no ladder cash-out point returns more than 1x on average', () => {
        const { LADDER_SURVIVAL, LADDER_RETURNS } = GAME_TABLES;
        let survival = 1;
        LADDER_RETURNS.forEach((payout, index) => {
            survival *= LADDER_SURVIVAL[index] / 100;
            expect(survival * payout).toBeLessThanOrEqual(1);
        });
    });

    test('no bombs cash-out point returns more than 1x on average', () => {
        let survival = 1;
        for (let revealed = 1; revealed <= 22; revealed++) {
            survival *= (23 - revealed) / (26 - revealed);
            expect(survival * GAME_TABLES.bombsReturn(revealed)).toBeLessThanOrEqual(1);
        }
    });

    test('no crash cash-out step returns more than 1x on average', () => {
        const { CRASH_POINTS, CRASH_STEPS } = GAME_TABLES;
        for (const step of CRASH_STEPS) {
            let previous = 0;
            let survival = 0;
            for (const [limit, point] of CRASH_POINTS) {
                if (point > step) survival += (limit - previous) / 100;
                previous = limit;
            }
            expect(survival * step / 100).toBeLessThanOrEqual(1);
        }
    });
});
