const { REST, Routes } = require('discord.js');
const logger = require('./logger');
const {
    loadCommandDefinitions: loadCommands, registerCommands, withRequestTimeout, writeCommandCache
} = require('./commandRegistration');

async function deployCommands(scope = 'guild', guildId = null) {
    try {
        const { commands, hash } = await loadCommands();

        const rest = new REST().setToken(process.env.DISCORD_TOKEN);

        const route = scope === 'global'
            ? Routes.applicationCommands(process.env.CLIENT_ID)
            : Routes.applicationGuildCommands(process.env.CLIENT_ID, guildId);
        const scopeDescription = scope === 'global' ? 'globally (all guilds)' : `to guild ${guildId}`;

        logger.info(`Deploying ${commands.length} commands ${scopeDescription}...`);

        const data = await registerCommands(rest, route, commands);

        // Update cache
        await writeCommandCache(hash);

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
                logger.error(`Validation Errors: ${JSON.stringify(error.rawError.errors, null, 2)}`);
            }
            return { success: false, count: 0, error: errorMsg };
        }

        logger.errorContext('Command deployment failed', error);
        return { success: false, count: 0, error: error.message };
    }
}

// Other GET errors stay non-fatal (counted as 0); only a timeout stops /deploy.
function timedOutResult() {
    logger.error('Timed out after 30 seconds checking existing commands');
    return { global: 0, guild: 0, hasDuplicates: false, timedOut: true };
}

async function checkExistingRegistrations(guildId = null) {
    const rest = new REST().setToken(process.env.DISCORD_TOKEN);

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

    let guildCount = 0;
    if (guildId) {
        try {
            const guildCommands = await withRequestTimeout(signal => rest.get(
                Routes.applicationGuildCommands(process.env.CLIENT_ID, guildId), { signal }
            ));
            guildCount = guildCommands.length;
        } catch (err) {
            if (err.message === 'TIMEOUT') return timedOutResult();
        }
    }

    const hasDuplicates = globalCount > 0 && guildCount > 0;

    return { global: globalCount, guild: guildCount, hasDuplicates };
}

module.exports = {
    loadCommands,
    deployCommands,
    checkExistingRegistrations
};
