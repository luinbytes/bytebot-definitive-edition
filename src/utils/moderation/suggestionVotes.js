const { eq, placeholder } = require('drizzle-orm');
const { db } = require('../../database');
const { suggestions } = require('../../database/schema');
const embeds = require('../embeds');
const { dbLog } = require('../dbLogger');

const STATUS_EMOJIS = { pending: '⏳', approved: '✅', denied: '❌', implemented: '🎉' };
const STATUS_NAMES = { pending: 'Pending', approved: 'Approved', denied: 'Denied', implemented: 'Implemented' };
let suggestionByMessage;

function getSuggestionByMessage(message) {
    return dbLog.select('suggestions', () => {
        suggestionByMessage ??= db.select().from(suggestions)
            .where(eq(suggestions.messageId, placeholder('messageId'))).limit(1).prepare();
        return suggestionByMessage.get({ messageId: message.id });
    }, { messageId: message.id, guildId: message.guild.id });
}

function suggestionEmbed({ id, status, content, anonymous, userId, reviewedBy, reviewReason, upvotes, downvotes }) {
    const embed = embeds.base(`Suggestion #${id}`, content).addFields(
        { name: 'Author', value: anonymous ? '🎭 Anonymous' : `<@${userId}>`, inline: true },
        { name: 'Status', value: `${STATUS_EMOJIS[status]} ${STATUS_NAMES[status]}`, inline: true },
        { name: 'Votes', value: `👍 ${upvotes} | 👎 ${downvotes}`, inline: true }
    );
    if (reviewedBy) embed.addFields({ name: 'Reviewed By', value: `<@${reviewedBy}>`, inline: true });
    if (reviewReason) embed.addFields({ name: 'Review Note', value: reviewReason });
    return embed.setFooter({ text: `ID: ${id} • ${STATUS_NAMES[status]}` });
}

async function updateSuggestionVotes(message, suggestion) {
    const { id } = suggestion;
    const thumbsUp = message.reactions.cache.get('👍');
    const thumbsDown = message.reactions.cache.get('👎');
    const upvotes = thumbsUp ? thumbsUp.count - 1 : 0; // -1 for bot's reaction
    const downvotes = thumbsDown ? thumbsDown.count - 1 : 0;
    await dbLog.update('suggestions',
        () => db.update(suggestions).set({ upvotes, downvotes }).where(eq(suggestions.id, id)),
        { suggestionId: id, upvotes, downvotes }
    );

    return suggestionEmbed({ ...suggestion, upvotes, downvotes });
}

module.exports = { STATUS_EMOJIS, getSuggestionByMessage, suggestionEmbed, updateSuggestionVotes };
