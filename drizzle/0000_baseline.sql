CREATE TABLE `guilds` (
	`id` text PRIMARY KEY NOT NULL,
	`prefix` text DEFAULT '!',
	`log_channel` text,
	`welcome_channel` text,
	`welcome_message` text,
	`welcome_enabled` integer DEFAULT false,
	`welcome_use_embed` integer DEFAULT true,
	`joined_at` integer,
	`voice_hub_channel_id` text,
	`voice_hub_category_id` text,
	`achievements_enabled` integer DEFAULT true
);

--> statement-breakpoint
CREATE TABLE `music_config` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`dj_role_id` text,
	`autoplay` integer DEFAULT false NOT NULL
);

--> statement-breakpoint
CREATE TABLE `voice_master_configs` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`generation` integer DEFAULT 0 NOT NULL,
	`category_id` text,
	`primary_channel_id` text,
	`interface_message_id` text,
	`name_template` text DEFAULT '{owner}''s channel' NOT NULL,
	`default_role_id` text,
	`default_bitrate` integer,
	`default_region` text,
	`send_interface` integer DEFAULT true NOT NULL,
	`temporary_enabled` integer DEFAULT true NOT NULL,
	`join_role_id` text,
	`updated_at` integer NOT NULL,
	CONSTRAINT "voice_master_configs_state_check" CHECK("voice_master_configs"."state" IN ('creating','active','resetting','failed')),
	CONSTRAINT "voice_master_configs_template_check" CHECK(length("voice_master_configs"."name_template") BETWEEN 1 AND 32),
	CONSTRAINT "voice_master_configs_bitrate_check" CHECK("voice_master_configs"."default_bitrate" IS NULL OR "voice_master_configs"."default_bitrate" >= 8000)
);

--> statement-breakpoint
CREATE TABLE `voice_master_sources` (
	`channel_id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`category_id` text,
	`interface_message_id` text,
	`state` text DEFAULT 'active' NOT NULL,
	`is_primary` integer DEFAULT false NOT NULL,
	`owned` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT "voice_master_sources_state_check" CHECK("voice_master_sources"."state" IN ('pending','active','lost'))
);

--> statement-breakpoint
CREATE UNIQUE INDEX `voice_master_sources_primary_unique` ON `voice_master_sources` (`guild_id`) WHERE "voice_master_sources"."is_primary" = 1;
--> statement-breakpoint
CREATE INDEX `voice_master_sources_guild_idx` ON `voice_master_sources` (`guild_id`,`channel_id`);
--> statement-breakpoint
CREATE TABLE `voice_master_creations` (
	`guild_id` text NOT NULL,
	`source_channel_id` text NOT NULL,
	`member_id` text NOT NULL,
	`channel_id` text,
	`state` text NOT NULL,
	`generation` integer DEFAULT 0 NOT NULL,
	`error` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `source_channel_id`, `member_id`),
	CONSTRAINT "voice_master_creations_state_check" CHECK("voice_master_creations"."state" IN ('pending','deleting','active','failed'))
);

--> statement-breakpoint
CREATE TABLE `voice_master_access` (
	`guild_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`user_id` text NOT NULL,
	`effect` text NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`generation` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `channel_id`, `user_id`),
	CONSTRAINT "voice_master_access_effect_check" CHECK("voice_master_access"."effect" IN ('permit','reject')),
	CONSTRAINT "voice_master_access_state_check" CHECK("voice_master_access"."state" IN ('pending','active'))
);

--> statement-breakpoint
CREATE TABLE `voice_master_join_roles` (
	`guild_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`member_id` text NOT NULL,
	`role_id` text NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`added_by_bot` integer DEFAULT false NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `channel_id`, `member_id`),
	CONSTRAINT "voice_master_join_roles_state_check" CHECK("voice_master_join_roles"."state" IN ('pending','active'))
);

--> statement-breakpoint
CREATE TABLE `lifecycle_messages` (
	`guild_id` text NOT NULL,
	`type` text NOT NULL,
	`channel_id` text,
	`template` text,
	`enabled` integer DEFAULT false NOT NULL,
	`format` text DEFAULT 'embed' NOT NULL,
	`delete_after_seconds` integer,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `type`)
);

--> statement-breakpoint
CREATE TABLE `lifecycle_message_channels` (
	`guild_id` text NOT NULL,
	`type` text NOT NULL,
	`channel_id` text NOT NULL,
	`template` text,
	PRIMARY KEY(`guild_id`, `type`, `channel_id`)
);

--> statement-breakpoint
CREATE TABLE `join_dm_deliveries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`sent_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `join_dm_deliveries_guild_sent_idx` ON `join_dm_deliveries` (`guild_id`,`sent_at`);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`commands_run` integer DEFAULT 0,
	`last_seen` integer,
	`wt_nickname` text,
	`ephemeral_preference` text DEFAULT 'default',
	`achievements_opted_out` integer DEFAULT false
);

--> statement-breakpoint
CREATE TABLE `moderation_logs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`target_id` text NOT NULL,
	`executor_id` text NOT NULL,
	`action` text NOT NULL,
	`reason` text,
	`timestamp` integer DEFAULT (unixepoch())
);

--> statement-breakpoint
CREATE TABLE `moderation_cases` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`case_number` integer NOT NULL,
	`target_id` text NOT NULL,
	`executor_id` text NOT NULL,
	`action` text NOT NULL,
	`reason` text,
	`status` text NOT NULL,
	`duration_ms` integer,
	`metadata` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`undone_by` text,
	`undo_reason` text
);

--> statement-breakpoint
CREATE INDEX `moderation_cases_guild_target_idx` ON `moderation_cases` (`guild_id`,`target_id`,`case_number`);
--> statement-breakpoint
CREATE INDEX `moderation_cases_guild_executor_idx` ON `moderation_cases` (`guild_id`,`executor_id`,`case_number`);
--> statement-breakpoint
CREATE UNIQUE INDEX `moderation_cases_guild_id_case_number_unique` ON `moderation_cases` (`guild_id`,`case_number`);
--> statement-breakpoint
CREATE TABLE `moderation_config` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`next_case_number` integer DEFAULT 1 NOT NULL,
	`log_channel_id` text,
	`image_mute_role_id` text,
	`reaction_mute_role_id` text,
	`jail_role_id` text,
	`jail_channel_id` text,
	`managed_resources` text,
	`setup_status` text,
	`lock_role_id` text
);

--> statement-breakpoint
CREATE TABLE `moderation_hardbans` (
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`case_number` integer NOT NULL,
	`reason` text,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`)
);

--> statement-breakpoint
CREATE TABLE `moderation_jail_state` (
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`case_number` integer NOT NULL,
	`previous_role_ids` text NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`)
);

--> statement-breakpoint
CREATE TABLE `lockdown_ignores` (
	`guild_id` text NOT NULL,
	`channel_id` text NOT NULL,
	PRIMARY KEY(`guild_id`, `channel_id`)
);

--> statement-breakpoint
CREATE TABLE `lockdown_states` (
	`guild_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`role_id` text NOT NULL,
	`prior_send_messages` integer NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `channel_id`)
);

--> statement-breakpoint
CREATE TABLE `forced_nicknames` (
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`nickname` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`)
);

--> statement-breakpoint
CREATE TABLE `member_role_snapshots` (
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role_ids` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`)
);

--> statement-breakpoint
CREATE TABLE `antinuke_config` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`punishment` text DEFAULT 'strip' NOT NULL,
	`window_seconds` integer DEFAULT 60 NOT NULL,
	`log_channel_id` text
);

--> statement-breakpoint
CREATE TABLE `antinuke_modules` (
	`guild_id` text NOT NULL,
	`module` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`threshold` integer DEFAULT 3 NOT NULL,
	`punishment` text,
	PRIMARY KEY(`guild_id`, `module`)
);

--> statement-breakpoint
CREATE TABLE `antinuke_admins` (
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`added_by` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`)
);

--> statement-breakpoint
CREATE TABLE `antinuke_whitelist` (
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`added_by` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`)
);

