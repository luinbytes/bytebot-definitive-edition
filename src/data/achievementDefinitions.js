/**
 * Achievement Definitions Data
 *
 * Automatically seeded on bot startup if database is empty.
 * 86 core achievements and 16 seasonal achievements.
 */

const formatCount = count => String(count).replace(/\B(?=(\d{3})+$)/g, ',');

function achievement(id, title, description, emoji, rarity, points, criteria, grantRole, category, checkType) {
    return { id, title, description, emoji, category, rarity, checkType, criteria: JSON.stringify(criteria), grantRole, points };
}

// Tier rows share an ID pattern, criterion and description. The role flag and description override are optional.
function tiers(category, criterion, describe, rows, { suffix = '', checkType = 'threshold' } = {}) {
    return rows.map(([threshold, title, emoji, rarity, points, grantRole = false, description = describe(threshold)]) =>
        achievement(`${category}_${threshold}${suffix}`, title, description, emoji, rarity, points,
            { [criterion]: threshold }, grantRole, category, checkType));
}

// Named rows carry the full description and criteria, plus an optional role flag.
function named(category, checkType, rows) {
    return rows.map(([id, title, description, emoji, rarity, points, criteria, grantRole = false]) =>
        achievement(`${category}_${id}`, title, description, emoji, rarity, points, criteria, grantRole, category, checkType));
}

function season(seasonalEvent, startDate, endDate, rows) {
    return named('seasonal', 'time-based', rows).map(({ criteria, grantRole, points, ...definition }) => ({
        ...definition, points, criteria, grantRole, seasonal: true, seasonalEvent, startDate, endDate
    }));
}

/**
 * Core Achievement Definitions
 */
