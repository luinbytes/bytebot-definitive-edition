const games = {
    coinflip: {
        description: 'Bet on heads or tails',
        choice: { name: 'side', description: 'Coin side', labels: { heads: 'Heads', tails: 'Tails' } },
        choiceError: 'Choose heads or tails.'
    },
    dice: { description: 'Roll dice against ByteBot' },
    gamble: { description: 'Try the ByteBot multiplier table' },
    roulette: {
        description: 'Play ByteBot roulette',
        choice: { name: 'bet', description: 'Roulette bet', labels: { red: 'red', black: 'black', green: 'green', odd: 'odd', even: 'even' } },
        choiceError: 'Choose red, black, green, odd, or even.'
    },
    highlow: {
        description: 'Guess higher or lower',
        choice: { name: 'guess', description: 'Card guess', labels: { higher: 'Higher', lower: 'Lower' } },
        choiceError: 'Choose higher or lower.'
    },
    slots: { description: 'Play ByteBot slots' },
    plinko: { description: 'Drop a ByteBot plinko chip' },
    bombs: { description: 'Reveal cells and avoid bombs', interactive: true },
    ladder: { description: 'Climb for larger returns', interactive: true },
    crash: { description: 'Cash out before the crash', interactive: true },
    scratch: { description: 'Play a scratch-card draw' },
    blackjack: { description: 'Play blackjack against ByteBot', interactive: true }
};

module.exports = { games, minBet: 10, maxBet: 1000000 };
