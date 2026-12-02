const definitions = require('../src/data/achievementDefinitions');
const master = require('./fixtures/achievementDefinitions.master.json');

test('achievement definitions match master at 7a9f479', () => {
    expect(definitions).toStrictEqual({
        ...master,
        ALL_ACHIEVEMENTS: [...master.CORE_ACHIEVEMENTS, ...master.SEASONAL_ACHIEVEMENTS]
    });
});