const CORE_ACHIEVEMENTS = [
    // ==================== STREAK ACHIEVEMENTS (18) ====================
    ...tiers('streak', 'streak', n => `Maintain a ${n}-day activity streak`, [
        [3, 'Getting Started', '🔥', 'common', 3],
        [5, 'Five Alive', '🔥', 'common', 5],
        [7, 'Week Warrior', '⚡', 'uncommon', 10],
        [10, 'Perfect Ten', '⚡', 'uncommon', 15],
        [14, 'Two-Week Champion', '💪', 'rare', 21],
        [21, 'Three-Week Master', '💪', 'rare', 30],
        [30, 'Monthly Dedication', '🌟', 'epic', 50],
        [45, 'Six-Week Legend', '🌟', 'epic', 70],
        [60, 'Two-Month Elite', '🔱', 'legendary', 100],
        [90, 'Quarter-Year Hero', '🔱', 'legendary', 150],
        [120, 'Four-Month Titan', '👑', 'legendary', 200, true],
        [150, 'Five-Month Champion', '👑', 'legendary', 250, true],
        [180, 'Half-Year Immortal', '💎', 'mythic', 300],
        [270, 'Nine-Month Deity', '💎', 'mythic', 450, true],
        [365, 'Annual Legend', '🏆', 'mythic', 500],
        [500, 'Unstoppable Force', '⭐', 'mythic', 750, true],
        [730, 'Two-Year Immortal', '⭐', 'mythic', 1000, true, 'Maintain a 730-day activity streak (2 years)'],
        [1000, 'Millennium Veteran', '🌌', 'mythic', 1500, true],
    ], { checkType: 'exact' }),

    // ==================== TOTAL DAYS ACHIEVEMENTS (10) ====================
    ...tiers('total', 'totalDays', n => `Reach ${n} total active days`, [
        [30, 'First Month', '📅', 'common', 30],
        [50, 'Fifty Days Strong', '📅', 'common', 50],
        [100, 'Century Club', '💯', 'uncommon', 100],
        [150, 'Sesquicentennial', '💯', 'uncommon', 150],
        [250, 'Quarter Thousand', '🎯', 'rare', 250, true],
        [365, 'Year of Service', '🎯', 'epic', 365],
        [500, 'Half Millennium', '🌟', 'epic', 500, true],
        [750, 'Veteran Member', '🔥', 'legendary', 750, true],
        [1000, 'Millennium Member', '👑', 'legendary', 1000, true],
        [1500, 'Eternal Presence', '💎', 'mythic', 1500, true],
    ]),

    // ==================== MESSAGE ACHIEVEMENTS (10) ====================
    ...tiers('message', 'messageCount', n => `Send ${formatCount(n)} messages`, [
        [100, 'First Words', '💬', 'common', 10],
        [500, 'Conversationalist', '💬', 'common', 25],
        [1000, 'Chatterbox', '💬', 'uncommon', 50],
        [5000, 'Community Voice', '📣', 'rare', 150, true],
        [10000, 'Megaphone Master', '📢', 'epic', 300, true],
        [25000, 'Word Wizard', '🗣️', 'epic', 500, true],
        [50000, 'Communication King', '👑', 'legendary', 750, true],
        [100000, 'Legendary Linguist', '💎', 'mythic', 1000, true],
    ]),
    ...named('message', 'threshold', [
        [
            'perfect_day', 'Perfect Day',
            'Send messages in all 24 hours of a single day', '🕐', 'rare', 200, { activeHoursInDay: 24 }
        ],
    ]),
    ...named('message', 'special', [
        [
            'night_owl', 'Night Owl',
            'Send 1,000 messages between midnight and 6 AM', '🦉', 'epic', 250, { type: 'night_messages', count: 1000, hours: [0, 1, 2, 3, 4, 5] }, true
        ],
    ]),

    // ==================== VOICE ACHIEVEMENTS (10) ====================
    ...tiers('voice', 'voiceHours', n => `Spend ${formatCount(n)} hours in voice channels`, [
        [10, 'Voice Beginner', '🎤', 'common', 20],
        [50, 'Voice Regular', '🎤', 'common', 50],
        [100, 'Voice Enthusiast', '🎧', 'uncommon', 100],
        [250, 'Voice Champion', '🎧', 'rare', 250, true],
        [500, 'Voice Master', '🔊', 'epic', 500, true],
        [1000, 'Voice Legend', '📻', 'epic', 750, true],
        [2500, 'Voice Deity', '🎙️', 'legendary', 1000, true],
        [5000, 'Voice Immortal', '👑', 'mythic', 1500, true],
    ], { suffix: 'hrs' }),
    ...named('voice', 'special', [
        [
            'marathon', 'Voice Marathon',
            'Spend 12 continuous hours in a voice channel', '🏃', 'rare', 200, { type: 'continuous_session', hours: 12 }
        ],
        [
            'early_bird', 'Early Bird',
            'Spend 500 hours in voice between 6 AM and 10 AM', '🐦', 'epic', 300, { type: 'morning_voice', hours: 500, timeRange: [6, 7, 8, 9] }, true
        ],
    ]),

    // ==================== COMMAND ACHIEVEMENTS (8) ====================
    ...tiers('command', 'commandCount', n => `Run ${formatCount(n)} bot commands`, [
        [50, 'Command Novice', '⚙️', 'common', 15],
        [250, 'Command User', '⚙️', 'uncommon', 50],
        [500, 'Command Regular', '🔧', 'uncommon', 100],
        [1000, 'Command Expert', '🔧', 'rare', 200, true],
        [2500, 'Command Master', '🛠️', 'epic', 400, true],
        [5000, 'Command Virtuoso', '⚡', 'legendary', 750, true],
        [10000, 'Command Deity', '💎', 'mythic', 1000, true],
    ]),
    ...named('command', 'threshold', [
        [
            'explorer', 'Command Explorer',
            'Use 50 different bot commands', '🗺️', 'rare', 150, { uniqueCommands: 50 }
        ],
    ]),

    // ==================== SPECIAL/RARE ACHIEVEMENTS (12) ====================
    ...named('special', 'special', [
        [
            'first_message', 'Pioneer',
            'Send the first message in the server', '🏁', 'legendary', 500, { type: 'first_message' }, true
        ],
        [
            'first_voice', 'Voice Pioneer',
            'Be the first to join voice in the server', '🎤', 'legendary', 500, { type: 'first_voice' }, true
        ],
        [
            'perfect_week', 'Perfect Week',
            'Be active in all 168 hours of a week', '📆', 'epic', 400, { type: 'perfect_week', hours: 168 }
        ],
        [
            'perfect_month', 'Perfect Month',
            'Be active every single day for an entire month (30 days)', '📅', 'legendary', 600, { type: 'perfect_month', days: 30 }, true
        ],
        [
            'comeback_kid', 'Comeback Kid',
            'Return after 30+ days of inactivity and rebuild a 7-day streak', '🔄', 'rare', 150, { type: 'comeback', inactiveDays: 30, newStreak: 7 }
        ],
        ['freeze_master', 'Freeze Master', 'Use 12 streak freezes', '❄️', 'rare', 100, { type: 'freeze_count', count: 12 }],
        [
            'early_adopter', 'Early Adopter',
            'Join the server within its first week', '🌟', 'epic', 250, { type: 'early_adopter', days: 7 }, true
        ],
        [
            'anniversary_1y', 'First Anniversary',
            'Be active on the server\'s 1-year anniversary', '🎂', 'epic', 300, { type: 'server_anniversary', years: 1 }, true
        ],
        [
            'anniversary_2y', 'Second Anniversary',
            'Be active on the server\'s 2-year anniversary', '🎉', 'legendary', 500, { type: 'server_anniversary', years: 2 }, true
        ],
        [
            'weekend_warrior', 'Weekend Warrior',
            'Be more active on weekends than weekdays for 4 weeks', '🎮', 'uncommon', 75, { type: 'weekend_warrior', weeks: 4 }
        ],
        [
            'midnight_caller', 'Midnight Caller',
            'Send 100 messages within 1 minute of midnight (23:59-00:01)', '🕛', 'rare', 125, { type: 'midnight_messages', count: 100 }
        ],
        [
            'jack_of_all_trades', 'Jack of All Trades',
            'Reach milestones in all activity types (message, voice, commands)', '🎯', 'epic', 500, { type: 'all_milestones', messages: 5000, voice: 100, commands: 500 }, true
        ],
    ]),

    // ==================== SOCIAL ACHIEVEMENTS (8) ====================
    ...named('social', 'threshold', [
        ['bytepod_creator', 'BytePod Creator', 'Create your first BytePod', '🎙️', 'common', 10, { bytepodsCreated: 1 }],
        ['bytepod_host', 'BytePod Host', 'Create 50 BytePods', '🎙️', 'uncommon', 100, { bytepodsCreated: 50 }],
        ['bytepod_master', 'BytePod Master', 'Create 200 BytePods', '🎙️', 'rare', 300, { bytepodsCreated: 200 }, true],
    ]),
    ...named('social', 'special', [
        [
            'bookmark_collector', 'Bookmark Collector',
            'Save 100 bookmarks', '🔖', 'uncommon', 75, { type: 'bookmarks_saved', count: 100 }
        ],
        [
            'suggestion_maker', 'Suggestion Maker',
            'Submit 10 suggestions', '💡', 'common', 50, { type: 'suggestions_made', count: 10 }
        ],
        [
            'birthday_sharer', 'Birthday Sharer',
            'Add your birthday to the server', '🎂', 'common', 25, { type: 'birthday_set' }
        ],
        [
            'template_designer', 'Template Designer',
            'Create 5 BytePod templates', '📐', 'uncommon', 100, { type: 'templates_created', count: 5 }
        ],
    ]),

    // ==================== COMBO ACHIEVEMENTS (6) ====================
    ...named('combo', 'combo', [
        [
            'balanced_user', 'Balanced User',
            'Reach 1,000 messages, 100 hours voice, and 500 commands', '⚖️', 'epic', 400, { messages: 1000, voiceHours: 100, commands: 500 }, true
        ],
        [
            'super_active', 'Super Active',
            'Maintain a 30-day streak while having 100 total days', '🚀', 'rare', 350, { streak: 30, totalDays: 100 }, true
        ],
        [
            'ultimate_member', 'Ultimate Member',
            'Reach 10,000 messages, 500 hours voice, and 1,000 commands', '👑', 'legendary', 1000, { messages: 10000, voiceHours: 500, commands: 1000 }, true
        ],
        [
            'triple_threat', 'Triple Threat',
            'Have a 100-day streak, 500 total days, and 5,000 messages', '⚡', 'epic', 750, { streak: 100, totalDays: 500, messages: 5000 }
        ],
        [
            'consistency_king', 'Consistency King',
            'Maintain a 180-day streak with 365+ total days', '🔥', 'legendary', 900, { streak: 180, totalDays: 365 }, true
        ],
        [
            'endurance_champion', 'Endurance Champion',
            'Reach 1,000 total days, 50,000 messages, and 1,000 hours voice', '💎', 'mythic', 2000, { totalDays: 1000, messages: 50000, voiceHours: 1000 }, true
        ],
    ]),

    // ==================== META ACHIEVEMENTS (5) ====================
    ...named('meta', 'meta', [
        [
            'achievement_hunter', 'Achievement Hunter',
            'Unlock 10 achievements', '🏅', 'uncommon', 100, { achievementCount: 10 }
        ],
        [
            'achievement_master', 'Achievement Master',
            'Unlock 25 achievements', '🏆', 'rare', 300, { achievementCount: 25 }, true
        ],
        [
            'achievement_legend', 'Achievement Legend',
            'Unlock 50 achievements', '⭐', 'epic', 750, { achievementCount: 50 }, true
        ],
        [
            'achievement_god', 'Achievement God',
            'Unlock 75 achievements', '👑', 'legendary', 1500, { achievementCount: 75 }, true
        ],
        [
            'completionist', 'Completionist',
            'Unlock ALL achievements (excl. custom and seasonal)', '💎', 'mythic', 5000, { achievementCount: 82 }, true
        ],
    ]),
];

