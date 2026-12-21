CREATE TABLE IF NOT EXISTS `bytepod_active_sessions` (
    `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
    `pod_id` text NOT NULL,
    `user_id` text NOT NULL,
    `guild_id` text NOT NULL,
    `start_time` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `bytepod_voice_stats` (
    `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
    `user_id` text NOT NULL,
    `guild_id` text NOT NULL,
    `total_seconds` integer DEFAULT 0,
    `session_count` integer DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `bytepod_active_sessions_user_pod_idx` ON `bytepod_active_sessions` (`user_id`, `pod_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `bytepod_active_sessions_pod_idx` ON `bytepod_active_sessions` (`pod_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `bytepod_voice_stats_user_guild_idx` ON `bytepod_voice_stats` (`user_id`, `guild_id`);
