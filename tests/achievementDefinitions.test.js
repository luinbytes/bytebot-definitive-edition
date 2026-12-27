const definitions = require('../src/data/achievementDefinitions');

// Awards in live databases point at these ids, so a shipped id must never be renamed or removed.
const SHIPPED_IDS = `
    streak_3 streak_5 streak_7 streak_10 streak_14 streak_21 streak_30 streak_45 streak_60 streak_90
    streak_120 streak_150 streak_180 streak_270 streak_365 streak_500 streak_730 streak_1000 total_30
    total_50 total_100 total_150 total_250 total_365 total_500 total_750 total_1000 total_1500 message_100
    message_500 message_1000 message_5000 message_10000 message_25000 message_50000 message_100000
    message_perfect_day message_night_owl voice_10hrs voice_50hrs voice_100hrs voice_250hrs voice_500hrs
    voice_1000hrs voice_2500hrs voice_5000hrs voice_marathon voice_early_bird command_50 command_250
    command_500 command_1000 command_2500 command_5000 command_10000 command_explorer special_first_message
    special_first_voice special_perfect_week special_perfect_month special_comeback_kid special_freeze_master
    special_early_adopter special_anniversary_1y special_anniversary_2y special_weekend_warrior
    special_midnight_caller special_jack_of_all_trades social_bytepod_creator social_bytepod_host
    social_bytepod_master social_bookmark_collector social_suggestion_maker social_birthday_sharer
    social_template_designer combo_balanced_user combo_super_active combo_ultimate_member combo_triple_threat
    combo_consistency_king combo_endurance_champion meta_achievement_hunter meta_achievement_master
    meta_achievement_legend meta_achievement_god meta_completionist seasonal_halloween_2024
    seasonal_halloween_master seasonal_winter_wonderland seasonal_santa_helper seasonal_gift_giver
    seasonal_new_year seasonal_countdown_champion seasonal_valentine seasonal_cupid seasonal_spring_bloom
    seasonal_april_showers seasonal_summer_vibes seasonal_beach_bum seasonal_endless_summer
    seasonal_autumn_leaves seasonal_harvest_helper
`.trim().split(/\s+/);

test('every shipped achievement id still exists exactly once', () => {
    const ids = definitions.ALL_ACHIEVEMENTS.map(achievement => achievement.id);
    expect(ids).toEqual(expect.arrayContaining(SHIPPED_IDS));
    expect(new Set(ids).size).toBe(ids.length);
});