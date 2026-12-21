-- /server antinuke, antiraid, automod and lifecycle groups moved to /security and /greet (PR 116).
-- Saved access rules are keyed by command path, so carry them to the new paths, and copy
-- whole-/server rules to the new roots, which they used to cover.
UPDATE `command_access_rules` SET `command_path` = 'security antinuke ' || substr(`command_path`, 26) WHERE `command_path` LIKE 'server security antinuke-%';
--> statement-breakpoint
UPDATE `command_access_rules` SET `command_path` = 'security antinuke' WHERE `command_path` = 'server security';
--> statement-breakpoint
UPDATE `command_access_rules` SET `command_path` = 'security ' || substr(`command_path`, 8) WHERE `command_path` IN ('server antiraid', 'server automod') OR `command_path` LIKE 'server antiraid %' OR `command_path` LIKE 'server automod %';
--> statement-breakpoint
UPDATE `command_access_rules` SET `command_path` = 'greet ' || substr(`command_path`, 8) WHERE `command_path` IN ('server welcome', 'server goodbye', 'server boost', 'server system') OR `command_path` LIKE 'server welcome %' OR `command_path` LIKE 'server goodbye %' OR `command_path` LIKE 'server boost %' OR `command_path` LIKE 'server system %';
--> statement-breakpoint
UPDATE `command_permissions` SET `command_name` = 'security antinuke ' || substr(`command_name`, 26) WHERE `command_name` LIKE 'server security antinuke-%';
--> statement-breakpoint
UPDATE `command_permissions` SET `command_name` = 'security antinuke' WHERE `command_name` = 'server security';
--> statement-breakpoint
UPDATE `command_permissions` SET `command_name` = 'security ' || substr(`command_name`, 8) WHERE `command_name` IN ('server antiraid', 'server automod') OR `command_name` LIKE 'server antiraid %' OR `command_name` LIKE 'server automod %';
--> statement-breakpoint
UPDATE `command_permissions` SET `command_name` = 'greet ' || substr(`command_name`, 8) WHERE `command_name` IN ('server welcome', 'server goodbye', 'server boost', 'server system') OR `command_name` LIKE 'server welcome %' OR `command_name` LIKE 'server goodbye %' OR `command_name` LIKE 'server boost %' OR `command_name` LIKE 'server system %';
--> statement-breakpoint
INSERT OR IGNORE INTO `command_access_rules` (`guild_id`, `command_path`, `effect`, `scope_type`, `scope_id`) SELECT `guild_id`, 'security', `effect`, `scope_type`, `scope_id` FROM `command_access_rules` WHERE `command_path` = 'server';
--> statement-breakpoint
INSERT INTO `command_permissions` (`guild_id`, `command_name`, `role_id`) SELECT `guild_id`, 'security', `role_id` FROM `command_permissions` AS `old` WHERE `command_name` = 'server' AND NOT EXISTS (SELECT 1 FROM `command_permissions` WHERE `guild_id` = `old`.`guild_id` AND `command_name` = 'security' AND `role_id` = `old`.`role_id`);
--> statement-breakpoint
INSERT OR IGNORE INTO `command_access_rules` (`guild_id`, `command_path`, `effect`, `scope_type`, `scope_id`) SELECT `guild_id`, 'greet', `effect`, `scope_type`, `scope_id` FROM `command_access_rules` WHERE `command_path` = 'server';
--> statement-breakpoint
INSERT INTO `command_permissions` (`guild_id`, `command_name`, `role_id`) SELECT `guild_id`, 'greet', `role_id` FROM `command_permissions` AS `old` WHERE `command_name` = 'server' AND NOT EXISTS (SELECT 1 FROM `command_permissions` WHERE `guild_id` = `old`.`guild_id` AND `command_name` = 'greet' AND `role_id` = `old`.`role_id`);
