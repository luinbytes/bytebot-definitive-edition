// In-process BytePod ownership coordination shared by voiceStateUpdate, ready and the reclaim buttons.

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

// Pods whose reclaimRequestPending was reserved by this process; startup recovery must not release them.
const reclaimReservationsSinceBoot = new Set();

module.exports = { withPodLock, reclaimReservationsSinceBoot };
