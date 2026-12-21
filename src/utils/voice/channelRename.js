// Discord allows two name changes per channel every 10 minutes. discord.js queues a third until the
// window opens, which looks like a hung command, so refuse it up front with the time it will work again.
const RENAME_WINDOW_MS = 10 * 60 * 1000;
const RENAMES_PER_WINDOW = 2;
const renames = new Map(); // channelId -> recent rename timestamps

function nextRenameAt(channelId, now = Date.now()) {
    const recent = (renames.get(channelId) || []).filter(at => now - at < RENAME_WINDOW_MS);
    renames.set(channelId, recent);
    return recent.length < RENAMES_PER_WINDOW ? null : recent[0] + RENAME_WINDOW_MS;
}

async function renameChannel(channel, name, now = Date.now()) {
    const availableAt = nextRenameAt(channel.id, now);
    if (availableAt) {
        throw new Error(`Discord only allows two renames every 10 minutes. Try again <t:${Math.ceil(availableAt / 1000)}:R>.`);
    }
    renames.get(channel.id).push(now);
    try {
        return await channel.setName(name);
    } catch (error) {
        const recent = renames.get(channel.id) || [];
        renames.set(channel.id, recent.filter(at => at !== now));
        throw error;
    }
}

function clearRenameHistory() {
    renames.clear();
}

module.exports = { RENAME_WINDOW_MS, renameChannel, nextRenameAt, clearRenameHistory };
