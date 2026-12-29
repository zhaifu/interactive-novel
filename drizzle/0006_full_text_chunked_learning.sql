ALTER TABLE `novel` ADD COLUMN `full_text` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `novel` ADD COLUMN `learn_total` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `novel` ADD COLUMN `learn_done` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `novel` ADD COLUMN `learn_partials` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
UPDATE `novel` SET `full_text` = `sample_text`;
