ALTER TABLE novel ADD COLUMN is_current INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE novel SET is_current = 1 WHERE id = (SELECT MAX(id) FROM novel);
--> statement-breakpoint
ALTER TABLE characters ADD COLUMN novel_id INTEGER;
--> statement-breakpoint
UPDATE characters SET novel_id = (SELECT id FROM novel WHERE is_current = 1);
--> statement-breakpoint
ALTER TABLE settings ADD COLUMN novel_id INTEGER;
--> statement-breakpoint
UPDATE settings SET novel_id = (SELECT id FROM novel WHERE is_current = 1);
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN novel_id INTEGER;
--> statement-breakpoint
UPDATE messages SET novel_id = (SELECT id FROM novel WHERE is_current = 1);
--> statement-breakpoint
ALTER TABLE gen_runs ADD COLUMN novel_id INTEGER;
--> statement-breakpoint
UPDATE gen_runs SET novel_id = (SELECT id FROM novel WHERE is_current = 1);
--> statement-breakpoint
CREATE TABLE novel_names_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  novel_id INTEGER,
  name TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'extracted',
  freq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO novel_names_new (id, novel_id, name, origin, freq, created_at)
  SELECT id, (SELECT id FROM novel WHERE is_current = 1), name, origin, freq, created_at FROM novel_names;
--> statement-breakpoint
DROP TABLE novel_names;
--> statement-breakpoint
ALTER TABLE novel_names_new RENAME TO novel_names;
--> statement-breakpoint
CREATE UNIQUE INDEX novel_names_novel_name_unique ON novel_names (novel_id, name);
