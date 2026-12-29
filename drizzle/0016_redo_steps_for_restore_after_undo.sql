CREATE TABLE redo_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  novel_id INTEGER,
  thread TEXT NOT NULL,
  kind TEXT NOT NULL,
  assistant_message_id INTEGER,
  user_content TEXT,
  user_created_at INTEGER,
  assistant_content TEXT NOT NULL DEFAULT '',
  assistant_review TEXT,
  assistant_created_at INTEGER,
  restore_text TEXT NOT NULL DEFAULT '',
  branch_point TEXT NOT NULL DEFAULT '',
  prev_content TEXT,
  prev_review TEXT,
  created_at INTEGER NOT NULL
);
