const MILESTONES = {
    streak: [3, 5, 7, 10, 14, 21, 30, 45, 60, 90, 120, 150, 180, 270, 365, 500, 730, 1000],
    totalDays: [30, 50, 100, 150, 250, 365, 500, 750, 1000, 1500],
    messages: [100, 500, 1000, 5000, 10000, 25000, 50000, 100000],
    voiceHours: [10, 50, 100, 250, 500, 1000, 2500, 5000]
};

const RARITY_EMOJIS = {
    common: '⚪',
    uncommon: '🟢',
    rare: '🔵',
    epic: '🟣',
    legendary: '🟠',
    mythic: '🔴'
};

function getRarityEmoji(rarity) {
    return RARITY_EMOJIS[rarity] || '⚪';
}

function getStreakEmoji(streak) {
    if (streak === 0) return '💤';
    if (streak < 7) return '🔥';
    if (streak < 30) return '⚡';
    if (streak < 90) return '💪';
    if (streak < 365) return '🏆';
    return '👑';
}

function createProgressBar(current, target, length = 10) {
    const percentage = Math.min(current / target, 1);
    const filled = Math.round(percentage * length);
    const empty = length - filled;

    const bar = '█'.repeat(filled) + '░'.repeat(empty);
    const percent = Math.round(percentage * 100);

    return `${bar} ${percent}%`;
}

function getNextMilestone(current, type) {
    const milestones = MILESTONES[type];

    const next = milestones.find(m => m > current);
    return next || milestones[milestones.length - 1];
}

module.exports = {
    getRarityEmoji,
    getStreakEmoji,
    createProgressBar,
    getNextMilestone
};
