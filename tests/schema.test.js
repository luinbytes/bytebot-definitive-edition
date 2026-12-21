/**
 * The compatibility repair schema is generated from schema.js; these check the generator, not a copy.
 */
const schema = require('../src/database/schema');
const { buildExpectedSchema } = require('../src/database/expectedSchema');
const { isValidSQLType } = require('../src/utils/validationUtil');

const expected = buildExpectedSchema(schema);
const tableNames = Object.values(schema)
    .map(table => table?.[Symbol.for('drizzle:Name')])
    .filter(Boolean);

describe('Generated repair schema', () => {
    test('covers every table and column in schema.js', () => {
        expect(Object.keys(expected).sort()).toEqual([...new Set(tableNames)].sort());
        for (const table of Object.values(schema)) {
            const name = table?.[Symbol.for('drizzle:Name')];
            if (!name) continue;
            const columns = Object.values(table[Symbol.for('drizzle:Columns')]).map(column => column.name).sort();
            expect(Object.keys(expected[name]).sort()).toEqual(columns);
        }
    });

    test('every definition passes the repair type check', () => {
        const invalid = Object.entries(expected).flatMap(([table, columns]) => Object.entries(columns)
            .filter(([, definition]) => !isValidSQLType(definition)).map(([column, definition]) => `${table}.${column}: ${definition}`));
        expect(invalid).toEqual([]);
    });

    test('keeps constant defaults and primary keys, drops SQL expression defaults', () => {
        expect(expected.guilds.id).toBe('TEXT PRIMARY KEY');
        expect(expected.guilds.prefix).toBe("TEXT DEFAULT '!'");
        expect(expected.bytepods.reclaim_request_pending).toBe('INTEGER DEFAULT 0');
        expect(expected.auto_responses.match_type).toBe("TEXT NOT NULL DEFAULT 'contains'");
        expect(expected.activity_logs.updated_at).toBe('INTEGER');
    });
});
