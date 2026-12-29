CREATE TABLE thread_archives (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  novel_id INTEGER,
  thread TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN archive_id INTEGER;
