CREATE TABLE novel_names (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  origin TEXT NOT NULL DEFAULT 'extracted',
  freq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE novel ADD COLUMN names_extracted INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE novel ADD COLUMN dismissed_names TEXT NOT NULL DEFAULT '[]';
