// Bookshelf helpers: which novel row is current, per-book row scoping (bookFilter), and ensureNames — the lazy name-list backfill / re-verification that runs when a book is opened.
// Split out of the former single-file actions.ts (mechanical move,
// no logic change). See MODULES.md at the artifact root for the map.

import { type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, isNull, or } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import * as schema from "./schema";
import { extractNameCandidates, extractNames, NAME_CANDIDATE_CAP, parseDismissed, verifyNamesWithModel } from "./names";
// ---------------------------------------------------------------------------
// Bookshelf: several imported books coexist, one of them current.
// Every per-book table (names, characters, settings, messages, runs)
// carries novel_id; all reads/writes below are scoped to one book so
// books never leak into each other. Rows with novel_id NULL predate
// the bookshelf (or were written before any book existed) and are
// treated as belonging to the current book.
// ---------------------------------------------------------------------------

// A book row WITHOUT its text columns. full_text is megabytes;
// sample_text and the legacy profile columns are dead weight too.
// Every action that only needs identity/flags/prompt reads this
// shape; the text itself is loaded explicitly via loadNovelText at
// the few places that actually read it (generation retrieval,
// name re-extraction, 联想 passages). Before this split, EVERY
// action — listing messages, switching books, clearing a thread —
// dragged the current book's whole text out of SQLite, and
// getState dragged every book's.
const novelMetaColumns = {
id: schema.novel.id,
title: schema.novel.title,
isCurrent: schema.novel.isCurrent,
totalChars: schema.novel.totalChars,
hasFullText: schema.novel.hasFullText,
namesExtracted: schema.novel.namesExtracted,
namesVerified: schema.novel.namesVerified,
dismissedNames: schema.novel.dismissedNames,
bookPrompt: schema.novel.bookPrompt,
status: schema.novel.status,
error: schema.novel.error,
createdAt: schema.novel.createdAt,
updatedAt: schema.novel.updatedAt,
};
export type NovelMeta = {
id: number;
title: string;
isCurrent: number;
totalChars: number;
hasFullText: number;
namesExtracted: number;
namesVerified: number;
dismissedNames: string;
bookPrompt: string;
status: "learning" | "ready" | "failed";
error: string | null;
createdAt: Date;
updatedAt: Date;
};

export async function currentNovelMeta(
ctx: Ctx,
): Promise<NovelMeta | undefined> {
const db = ctx.db<typeof schema>();
const flagged = await db
.select(novelMetaColumns)
.from(schema.novel)
.where(eq(schema.novel.isCurrent, 1))
.orderBy(desc(schema.novel.id))
.limit(1);
if (flagged[0]) return flagged[0];
// No flag set (should not happen after the migration): fall back to
// the newest book rather than pretending there is none.
const rows = await db
.select(novelMetaColumns)
.from(schema.novel)
.orderBy(desc(schema.novel.id))
.limit(1);
return rows[0];
}

export async function novelMetaById(
ctx: Ctx,
id: number | null,
): Promise<NovelMeta | undefined> {
if (id == null) return currentNovelMeta(ctx);
const db = ctx.db<typeof schema>();
const rows = await db
.select(novelMetaColumns)
.from(schema.novel)
.where(eq(schema.novel.id, id))
.limit(1);
return rows[0] ?? currentNovelMeta(ctx);
}

// The one explicit text load: full text + excerpt for ONE book.
export async function loadNovelText(
ctx: Ctx,
id: number,
): Promise<{ fullText: string; sampleText: string }> {
const db = ctx.db<typeof schema>();
const rows = await db
.select({
fullText: schema.novel.fullText,
sampleText: schema.novel.sampleText,
})
.from(schema.novel)
.where(eq(schema.novel.id, id))
.limit(1);
return rows[0] ?? { fullText: "", sampleText: "" };
}

// WHERE condition matching one book's rows in a novel_id-carrying
// table. Legacy NULL rows count as the current book's, so callers
// pass includeOrphans=true only when bookId IS the current book.
export function bookFilter(
col: SQLiteColumn,
bookId: number | null,
includeOrphans: boolean,
) {
if (bookId == null) return isNull(col);
return includeOrphans
? or(eq(col, bookId), isNull(col))
: eq(col, bookId);
}

export type NovelNameRow = typeof schema.novelNames.$inferSelect;

export type NamesStatus = "verified" | "failed";

// In-process throttle: after a failed model check, getState does not
// hammer the model on every open; the explicit reverifyNames action
// (the UI retry button) always runs.
const lastVerifyFailAt = new Map<number, number>();
const VERIFY_RETRY_MS = 10 * 60 * 1000;