--> statement-breakpoint
CREATE TABLE `antinuke_actions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`module` text NOT NULL,
	`audit_entry_id` text NOT NULL,
	`consumed` integer DEFAULT false NOT NULL,
	`occurred_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `antinuke_actions_window_idx` ON `antinuke_actions` (`guild_id`,`actor_id`,`module`,`consumed`,`occurred_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `antinuke_actions_guild_id_audit_entry_id_unique` ON `antinuke_actions` (`guild_id`,`audit_entry_id`);
--> statement-breakpoint
CREATE TABLE `antinuke_incidents` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`module` text NOT NULL,
	`action_count` integer NOT NULL,
	`punishment` text NOT NULL,
	`status` text NOT NULL,
	`applying_at` integer,
	`applying_token` text,
	`error` text,
	`audit_entry_id` text NOT NULL,
	`created_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `antinuke_incidents_guild_created_idx` ON `antinuke_incidents` (`guild_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `antinuke_incidents_status_idx` ON `antinuke_incidents` (`status`,`id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `antinuke_incidents_guild_id_audit_entry_id_unique` ON `antinuke_incidents` (`guild_id`,`audit_entry_id`);
--> statement-breakpoint
CREATE TABLE `antiraid_config` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`punishment` text DEFAULT 'kick' NOT NULL,
	`username_punishment` text DEFAULT 'kick' NOT NULL,
	`unverifiedbot_punishment` text DEFAULT 'kick' NOT NULL,
	`massmention_threshold` integer DEFAULT 5 NOT NULL,
	`massmention_punishment` text DEFAULT 'timeout' NOT NULL,
	`massmention_lockdown_seconds` integer DEFAULT 0 NOT NULL,
	`lockdown_enabled` integer DEFAULT false NOT NULL,
	`lockdown_expires_at` integer
);

--> statement-breakpoint
CREATE TABLE `antiraid_modules` (
	`guild_id` text NOT NULL,
	`module` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`threshold` integer DEFAULT 5 NOT NULL,
	`window_seconds` integer DEFAULT 60 NOT NULL,
	`punishment` text,
	`lock_channels` integer DEFAULT false NOT NULL,
	`punish_members` integer DEFAULT false NOT NULL,
	PRIMARY KEY(`guild_id`, `module`)
);

--> statement-breakpoint
CREATE TABLE `antiraid_username_patterns` (
	`guild_id` text NOT NULL,
	`pattern` text NOT NULL,
	`punishment` text,
	`created_at` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`guild_id`, `pattern`)
);

--> statement-breakpoint
CREATE TABLE `antiraid_exemptions` (
	`guild_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`created_at` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`guild_id`, `target_type`, `target_id`)
);

--> statement-breakpoint
CREATE TABLE `antiraid_incidents` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`module` text NOT NULL,
	`action_count` integer DEFAULT 1 NOT NULL,
	`punishment` text NOT NULL,
	`status` text NOT NULL,
	`error` text,
	`created_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `antiraid_incidents_guild_created_idx` ON `antiraid_incidents` (`guild_id`,`created_at`);
--> statement-breakpoint
CREATE TABLE `automod_config` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`timeout_ms` integer DEFAULT 300000 NOT NULL,
	`strikes_enabled` integer DEFAULT false NOT NULL,
	`strike_decay_hours` integer DEFAULT 24 NOT NULL,
	`strike_cap` integer DEFAULT 10 NOT NULL,
	`native_rule_id` text,
	`native_nsfw_rule_id` text
);

--> statement-breakpoint
CREATE TABLE `automod_filters` (
	`guild_id` text NOT NULL,
	`filter` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`threshold` integer DEFAULT 5 NOT NULL,
	`secondary_threshold` integer DEFAULT 0 NOT NULL,
	`action` text DEFAULT 'delete' NOT NULL,
	PRIMARY KEY(`guild_id`, `filter`)
);

--> statement-breakpoint
CREATE TABLE `automod_rules` (
	`guild_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`value` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `kind`, `name`)
);

--> statement-breakpoint
CREATE TABLE `automod_exemptions` (
	`guild_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`created_at` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`guild_id`, `target_type`, `target_id`)
);

--> statement-breakpoint
CREATE TABLE `automod_strike_levels` (
	`guild_id` text NOT NULL,
	`level` integer NOT NULL,
	`action` text NOT NULL,
	`duration_ms` integer,
	PRIMARY KEY(`guild_id`, `level`)
);

--> statement-breakpoint
CREATE TABLE `automod_strikes` (
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	`last_strike_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`)
);

--> statement-breakpoint
CREATE TABLE `automod_incidents` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`message_id` text NOT NULL,
	`filter` text NOT NULL,
	`action` text NOT NULL,
	`status` text NOT NULL,
	`error` text,
	`created_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `automod_incidents_guild_created_idx` ON `automod_incidents` (`guild_id`,`created_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `automod_incidents_guild_id_message_id_unique` ON `automod_incidents` (`guild_id`,`message_id`);
--> statement-breakpoint
CREATE TABLE `moderation_templates` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`action` text NOT NULL,
	`message_type` text NOT NULL,
	`template` text NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `moderation_templates_guild_id_action_message_type_unique` ON `moderation_templates` (`guild_id`,`action`,`message_type`);
--> statement-breakpoint
CREATE TABLE `moderation_staff_roles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`role_id` text NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `moderation_staff_roles_guild_id_role_id_unique` ON `moderation_staff_roles` (`guild_id`,`role_id`);
--> statement-breakpoint
CREATE TABLE `warning_punishments` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`threshold` integer NOT NULL,
	`action` text NOT NULL,
	`duration_ms` integer
);

--> statement-breakpoint
CREATE UNIQUE INDEX `warning_punishments_guild_id_threshold_unique` ON `warning_punishments` (`guild_id`,`threshold`);
--> statement-breakpoint
CREATE TABLE `command_permissions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`command_name` text NOT NULL,
	`role_id` text NOT NULL
);

--> statement-breakpoint
CREATE TABLE `command_access_rules` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`command_path` text NOT NULL,
	`effect` text NOT NULL,
	`scope_type` text NOT NULL,
	`scope_id` text NOT NULL
);

--> statement-breakpoint
CREATE INDEX `command_access_rules_guild_command_idx` ON `command_access_rules` (`guild_id`,`command_path`);
--> statement-breakpoint
CREATE UNIQUE INDEX `command_access_rules_guild_id_command_path_effect_scope_type_scope_id_unique` ON `command_access_rules` (`guild_id`,`command_path`,`effect`,`scope_type`,`scope_id`);
--> statement-breakpoint
CREATE TABLE `fake_permissions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`role_id` text NOT NULL,
	`permission` text NOT NULL
);

--> statement-breakpoint
CREATE INDEX `fake_permissions_guild_role_idx` ON `fake_permissions` (`guild_id`,`role_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `fake_permissions_guild_id_role_id_permission_unique` ON `fake_permissions` (`guild_id`,`role_id`,`permission`);
--> statement-breakpoint
CREATE TABLE `denied_role_permissions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`permission` text NOT NULL
);

--> statement-breakpoint
CREATE INDEX `denied_role_permissions_guild_idx` ON `denied_role_permissions` (`guild_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `denied_role_permissions_guild_id_permission_unique` ON `denied_role_permissions` (`guild_id`,`permission`);
--> statement-breakpoint
CREATE TABLE `protected_targets` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL
);

--> statement-breakpoint
CREATE INDEX `protected_targets_guild_type_idx` ON `protected_targets` (`guild_id`,`target_type`);
--> statement-breakpoint
CREATE UNIQUE INDEX `protected_targets_guild_id_target_type_target_id_unique` ON `protected_targets` (`guild_id`,`target_type`,`target_id`);
--> statement-breakpoint
CREATE TABLE `uwu_lock_members` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`state` text NOT NULL
);

--> statement-breakpoint
CREATE INDEX `uwu_lock_members_guild_state_idx` ON `uwu_lock_members` (`guild_id`,`state`);
--> statement-breakpoint
CREATE UNIQUE INDEX `uwu_lock_members_guild_id_user_id_unique` ON `uwu_lock_members` (`guild_id`,`user_id`);
--> statement-breakpoint
CREATE TABLE `uwu_roulette_configs` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`percentage` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "uwu_roulette_configs_percentage_check" CHECK("uwu_roulette_configs"."percentage" BETWEEN 1 AND 100)
);

