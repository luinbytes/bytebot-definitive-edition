# ByteBot Command Hub Redesign

## Status

Accepted direction: Intent Hubs + standardized verbs.

This spec redesigns the slash-command surface so ByteBot feels like one coherent product instead of a set of unrelated modules. It preserves the current feature set while making commands easier to discover, predict, and remember.

## Problem

The current command surface is broad and module-shaped. Users need to remember whether a task lives under `/settings`, `/config`, `/welcome`, `/starboard`, `/achievement`, `/streak`, `/bytepod`, `/bookmark`, or another command. Some commands mix user actions, admin setup, reporting, and maintenance in a single long list. Others use different words for the same intent, such as `view`, `config`, `list`, `leaderboard`, and `top`.

The result is functional but hard to learn. The redesign should keep the same capabilities while giving users a smaller mental map.

## Goals

- Reduce the number of top-level commands users need to understand.
- Group commands by user intent, not source-code module.
- Standardize command verbs across features.
- Keep high-frequency actions short.
- Preserve current functionality during migration.
- Make `/help` teach the new map first.
- Keep permissions, cooldowns, component routing, and existing command behavior intact while moving the entry points.

## Non-Goals

- Removing functionality.
- Rewriting feature internals as part of the command naming pass.
- Changing database schema unless a later implementation step proves it necessary.
- Immediately deleting old commands from Discord.
- Reworking context menus; they can stay as convenience shortcuts.

## Command Grammar

Use this shape:

```text
/<area> <thing> <action>
```

Discord only supports one command, one optional subcommand group, and one subcommand. That means `<thing>` is the subcommand group and `<action>` is the subcommand. Any extra choice, such as DM vs channel reminder, must be an option on the subcommand rather than another command word.

The top-level areas are:

```text
/me
/server
/pod
/mod
/game
/fun
/bot
```

Users should only need to decide whether a task is about them, the server, pods, moderation, games, fun, or the bot itself.

Standard verbs:

```text
view
set
add
remove
list
enable
disable
setup
clear
top
```

Verb rules:

- Use `view` for a single status/config/detail screen.
- Use `list` for multiple records.
- Use `top` for ranked lists.
- Use `set` for changing one simple setting.
- Use `setup` for first-time or multi-field admin configuration.
- Use `remove` for deleting one item.
- Use `clear` for deleting many items.
- Use `enable` and `disable` for binary feature state.
- Avoid synonyms such as `config`, `status`, `leaderboard`, and `delete` when a standard verb applies.

High-frequency actions should stay short:

```text
/pod panel
/me reminder add
/me bookmark search
/mod user warn
/game warthunder stats
/bot help
```

