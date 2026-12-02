const { REST, Routes } = require('discord.js');
const logger = require('./logger');
const fs = require('fs');
const {
    COMMAND_CACHE_FILE, loadCommandDefinitions: loadCommands, registerCommands, withRequestTimeout, writeCommandCache
} = require('./commandRegistration');

/**
 * Deploy commands to Discord
 * @param {string} scope - 'guild' (current guild), 'global' (all guilds)
 * @param {string} guildId - Guild ID for guild-scoped deployment
 * @returns {Promise<{success: boolean, count: number, error?: string}>}
 */
async function deployCommands(scope = 'guild', guildId = null) {
    try {
        const { commands, hash } = await loadCommands();

        const rest = new REST().setToken(process.env.DISCORD_TOKEN);

        let route;
        let scopeDescription;

        if (scope === 'global') {
            route = Routes.applicationCommands(process.env.CLIENT_ID);
            scopeDescription = 'globally (all guilds)';
        } else if (scope === 'guild') {
            if (!guildId) {
                throw new Error('Guild ID required for guild-scoped deployment');
            }
            route = Routes.applicationGuildCommands(process.env.CLIENT_ID, guildId);
            scopeDescription = `to guild ${guildId}`;
        } else {
            throw new Error(`Invalid scope: ${scope}. Must be 'guild' or 'global'`);
        }

        logger.info(`Deploying ${commands.length} commands ${scopeDescription}...`);

        // Deploy with timeout
        const data = await registerCommands(rest, route, commands);

        // Update cache
        await writeCommandCache(hash, {
            lastDeployment: {
                scope,
                guildId: scope === 'guild' ? guildId : null,
                count: data.length
            }
        });

        logger.success(`Successfully deployed ${data.length} commands ${scopeDescription}`);
        logger.debug(`Cache updated with hash: ${hash.substring(0, 12)}...`);

        return { success: true, count: data.length };
    } catch (error) {
        if (error.message === 'TIMEOUT') {
            const errorMsg = 'Command deployment timed out after 30 seconds. Check Discord API status.';
            logger.error(errorMsg);
            return { success: false, count: 0, error: errorMsg };
        }

        if (error.code) {
            const errorMsg = `Discord API Error ${error.code}: ${error.message}`;
            logger.error(errorMsg);
            if (error.rawError?.errors) {
                logger.error('Validation Errors:', JSON.stringify(error.rawError.errors, null, 2));
            }
            return { success: false, count: 0, error: errorMsg };
        }

        logger.errorContext('Command deployment failed', error);
        return { success: false, count: 0, error: error.message };
    }
}

/**
 * Get cached command hash
 * @returns {string|null}
 */
function getCachedHash() {
    try {
        if (fs.existsSync(COMMAND_CACHE_FILE)) {
            const cache = JSON.parse(fs.readFileSync(COMMAND_CACHE_FILE, 'utf8'));
            return cache.hash;
        }
    } catch (err) {
        logger.debug(`Could not load command cache: ${err.message}`);
    }
    return null;
}

// Other GET errors stay non-fatal (counted as 0); only a timeout stops /deploy.
function timedOutResult() {
    logger.error('Timed out after 30 seconds checking existing commands');
    return { global: 0, guild: 0, hasDuplicates: false, timedOut: true };
}

/**
 * Check for existing command registrations and detect duplicates
 * @param {string} guildId - Guild ID to check (optional)
 * @returns {Promise<{global: number, guild: number, hasDuplicates: boolean, timedOut?: boolean}>}
 */
async function checkExistingRegistrations(guildId = null) {
    try {
        const rest = new REST().setToken(process.env.DISCORD_TOKEN);

        // Check global commands
        let globalCount = 0;
        try {
            const globalCommands = await withRequestTimeout(signal => rest.get(
                Routes.applicationCommands(process.env.CLIENT_ID), { signal }
            ));
            globalCount = globalCommands.length;
        } catch (err) {
            if (err.message === 'TIMEOUT') return timedOutResult();
            logger.debug(`Could not fetch global commands: ${err.message}`);
        }

        // Check guild commands
        let guildCount = 0;
        if (guildId) {
            try {
                const guildCommands = await withRequestTimeout(signal => rest.get(
                    Routes.applicationGuildCommands(process.env.CLIENT_ID, guildId), { signal }
                ));
                guildCount = guildCommands.length;
            } catch (err) {
                if (err.message === 'TIMEOUT') return timedOutResult();
                logger.debug(`Could not fetch guild commands: ${err.message}`);
            }
        }

        const hasDuplicates = globalCount > 0 && guildCount > 0;

        return { global: globalCount, guild: guildCount, hasDuplicates };
    } catch (error) {
        logger.debug(`Error checking registrations: ${error.message}`);
        return { global: 0, guild: 0, hasDuplicates: false };
    }
}

module.exports = {
    loadCommands,
    deployCommands,
    getCachedHash,
    checkExistingRegistrations
};
