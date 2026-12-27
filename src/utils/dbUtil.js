const { db } = require('../database');
const { sql, getTableName } = require('drizzle-orm');
const { dbLog } = require('./dbLogger');
const logger = require('./logger');

function isUniqueViolation(error) {
    for (let current = error; current; current = current.cause) {
        if (current.code === 'SQLITE_CONSTRAINT_UNIQUE' || current.code === 'SQLITE_CONSTRAINT_PRIMARYKEY'
            || /UNIQUE constraint failed/.test(current.message || '')) return true;
    }
    return false;
}

/**
 * Upsert operation - Update if exists, insert if not
 *
 * @param {Object} table - Drizzle table reference
 * @param {Function} whereClause - Function that returns where condition (e.g., () => eq(table.id, value))
 * @param {Object} updateValues - Values to set on update
 * @param {Object} insertValues - Values to use on insert (defaults to updateValues if not provided)
 * @param {Object} metadata - Optional metadata for dbLog
 * @returns {Promise<Object>} { success: boolean, record: Object, created: boolean }
 */
async function upsert(table, whereClause, updateValues, insertValues = null, metadata = {}) {
    try {
        // Check if record exists
        const existing = await dbLog.select(getTableName(table),
            () => db.select()
                .from(table)
                .where(whereClause())
                .get(),
            { ...metadata, operation: 'upsert-check' }
        );

        if (existing) {
            // Update existing record
            await dbLog.update(getTableName(table),
                () => db.update(table)
                    .set(updateValues)
                    .where(whereClause()),
                { ...metadata, operation: 'upsert-update' }
            );

            return {
                success: true,
                record: { ...existing, ...updateValues },
                created: false
            };
        } else {
            // Insert new record
            const valuesToInsert = insertValues || updateValues;
            try {
                const result = await dbLog.insert(getTableName(table),
                    () => db.insert(table)
                        .values(valuesToInsert)
                        .returning(),
                    { ...metadata, operation: 'upsert-insert' }
                );
                return {
                    success: true,
                    record: result[0] || valuesToInsert,
                    created: true
                };
            } catch (error) {
                // Someone inserted the same row between the check and this insert; the unique index
                // caught it, so update that row instead.
                if (!isUniqueViolation(error)) throw error;
                await dbLog.update(getTableName(table),
                    () => db.update(table).set(updateValues).where(whereClause()),
                    { ...metadata, operation: 'upsert-update-after-race' }
                );
                const record = db.select().from(table).where(whereClause()).get();
                return { success: true, record, created: false };
            }
        }
    } catch (error) {
        logger.error(`Failed to upsert in ${getTableName(table)}:`, error);
        return {
            success: false,
            error: error.message
        };
    }
}

/**
 * Get record count using efficient SQL COUNT(*)
 *
 * PERFORMANCE CRITICAL: Use this instead of .all().then(arr => arr.length)
 * Can be 10-100x faster for large result sets
 *
 * @param {Object} table - Drizzle table reference
 * @param {Function} whereClause - Function that returns where condition (optional)
 * @param {Object} metadata - Optional metadata for dbLog
 * @returns {Promise<number>} Count of matching records
 */
async function getCount(table, whereClause = null, metadata = {}) {
    try {
        let query = db.select({ count: sql`count(*)` }).from(table);

        if (whereClause) {
            query = query.where(whereClause());
        }

        const result = await dbLog.select(getTableName(table),
            () => query.get(),
            { ...metadata, operation: 'count' }
        );

        return result?.count || 0;
    } catch (error) {
        logger.error(`Failed to count in ${getTableName(table)}:`, error);
        return 0;
    }
}

module.exports = {
    upsert,
    getCount
};
