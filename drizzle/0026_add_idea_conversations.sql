CREATE TABLE idea_conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  novel_id INTEGER NOT NULL,
  thread TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '联想',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX idea_conversations_book_thread_updated_idx ON idea_conversations (novel_id, thread, updated_at, id);
--> statement-breakpoint
ALTER TABLE idea_messages ADD COLUMN conversation_id INTEGER;
--> statement-breakpoint
INSERT INTO idea_conversations (novel_id, thread, title, created_at, updated_at)
SELECT
  m.novel_id,
  m.thread,
  COALESCE(
    (
      SELECT substr(trim(u.content), 1, 60)
      FROM idea_messages u
      WHERE u.novel_id = m.novel_id
        AND u.thread = m.thread
        AND u.role = 'user'
        AND trim(u.content) <> ''
      ORDER BY u.id
      LIMIT 1
    ),
    '联想'
  ),
  MIN(m.created_at),
  MAX(m.created_at)
FROM idea_messages m
GROUP BY m.novel_id, m.thread;
--> statement-breakpoint
UPDATE idea_messages
SET conversation_id = (
  SELECT c.id
  FROM idea_conversations c
  WHERE c.novel_id = idea_messages.novel_id
    AND c.thread = idea_messages.thread
  ORDER BY c.id
  LIMIT 1
)
WHERE conversation_id IS NULL;
--> statement-breakpoint
CREATE INDEX idea_messages_conversation_id_idx ON idea_messages (conversation_id, id);
