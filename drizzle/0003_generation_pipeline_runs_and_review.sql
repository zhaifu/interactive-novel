ALTER TABLE messages ADD COLUMN review TEXT;
--> statement-breakpoint
CREATE TABLE gen_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread TEXT NOT NULL,
  instruction TEXT NOT NULL,
  participant_names TEXT NOT NULL DEFAULT '[]',
  plan TEXT NOT NULL DEFAULT '',
  draft TEXT NOT NULL DEFAULT '',
  final_text TEXT NOT NULL DEFAULT '',
  review TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
