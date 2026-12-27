# Changelog

What's new. The first part of each section is for everyone; "Technical notes" is for developers.

## Unreleased

- Slash commands register again. Discord was rejecting the whole command list because a few options were out of order and two commands were too big.
- AntiNuke, AntiRaid, and AutoMod moved from `/server` to the new `/security` command: `/security antinuke`, `/security antiraid`, `/security automod`. AntiNuke subcommands lost their `antinuke-` prefix, so `/server security antinuke-toggle` is now `/security antinuke toggle`.
- Welcome, goodbye, boost, and system messages moved from `/server` to the new `/greet` command.
- Some `/mod` and `/server` option descriptions are shorter.
- `/autorespond` is gone: everything it did is now in `/autoresponder`, and your existing responders keep working. `manage edit` is now `update`, `manage toggle` is now `enable` and `disable`, and the `strict` option is now `match_type: Exact Match`.
- `/autoresponder` replies are private, the list shows every responder with its settings, and you can pick a responder from suggestions. The same trigger can be used again for a different channel or role.
- `/autoresponder roles-add` accepts booster roles and roles above ByteBot, because it only limits who can trigger a responder.
- `/perm` rules for `/autorespond` now apply to `/autoresponder`. If you had turned `/autorespond` off, check `/autoresponder` with `/perm`.

### Technical notes
- Migration 0003 moves saved `/autorespond` command rules to the matching `/autoresponder` paths. Backups are now schema version 3; older ones are converted on restore.
- tests/commands.test.js now fails if a required option follows an optional one or a command exceeds Discord's 8000 character limit.
- Migration 0002 moves saved command permission rules from the old `/server security|antiraid|automod|welcome|goodbye|boost|system` paths to the new ones, and copies whole-`/server` rules to `/security` and `/greet`.
- Synced the shared workflow files from luinbytes/workflow.
