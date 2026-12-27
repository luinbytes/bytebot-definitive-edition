const { EmbedBuilder } = require('discord.js');
const { AsyncLocalStorage } = require('async_hooks');
const config = require('./config');
const context = new AsyncLocalStorage();

function color(type, fallback) {
    const current = context.getStore();
    return current?.client?.richContentService?.getEmbedColors(current.guildId)?.[type] || fallback;
}

/**
 * Centrally managed embed creator to ensure brand consistency.
 */
const embeds = {
    base: (title, description) => {
        const embed = new EmbedBuilder()
            .setColor(color('information', config.brand.color))
            .setTitle(title)
            .setTimestamp()
            .setFooter({ text: config.brand.name });

        if (description && description.length > 0) {
            embed.setDescription(description);
        }

        return embed;
    },

    success: (title, description) => {
        return embeds.base(`✅ ${title}`, description)
            .setColor(color('success', config.colors.success));
    },

    error: (title, description) => {
        return embeds.base(`❌ ${title}`, description)
            .setColor(color('error', config.colors.error));
    },

    warn: (title, description) => {
        return embeds.base(`⚠️ ${title}`, description)
            .setColor(color('warning', config.colors.warning));
    },

    brand: (title, description) => embeds.base(title, description),

    info: (title, description) => embeds.base(`ℹ️ ${title}`, description),

    withGuild: (client, guildId, work) => context.run({ client, guildId }, work)
};

module.exports = embeds;
