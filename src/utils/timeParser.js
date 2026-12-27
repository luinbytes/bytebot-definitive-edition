const UNIT_MS = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 };
const DURATION_UNITS = [['week', UNIT_MS.w], ['day', UNIT_MS.d], ['hour', UNIT_MS.h], ['minute', UNIT_MS.m], ['second', UNIT_MS.s]];
const ONE_YEAR = 31536000000;
const INVALID_FORMAT = {
    success: false,
    error: 'Invalid time format. Examples: `10m`, `2h`, `3d`, `1w`, `2h 30m`'
};

/**
 * Parse a time string into a future timestamp
 * @param {string} input - Duration string (e.g., "10m", "2h 30m")
 * @returns {Object} - { success: boolean, timestamp?: number, duration?: number, error?: string }
 */
function parseTime(input) {
    const normalized = input.toLowerCase().trim();
    if (!/^(?:\d+[smhdw]\s*)+$/.test(normalized)) return INVALID_FORMAT;

    let totalMs = 0;
    for (const [, value, unit] of normalized.matchAll(/(\d+)([smhdw])/g)) totalMs += Number(value) * UNIT_MS[unit];
    if (totalMs === 0) return INVALID_FORMAT;

    if (totalMs > ONE_YEAR) {
        return {
            success: false,
            error: 'Maximum reminder duration is 1 year.'
        };
    }

    const timestamp = Date.now() + totalMs;

    return {
        success: true,
        timestamp,
        duration: totalMs
    };
}

function formatDuration(ms) {
    const parts = [];

    for (const [name, unitMs] of DURATION_UNITS) {
        const count = Math.floor(ms / unitMs);
        if (count > 0) parts.push(`${count} ${name}${count > 1 ? 's' : ''}`);
        ms %= unitMs;
    }

    if (parts.length === 0) return '0 seconds';
    if (parts.length === 1) return parts[0];
    if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;

    const last = parts.pop();
    return `${parts.join(', ')}, and ${last}`;
}

// Whole seconds -> compact text, e.g. 3661 -> "1h 1m 1s".
function formatDurationSeconds(totalSeconds) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    const parts = [];
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0) parts.push(`${minutes}m`);
    if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);

    return parts.join(' ');
}

module.exports = {
    parseTime,
    formatDuration,
    formatDurationSeconds
};