--> statement-breakpoint
CREATE TABLE `bytepods` (
	`channel_id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`owner_id` text NOT NULL,
	`original_owner_id` text,
	`owner_left_at` integer,
	`reclaim_request_pending` integer DEFAULT false,
	`panel_message_id` text,
	`source_channel_id` text,
	`state` text DEFAULT 'active' NOT NULL,
	`generation` integer DEFAULT 0 NOT NULL,
	`cleanup_after` integer,
	`bot_owned` integer DEFAULT true NOT NULL,
	`pending_owner_id` text,
	`claim_snapshot` text,
	`created_at` integer DEFAULT (unixepoch())
);

--> statement-breakpoint
CREATE INDEX `bytepods_guild_state_idx` ON `bytepods` (`guild_id`,`state`);
--> statement-breakpoint
CREATE TABLE `bytepod_autowhitelist` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`target_user_id` text NOT NULL,
	`guild_id` text
);

--> statement-breakpoint
CREATE INDEX `bytepod_autowhitelist_owner_idx` ON `bytepod_autowhitelist` (`user_id`,`guild_id`,`id`);
--> statement-breakpoint
CREATE TABLE `bytepod_user_settings` (
	`user_id` text NOT NULL,
	`guild_id` text NOT NULL,
	`auto_lock` integer DEFAULT false,
	`summary_enabled` integer DEFAULT false,
	`pod_name_style` text DEFAULT 'username',
	PRIMARY KEY(`user_id`, `guild_id`)
);

--> statement-breakpoint
CREATE TABLE `bytepod_active_sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`pod_id` text NOT NULL,
	`user_id` text NOT NULL,
	`guild_id` text NOT NULL,
	`start_time` integer NOT NULL,
	`last_seen_at` integer
);

--> statement-breakpoint
CREATE INDEX `bytepod_active_sessions_user_pod_idx` ON `bytepod_active_sessions` (`user_id`,`pod_id`);
--> statement-breakpoint
CREATE INDEX `bytepod_active_sessions_pod_idx` ON `bytepod_active_sessions` (`pod_id`);
--> statement-breakpoint
CREATE TABLE `bytepod_voice_stats` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`guild_id` text NOT NULL,
	`total_seconds` integer DEFAULT 0,
	`session_count` integer DEFAULT 0
);

--> statement-breakpoint
CREATE INDEX `bytepod_voice_stats_user_guild_idx` ON `bytepod_voice_stats` (`user_id`,`guild_id`);
--> statement-breakpoint
CREATE TABLE `bytepod_templates` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`guild_id` text NOT NULL,
	`name` text NOT NULL,
	`user_limit` integer DEFAULT 0,
	`auto_lock` integer DEFAULT false,
	`whitelist_user_ids` text
);

--> statement-breakpoint
CREATE UNIQUE INDEX `bytepod_templates_user_id_guild_id_name_unique` ON `bytepod_templates` (`user_id`,`guild_id`,`name`);
--> statement-breakpoint
CREATE TABLE `bytepod_session_history` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`pod_id` text NOT NULL,
	`guild_id` text NOT NULL,
	`owner_id` text NOT NULL,
	`pod_name` text,
	`started_at` integer NOT NULL,
	`ended_at` integer NOT NULL,
	`peak_users` integer DEFAULT 1,
	`unique_visitors` integer DEFAULT 1,
	`total_voice_minutes` integer DEFAULT 0,
	`visitor_data` text
);

--> statement-breakpoint
CREATE INDEX `bytepod_session_owner_idx` ON `bytepod_session_history` (`owner_id`,`guild_id`);
--> statement-breakpoint
CREATE INDEX `bytepod_session_guild_idx` ON `bytepod_session_history` (`guild_id`,`ended_at`);
--> statement-breakpoint
CREATE TABLE `birthdays` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`guild_id` text NOT NULL,
	`month` integer NOT NULL,
	`day` integer NOT NULL,
	`created_at` integer DEFAULT (unixepoch())
);

--> statement-breakpoint
CREATE INDEX `birthdays_guild_month_day_idx` ON `birthdays` (`guild_id`,`month`,`day`);
--> statement-breakpoint
CREATE INDEX `birthdays_user_guild_idx` ON `birthdays` (`user_id`,`guild_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `birthdays_user_id_guild_id_unique` ON `birthdays` (`user_id`,`guild_id`);
--> statement-breakpoint
CREATE TABLE `birthday_config` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`channel_id` text NOT NULL,
	`role_id` text,
	`enabled` integer DEFAULT true NOT NULL,
	`last_check` integer
);

--> statement-breakpoint
CREATE TABLE `birthday_role_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role_id` text NOT NULL,
	`joined_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`state` text NOT NULL,
	CONSTRAINT "birthday_role_grants_state_check" CHECK("birthday_role_grants"."state" IN ('pending', 'granted'))
);

--> statement-breakpoint
CREATE INDEX `birthday_role_grants_expiry_idx` ON `birthday_role_grants` (`expires_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `birthday_role_grants_guild_id_user_id_role_id_unique` ON `birthday_role_grants` (`guild_id`,`user_id`,`role_id`);
--> statement-breakpoint
CREATE TABLE `bookmarks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`guild_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`message_id` text NOT NULL,
	`content` text NOT NULL,
	`author_id` text NOT NULL,
	`attachment_urls` text,
	`saved_at` integer DEFAULT (unixepoch()),
	`message_deleted` integer DEFAULT false NOT NULL
);

--> statement-breakpoint
CREATE INDEX `bookmarks_user_saved_idx` ON `bookmarks` (`user_id`,`saved_at`);
--> statement-breakpoint
CREATE INDEX `bookmarks_user_content_idx` ON `bookmarks` (`user_id`,`content`);
--> statement-breakpoint
CREATE TABLE `auto_responses` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`trigger` text NOT NULL,
	`response` text NOT NULL,
	`channel_id` text,
	`creator_id` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`cooldown` integer DEFAULT 60,
	`match_type` text DEFAULT 'contains' NOT NULL,
	`require_role_id` text,
	`reply` integer DEFAULT false NOT NULL,
	`delete_trigger` integer DEFAULT false NOT NULL,
	`self_destruct_seconds` integer,
	`mention_policy` text DEFAULT 'none' NOT NULL,
	`action_role_id` text,
	`action_role_mode` text,
	`channel_ids` text DEFAULT '[]' NOT NULL,
	`role_ids` text DEFAULT '[]' NOT NULL,
	`action_roles` text DEFAULT '[]' NOT NULL,
	`use_count` integer DEFAULT 0,
	`created_at` integer DEFAULT (unixepoch()),
	`last_used` integer
);

--> statement-breakpoint
CREATE INDEX `autoresponse_guild_enabled_idx` ON `auto_responses` (`guild_id`,`enabled`);
--> statement-breakpoint
CREATE INDEX `autoresponse_guild_channel_idx` ON `auto_responses` (`guild_id`,`channel_id`);
--> statement-breakpoint
CREATE TABLE `automation_rules` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`config` text DEFAULT '{}' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`next_run_at` integer,
	`last_run_at` integer,
	`last_message_id` text,
	`run_count` integer DEFAULT 0 NOT NULL,
	`lease_token` text,
	`lease_expires_at` integer,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `automation_due_idx` ON `automation_rules` (`enabled`,`next_run_at`);
--> statement-breakpoint
CREATE INDEX `automation_guild_kind_idx` ON `automation_rules` (`guild_id`,`kind`);
--> statement-breakpoint
CREATE UNIQUE INDEX `automation_guild_kind_key_unique` ON `automation_rules` (`guild_id`,`kind`,`key`);
--> statement-breakpoint
CREATE TABLE `starboard_config` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`channel_id` text NOT NULL,
	`threshold` integer DEFAULT 5 NOT NULL,
	`emoji` text DEFAULT '⭐' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL
);

--> statement-breakpoint
CREATE TABLE `starboard_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`original_message_id` text NOT NULL,
	`original_channel_id` text NOT NULL,
	`starboard_message_id` text,
	`author_id` text NOT NULL,
	`star_count` integer DEFAULT 0 NOT NULL,
	`content` text,
	`image_url` text,
	`posted_at` integer NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `starboard_messages_original_message_id_unique` ON `starboard_messages` (`original_message_id`);
--> statement-breakpoint
CREATE INDEX `starboard_guild_starcount_idx` ON `starboard_messages` (`guild_id`,`star_count`);
--> statement-breakpoint
CREATE INDEX `starboard_author_guild_idx` ON `starboard_messages` (`author_id`,`guild_id`);
--> statement-breakpoint
CREATE TABLE `honeypot_config` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`category_id` text,
	`channel_id` text,
	`warning_message_id` text,
	`shame_board_message_id` text,
	`enabled` integer DEFAULT false NOT NULL,
	`pin_warning_failed` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch()),
	`updated_at` integer DEFAULT (unixepoch())
);

