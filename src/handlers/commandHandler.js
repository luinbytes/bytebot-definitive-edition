const { REST, Routes } = require('discord.js');
const path = require('path');
const logger = require('../utils/logger');
const {
    COMMAND_CACHE_FILE, loadCommandDefinitions, readCommandCache, writeCommandCache, registerCommands
} = require('../utils/commandRegistration');
// Per-guild PUT is aborted this long after it starts (the 30s TIMEOUT is only logged, not cancelled).
const GUILD_ABORT_MS = 60000;
// After abort, a PUT that still has not settled is abandoned and its slot freed (warned).
const ABORT_GRACE_MS = 5000;
// Minimum overall --deploy-all deadline; the actual deadline is max(this, guilds * GUILD_ABORT_MS / concurrency).
const MIN_DEPLOY_DEADLINE_MS = 300000;
// Don't load .env here - index.js already loaded the correct environment file

module.exports = async (client) => {
    const [{ commands, hash: commandHash }, cachedHash] = await Promise.all([
        loadCommandDefinitions(client),
        readCommandCache(),
    ]);

    // Check deployment mode from command-line arguments OR environment variable
    // Environment variable takes precedence over default behavior (but flags override everything)
    const forceRegister = process.argv.includes('--deploy');
    const deployAll = process.argv.includes('--deploy-all');
    let deployGlobal = process.argv.includes('--deploy-global');

    // AUTO_DEPLOY environment variable: 'guild', 'global', 'none', or unset (defaults to guild if GUILD_ID exists)
    const autoDeployMode = process.env.AUTO_DEPLOY?.toLowerCase();

    // If AUTO_DEPLOY=global and no flags passed, treat as global deployment
    if (autoDeployMode === 'global' && !forceRegister && !deployAll && !deployGlobal) {
        deployGlobal = true;
        logger.debug('AUTO_DEPLOY=global detected, enabling global deployment mode');
    }

    // Check if commands have been deployed before (cache exists)
    const hasBeenDeployed = cachedHash !== null;

    // Skip deployment if commands unchanged (cache hit)
    if (!forceRegister && !deployAll && !deployGlobal && commandHash === cachedHash) {
        logger.success(`✓ Using cached commands (${commands.length} commands, hash: ${commandHash.substring(0, 8)}...)`);
        logger.info(`Skipping registration - commands unchanged. Use --deploy, --deploy-all, or --deploy-global to force.`);
        return;
    }

    // If AUTO_DEPLOY=none, skip re-deployment ONLY if commands were previously deployed
    // On first run (no cache), deploy to GUILD_ID so /deploy command is available
    if (autoDeployMode === 'none' && !forceRegister && !deployAll && !deployGlobal && hasBeenDeployed) {
        logger.info(`AUTO_DEPLOY=none - Skipping automatic re-deployment. Commands: ${commands.length}`);
        logger.info(`Commands have changed. Deploy manually using /deploy command.`);
        return;
    }

    // For --deploy-all, we need to wait until the bot is ready (guilds cache is populated)
    if (deployAll) {
        logger.info(`--deploy-all flag detected. Deployment will occur after bot login...`);
        client.once('ready', async () => {
            await deployToAllGuilds(client, commands, commandHash);
        });
        return;
    }

    if (forceRegister) {
        logger.info(`--deploy flag detected, forcing command registration to ${process.env.GUILD_ID}...`);
    } else if (deployGlobal) {
        logger.info(`--deploy-global flag detected, deploying globally...`);
    } else {
        if (cachedHash) {
            logger.debug(`Hash mismatch - Cached: ${cachedHash.substring(0, 12)}... Current: ${commandHash.substring(0, 12)}...`);
        }
        logger.info(`Command changes detected (hash mismatch), registering...`);
    }

    const rest = new REST().setToken(process.env.DISCORD_TOKEN);

    try {
        if (deployGlobal) {
            // Deploy globally (all guilds)
            logger.info(`Deploying ${commands.length} commands globally...`);
            logger.warn('⚠️  Global commands take up to 1 hour to propagate!');

            const data = await registerCommands(rest, Routes.applicationCommands(process.env.CLIENT_ID), commands);

            logger.success(`✓ Successfully deployed ${data.length} commands globally`);
            logger.info('Commands will be available in all guilds within 1 hour');

            // Clear guild-specific commands from GUILD_ID to prevent duplicates
            if (process.env.GUILD_ID) {
                try {
                    logger.info(`Clearing guild-specific commands from ${process.env.GUILD_ID} to prevent duplicates...`);
                    await rest.put(
                        Routes.applicationGuildCommands(process.env.CLIENT_ID, process.env.GUILD_ID),
                        { body: [] }
                    );
                    logger.success(`✓ Cleared guild commands from GUILD_ID (global commands will take over)`);
                } catch (err) {
                    logger.warn(`Failed to clear guild commands from GUILD_ID: ${err.message}`);
                }
            }

        } else {
            // Deploy to specific guild (default/development mode)
            logger.info(`Registering ${commands.length} application commands to Discord...`);
            logger.debug(`Guild ID: ${process.env.GUILD_ID}, Client ID: ${process.env.CLIENT_ID}`);

            const route = Routes.applicationGuildCommands(process.env.CLIENT_ID, process.env.GUILD_ID);
            const data = await registerCommands(rest, route, commands);

            logger.success(`Successfully registered ${data.length} application commands.`);
        }

        // Cache the command hash to avoid unnecessary re-registrations
        const cachePath = path.resolve(COMMAND_CACHE_FILE);
        await writeCommandCache(commandHash);
        logger.debug(`Command cache saved to: ${cachePath}`);
    } catch (error) {
        if (error.message === 'TIMEOUT') {
            logger.error('Command registration timed out after 30 seconds.');
            logger.warn('This could indicate:');
            logger.warn('  1. Network/firewall blocking Discord API');
            logger.warn('  2. Discord API is down (check https://discordstatus.com)');
            logger.warn('  3. Rate limit (200 creates/day/guild) - wait 24 hours');
            logger.warn('  4. Invalid GUILD_ID or CLIENT_ID in .env');
            logger.warn('\nBot will continue without commands. Check your .env configuration.');
        } else {
            // Discord API errors have specific structure
            if (error.code) {
                logger.error(`Discord API Error ${error.code}: ${error.message}`);
                if (error.rawError?.errors) {
                    logger.error('Validation Errors:');
                    logger.error(JSON.stringify(error.rawError.errors, null, 2));
                }
            } else {
                logger.errorContext('Command registration failed', error, {
                    guildId: process.env.GUILD_ID,
                    clientId: process.env.CLIENT_ID,
                    commandCount: commands.length
                });
            }
            logger.warn('Commands may not be available. Check Discord Developer Portal or use --deploy flag.');
        }
    }
};