/**
 * Ordered views over existing achievement definitions. Chains introduce no
 * rewards or persistence: a step is complete only after its achievement award
 * is durable in activity_achievements.
 */
const ACHIEVEMENT_CHAINS = [
    {
        id: 'message_milestones',
        title: 'Message Milestones',
        description: 'Build your voice in the community.',
        emoji: '💬',
        steps: [
            { achievementId: 'message_100' }, { achievementId: 'message_500' },
            { achievementId: 'message_1000' }, { achievementId: 'message_5000' },
            { achievementId: 'message_10000' }, { achievementId: 'message_25000' },
            { achievementId: 'message_50000' }, { achievementId: 'message_100000' }
        ]
    },
    {
        id: 'voice_milestones',
        title: 'Voice Milestones',
        description: 'Make your mark in voice channels.',
        emoji: '🎤',
        steps: [
            { achievementId: 'voice_10hrs' }, { achievementId: 'voice_50hrs' },
            { achievementId: 'voice_100hrs' }, { achievementId: 'voice_250hrs' },
            { achievementId: 'voice_500hrs' }, { achievementId: 'voice_1000hrs' },
            { achievementId: 'voice_2500hrs' }, { achievementId: 'voice_5000hrs' }
        ]
    },
    {
        id: 'command_milestones',
        title: 'Command Milestones',
        description: 'Master ByteBot one command at a time.',
        emoji: '⚙️',
        steps: [
            { achievementId: 'command_50' }, { achievementId: 'command_250' },
            { achievementId: 'command_500' }, { achievementId: 'command_1000' },
            { achievementId: 'command_2500' }, { achievementId: 'command_5000' },
            { achievementId: 'command_10000' }
        ]
    }
];