--> statement-breakpoint
CREATE UNIQUE INDEX `honeypot_config_channel_id_unique` ON `honeypot_config` (`channel_id`);
--> statement-breakpoint
CREATE INDEX `honeypot_config_channel_idx` ON `honeypot_config` (`channel_id`);
--> statement-breakpoint
CREATE INDEX `honeypot_config_enabled_channel_idx` ON `honeypot_config` (`enabled`,`channel_id`);
--> statement-breakpoint
CREATE TABLE `honeypot_exempt_users` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL
);

--> statement-breakpoint
CREATE INDEX `honeypot_exempt_users_guild_idx` ON `honeypot_exempt_users` (`guild_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `honeypot_exempt_users_guild_id_user_id_unique` ON `honeypot_exempt_users` (`guild_id`,`user_id`);
--> statement-breakpoint
CREATE TABLE `honeypot_exempt_roles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`role_id` text NOT NULL
);

--> statement-breakpoint
CREATE INDEX `honeypot_exempt_roles_guild_idx` ON `honeypot_exempt_roles` (`guild_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `honeypot_exempt_roles_guild_id_role_id_unique` ON `honeypot_exempt_roles` (`guild_id`,`role_id`);
--> statement-breakpoint
CREATE TABLE `honeypot_incidents` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`username` text,
	`display_name` text,
	`message_id` text,
	`channel_id` text NOT NULL,
	`snippet` text,
	`attachment_summary` text,
	`status` text NOT NULL,
	`failure_reason` text,
	`account_created_at` integer,
	`joined_at` integer,
	`triggered_at` integer DEFAULT (unixepoch()) NOT NULL
);

--> statement-breakpoint
CREATE INDEX `honeypot_incidents_guild_triggered_idx` ON `honeypot_incidents` (`guild_id`,`triggered_at`);
--> statement-breakpoint
CREATE INDEX `honeypot_incidents_guild_status_idx` ON `honeypot_incidents` (`guild_id`,`status`);
--> statement-breakpoint
CREATE TABLE `reminders` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`guild_id` text,
	`channel_id` text,
	`message` text NOT NULL,
	`trigger_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`active` integer DEFAULT true NOT NULL
);

--> statement-breakpoint
CREATE INDEX `reminders_user_active_idx` ON `reminders` (`user_id`,`active`);
--> statement-breakpoint
CREATE INDEX `reminders_trigger_idx` ON `reminders` (`trigger_at`,`active`);
--> statement-breakpoint
CREATE INDEX `reminders_guild_idx` ON `reminders` (`guild_id`,`active`);
--> statement-breakpoint
CREATE TABLE `personal_settings` (
	`user_id` text PRIMARY KEY NOT NULL,
	`timezone` text,
	`afk_template` text,
	`updated_at` integer NOT NULL,
	CONSTRAINT "personal_settings_nonempty_check" CHECK("personal_settings"."timezone" IS NOT NULL OR "personal_settings"."afk_template" IS NOT NULL),
	CONSTRAINT "personal_settings_timezone_check" CHECK("personal_settings"."timezone" IS NULL OR length("personal_settings"."timezone") BETWEEN 1 AND 100),
	CONSTRAINT "personal_settings_template_check" CHECK("personal_settings"."afk_template" IS NULL OR length("personal_settings"."afk_template") BETWEEN 1 AND 2000)
);

--> statement-breakpoint
CREATE TABLE `afk_statuses` (
	`user_id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`set_at` integer NOT NULL,
	CONSTRAINT "afk_statuses_status_check" CHECK(length("afk_statuses"."status") BETWEEN 1 AND 25)
);

--> statement-breakpoint
CREATE TABLE `diary_entries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`entry_date` text NOT NULL,
	`content` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT "diary_entries_date_check" CHECK("diary_entries"."entry_date" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
	CONSTRAINT "diary_entries_content_check" CHECK(length("diary_entries"."content") BETWEEN 1 AND 2000)
);

--> statement-breakpoint
CREATE INDEX `diary_entries_user_date_idx` ON `diary_entries` (`user_id`,`entry_date`);
--> statement-breakpoint
CREATE UNIQUE INDEX `diary_entries_user_date_unique` ON `diary_entries` (`user_id`,`entry_date`);
--> statement-breakpoint
CREATE TABLE `suggestion_config` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`channel_id` text NOT NULL,
	`review_role_id` text,
	`enabled` integer DEFAULT true NOT NULL,
	`allow_anonymous` integer DEFAULT false NOT NULL
);

--> statement-breakpoint
CREATE TABLE `suggestions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`content` text NOT NULL,
	`message_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`upvotes` integer DEFAULT 0,
	`downvotes` integer DEFAULT 0,
	`reviewed_by` text,
	`reviewed_at` integer,
	`review_reason` text,
	`created_at` integer DEFAULT (unixepoch()),
	`anonymous` integer DEFAULT false NOT NULL
);

--> statement-breakpoint
CREATE INDEX `suggestions_guild_status_idx` ON `suggestions` (`guild_id`,`status`);
--> statement-breakpoint
CREATE INDEX `suggestions_user_guild_idx` ON `suggestions` (`user_id`,`guild_id`);
--> statement-breakpoint
CREATE INDEX `suggestions_guild_upvotes_idx` ON `suggestions` (`guild_id`,`upvotes`);
--> statement-breakpoint
CREATE TABLE `activity_streaks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`guild_id` text NOT NULL,
	`current_streak` integer DEFAULT 0 NOT NULL,
	`longest_streak` integer DEFAULT 0 NOT NULL,
	`last_activity_date` text,
	`streak_covered_through` text,
	`total_active_days` integer DEFAULT 0 NOT NULL,
	`freezes_available` integer DEFAULT 1 NOT NULL,
	`last_freeze_reset` integer,
	`created_at` integer DEFAULT (unixepoch()),
	`updated_at` integer DEFAULT (unixepoch())
);

--> statement-breakpoint
CREATE INDEX `streaks_guild_current_idx` ON `activity_streaks` (`guild_id`,`current_streak`);
--> statement-breakpoint
CREATE INDEX `streaks_guild_longest_idx` ON `activity_streaks` (`guild_id`,`longest_streak`);
--> statement-breakpoint
CREATE INDEX `streaks_user_guild_idx` ON `activity_streaks` (`user_id`,`guild_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `activity_streaks_user_id_guild_id_unique` ON `activity_streaks` (`user_id`,`guild_id`);
--> statement-breakpoint
CREATE TABLE `activity_achievements` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`guild_id` text NOT NULL,
	`achievement_id` text NOT NULL,
	`notified` integer DEFAULT false NOT NULL,
	`points` integer DEFAULT 0 NOT NULL,
	`awarded_by` text,
	`earned_at` integer DEFAULT (unixepoch())
);

--> statement-breakpoint
CREATE INDEX `achievements_user_guild_idx` ON `activity_achievements` (`user_id`,`guild_id`);
--> statement-breakpoint
CREATE INDEX `achievements_type_idx` ON `activity_achievements` (`achievement_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `activity_achievements_user_id_guild_id_achievement_id_unique` ON `activity_achievements` (`user_id`,`guild_id`,`achievement_id`);
--> statement-breakpoint
CREATE TABLE `activity_logs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`guild_id` text NOT NULL,
	`activity_date` text NOT NULL,
	`message_count` integer DEFAULT 0 NOT NULL,
	`voice_minutes` integer DEFAULT 0 NOT NULL,
	`text_xp_awarded` integer DEFAULT 0 NOT NULL,
	`voice_seconds` integer DEFAULT 0 NOT NULL,
	`commands_run` integer DEFAULT 0 NOT NULL,
	`reactions_given` integer DEFAULT 0 NOT NULL,
	`channels_joined` integer DEFAULT 0 NOT NULL,
	`bytepods_created` integer DEFAULT 0 NOT NULL,
	`unique_commands_used` text,
	`active_hours` text,
	`first_activity_time` integer,
	`last_activity_time` integer,
	`updated_at` integer DEFAULT (unixepoch())
);

