// Discord's audit log names ByteBot as the executor of every action a moderator runs through it,
// so AntiNuke would never count them. Moderation records who asked for each member action here,
// and AntiNuke swaps that person in when it sees ByteBot in the audit entry.
const DELEGATION_TTL_MS = 60_000;
const MODULE_FOR_ACTION = { BAN: 'ban', SOFTBAN: 'ban', HARDBAN: 'ban', TEMPBAN: 'ban', KICK: 'kick' };
const delegations = new Map();

const keyOf = (guildId, module, targetId) => `${guildId}:${module}:${targetId}`;

function recordDelegatedAction({ guildId, action, targetId, executorId, now = Date.now() }) {
    const module = MODULE_FOR_ACTION[action];
    if (!module || !guildId || !targetId || !executorId) return;
    for (const [key, entry] of delegations) if (entry.expiresAt <= now) delegations.delete(key);
    delegations.set(keyOf(guildId, module, targetId), { executorId, expiresAt: now + DELEGATION_TTL_MS });
}

function delegatedExecutor(guildId, module, targetId, now = Date.now()) {
    const entry = delegations.get(keyOf(guildId, module, targetId));
    if (!entry || entry.expiresAt <= now) return null;
    return entry.executorId;
}

function clearDelegations() {
    delegations.clear();
}

module.exports = { DELEGATION_TTL_MS, recordDelegatedAction, delegatedExecutor, clearDelegations };
