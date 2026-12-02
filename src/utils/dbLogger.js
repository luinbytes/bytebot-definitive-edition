const logger = require('./logger');

// Load config with local overrides
const config = require('./config');

/**
 * Database Logger Wrapper
 *
 * Provides logging for all database operations to aid in debugging and monitoring.
 * Logs operation type, table name, success/failure, and execution time.
 *
 * Logging can be toggled via config.json > logging.database
 *
 * Usage:
 *   const { logDbOperation } = require('./utils/dbLogger');
 *
 *   // Wrap any database operation
 *   const result = await logDbOperation(
 *       'SELECT',
 *       'users',
 *       () => db.select().from(users).where(eq(users.id, userId))
 *   );
 */

/**
 * Log and execute a database operation
 *
 * @param {string} operation - Operation type (SELECT, INSERT, UPDATE, DELETE, etc.)
 * @param {string} table - Table name being operated on
 * @param {Function} dbFunction - Async function that performs the database operation
 * @param {Object} context - Additional context for logging (userId, guildId, etc.)
 * @returns {Promise<any>} - Result from the database operation
 */
async function logDbOperation(operation, table, dbFunction, context = {}) {
    if (config.logging?.database === false) return dbFunction();

    const startTime = Date.now();
    const operationId = Math.random().toString(36).substring(2, 9);
    const label = `[${operationId}] ${operation} on ${table}`;
    try {
        // Log the start of the operation (if enabled)
        const contextStr = Object.keys(context).length > 0 ? ` | Context: ${JSON.stringify(context)}` : '';
        logger.debug(label + contextStr, 'DB');

        // Execute the database operation, preserving the row summary for promises.
        let result = dbFunction();
        let resultInfo = '';
        if (result && typeof result.then === 'function') {
            result = await result;
            const rows = Array.isArray(result) ? `${result.length} rows` : result ? '1 row' : 'null';
            resultInfo = ` - ${rows}`;
        }
        logger.debug(`${label} ✓ (${Date.now() - startTime}ms)${resultInfo}`, 'DB');
        return result;
    } catch (error) {
        // Log the error with full context (if enabled)
        logger.errorContext(`Database ${operation} failed on ${table}`, error, {
            operationId,
            duration: `${Date.now() - startTime}ms`,
            table,
            operation,
            ...context
        }, 'DB');

        // Re-throw the error to maintain normal error flow
        throw error;
    }
}

const logSelect = logDbOperation.bind(null, 'SELECT');
const logInsert = logDbOperation.bind(null, 'INSERT');
const logUpdate = logDbOperation.bind(null, 'UPDATE');
const logDelete = logDbOperation.bind(null, 'DELETE');

/**
 * Convenience wrapper for common patterns
 *
 * @example
 * // Instead of:
 * const user = await db.select().from(users).where(eq(users.id, userId)).get();
 *
 * // Use:
 * const user = await dbLog.select('users',
 *     () => db.select().from(users).where(eq(users.id, userId)).get(),
 *     { userId }
 * );
 */
const dbLog = {
    select: logSelect,
    insert: logInsert,
    update: logUpdate,
    delete: logDelete,
    operation: logDbOperation
};

module.exports = {
    logDbOperation,
    logSelect,
    logInsert,
    logUpdate,
    logDelete,
    dbLog
};
