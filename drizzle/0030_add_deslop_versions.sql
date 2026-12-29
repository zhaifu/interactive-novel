CREATE TABLE deslop_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  section_index INTEGER NOT NULL DEFAULT 0,
  novel_id INTEGER,
  thread TEXT,
  original_text TEXT NOT NULL DEFAULT '',
  deslopped_text TEXT NOT NULL DEFAULT '',
  showing TEXT NOT NULL DEFAULT 'original',
  review TEXT NOT NULL DEFAULT '',
  context TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX deslop_versions_target_idx ON deslop_versions (scope, target_id, section_index);
