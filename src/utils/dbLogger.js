const logger = require('./logger');

const config = require('./config');

// config.json > logging.database turns this logging on.

async function logDbOperation(operation, table, dbFunction, context = {}) {
    if (config.logging?.database === false) return dbFunction();

    const startTime = Date.now();
    const operationId = Math.random().toString(36).substring(2, 9);
    const label = `[${operationId}] ${operation} on ${table}`;
    try {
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
        logger.errorContext(`Database ${operation} failed on ${table}`, error, {
            operationId,
            duration: `${Date.now() - startTime}ms`,
            table,
            operation,
            ...context
        }, 'DB');

        throw error;
    }
}

const dbLog = {
    select: logDbOperation.bind(null, 'SELECT'),
    insert: logDbOperation.bind(null, 'INSERT'),
    update: logDbOperation.bind(null, 'UPDATE'),
    delete: logDbOperation.bind(null, 'DELETE')
};

module.exports = { dbLog };