--> statement-breakpoint
CREATE INDEX `activity_user_guild_date_idx` ON `activity_logs` (`user_id`,`guild_id`,`activity_date`);
--> statement-breakpoint
CREATE INDEX `activity_date_idx` ON `activity_logs` (`activity_date`);
--> statement-breakpoint
CREATE UNIQUE INDEX `activity_logs_user_id_guild_id_activity_date_unique` ON `activity_logs` (`user_id`,`guild_id`,`activity_date`);
--> statement-breakpoint
CREATE TABLE `achievement_definitions` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`emoji` text NOT NULL,
	`category` text NOT NULL,
	`rarity` text NOT NULL,
	`check_type` text NOT NULL,
	`criteria` text NOT NULL,
	`grant_role` integer DEFAULT false NOT NULL,
	`points` integer DEFAULT 0 NOT NULL,
	`start_date` integer,
	`end_date` integer,
	`seasonal` integer DEFAULT false NOT NULL,
	`seasonal_event` text,
	`created_at` integer DEFAULT (unixepoch())
);

--> statement-breakpoint
CREATE INDEX `achievement_defs_category_idx` ON `achievement_definitions` (`category`);
--> statement-breakpoint
CREATE INDEX `achievement_defs_rarity_idx` ON `achievement_definitions` (`rarity`);
--> statement-breakpoint
CREATE INDEX `achievement_defs_seasonal_idx` ON `achievement_definitions` (`seasonal`,`start_date`,`end_date`);
--> statement-breakpoint
CREATE TABLE `achievement_role_config` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`role_prefix` text DEFAULT '🏆' NOT NULL,
	`use_rarity_colors` integer DEFAULT true NOT NULL,
	`cleanup_orphaned` integer DEFAULT true NOT NULL,
	`notify_on_earn` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (unixepoch()),
	`updated_at` integer DEFAULT (unixepoch())
);

--> statement-breakpoint
CREATE TABLE `achievement_roles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`achievement_id` text NOT NULL,
	`guild_id` text NOT NULL,
	`role_id` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch())
);

--> statement-breakpoint
CREATE INDEX `achievement_roles_guild_idx` ON `achievement_roles` (`guild_id`);
--> statement-breakpoint
CREATE INDEX `achievement_roles_achievement_idx` ON `achievement_roles` (`achievement_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `achievement_roles_achievement_id_guild_id_unique` ON `achievement_roles` (`achievement_id`,`guild_id`);
--> statement-breakpoint
CREATE TABLE `custom_achievements` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`achievement_id` text NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`emoji` text NOT NULL,
	`category` text DEFAULT 'custom' NOT NULL,
	`rarity` text NOT NULL,
	`check_type` text NOT NULL,
	`criteria` text,
	`grant_role` integer DEFAULT false NOT NULL,
	`points` integer NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()),
	`enabled` integer DEFAULT true NOT NULL
);

--> statement-breakpoint
CREATE INDEX `custom_achievements_guild_idx` ON `custom_achievements` (`guild_id`);
--> statement-breakpoint
CREATE INDEX `custom_achievements_guild_enabled_idx` ON `custom_achievements` (`guild_id`,`enabled`);
--> statement-breakpoint
CREATE UNIQUE INDEX `custom_achievements_guild_id_achievement_id_unique` ON `custom_achievements` (`guild_id`,`achievement_id`);
--> statement-breakpoint
CREATE TABLE `ticket_configs` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`next_number` integer DEFAULT 1 NOT NULL,
	`default_category_id` text,
	`support_role_id` text,
	`opening_message` text DEFAULT 'Thanks for contacting support.' NOT NULL,
	`button_label` text DEFAULT 'Create ticket' NOT NULL,
	`button_style` text DEFAULT 'primary' NOT NULL,
	`dms_enabled` integer DEFAULT false NOT NULL,
	`inactivity_hours` integer,
	`limit_mode` text DEFAULT 'one_total' NOT NULL,
	`log_channel_id` text,
	`ratings_enabled` integer DEFAULT false NOT NULL,
	`vouch_channel_id` text,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `ticket_panels` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`name` text NOT NULL,
	`mode` text DEFAULT 'dropdown' NOT NULL,
	`default_category_id` text,
	`message_script` text,
	`channel_id` text,
	`message_id` text,
	`enabled` integer DEFAULT true NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `ticket_panels_guild_id_name_unique` ON `ticket_panels` (`guild_id`,`name`);
--> statement-breakpoint
CREATE TABLE `ticket_topics` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`category_id` text,
	`embed_script` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `ticket_topics_guild_id_name_unique` ON `ticket_topics` (`guild_id`,`name`);
--> statement-breakpoint
CREATE TABLE `ticket_topic_roles` (
	`topic_id` integer NOT NULL,
	`role_id` text NOT NULL,
	PRIMARY KEY(`topic_id`, `role_id`)
);

--> statement-breakpoint
CREATE TABLE `ticket_forms` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`panel_id` integer NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `ticket_forms_panel_id_name_unique` ON `ticket_forms` (`panel_id`,`name`);
--> statement-breakpoint
CREATE TABLE `ticket_form_fields` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`form_id` integer NOT NULL,
	`label` text NOT NULL,
	`type` text DEFAULT 'short' NOT NULL,
	`placeholder` text,
	`required` integer DEFAULT true NOT NULL,
	`position` integer NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `ticket_form_fields_form_id_position_unique` ON `ticket_form_fields` (`form_id`,`position`);
--> statement-breakpoint
CREATE TABLE `ticket_options` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`panel_id` integer NOT NULL,
	`label` text NOT NULL,
	`description` text,
	`emoji` text,
	`style` text DEFAULT 'primary' NOT NULL,
	`category_id` text,
	`topic_id` integer,
	`form_id` integer,
	`close_on_leave` integer DEFAULT false NOT NULL,
	`trainee_claim` integer DEFAULT false NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`position` integer NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `ticket_options_panel_id_position_unique` ON `ticket_options` (`panel_id`,`position`);
--> statement-breakpoint
CREATE TABLE `ticket_option_roles` (
	`option_id` integer NOT NULL,
	`role_id` text NOT NULL,
	`kind` text NOT NULL,
	PRIMARY KEY(`option_id`, `role_id`, `kind`)
);

--> statement-breakpoint
CREATE TABLE `ticket_blacklist` (
	`guild_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `target_type`, `target_id`)
);

--> statement-breakpoint
CREATE TABLE `ticket_profiles` (
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`greeting` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`)
);

--> statement-breakpoint
CREATE TABLE `tickets` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`number` integer NOT NULL,
	`opener_id` text NOT NULL,
	`panel_id` integer,
	`option_id` integer,
	`topic_id` integer,
	`topic_name` text,
	`channel_id` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`claimer_id` text,
	`reason` text,
	`form_snapshot` text,
	`access_snapshot` text,
	`inactivity_deadline` integer,
	`warned_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`closed_at` integer,
	`deleted_at` integer
);

--> statement-breakpoint
CREATE INDEX `tickets_guild_opener_status_idx` ON `tickets` (`guild_id`,`opener_id`,`status`);
--> statement-breakpoint
CREATE INDEX `tickets_inactivity_deadline_idx` ON `tickets` (`inactivity_deadline`,`status`);
--> statement-breakpoint
CREATE UNIQUE INDEX `tickets_guild_id_number_unique` ON `tickets` (`guild_id`,`number`);
--> statement-breakpoint
CREATE UNIQUE INDEX `tickets_channel_id_unique` ON `tickets` (`channel_id`);
--> statement-breakpoint
CREATE TABLE `ticket_members` (
	`ticket_id` integer NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`added_by` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`ticket_id`, `target_type`, `target_id`)
);

--> statement-breakpoint
CREATE TABLE `ticket_actions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ticket_id` integer NOT NULL,
	`actor_id` text NOT NULL,
	`action` text NOT NULL,
	`detail` text,
	`created_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `ticket_actions_ticket_idx` ON `ticket_actions` (`ticket_id`,`id`);
--> statement-breakpoint
CREATE TABLE `ticket_transcripts` (
	`ticket_id` integer PRIMARY KEY NOT NULL,
	`html` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `ticket_ratings` (
	`ticket_id` integer PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`stars` integer NOT NULL,
	`comment` text,
	`created_at` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `giveaway_configs` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`dm_creator` integer DEFAULT false NOT NULL,
	`dm_winners` integer DEFAULT false NOT NULL,
	`template` text,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `giveaway_presets` (
	`guild_id` text NOT NULL,
	`name` text NOT NULL,
	`script` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `name`)
);

--> statement-breakpoint
CREATE TABLE `giveaway_blacklist` (
	`guild_id` text NOT NULL,
	`role_id` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `role_id`)
);

