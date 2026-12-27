# Changelog

What's new. The first part of each section is for everyone; "Technical notes" is for developers.

## Unreleased

- Perfect Day and Command Explorer can now be earned. Perfect Day needs a message in every hour of one UTC day. Command Explorer needs 50 different commands, and each subcommand counts, so `/fun dice` and `/fun quote` are two.
- Slash commands register again. Discord was rejecting the whole command list because a few options were out of order and two commands were too big.
- AntiNuke, AntiRaid, and AutoMod moved from `/server` to the new `/security` command: `/security antinuke`, `/security antiraid`, `/security automod`. AntiNuke subcommands lost their `antinuke-` prefix, so `/server security antinuke-toggle` is now `/security antinuke toggle`.
- Welcome, goodbye, boost, and system messages moved from `/server` to the new `/greet` command.
- Some `/mod` and `/server` option descriptions are shorter.
- Moderation: honeypot exemptions are saved, stripping a member removes every role Discord allows and names the ones it can't, and raid cleanup picks the newest members on big servers.
- AntiRaid and AutoMod: an old raid timer no longer undoes a manual lockdown, pinning an old message no longer counts as a mention raid, the caps and wall of text filters leave normal messages alone, and messages blocked by Discord AutoMod now get your chosen punishment. Clearing or changing keywords updates the migrated Discord rule straight away.
- `/server logs modlog` now receives bans, kicks, warns and other cases.
- Restoring a backup no longer breaks moderation cases or tickets, and keeps pending temporary roles. `/ticket reset` no longer blocks new tickets.
- A restart no longer deletes achievement roles held by offline members, and custom achievements can be created.
- `/stickymessage`, `/game f1`, `/game warthunder` and Apps > User Info work again.
- `/fun quote` can't reveal private threads you aren't in, and replies from `/tracking` and the other automation commands are only visible to you.
- A `$` in a message template's `{if}` block is plain text. One combination used to freeze the bot.

### Technical notes
- tests/commands.test.js now fails if a required option follows an optional one or a command exceeds Discord's 8000 character limit.
- Migration 0002 moves saved command permission rules from the old `/server security|antiraid|automod|welcome|goodbye|boost|system` paths to the new ones, and copies whole-`/server` rules to `/security` and `/greet`.
- Migration 0003 repairs saved settings: caps and walloftext thresholds still at 5 become 70 and 1000, `stickymessage` rules become `sticky` and post on the next poll, and `guilds.log_channel` is copied to `moderation_config.log_channel_id` where none was set. Backups are now schema version 3 and older ones get the same repairs on restore.
- Case and ticket numbers never go below the highest one already used, so servers with a reset counter recover by themselves.
- Synced the shared workflow files from luinbytes/workflow.
