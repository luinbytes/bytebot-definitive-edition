// In-process BytePod ownership coordination shared by voiceStateUpdate, ready and the reclaim buttons.
const { eq } = require('drizzle-orm');
const { db } = require('../../database');
const { bytepods } = require('../../database/schema');
const { dbLog } = require('../dbLogger');
const logger = require('../logger');
const { ensureOwnerPermissions } = require('./bytepodPermissions');

// Backoff before each retry of a failed ownership step; its length is the max retry count.
const OWNERSHIP_TRANSFER_RETRY_DELAYS_MS = [30 * 1000, 2 * 60 * 1000, 10 * 60 * 1000];

const podLocks = new Map();

// Run fn with exclusive ownership-transfer access to one pod; callers queue in arrival order.
async function withPodLock(channelId, fn) {
    const previous = podLocks.get(channelId) ?? Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    podLocks.set(channelId, tail);
    await previous;
    try {
        return await fn();
    } finally {
        release();
        if (podLocks.get(channelId) === tail) podLocks.delete(channelId);
    }
}

// Channels in an ongoing ownership transfer: channelId -> { ownerId, returned }. The voice handler
// sets `returned` synchronously when the owner rejoins, so the commit can see it without a DB write.
const transfersInFlight = new Map();

// channelId -> timeoutId of the one pending owner-permission reconcile chain per pod.
const pendingOwnerReconciles = new Map();

/**
 * Retry granting the current DB owner its permissions after a failed grant. Re-reads the owner at
 * fire time, never writes the DB and never announces, so it is safe to repeat.
 */
function scheduleOwnerReconcile(channel, attempt = 0) {
    if (pendingOwnerReconciles.has(channel.id)) return;
    const delay = OWNERSHIP_TRANSFER_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) {
        logger.warn(`BytePod ${channel.id} owner permission reconcile failed after ${attempt} attempts, giving up`);
        return;
    }
    pendingOwnerReconciles.set(channel.id, setTimeout(async () => {
        pendingOwnerReconciles.delete(channel.id);
        try {
            await withPodLock(channel.id, async () => {
                const pod = await dbLog.select('bytepods',
                    () => db.select().from(bytepods).where(eq(bytepods.channelId, channel.id)).get(),
                    { podId: channel.id, operation: 'ownerReconcile' }
                );
                if (pod) await ensureOwnerPermissions(channel, pod.ownerId);
            });
        } catch (error) {
            if (error.code === 10003) return;
            logger.warn(`BytePod ${channel.id} owner permission reconcile failed: ${error.message}`);
            scheduleOwnerReconcile(channel, attempt + 1);
        }
    }, delay));
}

// Pods whose reclaimRequestPending was reserved by this process; startup recovery must not release them.
const reclaimReservationsSinceBoot = new Set();

// Startup recovery is over: nothing reads the set again, so stop it growing for the process lifetime.
function endReclaimRecovery() {
    reclaimReservationsSinceBoot.clear();
    reclaimReservationsSinceBoot.add = () => reclaimReservationsSinceBoot;
}

module.exports = {
    OWNERSHIP_TRANSFER_RETRY_DELAYS_MS,
    withPodLock,
    transfersInFlight,
    scheduleOwnerReconcile,
    reclaimReservationsSinceBoot,
    endReclaimRecovery
};
