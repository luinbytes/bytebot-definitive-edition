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

async function updateSuggestionVotes(message, suggestion, operation) {
    const { id, status, content, anonymous, userId, reviewedBy, reviewReason } = suggestion;
    const thumbsUp = message.reactions.cache.get('👍');
    const thumbsDown = message.reactions.cache.get('👎');
    const upvotes = thumbsUp ? thumbsUp.count - 1 : 0; // -1 for bot's reaction
    const downvotes = thumbsDown ? thumbsDown.count - 1 : 0;
    const context = { suggestionId: id, upvotes, downvotes };
    if (operation) context.operation = operation;
    await dbLog.update('suggestions',
        () => db.update(suggestions).set({ upvotes, downvotes }).where(eq(suggestions.id, id)),
        context
    );

    const embed = embeds.base(`Suggestion #${id}`, content).addFields(
        { name: 'Author', value: anonymous ? '🎭 Anonymous' : `<@${userId}>`, inline: true },
        { name: 'Status', value: `${STATUS_EMOJIS[status]} ${STATUS_NAMES[status]}`, inline: true },
        { name: 'Votes', value: `👍 ${upvotes} | 👎 ${downvotes}`, inline: true }
    );
    if (reviewedBy) embed.addFields({ name: 'Reviewed By', value: `<@${reviewedBy}>`, inline: true });
    if (reviewReason) embed.addFields({ name: 'Review Note', value: reviewReason });
    return embed.setFooter({ text: `ID: ${id} • ${STATUS_NAMES[status]}` });
}

module.exports = { STATUS_EMOJIS, getSuggestionByMessage, updateSuggestionVotes };
