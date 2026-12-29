ALTER TABLE `gen_runs` ADD COLUMN `cast_names` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `gen_runs` ADD COLUMN `beat` text DEFAULT '' NOT NULL;
