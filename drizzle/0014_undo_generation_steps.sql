ALTER TABLE gen_runs ADD COLUMN restore_text TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE gen_runs ADD COLUMN prev_content TEXT;
--> statement-breakpoint
ALTER TABLE gen_runs ADD COLUMN prev_review TEXT;
--> statement-breakpoint
CREATE TABLE undo_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  novel_id INTEGER,
  thread TEXT NOT NULL,
  kind TEXT NOT NULL,
  user_message_id INTEGER,
  assistant_message_id INTEGER NOT NULL,
  restore_text TEXT NOT NULL DEFAULT '',
  branch_point TEXT NOT NULL DEFAULT '',
  prev_content TEXT,
  prev_review TEXT,
  created_at INTEGER NOT NULL
);
