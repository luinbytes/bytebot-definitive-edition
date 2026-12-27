const fs = require('fs');
const path = require('path');

/**
 * Configuration Loader
 *
 * Merges config.json (version controlled) with config.local.json (user overrides, gitignored)
 * This prevents merge conflicts while allowing user-specific settings
 *
 * Priority: config.local.json > config.json
 */

// Note: Can't use logger here due to circular dependency (logger requires config)

function deepMerge(target, source) {
    const output = { ...target };
    if (!isObject(source)) return output;
    for (const [key, value] of Object.entries(source)) {
        output[key] = isObject(value) && isObject(target[key]) ? deepMerge(target[key], value) : value;
    }
    return output;
}

function isObject(item) {
    return item && typeof item === 'object' && !Array.isArray(item);
}

function loadConfig() {
    const configPath = path.join(process.cwd(), 'config.json');
    const localConfigPath = path.join(process.cwd(), 'config.local.json');

    let config = {};
    let localConfig = {};

    try {
        config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (error) {
        console.error('Failed to load config.json:', error.message);
        process.exit(1);
    }

    try {
        if (fs.existsSync(localConfigPath)) {
            localConfig = JSON.parse(fs.readFileSync(localConfigPath, 'utf8'));
        }
    } catch (error) {
        console.warn('Failed to load config.local.json:', error.message);
        // Continue with base config only
    }

    return deepMerge(config, localConfig);
}

module.exports = loadConfig();
