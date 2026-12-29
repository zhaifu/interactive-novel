CREATE TABLE `reading_books` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`novel_id` integer,
	`title` text NOT NULL,
	`content` text DEFAULT '' NOT NULL,
	`thread` text DEFAULT 'main' NOT NULL,
	`source` text DEFAULT 'local' NOT NULL,
	`segments` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `gen_runs` ADD COLUMN `target_reading_book_id` integer;
--> statement-breakpoint
ALTER TABLE `gen_runs` ADD COLUMN `ref_text` text DEFAULT '' NOT NULL;
--> statement-breakpoint
INSERT INTO `reading_books` (`novel_id`, `title`, `content`, `thread`, `source`, `segments`, `created_at`)
SELECT `novel_id`,
	CASE WHEN trim(`title`) = '' THEN '设定补充' ELSE `title` END,
	`content`,
	'main',
	'settings',
	'[]',
	`created_at`
FROM `settings`
WHERE trim(`content`) <> '' OR trim(`title`) <> '';
--> statement-breakpoint
DELETE FROM `settings`;
