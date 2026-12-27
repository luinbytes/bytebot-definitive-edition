ALTER TABLE `activity_streaks` ADD `freezes_used` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `activity_logs` ADD `night_messages` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `activity_logs` ADD `midnight_messages` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `activity_logs` ADD `morning_voice_seconds` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `activity_logs` ADD `longest_voice_seconds` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `level_voice_sessions` ADD `joined_at` integer;