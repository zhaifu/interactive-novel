CREATE TABLE `thread_summaries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`novel_id` integer,
	`thread` text NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`covered_ids` text DEFAULT '[]' NOT NULL,
	`covered_msg_id` integer,
	`covered_offset` integer DEFAULT 0 NOT NULL,
	`covered_fingerprint` text DEFAULT '' NOT NULL,
	`updated_at` integer NOT NULL
);
