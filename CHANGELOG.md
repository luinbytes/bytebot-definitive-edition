# Changelog

What's new. The first part of each section is for everyone; "Technical notes" is for developers.

## Unreleased

- Perfect Day and Command Explorer can now be earned. Perfect Day needs a message in every hour of one UTC day. Command Explorer needs 50 different commands, and each subcommand counts, so `/fun dice` and `/fun quote` are two.
- Slash commands register again. Discord was rejecting the whole command list because a few options were out of order and two commands were too big.
- AntiNuke, AntiRaid, and AutoMod moved from `/server` to the new `/security` command: `/security antinuke`, `/security antiraid`, `/security automod`. AntiNuke subcommands lost their `antinuke-` prefix, so `/server security antinuke-toggle` is now `/security antinuke toggle`.
- Welcome, goodbye, boost, and system messages moved from `/server` to the new `/greet` command.
- Some `/mod` and `/server` option descriptions are shorter.

### Technical notes
- tests/commands.test.js now fails if a required option follows an optional one or a command exceeds Discord's 8000 character limit.
- Migration 0002 moves saved command permission rules from the old `/server security|antiraid|automod|welcome|goodbye|boost|system` paths to the new ones, and copies whole-`/server` rules to `/security` and `/greet`.
- Synced the shared workflow files from luinbytes/workflow.
