const { sqliteTable, integer, text } = require('drizzle-orm/sqlite-core');
const { eq, sql } = require('drizzle-orm');

process.env.DATABASE_URL = ':memory:';
const { db, sqlite } = require('../src/database');

const items = sqliteTable('drizzle_client_items', {
    id: integer('id').primaryKey(),
    name: text('name').notNull(),
});

describe('drizzleClient wrapper via exported db', () => {
    beforeAll(() => {
        sqlite.exec('CREATE TABLE drizzle_client_items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
    });

    test('run/get/all and transaction work', () => {
        db.insert(items).values({ id: 1, name: 'a' }).run();
        db.insert(items).values({ id: 2, name: 'b' }).run();

        expect(db.select().from(items).where(eq(items.id, 1)).get()).toEqual({ id: 1, name: 'a' });
        // Run twice: the second call hits the cached prepared statement.
        expect(db.select().from(items).where(eq(items.id, 2)).get()).toEqual({ id: 2, name: 'b' });
        expect(db.select().from(items).orderBy(items.id).all()).toEqual([{ id: 1, name: 'a' }, { id: 2, name: 'b' }]);
        expect(db.all(sql`SELECT name FROM drizzle_client_items WHERE id = ${2}`)).toEqual([{ name: 'b' }]);

        db.transaction(tx => {
            tx.insert(items).values({ id: 3, name: 'c' }).run();
        });
        expect(db.select().from(items).where(eq(items.id, 3)).get()).toEqual({ id: 3, name: 'c' });

        expect(() => db.transaction(tx => {
            tx.insert(items).values({ id: 4, name: 'd' }).run();
            throw new Error('rollback');
        })).toThrow('rollback');
        expect(db.select().from(items).where(eq(items.id, 4)).get()).toBeUndefined();
    });
});