/**
 * Deploy commands to all guilds the bot is in
 * Called after bot is ready for --deploy-all flag
 */
async function deployToAllGuilds(client, commands, commandHash) {
    const guilds = Array.from(client.guilds.cache.values());
    logger.info(`Deploying ${commands.length} commands to ${guilds.length} guilds...`);

    const rest = new REST().setToken(process.env.DISCORD_TOKEN);
    let successCount = 0;
    let failCount = 0;
    const deployed = new Set();

    // Bound concurrency while Discord's REST client handles per-route rate limits.
    // Each guild's 30s timeout starts only once it holds a slot, not while it waits in the queue.
    // A worker holds its slot until its PUT settles, so a timed-out guild is reported at 30s
    // while the late request still counts against the concurrency bound. A hung PUT is aborted
    // at GUILD_ABORT_MS; if it still ignores the abort after ABORT_GRACE_MS the slot is freed anyway
    // (the only case outstanding requests may exceed the bound), and a deploy deadline skips unstarted guilds.
    const concurrency = 4;
    let next = 0;
    const reports = guilds.map(() => Promise.withResolvers());
    const worker = async () => {
        while (next < guilds.length) {
            const index = next++;
            const guild = guilds[index];
            let request;
            const controller = new AbortController();
            // Honor a caller's own signal alongside the per-guild abort.
            const tracked = { put: (route, options) => (request = rest.put(route, {
                ...options,
                signal: options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
            })) };
            let abandon;
            const abandoned = new Promise(resolve => { abandon = resolve; });
            let graceTimer;
            const abortTimer = setTimeout(() => {
                controller.abort();
                graceTimer = setTimeout(() => {
                    logger.warn(`Abandoned hung request for ${guild.name} (${guild.id}) after abort; freeing its slot`);
                    abandon();
                }, ABORT_GRACE_MS);
            }, GUILD_ABORT_MS);
            try {
                await registerCommands(
                    tracked, Routes.applicationGuildCommands(process.env.CLIENT_ID, guild.id), commands
                ).then(() => {
                    successCount++;
                    deployed.add(guild.id);
                    logger.success(`✓ ${guild.name} (${guild.id})`);
                }, reason => {
                    failCount++;
                    logger.error(`✗ ${guild.name} (${guild.id}): ${reason.message}`);
                });
                reports[index].resolve();
                await Promise.race([Promise.resolve(request).catch(() => {}), abandoned]);
            } finally {
                clearTimeout(abortTimer);
                clearTimeout(graceTimer);
            }
        }
    };
    const deadlineMs = Math.max(MIN_DEPLOY_DEADLINE_MS, guilds.length * GUILD_ABORT_MS / concurrency);
    const deadlineTimer = setTimeout(() => {
        for (; next < guilds.length; next++) {
            failCount++;
            logger.error(`✗ ${guilds[next].name} (${guilds[next].id}): SKIPPED (deploy deadline)`);
            reports[next].resolve();
        }
    }, deadlineMs);
    for (let i = 0; i < Math.min(concurrency, guilds.length); i++) worker();
    // Wait for every guild's result, not for lingering timed-out requests (workers keep draining the queue).
    try {
        await Promise.all(reports.map(r => r.promise));
    } finally {
        clearTimeout(deadlineTimer);
    }

    logger.info(`\nDeployment complete: ${successCount} succeeded, ${failCount} failed`);

    // The cache marks GUILD_ID as current; an undeployed GUILD_ID must redeploy on the next start.
    if (process.env.GUILD_ID && !deployed.has(process.env.GUILD_ID)) {
        logger.warn(`Command cache not updated: GUILD_ID ${process.env.GUILD_ID} was not deployed`);
        return;
    }

    // Cache the command hash
    const cachePath = path.resolve(COMMAND_CACHE_FILE);
    await writeCommandCache(commandHash);
    logger.debug(`Command cache saved to: ${cachePath}`);
}
