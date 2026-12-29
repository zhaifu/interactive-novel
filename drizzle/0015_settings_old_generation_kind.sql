ALTER TABLE `settings` ADD COLUMN `kind` text DEFAULT 'note' NOT NULL;
--> statement-breakpoint
ALTER TABLE `settings` ADD COLUMN `source_thread` text;