--> statement-breakpoint
CREATE TABLE `giveaway_role_limits` (
	`guild_id` text NOT NULL,
	`role_id` text NOT NULL,
	`max_entries` integer NOT NULL,
	`created_by` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `role_id`)
);

--> statement-breakpoint
CREATE TABLE `member_levels` (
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
	PRIMARY KEY(`guild_id`, `user_id`)
);

--> statement-breakpoint
CREATE INDEX `member_levels_guild_xp_idx` ON `member_levels` (`guild_id`,`xp`,`user_id`);
--> statement-breakpoint
CREATE INDEX `member_levels_guild_text_xp_idx` ON `member_levels` (`guild_id`,`text_xp`,`xp`,`user_id`);
--> statement-breakpoint
CREATE INDEX `member_levels_guild_voice_xp_idx` ON `member_levels` (`guild_id`,`voice_xp`,`xp`,`user_id`);
--> statement-breakpoint
CREATE TABLE `level_configs` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`text_enabled` integer DEFAULT true NOT NULL,
	`voice_enabled` integer DEFAULT true NOT NULL,
	`award_channel_id` text,
	`award_message` text,
	`message_enabled` integer DEFAULT false NOT NULL,
	`dm_enabled` integer DEFAULT false NOT NULL,
	`antiafk_enabled` integer DEFAULT true NOT NULL,
	`text_cooldown_seconds` integer DEFAULT 60 NOT NULL,
	`voice_xp_per_minute` integer DEFAULT 5 NOT NULL,
	`voice_min_seconds` integer DEFAULT 60 NOT NULL,
	`voice_session_xp_cap` integer DEFAULT 3600 NOT NULL,
	`base_multiplier` real DEFAULT 1 NOT NULL,
	`stack_roles` integer DEFAULT false NOT NULL,
	`baseline_at` integer,
	`updated_at` integer NOT NULL,
	CONSTRAINT "level_configs_rate_check" CHECK("level_configs"."base_multiplier" BETWEEN 0 AND 10)
);

--> statement-breakpoint
CREATE TABLE `level_role_rewards` (
	`guild_id` text NOT NULL,
	`level` integer NOT NULL,
	`role_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `level`),
	CONSTRAINT "level_role_rewards_level_check" CHECK("level_role_rewards"."level" BETWEEN 1 AND 999)
);

--> statement-breakpoint
CREATE UNIQUE INDEX `level_role_rewards_guild_id_role_id_unique` ON `level_role_rewards` (`guild_id`,`role_id`);
--> statement-breakpoint
CREATE TABLE `level_ignores` (
	`guild_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `target_type`, `target_id`)
);

--> statement-breakpoint
CREATE TABLE `level_boosts` (
	`guild_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`multiplier` real NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `target_type`, `target_id`),
	CONSTRAINT "level_boosts_multiplier_check" CHECK("level_boosts"."multiplier" BETWEEN 0 AND 10)
);

--> statement-breakpoint
CREATE TABLE `level_live_boards` (
	`guild_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`metric` text NOT NULL,
	`message_id` text,
	`create_token` text,
	`create_status` text DEFAULT 'active' NOT NULL,
	`create_started_at` integer,
	`revision` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `channel_id`, `metric`)
);

--> statement-breakpoint
CREATE TABLE `level_role_jobs` (
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`generation` integer DEFAULT 1 NOT NULL,
	`claim_token` text,
	`claim_expires_at` integer,
	`next_attempt_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`)
);

--> statement-breakpoint
CREATE INDEX `level_role_jobs_due_idx` ON `level_role_jobs` (`next_attempt_at`);
--> statement-breakpoint
CREATE TABLE `level_rank_cards` (
	`user_id` text PRIMARY KEY NOT NULL,
	`accent` text,
	`layout` text DEFAULT 'classic' NOT NULL,
	`background_data` blob,
	`background_mime` text,
	`avatar_border` integer DEFAULT 4 NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "level_rank_cards_layout_check" CHECK("level_rank_cards"."layout" IN ('classic','compact')),
	CONSTRAINT "level_rank_cards_border_check" CHECK("level_rank_cards"."avatar_border" BETWEEN 0 AND 20)
);

--> statement-breakpoint
CREATE TABLE `server_daily_metrics` (
	`guild_id` text NOT NULL,
	`activity_date` text NOT NULL,
	`message_count` integer DEFAULT 0 NOT NULL,
	`reaction_count` integer DEFAULT 0 NOT NULL,
	`voice_seconds` integer DEFAULT 0 NOT NULL,
	`joins` integer DEFAULT 0 NOT NULL,
	`leaves` integer DEFAULT 0 NOT NULL,
	`member_count` integer,
	`baseline_at` integer,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `activity_date`)
);

--> statement-breakpoint
CREATE INDEX `server_daily_metrics_date_idx` ON `server_daily_metrics` (`activity_date`);
--> statement-breakpoint
CREATE TABLE `analytics_events` (
	`guild_id` text NOT NULL,
	`event_type` text NOT NULL,
	`event_id` text NOT NULL,
	`occurred_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `event_type`, `event_id`)
);

--> statement-breakpoint
CREATE INDEX `analytics_events_occurred_idx` ON `analytics_events` (`occurred_at`);
--> statement-breakpoint
CREATE TABLE `reaction_placements` (
	`guild_id` text NOT NULL,
	`message_id` text NOT NULL,
	`user_id` text NOT NULL,
	`emoji` text NOT NULL,
	`added_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `message_id`, `user_id`, `emoji`)
);

--> statement-breakpoint
CREATE TABLE `level_voice_sessions` (
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`eligible_since` integer,
	`last_observed_at` integer NOT NULL,
	`remainder_seconds` integer DEFAULT 0 NOT NULL,
	`awarded_xp` integer DEFAULT 0 NOT NULL,
	`eligible_seconds` integer DEFAULT 0 NOT NULL,
	`xp_seconds_consumed` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`)
);

--> statement-breakpoint
CREATE TABLE `member_presence` (
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`present` integer NOT NULL,
	`last_observed_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`)
);

--> statement-breakpoint
CREATE TABLE `event_log_channels` (
	`guild_id` text NOT NULL,
	`module` text NOT NULL,
	`channel_id` text NOT NULL,
	`color` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `module`, `channel_id`)
);

--> statement-breakpoint
CREATE INDEX `event_log_channels_guild_channel_idx` ON `event_log_channels` (`guild_id`,`channel_id`);
--> statement-breakpoint
CREATE TABLE `event_log_ignores` (
	`guild_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `target_type`, `target_id`)
);

--> statement-breakpoint
CREATE TABLE `event_log_outbox` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`event_key` text NOT NULL,
	`channel_id` text NOT NULL,
	`module` text NOT NULL,
	`payload` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `event_log_outbox_due_idx` ON `event_log_outbox` (`status`,`next_attempt_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `event_log_outbox_guild_id_event_key_channel_id_unique` ON `event_log_outbox` (`guild_id`,`event_key`,`channel_id`);
--> statement-breakpoint
CREATE TABLE `giveaways` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`message_id` text,
	`host_id` text NOT NULL,
	`prize` text NOT NULL,
	`description` text,
	`required_role_id` text,
	`image_url` text,
	`thumbnail_url` text,
	`winner_count` integer NOT NULL,
	`min_level` integer,
	`max_level` integer,
	`template_snapshot` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`ends_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ended_at` integer
);

--> statement-breakpoint
CREATE INDEX `giveaways_due_idx` ON `giveaways` (`status`,`ends_at`);
--> statement-breakpoint
CREATE INDEX `giveaways_guild_status_idx` ON `giveaways` (`guild_id`,`status`);
--> statement-breakpoint
CREATE UNIQUE INDEX `giveaways_message_id_unique` ON `giveaways` (`message_id`);
--> statement-breakpoint
CREATE TABLE `giveaway_entries` (
	`giveaway_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`entries` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`giveaway_id`, `user_id`)
);

