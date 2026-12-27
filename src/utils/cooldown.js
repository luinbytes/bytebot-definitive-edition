// Command cooldowns live in client.cooldowns: command name, then user id, then when the command was last used.

/** Returns the unix second the cooldown ends, or null when the command can run. */
function cooldownEnd(cooldowns, name, userId, seconds) {
    const end = (cooldowns.get(name)?.get(userId) ?? -Infinity) + seconds * 1000;
    return Date.now() < end ? Math.round(end / 1000) : null;
}

function startCooldown(cooldowns, name, userId, seconds) {
    if (!cooldowns.has(name)) cooldowns.set(name, new Map());
    const timestamps = cooldowns.get(name);
    timestamps.set(userId, Date.now());
    setTimeout(() => timestamps.delete(userId), seconds * 1000).unref();
}

module.exports = { cooldownEnd, startCooldown };
