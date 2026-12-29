ALTER TABLE gen_runs ADD COLUMN target_words INTEGER NOT NULL DEFAULT 6000;
--> statement-breakpoint
ALTER TABLE gen_runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'new';
--> statement-breakpoint
ALTER TABLE gen_runs ADD COLUMN target_message_id INTEGER;
