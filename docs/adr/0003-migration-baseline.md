# One migration baseline, with history kept for installs that are behind

`drizzle/` holds a single baseline, `0000_baseline.sql`, generated from `src/database/schema.js`, and its snapshot. New migrations are generated on top of it with `npm run db:generate`. Every fresh database is built by running the baseline, so fresh installs and `drizzle-kit` read the same schema and the hand written fresh schema builder is gone.

The old history, migrations 0000 to 0046, moved to `drizzle/legacy/` instead of being deleted. An install whose journal is behind it still runs the rest of it first, because several of those migrations transform data (track XP backfills, table rebuilds that add constraints) that compatibility repair cannot redo. The baseline is applied only once that history completes, since recording it would mark the rest of history as applied. On an upgraded database the baseline creates only what is missing and tolerates objects that already exist.

Six old migrations gained `ALTER TABLE ... ADD` lines before their table rebuilds, for columns that only compatibility repair used to add, so the history replays on an empty database. Installs past those migrations never run them again.
