const { db } = require('../database/index');
const { bookmarks } = require('../database/schema');
const { eq, and, desc, like } = require('drizzle-orm');
const logger = require('./logger');
const { getCount } = require('./dbUtil');

const MAX_BOOKMARKS_PER_USER = 100;

/**
 * Save a new bookmark
 * @param {string} userId - Discord user ID
 * @param {Object} message - Discord.js Message object
 * @returns {Object} { success: boolean, error?: string, bookmark?: Object }
 */
async function saveBookmark(userId, message) {
    try {
        const count = await getBookmarkCount(userId);
        if (count >= MAX_BOOKMARKS_PER_USER) {
            return {
                success: false,
                error: `You have reached the maximum of ${MAX_BOOKMARKS_PER_USER} bookmarks. Please delete some before adding more.`
            };
        }

        const duplicate = await db.select().from(bookmarks)
            .where(and(
                eq(bookmarks.userId, userId),
                eq(bookmarks.messageId, message.id)
            ))
            .get();

        if (duplicate) {
            return {
                success: false,
                error: 'You have already bookmarked this message.'
            };
        }

        // Extract attachment URLs (up to 5)
        const attachmentUrls = message.attachments
            .map(att => att.url)
            .slice(0, 5)
            .join(',');

        // Cache message content (limit to 4000 chars to stay within embed limits)
        let content = message.content || '*[No text content]*';
        if (content.length > 4000) {
            content = content.substring(0, 3997) + '...';
        }

        const result = await db.insert(bookmarks).values({
            userId: userId,
            guildId: message.guild?.id || 'DM',
            channelId: message.channel.id,
            messageId: message.id,
            content: content,
            authorId: message.author.id,
            attachmentUrls: attachmentUrls || null,
            savedAt: new Date(),
            messageDeleted: false
        }).returning();

        return {
            success: true,
            bookmark: result[0]
        };
    } catch (error) {
        logger.error(`Failed to save bookmark: ${error}`);
        return {
            success: false,
            error: 'An unexpected error occurred while saving the bookmark.'
        };
    }
}

/**
 * Get user's bookmarks with pagination
 * @param {string} userId - Discord user ID
 * @param {Object} options - { limit: number, offset: number }
 * @returns {Array} Array of bookmark objects
 */
async function getBookmarks(userId, options = {}) {
    try {
        const { limit = 10, offset = 0 } = options;

        return await db.select().from(bookmarks)
            .where(eq(bookmarks.userId, userId))
            .orderBy(desc(bookmarks.savedAt))
            .limit(limit)
            .offset(offset)
            .all();
    } catch (error) {
        logger.error(`Failed to get bookmarks: ${error}`);
        return [];
    }
}

async function getBookmarkCount(userId) {
    return await getCount(
        bookmarks,
        () => eq(bookmarks.userId, userId),
        { userId }
    );
}

/**
 * Delete a bookmark by ID (with ownership verification)
 * @param {string} userId - Discord user ID
 * @param {number} bookmarkId - Bookmark database ID
 * @returns {Object} { success: boolean, error?: string }
 */
async function deleteBookmark(userId, bookmarkId) {
    try {
        const deleted = await db.delete(bookmarks)
            .where(and(eq(bookmarks.id, bookmarkId), eq(bookmarks.userId, userId)))
            .returning();
        return deleted.length
            ? { success: true }
            : { success: false, error: 'Record not found or you do not have permission to delete it.' };
    } catch (error) {
        logger.error(`Failed to delete bookmark: ${error}`);
        return { success: false, error: error.message };
    }
}

/**
 * Delete all bookmarks for a user
 * @param {string} userId - Discord user ID
 * @returns {Object} { success: boolean, count: number, error?: string }
 */
async function deleteAllBookmarks(userId) {
    try {
        const count = await getBookmarkCount(userId);

        if (count === 0) {
            return {
                success: false,
                count: 0,
                error: 'You have no bookmarks to delete.'
            };
        }

        await db.delete(bookmarks)
            .where(eq(bookmarks.userId, userId));

        return {
            success: true,
            count: count
        };
    } catch (error) {
        logger.error(`Failed to delete all bookmarks: ${error}`);
        return {
            success: false,
            count: 0,
            error: 'An unexpected error occurred while deleting bookmarks.'
        };
    }
}

async function markDeleted(messageId) {
    try {
        const result = await db.update(bookmarks)
            .set({ messageDeleted: true })
            .where(eq(bookmarks.messageId, messageId))
            .returning();

        return result.length;
    } catch (error) {
        logger.error(`Failed to mark bookmark as deleted: ${error}`);
        return 0;
    }
}

async function getBookmarkById(userId, bookmarkId) {
    try {
        const bookmark = await db.select().from(bookmarks)
            .where(and(
                eq(bookmarks.id, bookmarkId),
                eq(bookmarks.userId, userId)
            ))
            .get();

        return bookmark || null;
    } catch (error) {
        logger.error(`Failed to get bookmark by ID: ${error}`);
        return null;
    }
}

/**
 * Search bookmarks by content
 * @param {string} userId - Discord user ID
 * @param {string} query - Search query
 * @param {Object} options - { limit: number, offset: number }
 * @returns {Object} { results: Array, total: number }
 */
async function searchBookmarks(userId, query, options = {}) {
    try {
        const { limit = 10, offset = 0 } = options;
        const matches = () => and(eq(bookmarks.userId, userId), like(bookmarks.content, `%${query}%`));

        const results = await db.select().from(bookmarks)
            .where(matches())
            .orderBy(desc(bookmarks.savedAt))
            .limit(limit)
            .offset(offset)
            .all();

        const total = await getCount(
            bookmarks,
            matches,
            { userId, query, operation: 'search-count' }
        );

        return { results, total };
    } catch (error) {
        logger.error(`Failed to search bookmarks: ${error}`);
        return {
            results: [],
            total: 0
        };
    }
}

module.exports = {
    saveBookmark,
    getBookmarks,
    getBookmarkCount,
    deleteBookmark,
    deleteAllBookmarks,
    markDeleted,
    getBookmarkById,
    searchBookmarks,
    MAX_BOOKMARKS_PER_USER
};
