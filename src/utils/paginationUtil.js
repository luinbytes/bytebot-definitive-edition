const { ButtonBuilder, ButtonStyle, ActionRowBuilder, MessageFlags, ComponentType } = require('discord.js');
const embeds = require('./embeds');
const logger = require('./logger');

function createPaginationButtons(currentPage, totalPages, customIdPrefix = 'page') {
    const prevButton = new ButtonBuilder()
        .setCustomId(`${customIdPrefix}_prev`)
        .setLabel('Previous')
        .setStyle(ButtonStyle.Primary)
        .setEmoji('⬅️')
        .setDisabled(currentPage === 0);

    const nextButton = new ButtonBuilder()
        .setCustomId(`${customIdPrefix}_next`)
        .setLabel('Next')
        .setStyle(ButtonStyle.Primary)
        .setEmoji('➡️')
        .setDisabled(currentPage === totalPages - 1);

    return new ActionRowBuilder().addComponents(prevButton, nextButton);
}

/**
 * Handle pagination interaction collector
 * Automatically handles button clicks, user validation, page updates, and cleanup
 * @param {Object} options - Pagination options
 * @param {Message} options.message - The message with pagination buttons
 * @param {Interaction} options.interaction - Original interaction (for user validation)
 * @param {Function} options.renderPage - Async function that renders a page: (pageIndex) => Promise<EmbedBuilder>
 * @param {number} options.totalPages - Total number of pages
 * @param {string} options.customIdPrefix - Prefix for button custom IDs
 * @param {number} options.timeout - Collector timeout in milliseconds (default: 300000 = 5 min)
 * @returns {Promise<void>}
 */
async function handlePaginationInteraction({ message, interaction, renderPage, totalPages, customIdPrefix = 'page', timeout = 300000 }) {
    let currentPage = 0;

    const collector = message.createMessageComponentCollector({
        componentType: ComponentType.Button,
        time: timeout
    });

    collector.on('collect', async (buttonInteraction) => {
        try {
            if (buttonInteraction.user.id !== interaction.user.id) {
                return await buttonInteraction.reply({
                    embeds: [embeds.error('Not Your Menu', 'This pagination belongs to someone else.')],
                    flags: [MessageFlags.Ephemeral]
                });
            }

            if (buttonInteraction.customId === `${customIdPrefix}_next`) {
                currentPage = Math.min(currentPage + 1, totalPages - 1);
            } else if (buttonInteraction.customId === `${customIdPrefix}_prev`) {
                currentPage = Math.max(currentPage - 1, 0);
            }

            const embed = await renderPage(currentPage);
            await buttonInteraction.update(pagePayload(embed, [createPaginationButtons(currentPage, totalPages, customIdPrefix)]));
        } catch (error) {
            // Collector listeners are not awaited, so an escaped error would be an unhandled rejection.
            logger.error(`Pagination for ${customIdPrefix} failed:`, error);
            const reply = buttonInteraction.replied || buttonInteraction.deferred ? 'followUp' : 'reply';
            await buttonInteraction[reply]({
                embeds: [embeds.error('Page Unavailable', 'This page could not be loaded. Run the command again.')],
                flags: [MessageFlags.Ephemeral]
            }).catch(() => {});
        }
    });

    collector.on('end', () => {
        // Remove buttons when collector expires
        message.edit({ components: [] }).catch(() => {
            // Ignore errors (message might be deleted)
        });
    });
}

function paginateArray(items, pageSize) {
    const pages = [];
    for (let i = 0; i < items.length; i += pageSize) {
        pages.push(items.slice(i, i + pageSize));
    }
    return pages;
}

function pagePayload(embed, components) {
    return { embeds: [embed], components, allowedMentions: { parse: [] } };
}

/**
 * Send a paginated message as the reply to a deferred interaction
 * Combines rendering, button creation, and collector setup
 * @param {Object} options - Pagination options
 * @param {Interaction} options.interaction - Discord interaction
 * @param {Function} options.renderPage - Async function: (pageIndex) => Promise<EmbedBuilder>
 * @param {number} options.totalPages - Total number of pages
 * @param {string} options.customIdPrefix - Prefix for button custom IDs
 * @param {number} options.timeout - Collector timeout (default: 5 min)
 * @returns {Promise<Message>} - The paginated message
 */
async function sendPaginatedMessage({ interaction, renderPage, totalPages, customIdPrefix = 'page', timeout = 300000 }) {
    const firstEmbed = await renderPage(0);

    const components = totalPages > 1 ? [createPaginationButtons(0, totalPages, customIdPrefix)] : [];

    const message = await interaction.editReply(pagePayload(firstEmbed, components));

    if (totalPages > 1) {
        await handlePaginationInteraction({
            message,
            interaction,
            renderPage,
            totalPages,
            customIdPrefix,
            timeout
        });
    }

    return message;
}

module.exports = {
    createPaginationButtons,
    handlePaginationInteraction,
    paginateArray,
    sendPaginatedMessage
};
