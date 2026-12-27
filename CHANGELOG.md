# Changelog

What's new. The first part of each section is for everyone; "Technical notes" is for developers.

## Unreleased

- Perfect Day and Command Explorer can now be earned. Perfect Day needs a message in every hour of one UTC day. Command Explorer needs 50 different commands, and each subcommand counts, so `/fun dice` and `/fun quote` are two.
- The 35 special and seasonal achievements that nobody could earn now work, from Night Owl and Voice Marathon to Halloween and New Year. Times are UTC. Night and midnight messages, morning voice hours, long voice stays and used streak freezes are counted from this update on. Voice Marathon starts over if ByteBot restarts. Completionist now needs 80 achievements, because a few can only be earned once per server or on one date.
- Voice channel joins count in servers without a BytePod hub, and the last day of a season counts.
- Slash commands register again. Discord was rejecting the whole command list because a few options were out of order and two commands were too big.
- AntiNuke, AntiRaid, and AutoMod moved from `/server` to the new `/security` command: `/security antinuke`, `/security antiraid`, `/security automod`. AntiNuke subcommands lost their `antinuke-` prefix, so `/server security antinuke-toggle` is now `/security antinuke toggle`.
- Welcome, goodbye, boost, and system messages moved from `/server` to the new `/greet` command.
- Some `/mod` and `/server` option descriptions are shorter.
- `/autorespond` is gone: everything it did is now in `/autoresponder`, and your existing responders keep working. `manage edit` is now `update`, `manage toggle` is now `enable` and `disable`, and the `strict` option is now `match_type: Exact Match`.
- `/autoresponder` replies are private, the list shows every responder with its settings, and you can pick a responder from suggestions. The same trigger can be used again for a different channel or role.
- `/autoresponder roles-add` accepts booster roles and roles above ByteBot, because it only limits who can trigger a responder.
- `/perm` rules for `/autorespond` now apply to `/autoresponder`. If you had turned `/autorespond` off, check `/autoresponder` with `/perm`.
- Moderation: honeypot exemptions are saved, stripping a member removes every role Discord allows and names the ones it can't, and raid cleanup picks the newest members on big servers.
- AntiRaid and AutoMod: an old raid timer no longer undoes a manual lockdown, pinning an old message no longer counts as a mention raid, the caps and wall of text filters leave normal messages alone, and messages blocked by Discord AutoMod now get your chosen punishment. Clearing or changing keywords updates the migrated Discord rule straight away.
- `/server logs modlog` now receives bans, kicks, warns and other cases.
- Restoring a backup no longer breaks moderation cases or tickets, and keeps pending temporary roles. `/ticket reset` no longer blocks new tickets.
- A restart no longer deletes achievement roles held by offline members, and custom achievements can be created.
- `/stickymessage`, `/game f1`, `/game warthunder` and Apps > User Info work again.
- `/fun quote` can't reveal private threads you aren't in, and replies from `/tracking` and the other automation commands are only visible to you.
- Command rules saved under an old command name, such as `/server permissions disable command:clear`, now work on the command that replaced it (`/mod channel clear`). Before, ByteBot said the command was disabled but did nothing. Check `/server permissions list` for old rules you no longer want. Suggestions now only show commands that exist in Discord.
- `/server streak top`, `/server suggestion list` and `/me achievement browse` let you pick filters from a list.
- `/game f1 drivers` no longer picks a race that hasn't happened yet, the developer server list no longer fails when the bot is in many servers, and being alone in a BytePod no longer counts as a peak of two people.
- A `$` in a message template's `{if}` block is plain text. One combination used to freeze the bot.
- Mistakes in `/image`, `/embed`, `/tag`, `/buttonrole`, `/reactionrole`, `/pagination`, `/confess`, `/createembed` and `/security` now say what was wrong instead of "Critical Error", and so does a refused `/mod channel` command.
- Tickets: closing and reopening work when the opener left or a support role was deleted, transcripts include form answers and other embeds, deleting a ticket channel by hand lets the member open a new one, and one broken ticket no longer stops inactivity warnings everywhere.
- `/mod channel clear` deletes the number of messages you asked for, and `/mod channel cleanup` only looks at the amount you give it. `/mod config jail` can change one setting without erasing the other, undoing an old jail no longer frees someone from a newer one, and role restore skips roles the member still has.
- AntiRaid and AutoMod: a member AntiRaid couldn't punish is welcomed and checked like anyone else and the failure is logged, regex rules no longer flag harmless messages when the bot is busy, toggles need an on or off value, and server lockdown always answers.
- BytePods are cleaned up after you turn off or delete the hub channel.
- Levels: voice XP after a restart respects ignored channels, ignored roles and the voice XP switch. The server owner can always manage rewards, a deleted reward role no longer blocks its level, and servers without rewards don't need Manage Roles.
- `/temprole add` refuses a role the member already has for good, `/buttonrole add` never replaces a message's other buttons, boosters can only take back roles they shared, and `/vanity enable` needs a vanity first.
- Backups restore when a saved role sits above ByteBot; that role is left alone.
- `/server discovery list` works without a search and with many results, a server's listing goes away when ByteBot leaves, and customization presets no longer clear ByteBot's bio.
- `/music stop` works after the queue ends, metric counters update again after being turned back on, expired economy games are refunded instead of blocking the next one, and finished games show the final board.
- `/image meme` captions fit the picture, and pixelate and stretch keep rotated phone photos upright.
- `/server achievement award` and `remove` suggest achievements, achievement cleanup only touches your server and says what it did, and an outage over the 1st no longer costs a streak its new freeze.
- Approved suggestions can be marked implemented, message templates accept `{else}`, link previews and pins are no longer logged as edits, bookmarks with many attachments open, and starboard posts aren't duplicated after a Discord error.

### Technical notes
- Startup repair now creates missing tables from the baseline migration, and rebuilds the seven tables older repairs left without foreign keys. Rows whose parent is already gone are deleted or cleared, as the key would have done. A table with unknown columns is left alone with a warning.
- `/bot unregister` deletes the saved command hash, so the next restart registers commands again. `drizzle.config.js` reads `DATABASE_URL`.
- Migration `0005_achievement_stats` adds counters to `activity_logs` and `activity_streaks`, and `joined_at` to `level_voice_sessions`.
- Removed about 11,000 lines of unused code, repeated logic, stale docs and duplicated tests, with no database changes.
- `npm run dev:alt` only reads `.env.dev`; it no longer falls back to `.env`.
- Commands with `register: false` declare names and descriptions only. Their options live on the hub command.
- Migration 0004 moves saved `/autorespond` command rules to the matching `/autoresponder` paths. Backups are now schema version 4; older ones are converted on restore.
- tests/commands.test.js now fails if a required option follows an optional one or a command exceeds Discord's 8000 character limit.
- Migration 0002 moves saved command permission rules from the old `/server security|antiraid|automod|welcome|goodbye|boost|system` paths to the new ones, and copies whole-`/server` rules to `/security` and `/greet`.
- Migration 0003 repairs saved settings: caps and walloftext thresholds still at 5 become 70 and 1000, `stickymessage` rules become `sticky` and post on the next poll, and `guilds.log_channel` is copied to `moderation_config.log_channel_id` where none was set. Backups from before schema version 3 get the same repairs on restore.
- Case and ticket numbers never go below the highest one already used, so servers with a reset counter recover by themselves.
- Synced the shared workflow files from luinbytes/workflow.
