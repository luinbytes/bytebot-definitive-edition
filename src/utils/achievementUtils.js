/**
 * Achievement utility functions
 * Centralized helpers for achievement display and formatting
 */

/**
 * Achievement milestone constants
 */
const MILESTONES = {
    streak: [3, 5, 7, 10, 14, 21, 30, 45, 60, 90, 120, 150, 180, 270, 365, 500, 730, 1000],
    totalDays: [30, 50, 100, 150, 250, 365, 500, 750, 1000, 1500],
    messages: [100, 500, 1000, 5000, 10000, 25000, 50000, 100000],
    voiceHours: [10, 50, 100, 250, 500, 1000, 2500, 5000],
    commands: [50, 100, 500, 1000, 2500, 5000, 10000],
    reactions: [50, 100, 500, 1000, 2500, 5000]
};

const RARITY_EMOJIS = {
    common: '⚪',
    uncommon: '🟢',
    rare: '🔵',
    epic: '🟣',
    legendary: '🟠',
    mythic: '🔴'
};

/**
 * Get rarity emoji indicator
 * @param {string} rarity - Achievement rarity (common, uncommon, rare, epic, legendary, mythic)
 * @returns {string} - Rarity emoji
 */
function getRarityEmoji(rarity) {
    return RARITY_EMOJIS[rarity] || '⚪';
}

/**
 * Get user tier badge based on total achievement count
 * @param {number} achievementCount - Total achievements earned
 * @returns {Object} - { tier, emoji, name, color }
 */
function getTierBadge(achievementCount) {
    if (achievementCount >= 82) return { tier: 7, emoji: '👑', name: 'Legend', color: '#FFD700' };
    if (achievementCount >= 60) return { tier: 6, emoji: '💎', name: 'Master', color: '#00FFFF' };
    if (achievementCount >= 40) return { tier: 5, emoji: '🏆', name: 'Champion', color: '#FFA500' };
    if (achievementCount >= 25) return { tier: 4, emoji: '⭐', name: 'Expert', color: '#9B59B6' };
    if (achievementCount >= 15) return { tier: 3, emoji: '🌟', name: 'Advanced', color: '#3498DB' };
    if (achievementCount >= 8) return { tier: 2, emoji: '✨', name: 'Intermediate', color: '#2ECC71' };
    if (achievementCount >= 3) return { tier: 1, emoji: '🔰', name: 'Beginner', color: '#95A5A6' };
    return { tier: 0, emoji: '🥚', name: 'Newcomer', color: '#BDC3C7' };
}

/**
 * Get emoji based on streak length
 * @param {number} streak - Current streak value
 * @returns {string} - Streak emoji
 */
function getStreakEmoji(streak) {
    if (streak === 0) return '💤';
    if (streak < 7) return '🔥';
    if (streak < 30) return '⚡';
    if (streak < 90) return '💪';
    if (streak < 365) return '🏆';
    return '👑';
}

/**
 * Create visual progress bar
 * @param {number} current - Current value
 * @param {number} target - Target value
 * @param {number} length - Bar length (default 10)
 * @returns {string} - Progress bar with percentage
 */
function createProgressBar(current, target, length = 10) {
    const percentage = Math.min(current / target, 1);
    const filled = Math.round(percentage * length);
    const empty = length - filled;

    const bar = '█'.repeat(filled) + '░'.repeat(empty);
    const percent = Math.round(percentage * 100);

    return `${bar} ${percent}%`;
}

/**
 * Find next milestone in a milestone array
 * @param {number} current - Current value
 * @param {string} type - Milestone type (streak, totalDays, messages, voiceHours, commands, reactions)
 * @returns {number} - Next milestone value
 */
function getNextMilestone(current, type) {
    const milestones = MILESTONES[type];
    if (!milestones) return current + 1;

    const next = milestones.find(m => m > current);
    return next || milestones[milestones.length - 1];
}

module.exports = {
    getRarityEmoji,
    getTierBadge,
    getStreakEmoji,
    createProgressBar,
    getNextMilestone
};
