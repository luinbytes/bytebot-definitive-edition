// /server groups that moved to their own commands to fit Discord's 8000 character limit.
// drizzle/0002_split_server_command_paths.sql applies the same mapping to live rows; this
// covers rows saved before the move, such as old server backups.
const MOVED_GROUPS = {
    antiraid: 'security antiraid',
    automod: 'security automod',
    welcome: 'greet welcome',
    goodbye: 'greet goodbye',
    boost: 'greet boost',
    system: 'greet system'
};
const NEW_ROOTS = ['security', 'greet'];

function canonicalCommandPath(path) {
    const [root, group, ...rest] = String(path).split(' ');
    if (root !== 'server' || !group) return path;
    if (group === 'security') {
        const [subcommand] = rest;
        return ['security antinuke', subcommand?.replace(/^antinuke-/, '')].filter(Boolean).join(' ');
    }
    return MOVED_GROUPS[group] ? [MOVED_GROUPS[group], ...rest].join(' ') : path;
}

// Rewrites moved paths and copies whole-/server rules to the new roots, which they used to cover.
function canonicalizeCommandRows(rows, column) {
    const seen = new Set();
    const result = [];
    for (const row of rows) {
        const variants = [{ ...row, [column]: canonicalCommandPath(row[column]) }];
        if (row[column] === 'server') variants.push(...NEW_ROOTS.map(root => ({ ...row, [column]: root })));
        for (const variant of variants) {
            const key = JSON.stringify(variant);
            if (seen.has(key)) continue;
            seen.add(key);
            result.push(variant);
        }
    }
    return result;
}

module.exports = { canonicalCommandPath, canonicalizeCommandRows };
