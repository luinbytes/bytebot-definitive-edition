// Keep SQLite's mutable raw row mode local to Drizzle, with separate statements
// for array and object rows. Native callers still receive the original connection.
function drizzleClient(sqlite) {
    const statements = new Map();
    return {
        transaction: sqlite.transaction.bind(sqlite),
        prepare(query) {
            if (query.length > 4096 || !query.includes('?')) return sqlite.prepare(query);
            if (statements.has(query)) return statements.get(query);

            const object = sqlite.prepare(query);
            let array;
            const statement = {
                run: (...params) => object.run(...params),
                all: (...params) => object.all(...params),
                get: (...params) => object.get(...params),
                raw: () => array ??= sqlite.prepare(query).raw(),
            };
            if (statements.size >= 128) statements.delete(statements.keys().next().value);
            statements.set(query, statement);
            return statement;
        },
    };
}

module.exports = { drizzleClient };
