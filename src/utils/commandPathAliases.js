const { ApplicationCommandOptionType } = require('discord.js');

function commandPaths(command) {
    const data = command.data.toJSON();
    const paths = [data.name];

    for (const option of data.options || []) {
        if (option.type === ApplicationCommandOptionType.Subcommand) {
            paths.push(`${data.name} ${option.name}`);
        }
        if (option.type === ApplicationCommandOptionType.SubcommandGroup) {
            for (const subcommand of option.options || []) {
                paths.push(`${data.name} ${option.name} ${subcommand.name}`);
            }
        }
    }

    return paths;
}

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

// /autorespond was merged into /autoresponder; drizzle/0004_merge_autorespond_paths.sql does the same.
const MERGED_PATHS = {
    autorespond: ['autoresponder'],
    'autorespond manage add': ['autoresponder add'],
    'autorespond manage edit': ['autoresponder update'],
    'autorespond manage remove': ['autoresponder remove'],
    'autorespond manage toggle': ['autoresponder enable', 'autoresponder disable'],
    'autorespond browse list': ['autoresponder list']
};

// Whole-/server rules are also copied to the new roots, which they used to cover.
function splitServerPath(path) {
    return path === 'server' ? [path, ...NEW_ROOTS] : [canonicalCommandPath(path)];
}

// Path changes by the backup schema version that introduced them.
const PATH_CHANGES = [
    { version: 2, expand: splitServerPath },
    { version: 4, expand: path => MERGED_PATHS[path] || [path] }
];

// Rewrites rows saved under an older schema version to the current command paths, without duplicates.
function canonicalizeCommandRows(rows, column, savedVersion) {
    const expansions = PATH_CHANGES.filter(change => change.version > savedVersion).map(change => change.expand);
    const current = rows.flatMap(row => expansions
        .reduce((paths, expand) => paths.flatMap(expand), [row[column]])
        .map(path => ({ ...row, [column]: path })));
    return [...new Map(current.map(row => [JSON.stringify(row), row])).values()];
}

module.exports = { canonicalizeCommandRows, commandPaths };
