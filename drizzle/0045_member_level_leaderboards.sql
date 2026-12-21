CREATE TABLE IF NOT EXISTS `member_levels` (
    `guild_id` text NOT NULL,
    `user_id` text NOT NULL,
    `xp` integer DEFAULT 0 NOT NULL,
    `level` integer DEFAULT 0 NOT NULL,
    `text_xp` integer DEFAULT 0 NOT NULL,
    `voice_xp` integer DEFAULT 0 NOT NULL,
    `manual_adjustment` integer DEFAULT 0 NOT NULL,
    `level_floor` integer DEFAULT 0 NOT NULL,
    `message_count` integer DEFAULT 0 NOT NULL,
    `voice_seconds` integer DEFAULT 0 NOT NULL,
    `last_text_xp_at` integer,
    `updated_at` integer NOT NULL,
    PRIMARY KEY (`guild_id`,`user_id`)
);
--> statement-breakpoint
ALTER TABLE `member_levels` ADD `text_xp` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `member_levels` ADD `voice_xp` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `member_levels_guild_xp_idx` ON `member_levels` (`guild_id`, `xp`, `user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `member_levels_guild_text_xp_idx` ON `member_levels` (`guild_id`, `text_xp`, `xp`, `user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `member_levels_guild_voice_xp_idx` ON `member_levels` (`guild_id`, `voice_xp`, `xp`, `user_id`);
