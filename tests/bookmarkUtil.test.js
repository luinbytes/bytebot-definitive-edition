let database;
let bookmarks;

beforeEach(async () => {
    jest.resetModules();
    process.env.DATABASE_URL = ':memory:';
    database = require('../src/database');
    await database.runMigrations();
    bookmarks = require('../src/utils/bookmarkUtil');
});

afterEach(() => {
    database.sqlite.close();
    delete process.env.DATABASE_URL;
});

const message = (id, content = `message ${id}`) => ({
    id, content, attachments: [], guild: { id: 'guild' }, channel: { id: 'channel' }, author: { id: 'author' }
});

test('saves, pages, searches and deletes only the owner bookmarks', async () => {
    for (const id of ['1', '2', '3']) {
        await expect(bookmarks.saveBookmark('user', message(id))).resolves.toMatchObject({ success: true });
        database.sqlite.prepare('UPDATE bookmarks SET saved_at = ? WHERE message_id = ?').run(Number(id), id);
    }
    await bookmarks.saveBookmark('other', message('1'));

    await expect(bookmarks.saveBookmark('user', message('1'))).resolves.toMatchObject({ success: false });
    const ids = rows => rows.map(row => row.messageId);
    expect(ids(await bookmarks.getBookmarks('user', { limit: 2 }))).toEqual(['3', '2']);
    expect(ids(await bookmarks.getBookmarks('user', { limit: 2, offset: 2 }))).toEqual(['1']);
    const found = await bookmarks.searchBookmarks('user', 'message 2');
    expect([ids(found.results), found.total]).toEqual([['2'], 1]);

    const [otherBookmark] = await bookmarks.getBookmarks('other');
    await expect(bookmarks.deleteBookmark('user', otherBookmark.id)).resolves.toMatchObject({ success: false });
    await expect(bookmarks.deleteBookmark('user', (await bookmarks.getBookmarks('user'))[0].id)).resolves.toEqual({ success: true });
    await expect(bookmarks.deleteAllBookmarks('user')).resolves.toEqual({ success: true, count: 2 });
    expect(await bookmarks.getBookmarkCount('other')).toBe(1);
});

