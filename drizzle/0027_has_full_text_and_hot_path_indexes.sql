ALTER TABLE novel ADD COLUMN has_full_text INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE novel SET has_full_text = CASE WHEN length(full_text) > 0 THEN 1 ELSE 0 END;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS messages_book_thread_archive_id_idx ON messages (novel_id, thread, archive_id, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS undo_steps_book_thread_kind_id_idx ON undo_steps (novel_id, thread, kind, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS redo_steps_book_thread_id_idx ON redo_steps (novel_id, thread, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS thread_summaries_book_thread_id_idx ON thread_summaries (novel_id, thread, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS characters_book_origin_id_idx ON characters (novel_id, origin, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS reading_books_book_id_idx ON reading_books (novel_id, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS thread_archives_book_thread_id_idx ON thread_archives (novel_id, thread, id);
