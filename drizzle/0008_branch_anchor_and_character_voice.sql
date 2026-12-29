ALTER TABLE `characters` ADD COLUMN `speech_style` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `characters` ADD COLUMN `habits` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `characters` ADD COLUMN `desires` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `characters` ADD COLUMN `interaction_style` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `gen_runs` ADD COLUMN `branch_point` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `gen_runs` ADD COLUMN `anchor` text DEFAULT '' NOT NULL;