// Name list maintenance on open:
// - Books imported before name extraction existed get the rules
//   extraction backfilled once (from the full text when stored,
//   otherwise from the saved excerpt).
// - Any list not yet verified against the original text
//   (namesVerified=0 — including every list the old rules-only
//   build produced) is re-cleaned ONCE here: rules candidates +
//   the current extracted rows go through the single model check,
//   and only origin='extracted' rows are replaced. Hand-added
//   (manual) names and the dismissed list are always preserved.
// - If the check fails, the existing list is kept as-is and the
//   status reports "failed" so the UI can offer a retry; nothing
//   is ever cleared on failure.
export async function ensureNames(
ctx: Ctx,
novelRow: NovelMeta,
force = false,
): Promise<{ rows: NovelNameRow[]; status: NamesStatus}> {
const db = ctx.db<typeof schema>();
const nameScope = bookFilter(schema.novelNames.novelId, novelRow.id, true);
const load = () =>
db
.select()
.from(schema.novelNames)
.where(nameScope)
.orderBy(desc(schema.novelNames.freq), asc(schema.novelNames.id));
// A verified list is left alone on open, but an explicit re-extract
// (force, from 角色管理） always re-runs: the old early return made
// the retry a no-op on exactly the books whose lists were extracted
// by older, narrower rules.
if (novelRow.namesVerified === 1 && !force) {
return { rows: await load(), status: "verified"};
}
if (!force) {
const failedAt = lastVerifyFailAt.get(novelRow.id);
if (failedAt && Date.now() - failedAt < VERIFY_RETRY_MS) {
return { rows: await load(), status: "failed"};
}
}
// Text loaded only on this re-verification path — a verified
// list (the normal open) never reads the book's text at all.
const { fullText, sampleText } = await loadNovelText(ctx, novelRow.id);
const source = fullText || sampleText;
if (!source) return { rows: await load(), status: "failed"};
const dismissed = new Set(parseDismissed(novelRow.dismissedNames));
const existing = await db
.select()
.from(schema.novelNames)
.where(nameScope)
.orderBy(asc(schema.novelNames.id));
// Candidates: fresh rules candidates PLUS every current extracted
// row, so names already on the list are judged too.
const candMap = new Map<string, number>();
for (const c of extractNameCandidates(source)) {
candMap.set(c.name, c.freq);
}
for (const r of existing) {
if (r.origin === "extracted" && !candMap.has(r.name)) {
candMap.set(r.name, r.freq);
}
}
const candidates = [...candMap.entries()]
.map(([name, freq]) => ({ name, freq}))
.filter((c) => !dismissed.has(c.name))
.sort((a, b) => b.freq - a.freq)
.slice(0, NAME_CANDIDATE_CAP + 50);
const verified = await verifyNamesWithModel(ctx, source, candidates);
const now = new Date();
if (!verified) {
lastVerifyFailAt.set(novelRow.id, Date.now());
// Keep whatever list exists; only a book with NO extraction at
// all gets the rules-only list as its starting point.
if (novelRow.namesExtracted!== 1 && existing.length === 0) {
const statements: BatchItem<"sqlite">[] = [];
for (const { name, freq} of extractNames(source)) {
if (dismissed.has(name)) continue;
statements.push(
db
.insert(schema.novelNames)
.values({
novelId: novelRow.id,
name,
origin: "extracted" as const,
freq,
createdAt: now,
})
.onConflictDoNothing(),
);
}
statements.push(
db
.update(schema.novel)
.set({ namesExtracted: 1})
.where(eq(schema.novel.id, novelRow.id)),
);
const [first,...rest] = statements;
if (first) await db.batch([first,...rest]);
}
return { rows: await load(), status: "failed"};
}
lastVerifyFailAt.delete(novelRow.id);
// The user's per-name notes survive the re-clean: a name that is
// still on the verified list keeps the note written for it.
const noteByName = new Map(
existing.filter((r) => r.note).map((r) => [r.name, r.note]),
);
const statements: BatchItem<"sqlite">[] = [
db
.delete(schema.novelNames)
.where(
and(eq(schema.novelNames.origin, "extracted"), nameScope),
),
];
for (const { name, freq} of verified) {
if (dismissed.has(name)) continue;
statements.push(
db
.insert(schema.novelNames)
.values({
novelId: novelRow.id,
name,
origin: "extracted" as const,
freq,
note: noteByName.get(name)?? "",
createdAt: now,
})
.onConflictDoNothing(),
);
}
statements.push(
db
.update(schema.novel)
.set({ namesExtracted: 1, namesVerified: 1})
.where(eq(schema.novel.id, novelRow.id)),
);
const [first,...rest] = statements;
if (first) await db.batch([first,...rest]);
return { rows: await load(), status: "verified"};
}

