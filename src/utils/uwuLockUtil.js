const { MessageType, PermissionFlagsBits } = require('discord.js');
const { randomInt } = require('crypto');
const { and, eq } = require('drizzle-orm');
const { db } = require('../database');
const { uwuLockMembers, uwuRouletteConfigs } = require('../database/schema');
const logger = require('./logger');

const FUNCTIONAL_TOKEN = /```[\s\S]*?```|`[^`\n]*`|https?:\/\/\S+|<[^>\n]+>/g;
const WEBHOOK_NAME = 'ByteBot UwU Lock';
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;
const ROULETTE_WINDOW_MS = 10_000;
const MAX_ROULETTE_REPLAYS = 10;
const MAX_CACHED_GUILDS = 256;
// UwU commands and guild deletion invalidate this cache after their writes.
const guildSettings = new Map();
const rouletteWindows = new Map();
const webhookRequests = new Map();

function getReplayWebhook(channel, botId) {
    let request = webhookRequests.get(channel.id);
    if (!request) {
        request = channel.fetchWebhooks().then(webhooks =>
            Array.from(webhooks.values()).find(item =>
                item.owner?.id === botId && item.name === WEBHOOK_NAME
            ) || channel.createWebhook({ name: WEBHOOK_NAME, reason: 'UwU Lock message replay' })
        );
        webhookRequests.set(channel.id, request);
        request.finally(() => {
            if (webhookRequests.get(channel.id) === request) webhookRequests.delete(channel.id);
        }).catch(() => {});
    }
    return request;
}

function uwuifyText(text) {
    const input = String(text ?? '');
    let cursor = 0;
    let result = '';

    for (const match of input.matchAll(FUNCTIONAL_TOKEN)) {
        result += input.slice(cursor, match.index).replace(/[rl]/g, 'w').replace(/[RL]/g, 'W');
        result += match[0];
        cursor = match.index + match[0].length;
    }

    return result + input.slice(cursor).replace(/[rl]/g, 'w').replace(/[RL]/g, 'W');
}

function getUwuLockState(guildId, userId) {
    return db.select()
        .from(uwuLockMembers)
        .where(and(eq(uwuLockMembers.guildId, guildId), eq(uwuLockMembers.userId, userId)))
        .get();
}

function getGuildSettings(guildId) {
    let settings = guildSettings.get(guildId);
    if (settings) return settings;
    const members = db.select({ userId: uwuLockMembers.userId, state: uwuLockMembers.state })
        .from(uwuLockMembers).where(eq(uwuLockMembers.guildId, guildId)).all();
    const roulette = db.select({ percentage: uwuRouletteConfigs.percentage })
        .from(uwuRouletteConfigs).where(eq(uwuRouletteConfigs.guildId, guildId)).get();
    settings = { members: new Map(members.map(({ userId, state }) => [userId, state])), percentage: roulette?.percentage || 0 };
    if (guildSettings.size >= MAX_CACHED_GUILDS) guildSettings.delete(guildSettings.keys().next().value);
    guildSettings.set(guildId, settings);
    return settings;
}

function invalidateUwuSettings(guildId) {
    guildSettings.delete(guildId);
}

function setUwuLockState(guildId, userId, state) {
    if (state !== 'target' && state !== 'protected') {
        throw new Error(`Invalid UwU Lock state: ${state}`);
    }

    const result = db.insert(uwuLockMembers)
        .values({ guildId, userId, state })
        .onConflictDoUpdate({
            target: [uwuLockMembers.guildId, uwuLockMembers.userId],
            set: { state }
        })
        .run();
    invalidateUwuSettings(guildId);
    return result;
}

function removeUwuLockState(guildId, userId, state) {
    const result = db.delete(uwuLockMembers)
        .where(and(
            eq(uwuLockMembers.guildId, guildId),
            eq(uwuLockMembers.userId, userId),
            eq(uwuLockMembers.state, state)
        ))
        .run();
    invalidateUwuSettings(guildId);
    return result;
}

function listUwuLockMembers(guildId, state) {
    return db.select()
        .from(uwuLockMembers)
        .where(and(eq(uwuLockMembers.guildId, guildId), eq(uwuLockMembers.state, state)))
        .orderBy(uwuLockMembers.userId)
        .all();
}

function setUwuRoulette(guildId, percentage) {
    if (!Number.isInteger(percentage) || percentage < 0 || percentage > 100) {
        throw new Error('UwU Roulette percentage must be an integer from 0 to 100.');
    }
    const result = percentage === 0
        ? db.delete(uwuRouletteConfigs).where(eq(uwuRouletteConfigs.guildId, guildId)).run()
        : db.insert(uwuRouletteConfigs).values({ guildId, percentage, updatedAt: Date.now() }).onConflictDoUpdate({
            target: uwuRouletteConfigs.guildId,
            set: { percentage, updatedAt: Date.now() }
        }).run();
    invalidateUwuSettings(guildId);
    return result;
}

function rouletteSelected(message, percentage) {
    const key = `${message.guild.id}:${message.channelId || message.channel.id}`;
    const now = Date.now();
    let window = rouletteWindows.get(key);
    if (!window || now - window.startedAt >= ROULETTE_WINDOW_MS) window = { startedAt: now, replays: 0 };
    if (window.replays >= MAX_ROULETTE_REPLAYS || randomInt(100) >= percentage) return false;
    window.replays += 1;
    if (!rouletteWindows.has(key) && rouletteWindows.size >= 1000) {
        rouletteWindows.delete(rouletteWindows.keys().next().value);
    }
    rouletteWindows.set(key, window);
    return true;
}

async function handleUwuLockMessage(message) {
    if (!message.guild || message.author?.bot || message.webhookId || message.system) return false;
    if (message.author.id === message.guild.ownerId || message.author.id === message.client.user.id) return false;
    if (message.type !== MessageType.Default || message.reference || message.poll) return false;
    if (message.components?.length || message.stickers?.size) return false;
    const { members, percentage } = getGuildSettings(message.guild.id);
    let state = members.get(message.author.id);
    if (state === 'protected' || (state !== 'target' && !percentage)) return false;

    const attachments = Array.from(message.attachments?.values?.() || []);
    const attachmentBytes = attachments.reduce((total, attachment) => total + (attachment.size || 0), 0);
    if (attachments.length > MAX_ATTACHMENTS || attachmentBytes > MAX_ATTACHMENT_BYTES) return false;
    if (attachments.some(attachment => !attachment.url || !attachment.name || !attachment.size)) return false;

    const sourceChannel = message.channel;
    const webhookChannel = sourceChannel.isThread?.() ? sourceChannel.parent : sourceChannel;
    const botMember = message.guild.members.me;
    const sourcePermissions = sourceChannel.permissionsFor?.(botMember);
    const webhookPermissions = webhookChannel?.permissionsFor?.(botMember);
    if (!webhookChannel || !message.deletable) return false;
    if (!sourcePermissions?.has(PermissionFlagsBits.ManageMessages)) return false;
    if (!webhookPermissions?.has(PermissionFlagsBits.ManageWebhooks)) return false;
    // Another process may have changed the row since the cache loaded; confirm right before replaying.
    // Ordinary members pass roulette up front so the cache fast path needs no DB read.
    const cachedTarget = state === 'target';
    if (!cachedTarget && (!percentage || !rouletteSelected(message, percentage))) return false;
    let rouletteSettled = !cachedTarget;
    const stillEligible = () => {
        const fresh = getUwuLockState(message.guild.id, message.author.id)?.state;
        if (fresh) members.set(message.author.id, fresh);
        else members.delete(message.author.id);
        if (fresh === 'protected') return false;
        if (fresh === 'target' || rouletteSettled) return true;
        // A cached target whose row is gone is an ordinary member again: roulette decides once, as before.
        rouletteSettled = true;
        return Boolean(percentage) && rouletteSelected(message, percentage);
    };

    let webhook;
    try {
        webhook = await getReplayWebhook(webhookChannel, message.client.user.id);
    } catch (error) {
        logger.warn(`UwU Lock replay failed for message ${message.id}: ${error.message}`);
        // An ineligible member's message must still reach the rest of the pipeline.
        try {
            return stillEligible();
        } catch (recheckError) {
            logger.warn(`UwU Lock recheck failed for message ${message.id}: ${recheckError.message}`);
            return true;
        }
    }

    let replay;
    try {
        // No await between this read and webhook.send, so the webhook lookup cannot race a protect.
        if (!stillEligible()) return false;
        const payload = {
            content: uwuifyText(message.content),
            username: (message.member?.displayName || message.author.username).slice(0, 80),
            avatarURL: message.author.displayAvatarURL({ extension: 'png', size: 256 }),
            allowedMentions: { parse: [], repliedUser: false }
        };

        if (attachments.length) {
            payload.files = attachments.map(attachment => ({
                attachment: attachment.url,
                name: attachment.name
            }));
        }
        if (sourceChannel.isThread?.()) payload.threadId = sourceChannel.id;

        replay = await webhook.send(payload);
    } catch (error) {
        logger.warn(`UwU Lock replay failed for message ${message.id}: ${error.message}`);
        return true;
    }

    // The send was in flight: recheck with no await before the delete so a protect cannot slip in.
    let eligibleAfterSend;
    try {
        eligibleAfterSend = stillEligible();
    } catch (error) {
        logger.warn(`UwU Lock recheck failed for message ${message.id}: ${error.message}`);
        eligibleAfterSend = false;
    }
    if (!eligibleAfterSend) {
        try {
            await webhook.deleteMessage(replay, sourceChannel.isThread?.() ? sourceChannel.id : undefined);
        } catch (cleanupError) {
            logger.warn(`UwU Lock replay cleanup failed for message ${message.id}: ${cleanupError.message}`);
        }
        return false;
    }

    try {
        await message.delete();
        logger.info(`UwU Lock replayed message ${message.id} in guild ${message.guild.id}`);
    } catch (error) {
        logger.warn(`UwU Lock original delete failed for message ${message.id}: ${error.message}`);
        const originalStillExists = await sourceChannel.messages?.fetch({ message: message.id, force: true })
            .then(() => true)
            .catch(() => false);
        if (!originalStillExists) {
            logger.warn(`UwU Lock kept replay ${message.id} because original state is unknown`);
            return true;
        }
        try {
            await replay.delete();
        } catch (cleanupError) {
            logger.warn(`UwU Lock replay cleanup failed for message ${message.id}: ${cleanupError.message}`);
        }
    }

    return true;
}

module.exports = {
    getUwuLockState,
    handleUwuLockMessage,
    invalidateUwuSettings,
    listUwuLockMembers,
    removeUwuLockState,
    setUwuLockState,
    setUwuRoulette,
    uwuifyText
};