--> statement-breakpoint
CREATE TABLE `giveaway_rounds` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`giveaway_id` integer NOT NULL,
	`round_number` integer NOT NULL,
	`candidates_snapshot` text NOT NULL,
	`exclusions_snapshot` text NOT NULL,
	`winners_snapshot` text NOT NULL,
	`actor_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`delivery_token` text,
	`delivery_lease_until` integer,
	`announced_at` integer
);

--> statement-breakpoint
CREATE UNIQUE INDEX `giveaway_rounds_giveaway_id_round_number_unique` ON `giveaway_rounds` (`giveaway_id`,`round_number`);
--> statement-breakpoint
CREATE TABLE `giveaway_actions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`giveaway_id` integer NOT NULL,
	`actor_id` text NOT NULL,
	`action` text NOT NULL,
	`detail` text,
	`created_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `giveaway_actions_giveaway_idx` ON `giveaway_actions` (`giveaway_id`,`id`);
--> statement-breakpoint
CREATE TABLE `guild_backups` (
	`id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`creator_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`schema_version` integer NOT NULL,
	`payload` text NOT NULL,
	`digest` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `guild_backups_owner_idx` ON `guild_backups` (`guild_id`,`creator_id`,`created_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `guild_backups_name_unique` ON `guild_backups` (`guild_id`,`creator_id`,`name`);
--> statement-breakpoint
CREATE TABLE `customization_presets` (
	`id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`name` text NOT NULL,
	`nickname` text,
	`avatar_url` text,
	`banner_url` text,
	`bio` text,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `customization_presets_guild_idx` ON `customization_presets` (`guild_id`,`created_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `customization_presets_name_unique` ON `customization_presets` (`guild_id`,`name`);
--> statement-breakpoint
CREATE TABLE `server_listings` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`icon_url` text,
	`description` text,
	`member_count` integer NOT NULL,
	`invite_url` text NOT NULL,
	`tags` text DEFAULT '[]' NOT NULL,
	`banner_url` text,
	`bumped_at` integer NOT NULL,
	`updated_by` text NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `server_listings_bumped_idx` ON `server_listings` (`bumped_at`);
--> statement-breakpoint
CREATE TABLE `economy_configs` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`currency_name` text DEFAULT 'coins' NOT NULL,
	`currency_emoji` text DEFAULT '🪙' NOT NULL,
	`starting_balance` integer DEFAULT 0 NOT NULL,
	`daily_cap` integer DEFAULT 50000 NOT NULL,
	`preset` text DEFAULT 'standard' NOT NULL,
	`updated_by` text NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `economy_modes` (
	`user_id` text PRIMARY KEY NOT NULL,
	`scope_type` text DEFAULT 'guild' NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `economy_scope_totals` (
	`scope_type` text NOT NULL,
	`scope_id` text NOT NULL,
	`minted_text` text DEFAULT '0' NOT NULL,
	`destroyed_text` text DEFAULT '0' NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`scope_type`, `scope_id`)
);

--> statement-breakpoint
CREATE TABLE `economy_accounts` (
	`scope_type` text NOT NULL,
	`scope_id` text NOT NULL,
	`user_id` text NOT NULL,
	`wallet` integer DEFAULT 0 NOT NULL,
	`bank` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`scope_type`, `scope_id`, `user_id`),
	CONSTRAINT "economy_accounts_wallet_check" CHECK("economy_accounts"."wallet" BETWEEN 0 AND 1000000000000),
	CONSTRAINT "economy_accounts_bank_check" CHECK("economy_accounts"."bank" BETWEEN 0 AND 1000000000000)
);

--> statement-breakpoint
CREATE INDEX `economy_accounts_rank_idx` ON `economy_accounts` (`scope_type`,`scope_id`,`wallet`,`bank`);
--> statement-breakpoint
CREATE TABLE `economy_ledger` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`transaction_id` text NOT NULL,
	`scope_type` text NOT NULL,
	`scope_id` text NOT NULL,
	`user_id` text NOT NULL,
	`wallet_delta` integer DEFAULT 0 NOT NULL,
	`bank_delta` integer DEFAULT 0 NOT NULL,
	`supply_delta` integer DEFAULT 0 NOT NULL,
	`wallet_balance` integer NOT NULL,
	`bank_balance` integer NOT NULL,
	`kind` text NOT NULL,
	`actor_id` text NOT NULL,
	`counterparty_id` text,
	`reason` text,
	`created_at` integer NOT NULL,
	CONSTRAINT "economy_ledger_wallet_balance_check" CHECK("economy_ledger"."wallet_balance" BETWEEN 0 AND 1000000000000),
	CONSTRAINT "economy_ledger_bank_balance_check" CHECK("economy_ledger"."bank_balance" BETWEEN 0 AND 1000000000000)
);

--> statement-breakpoint
CREATE INDEX `economy_ledger_transaction_idx` ON `economy_ledger` (`transaction_id`);
--> statement-breakpoint
CREATE INDEX `economy_ledger_account_idx` ON `economy_ledger` (`scope_type`,`scope_id`,`user_id`,`id`);
--> statement-breakpoint
CREATE TABLE `economy_earned_totals` (
	`user_id` text NOT NULL,
	`utc_day` text NOT NULL,
	`amount` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `utc_day`)
);

--> statement-breakpoint
CREATE TABLE `economy_earning_guilds` (
	`user_id` text NOT NULL,
	`utc_day` text NOT NULL,
	`guild_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `utc_day`, `guild_id`)
);

--> statement-breakpoint
CREATE TABLE `economy_action_cooldowns` (
	`user_id` text NOT NULL,
	`action` text NOT NULL,
	`scope_type` text NOT NULL,
	`scope_id` text NOT NULL,
	`subject_id` text NOT NULL,
	`available_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `action`, `scope_type`, `scope_id`, `subject_id`)
);

--> statement-breakpoint
CREATE TABLE `economy_jobs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`name` text NOT NULL,
	`minimum` integer NOT NULL,
	`maximum` integer NOT NULL,
	`cooldown_seconds` integer NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `economy_jobs_name_unique` ON `economy_jobs` (`guild_id`,`name`);
--> statement-breakpoint
CREATE TABLE `economy_shop_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`role_id` text NOT NULL,
	`role_name` text NOT NULL,
	`price` integer NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `economy_shop_items_role_unique` ON `economy_shop_items` (`guild_id`,`role_id`);
--> statement-breakpoint
CREATE TABLE `economy_shop_purchases` (
	`id` text PRIMARY KEY NOT NULL,
	`transaction_id` text NOT NULL,
	`reversal_transaction_id` text,
	`guild_id` text NOT NULL,
	`item_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`scope_type` text NOT NULL,
	`scope_id` text NOT NULL,
	`role_id` text NOT NULL,
	`price` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`delivered_at` integer,
	`reversed_at` integer
);

--> statement-breakpoint
CREATE INDEX `economy_shop_purchases_pending_idx` ON `economy_shop_purchases` (`status`,`guild_id`,`id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `economy_shop_purchases_one_pending_item` ON `economy_shop_purchases` (`guild_id`,`user_id`,`item_id`) WHERE "economy_shop_purchases"."status" = 'pending';
--> statement-breakpoint
CREATE TABLE `economy_game_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`scope_type` text DEFAULT 'guild' NOT NULL,
	`scope_id` text NOT NULL,
	`user_id` text NOT NULL,
	`game` text NOT NULL,
	`bet` integer NOT NULL,
	`state_json` text DEFAULT '{}' NOT NULL,
	`status` text NOT NULL,
	`nonce` text NOT NULL,
	`transaction_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`settled_at` integer,
	`settlement_amount` integer,
	CONSTRAINT "economy_game_sessions_scope_check" CHECK("economy_game_sessions"."scope_type" = 'guild' AND "economy_game_sessions"."scope_id" = "economy_game_sessions"."guild_id"),
	CONSTRAINT "economy_game_sessions_bet_check" CHECK("economy_game_sessions"."bet" BETWEEN 10 AND 1000000),
	CONSTRAINT "economy_game_sessions_game_check" CHECK("economy_game_sessions"."game" IN ('coinflip','dice','gamble','roulette','highlow','slots','plinko','bombs','ladder','crash','scratch','blackjack')),
	CONSTRAINT "economy_game_sessions_status_check" CHECK("economy_game_sessions"."status" IN ('active','won','lost','cashed_out','refunded','forfeited'))
);

