// Shared zod response shapes for the actions (novel / book / character / name / message / history / summary-status / undo / redo / instruction log), the row-to-shape mappers, and the character input fields.
// Split out of the former single-file actions.ts (mechanical move,
// no logic change). See MODULES.md at the artifact root for the map.

import { z } from "@hatch/space-sdk";
import * as schema from "./schema";
// ---------------------------------------------------------------------------
// Shared response shapes
// ---------------------------------------------------------------------------

export const novelShape = z.object({
id: z.number(),
title: z.string(),
totalChars: z.number(),
// Plain-language note of what is stored: full text (generation
// retrieves from it live) or an old excerpt-only archive.
sampleNote: z.string(),
status: z.enum(["learning", "ready", "failed"]),
error: z.string().nullable(),
// Whether the full text is stored. Old excerpt-only archives have no
// full text: no passage retrieval is possible, and the UI says so.
hasFullText: z.boolean(),
// This book's own prompt (rules the user wrote for this book only);
// "" when none was written.
bookPrompt: z.string(),
updatedAt: z.string(),
});

// One bookshelf entry: enough for the shelf list (title, size, which
// book is currently open).
export const bookShape = z.object({
id: z.number(),
title: z.string(),
totalChars: z.number(),
isCurrent: z.boolean(),
});

// Only user-added characters are exposed — a simple note the user wrote
// (name / role / relations / free-text remark). Original characters are
// never carded; the original text is their only record.
export const characterShape = z.object({
id: z.number(),
name: z.string(),
role: z.string(),
relations: z.string(),
description: z.string(),
enabled: z.boolean(),
});

// An original-novel character NAME (extracted from the text or added
// by hand) — just a retrieval key, never a profile.
export const novelNameShape = z.object({
id: z.number(),
name: z.string(),
origin: z.enum(["extracted", "manual"]),
freq: z.number(),
// The user's per-name setting note (long-press the chip to edit);
// "" when none was written.
note: z.string(),
});

export const messageShape = z.object({
id: z.number(),
thread: z.enum(["main", "ntr"]),
role: z.enum(["user", "assistant"]),
content: z.string(),
review: z.string().nullable(),
createdAt: z.string(),
});

// One 历史记录 group: either a thread's live conversation (id null,
// archivedAt null) or one archived conversation (id = thread_archives
// id, archivedAt = when it was archived). Messages inside a group are
// chronological.
const historyGroupShape = z.object({
id: z.number().nullable(),
thread: z.enum(["main", "ntr"]),
archivedAt: z.string().nullable(),
messages: z.array(messageShape),
});

export type HistoryGroup = z.infer<typeof historyGroupShape>;
export const historyResponse = z.object({ groups: z.array(historyGroupShape)});

// backfillSummaries outcome, per thread: where the rolling
// summary's valid coverage ends vs where the verbatim window
// starts. caughtUp = the two coincide (no early 正文 left
// outside both); uncoveredChars counts what still sits between
// them (buildContext carries it verbatim in the meantime).
const summaryStatusShape = z.object({
caughtUp: z.boolean(),
coveredMsgId: z.number().nullable(),
coveredOffset: z.number(),
windowMsgId: z.number().nullable(),
windowOffset: z.number(),
uncoveredChars: z.number(),
lastError: z.string(),
});
export const backfillResponse = z.object({
ok: z.literal(true),
main: summaryStatusShape,
ntr: summaryStatusShape,
allCaughtUp: z.boolean(),
});

// undoGeneration outcome: 'undone' (restoreText/branchPoint go back to
// the composer), 'needsConfirm' (the latest turn predates undo and can
// only be deleted whole — nothing was deleted yet), 'empty' (nothing
// to undo in this thread).
export const undoResponse = z.object({
status: z.enum(["undone", "needsConfirm", "empty"]),
restoreText: z.string(),
branchPoint: z.string(),
});

// redoGeneration outcome: 'redone' (the newest undone generation is
// back in the conversation, undoable again), 'empty' (nothing waiting
// to be restored in this thread).
export const redoResponse = z.object({
status: z.enum(["redone", "empty"]),
});

// listInstructionLog: the thread's instruction records in the order
// they were given — 'generate' for a generation instruction, 'continue'
// for the idea a continuation was steered with.
export const instructionLogResponse = z.object({
records: z.array(
z.object({
kind: z.enum(["generate", "continue"]),
text: z.string(),
}),
),
});

export function toMessage(row: typeof schema.messages.$inferSelect) {
return {
id: row.id,
thread: row.thread,
role: row.role,
content: row.content,
review: row.review,
createdAt: row.createdAt.toISOString(),
};
}

export function toCharacter(row: typeof schema.characters.$inferSelect) {
return {
id: row.id,
name: row.name,
role: row.role,
relations: row.relations,
description: row.description,
enabled: row.enabled === 1,
};
}

export const characterInput = {
name: z.string().trim().min(1, "请填写角色名").max(60),
role: z.string().max(200).default(""),
relations: z.string().max(1000).default(""),
description: z.string().max(2000).default(""),
};
