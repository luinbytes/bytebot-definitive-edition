/** Returns a function that runs tasks with the same key one after another, in this process only. */
function createKeyedLock() {
    const operations = new Map();
    return async (key, task) => {
        const previous = operations.get(key) || Promise.resolve();
        const operation = previous.catch(() => {}).then(task);
        operations.set(key, operation);
        try {
            return await operation;
        } finally {
            if (operations.get(key) === operation) operations.delete(key);
        }
    };
}

module.exports = { createKeyedLock, runGuildLifecycle: createKeyedLock() };