--> statement-breakpoint
CREATE UNIQUE INDEX `economy_game_sessions_one_active` ON `economy_game_sessions` (`guild_id`,`user_id`) WHERE "economy_game_sessions"."status" = 'active';
--> statement-breakpoint
CREATE INDEX `economy_game_sessions_active_expiry_idx` ON `economy_game_sessions` (`status`,`expires_at`);
--> statement-breakpoint
CREATE TABLE `economy_gangs` (
	`id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`name` text NOT NULL,
	`owner_id` text NOT NULL,
	`banner_url` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `economy_gangs_name_unique` ON `economy_gangs` (`guild_id`,`name`);
--> statement-breakpoint
CREATE TABLE `economy_gang_members` (
	`guild_id` text NOT NULL,
	`gang_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text NOT NULL,
	`joined_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`),
	FOREIGN KEY (`gang_id`) REFERENCES `economy_gangs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "economy_gang_members_role_check" CHECK("economy_gang_members"."role" IN ('owner','admin','member'))
);

--> statement-breakpoint
CREATE UNIQUE INDEX `economy_gang_members_one_owner` ON `economy_gang_members` (`gang_id`) WHERE "economy_gang_members"."role" = 'owner';
--> statement-breakpoint
CREATE INDEX `economy_gang_members_gang_idx` ON `economy_gang_members` (`gang_id`,`joined_at`);
--> statement-breakpoint
CREATE TABLE `economy_gang_invites` (
	`id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`gang_id` text,
	`inviter_id` text NOT NULL,
	`invitee_id` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`nonce` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`acted_at` integer,
	FOREIGN KEY (`gang_id`) REFERENCES `economy_gangs`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "economy_gang_invites_status_check" CHECK("economy_gang_invites"."status" IN ('pending','accepted','declined','expired','revoked'))
);

--> statement-breakpoint
CREATE UNIQUE INDEX `economy_gang_invites_one_pending` ON `economy_gang_invites` (`guild_id`,`gang_id`,`invitee_id`) WHERE "economy_gang_invites"."status" = 'pending';
--> statement-breakpoint
CREATE TABLE `economy_labs` (
	`id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`level` integer DEFAULT 1 NOT NULL,
	`ampoules` integer DEFAULT 1 NOT NULL,
	`stored_amount` integer DEFAULT 0 NOT NULL,
	`storage_cap` integer DEFAULT 1000 NOT NULL,
	`last_accrual_at` integer NOT NULL,
	`paused_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "economy_labs_level_check" CHECK("economy_labs"."level" BETWEEN 1 AND 10),
	CONSTRAINT "economy_labs_ampoules_check" CHECK("economy_labs"."ampoules" BETWEEN 1 AND 5),
	CONSTRAINT "economy_labs_storage_check" CHECK("economy_labs"."storage_cap" = "economy_labs"."level" * 1000 AND "economy_labs"."stored_amount" BETWEEN 0 AND "economy_labs"."storage_cap")
);

--> statement-breakpoint
CREATE UNIQUE INDEX `economy_labs_owner_unique` ON `economy_labs` (`guild_id`,`user_id`);
--> statement-breakpoint
CREATE TABLE `economy_lab_operations` (
	`operation_id` text PRIMARY KEY NOT NULL,
	`lab_id` text,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`input_amount` integer DEFAULT 0 NOT NULL,
	`result_amount` integer DEFAULT 0 NOT NULL,
	`result_json` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`lab_id`) REFERENCES `economy_labs`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "economy_lab_operations_kind_check" CHECK("economy_lab_operations"."kind" IN ('buy','upgrade','ampoules','collect')),
	CONSTRAINT "economy_lab_operations_amount_check" CHECK("economy_lab_operations"."input_amount" >= 0 AND "economy_lab_operations"."result_amount" >= 0)
);

--> statement-breakpoint
CREATE INDEX `economy_lab_operations_actor_idx` ON `economy_lab_operations` (`guild_id`,`user_id`,`created_at`);
--> statement-breakpoint
CREATE TABLE `confession_configs` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`channel_id` text NOT NULL,
	`panel_message_id` text,
	`up_emoji` text DEFAULT '👍' NOT NULL,
	`down_emoji` text DEFAULT '👎' NOT NULL,
	`next_number` integer DEFAULT 1 NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `confession_categories` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`channel_id` text NOT NULL,
	`created_at` integer NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `confession_categories_guild_id_name_key_unique` ON `confession_categories` (`guild_id`,`name_key`);
--> statement-breakpoint
CREATE TABLE `confession_blacklist` (
	`guild_id` text NOT NULL,
	`phrase` text NOT NULL,
	`phrase_key` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `phrase_key`)
);

--> statement-breakpoint
CREATE TABLE `confession_mutes` (
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`muted_by` text NOT NULL,
	`reason` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`)
);

--> statement-breakpoint
CREATE TABLE `confessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`number` integer NOT NULL,
	`category_id` integer,
	`channel_id` text NOT NULL,
	`message_id` text,
	`author_id` text NOT NULL,
	`content` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`category_id`) REFERENCES `confession_categories`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "confessions_status_check" CHECK("confessions"."status" IN ('pending','published','failed'))
);

--> statement-breakpoint
CREATE INDEX `confessions_author_created_idx` ON `confessions` (`guild_id`,`author_id`,`created_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `confessions_guild_id_number_unique` ON `confessions` (`guild_id`,`number`);
--> statement-breakpoint
CREATE TABLE `confession_replies` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`confession_id` integer NOT NULL,
	`replier_id` text NOT NULL,
	`content` text NOT NULL,
	`delivered` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`confession_id`) REFERENCES `confessions`(`id`) ON UPDATE no action ON DELETE cascade
);

--> statement-breakpoint
CREATE INDEX `confession_replies_created_idx` ON `confession_replies` (`confession_id`,`created_at`);
--> statement-breakpoint
CREATE TABLE `community_polls` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`message_id` text,
	`creator_id` text NOT NULL,
	`question` text NOT NULL,
	`options_json` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`ends_at` integer,
	`created_at` integer NOT NULL,
	`ended_at` integer,
	CONSTRAINT "community_polls_status_check" CHECK("community_polls"."status" IN ('pending','active','ending','ended','failed'))
);

--> statement-breakpoint
CREATE INDEX `community_polls_due_idx` ON `community_polls` (`status`,`ends_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `community_polls_guild_id_message_id_unique` ON `community_polls` (`guild_id`,`message_id`);
--> statement-breakpoint
CREATE TABLE `community_poll_votes` (
	`poll_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`option_index` integer NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`poll_id`, `user_id`),
	FOREIGN KEY (`poll_id`) REFERENCES `community_polls`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "community_poll_votes_option_check" CHECK("community_poll_votes"."option_index" BETWEEN 0 AND 9)
);

--> statement-breakpoint
CREATE TABLE `image_only_channels` (
	`guild_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `channel_id`)
);

--> statement-breakpoint
CREATE TABLE `snipe_protections` (
	`user_id` text PRIMARY KEY NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `roleplay_disabled` (
	`guild_id` text NOT NULL,
	`action` text NOT NULL,
	`updated_by` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `action`)
);

--> statement-breakpoint
CREATE TABLE `roleplay_counts` (
	`guild_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`target_id` text NOT NULL,
	`action` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `actor_id`, `target_id`, `action`)
);

--> statement-breakpoint
CREATE TABLE `fun_blunts` (
	`user_id` text PRIMARY KEY NOT NULL,
	`sparked_at` integer,
	`last_sparked_at` integer,
	`taps` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "fun_blunts_taps_check" CHECK("fun_blunts"."taps" >= 0)
);

--> statement-breakpoint
CREATE TABLE `fun_vapes` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`holder_id` text NOT NULL,
	`flavor` text DEFAULT 'mint' NOT NULL,
	`hits` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "fun_vapes_hits_check" CHECK("fun_vapes"."hits" >= 0)
);

--> statement-breakpoint
CREATE TABLE `lastfm_accounts` (
	`user_id` text PRIMARY KEY NOT NULL,
	`username` text NOT NULL,
	`session_key` text,
	`presentation` text,
	`reactions` text,
	`command_alias` text,
	`linked_at` integer NOT NULL,
	`refreshed_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `lastfm_accounts_username_idx` ON `lastfm_accounts` (`username`);
--> statement-breakpoint
CREATE TABLE `lastfm_artists` (
	`user_id` text NOT NULL,
	`artist` text NOT NULL,
	`playcount` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `artist`),
	FOREIGN KEY (`user_id`) REFERENCES `lastfm_accounts`(`user_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "lastfm_artists_playcount_check" CHECK("lastfm_artists"."playcount" >= 0)
);

--> statement-breakpoint
CREATE INDEX `lastfm_artists_plays_idx` ON `lastfm_artists` (`artist`,`playcount`);
--> statement-breakpoint
CREATE TABLE `lastfm_oauth_states` (
	`state` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`expires_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `lastfm_oauth_states_expiry_idx` ON `lastfm_oauth_states` (`expires_at`);
