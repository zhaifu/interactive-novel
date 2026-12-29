CREATE TABLE `continuation_rounds` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `novel_id` integer,
  `thread` text NOT NULL,
  `target_message_id` integer NOT NULL,
  `position` integer NOT NULL,
  `content` text DEFAULT '' NOT NULL,
  `status` text DEFAULT 'pending' NOT NULL,
  `run_id` integer,
  `before_length` integer,
  `after_length` integer,
  `undo_step_id` integer,
  `error` text DEFAULT '' NOT NULL,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  `completed_at` integer
);
--> statement-breakpoint
CREATE INDEX `continuation_rounds_target_position_idx` ON `continuation_rounds` (`target_message_id`, `position`);
