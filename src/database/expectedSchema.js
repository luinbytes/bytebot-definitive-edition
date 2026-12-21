const { is, SQL } = require('drizzle-orm');
const { getTableConfig, SQLiteTable } = require('drizzle-orm/sqlite-core');

// The compatibility repair's view of the schema, derived from schema.js so there is one source of truth.
// Each column becomes the definition the repair can use: type, primary key, NOT NULL and a constant default.
// SQL expression defaults are left out because ALTER TABLE ADD COLUMN only accepts constants; tables the
// repair has to create come from the baseline migration first, which keeps every constraint and default.
function columnDefinition(column) {
    const parts = [column.getSQLType().toUpperCase()];
    if (column.primary) parts.push(column.autoIncrement ? 'PRIMARY KEY AUTOINCREMENT' : 'PRIMARY KEY');
    else if (column.notNull) parts.push('NOT NULL');
    const value = column.default;
    if (column.hasDefault && value !== undefined && value !== null && !is(value, SQL)) {
        if (typeof value === 'boolean') parts.push(`DEFAULT ${value ? 1 : 0}`);
        else if (typeof value === 'number') parts.push(`DEFAULT ${value}`);
        else if (typeof value === 'string') parts.push(`DEFAULT '${value.replace(/'/g, "''")}'`);
    }
    return parts.join(' ');
}

function buildExpectedSchema(schema) {
    const tables = {};
    for (const table of Object.values(schema)) {
        if (!is(table, SQLiteTable)) continue;
        const config = getTableConfig(table);
        tables[config.name] = Object.fromEntries(config.columns.map(column => [column.name, columnDefinition(column)]));
    }
    return tables;
}

module.exports = { buildExpectedSchema, columnDefinition };
