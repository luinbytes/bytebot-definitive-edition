-- The caps and walloftext filters used to be saved with the shared default threshold of 5, which matched ordinary messages.
UPDATE `automod_filters` SET `threshold` = 70 WHERE `filter` = 'caps' AND `threshold` = 5;
--> statement-breakpoint
UPDATE `automod_filters` SET `threshold` = 1000 WHERE `filter` = 'walloftext' AND `threshold` = 5;
--> statement-breakpoint
-- /stickymessage saved its rules under a kind the scheduler never reads.
UPDATE `automation_rules` SET `kind` = 'sticky', `next_run_at` = unixepoch() * 1000 WHERE `kind` = 'stickymessage';
--> statement-breakpoint
-- /server logs modlog only saved guilds.log_channel, which moderation cases never read.
INSERT INTO `moderation_config` (`guild_id`, `log_channel_id`) SELECT `id`, `log_channel` FROM `guilds` WHERE `log_channel` IS NOT NULL
ON CONFLICT (`guild_id`) DO UPDATE SET `log_channel_id` = excluded.`log_channel_id` WHERE `log_channel_id` IS NULL;
