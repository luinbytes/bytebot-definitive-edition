const { createHash } = require('node:crypto');
const { readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { glob } = require('glob');
const logger = require('./logger');

const COMMAND_CACHE_FILE = '.command-cache.json';

function shouldRegisterCommand(command) {
    return command.register !== false;
}

async function loadCommandDefinitions(client) {
    const commands = [];
    const [commandFiles, contextMenuFiles] = await Promise.all([
        glob('src/commands/**/!(context-menus)/*.js'),
        glob('src/commands/context-menus/*.js'),
    ]);

    for (const [files, contextMenu] of [[commandFiles, false], [contextMenuFiles, true]]) {
        const loaded = [];
        for (const file of files) {
            const filename = path.resolve(file);
            // Manual deploys reload definitions from disk.
            if (!client) delete require.cache[filename];
            const command = require(filename);

            if (!('data' in command && 'execute' in command)) {
                if (client) {
                    const kind = contextMenu ? 'context menu' : 'command';
                    logger.warn(`The ${kind} at ${file} is missing a required "data" or "execute" property.`);
                }
                continue;
            }

            if (client) {
                if (contextMenu) {
                    client.contextMenus.set(command.data.name, command);
                } else {
                    const category = path.basename(path.dirname(file));
                    command.category = category === 'lastfm' ? 'LastFM' : category.charAt(0).toUpperCase() + category.slice(1);
                    client.commands.set(command.data.name, command);
                }
                loaded.push(command.data.name);
            }
            if (contextMenu || shouldRegisterCommand(command)) commands.push(command.data.toJSON());
        }

        if (client && (!contextMenu || loaded.length)) {
            const kind = contextMenu ? 'Context Menus' : 'Slash Commands';
            logger.info(`Loaded ${loaded.length} ${kind}: ${loaded.join(', ')}`);
        }
    }

    // Directory enumeration order must not affect the deployment cache.
    const sortedCommands = commands.slice().sort((a, b) => a.name.localeCompare(b.name));
    const hash = createHash('sha256').update(JSON.stringify(sortedCommands)).digest('hex');
    return { commands, hash };
}

// A cache file that parses but has no `hash` yields undefined (not null): callers treat it as "deployed before".
async function readCommandCache() {
    const cachePath = path.resolve(COMMAND_CACHE_FILE);
    try {
        const { hash } = JSON.parse(await readFile(cachePath, 'utf8'));
        logger.debug(`Loaded cache from: ${cachePath} (hash: ${String(hash).substring(0, 12)}...)`);
        return hash;
    } catch (error) {
        logger.debug(error.code === 'ENOENT'
            ? `No cache file found at: ${cachePath}`
            : `Could not load command cache: ${error.message}`);
        return null;
    }
}

async function writeCommandCache(hash, extra) {
    await writeFile(COMMAND_CACHE_FILE, JSON.stringify({ hash, timestamp: Date.now(), ...extra }));
}

const REGISTER_TIMEOUT_MS = 30000;
const REGISTER_ABORT_MS = 60000;

// Reports TIMEOUT at 30s, then aborts the still-running request at 60s. An optional caller `signal`
// also cancels it. `send(signal)` starts the request; callers wrapping `rest` must merge
// `options.signal` rather than replace it.
async function withRequestTimeout(send, { signal } = {}) {
    const controller = new AbortController();
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const abortTimer = setTimeout(() => controller.abort(new Error('ABORTED')), REGISTER_ABORT_MS);
    let timer;
    const request = send(requestSignal);
    // The abort timer must outlive the race: a timed-out request keeps running until it settles or is aborted.
    Promise.resolve(request).then(() => clearTimeout(abortTimer), () => clearTimeout(abortTimer));
    try {
        return await Promise.race([
            request,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('TIMEOUT')), REGISTER_TIMEOUT_MS);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

function registerCommands(rest, route, commands, options) {
    return withRequestTimeout(signal => rest.put(route, { body: commands, signal }), options);
}

module.exports = {
    COMMAND_CACHE_FILE,
    shouldRegisterCommand,
    loadCommandDefinitions,
    readCommandCache,
    writeCommandCache,
    withRequestTimeout,
    registerCommands,
};