/**
 * 16 Seasonal Achievement Definitions
 */
const SEASONAL_ACHIEVEMENTS = [
    // Halloween Event (October)
    ...season('Halloween', '2024-10-01', '2024-10-31', [
        [
            'halloween_2024', 'Spooky Season',
            'Be active during Halloween month and embrace the spooky vibes!', '🎃', 'epic', 100, { type: 'seasonal', activeDays: 7 }, true
        ],
        [
            'halloween_master', 'Halloween Legend',
            'Be active every day during Halloween month. True dedication to the spooky season!', '👻', 'legendary', 250, { type: 'seasonal', activeDays: 31 }, true
        ],
    ]),

    // Winter Holidays (December)
    ...season('Winter Holidays', '2024-12-01', '2024-12-31', [
        [
            'winter_wonderland', 'Winter Wonderland',
            'Spread holiday cheer by staying active throughout December!', '❄️', 'epic', 100, { type: 'seasonal', activeDays: 10 }, true
        ],
        [
            'santa_helper', 'Santa\'s Helper',
            'Join 10 voice channels during December - spreading joy everywhere!', '🎅', 'rare', 75, { type: 'seasonal', channelJoins: 10 }, true
        ],
        [
            'gift_giver', 'Gift Giver',
            'Send 100 messages during the holiday season to spread cheer!', '🎁', 'uncommon', 50, { type: 'seasonal', messages: 100 }
        ],
    ]),

    // New Year's Event (Year-spanning: Dec 26 - Jan 5)
    ...season('New Year', '2024-12-26', '2025-01-05', [
        [
            'new_year', 'New Year, New Me',
            'Ring in the new year by being active during the new year celebration!', '🎊', 'epic', 100, { type: 'seasonal', activeDays: 5 }, true
        ],
        [
            'countdown_champion', 'Countdown Champion',
            'Be active every single day of the new year celebration period!', '🎆', 'legendary', 200, { type: 'seasonal', activeDays: 11 }, true
        ],
    ]),

    // Valentine's Day (February 1-14)
    ...season('Valentine\'s Day', '2024-02-01', '2024-02-14', [
        [
            'valentine', 'Spreading Love',
            'Share the love by being active during Valentine\'s season!', '💝', 'rare', 75, { type: 'seasonal', activeDays: 7 }, true
        ],
        [
            'cupid', 'Cupid\'s Favorite',
            'Use 25 reactions during Valentine\'s season to spread love!', '💘', 'uncommon', 50, { type: 'seasonal', reactions: 25 }
        ],
    ]),

    // Spring Event (March 20 - April 20)
    ...season('Spring', '2024-03-20', '2024-04-20', [
        [
            'spring_bloom', 'Spring Has Sprung',
            'Welcome spring by staying active as nature awakens!', '🌸', 'rare', 75, { type: 'seasonal', activeDays: 15 }, true
        ],
        [
            'april_showers', 'April Showers',
            'Be active throughout April to bring May flowers!', '🌧️', 'uncommon', 50, { type: 'seasonal', activeDays: 10 }
        ],
    ]),

    // Summer Event (June 1 - August 31)
    ...season('Summer', '2024-06-01', '2024-08-31', [
        [
            'summer_vibes', 'Summer Vibes',
            'Enjoy the summer by staying active throughout the sunny season!', '☀️', 'epic', 150, { type: 'seasonal', activeDays: 30 }, true
        ],
        [
            'beach_bum', 'Beach Bum',
            'Spend 50 hours in voice during summer - chillin\' with the crew!', '🏖️', 'rare', 100, { type: 'seasonal', voiceHours: 50 }, true
        ],
        [
            'endless_summer', 'Endless Summer',
            'Be active every single day of summer. Ultimate dedication!', '🌊', 'mythic', 500, { type: 'seasonal', activeDays: 92 }, true
        ],
    ]),

    // Fall Event (September 1 - November 30)
    ...season('Fall', '2024-09-01', '2024-11-30', [
        [
            'autumn_leaves', 'Autumn Leaves',
            'Watch the leaves fall while staying active throughout autumn!', '🍂', 'rare', 75, { type: 'seasonal', activeDays: 20 }, true
        ],
        [
            'harvest_helper', 'Harvest Helper',
            'Send 500 messages during the harvest season!', '🎃', 'uncommon', 60, { type: 'seasonal', messages: 500 }
        ],
    ]),
];

module.exports = {
    CORE_ACHIEVEMENTS,
    SEASONAL_ACHIEVEMENTS,
    ACHIEVEMENT_CHAINS,
    ALL_ACHIEVEMENTS: [...CORE_ACHIEVEMENTS, ...SEASONAL_ACHIEVEMENTS]
};
