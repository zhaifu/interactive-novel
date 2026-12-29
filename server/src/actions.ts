// Actions for the interactive novel space.
//
// ISOLATION: this project's generation method and prompts follow ONLY the
// rules the user stated for this project (see DATA-PLAN.md). Nothing is
// carried over from the user's other projects — no default/target word
// counts, no fixed act/scene structures, no request-box or checklist
// rules, no continuation fine print beyond "接着上一篇往下写".
//
// SIMPLIFIED ARCHITECTURE (user request, 2026-12-10): nothing about the
// original novel is frozen into cards or a learned profile.
// - Import only stores the full text (fast, no per-chunk LLM learning,
// no generated archive). The full text itself is the single source
// of truth.
// - There are no extracted original-character cards. The characters
// table holds ONLY user-added characters with a simple note.
// - Generation retrieves, at write time, the original passages where
// the user-picked characters actually appear (dialogue-rich first)
// plus the passages around the branch anchor, and the writer works
// from those passages: style, voice, forms of address, relation
// stage and plot continuity all come from the original text itself.
// - Pipeline has no personas (user, 2026-12-23: 不要人设): functional
// steps only — 写作 (ONE call, a complete ~6000-char section from
// the retrieved passages) lands immediately. 去AI化 (ONE Chinese
// Novel Studio 07 pass, expression only) is OPTIONAL per landed
// section (2026-12-29, user: 生成后可以选择去ai化可以不去，不去
// 直接显示）: the section's「去AI化」button runs it afterwards and
// 「恢复原文」toggles back (deslop-versions.ts). Normally one model
// call per segment (a draft under the 5400 landing floor gets补写，
// up to 3 passes, then errors instead of landing); program counts
// are a light record only and never trigger another rewrite.
// 摘要 and 联想 are separate.
// - Bookshelf (2026-12-10): several books coexist; each book's text,
// names, characters, settings, messages and runs are scoped by
// novel_id and never mix. importNovel re-imports the current book
// only; importNewBook adds another; switchBook/deleteBook manage the
// shelf. A generation run is pinned to its book at start.

import {
defineAction,
z,
type ActionsModule,
type Ctx,
} from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, isNull, lt } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { extractNameCandidates, extractNames, parseDismissed, verifyNamesWithModel } from "./names";
import { bookFilter, currentNovelMeta, ensureNames, novelMetaById, type NamesStatus, type NovelNameRow } from "./books";
import { allRuleBlocks, buildInternalInstructionSections, type InternalInstructionSection } from "./internal-instructions";
import { loadRuleOverrides } from "./rule-overrides";
import { loadInstructionRecords, maintainThreadSummary, parseCoveredIds } from "./summary";
import { CONTINUE_INSTRUCTION, MIN_OUTPUT_CHARS, classifyUserInput, continueInstruction, countProseChars, deslopDivergenceGuard, formatDeslopReview, loadPreviousText, loadRun, parseCastExtras, parseNames, runDeslopStep, runWriteStep } from "./pipeline";
import { backfillResponse, bookShape, characterInput, characterShape, historyResponse, instructionLogResponse, messageShape, novelNameShape, novelShape, redoResponse, toCharacter, toMessage, undoResponse, type HistoryGroup } from "./shapes";
import { continuationQueueActions } from "./continuation-queue";
import { stripSeparatorLines, stripTrailingSeparatorLines } from "./deslop";
import { ideaChatActions } from "./idea-chat";
import { collectDeslopIssues, deslopVersionActions, loadDeslopVersionsFor } from "./deslop-versions";


// Per-step wall-clock record (2026-12-23: a segment took 4 minutes
// and nothing anywhere said which step ate them). Each step action
// accumulates its own milliseconds on the run; finishGeneration
// states them in the 去AI化说明. Best-effort: a timing write failure
// never blocks the step that just finished.
type StepTimings = Partial<Record<"write" | "deslop", number>>;
function parseStepTimings(json: string): StepTimings {
try {
const v: unknown = JSON.parse(json || "{}");
if (v && typeof v === "object") return v as StepTimings;
} catch { /* fall through */ }
return {};
}
async function recordStepTiming(
ctx: Ctx,
run: { id: number; stepTimings: string },
step: keyof StepTimings,
startedAt: number,
): Promise<void> {
try {
const timings = parseStepTimings(run.stepTimings);
timings[step] = (timings[step] ?? 0) + Math.max(0, Date.now() - startedAt);
await ctx
.db<typeof schema>()
.update(schema.genRuns)
.set({ stepTimings: JSON.stringify(timings) })
.where(eq(schema.genRuns.id, run.id));
} catch { /* timing is diagnostics, never a blocker */ }
}
function stepTimingLine(json: string): string {
const t = parseStepTimings(json);
const parts: string[] = [];
let total = 0;
for (const [key, label] of [["write", "写作"], ["deslop", "去AI化"]] as const) {
const ms = t[key];
if (ms && ms > 0) {
parts.push(`${label} ${Math.round(ms / 1000)} 秒`);
total += ms;
}
}
if (parts.length === 0) return "";
return `耗时：${parts.join("、")}（合计 ${Math.round(total / 1000)} 秒）。`;
}

// Land a run's stored text (finishGeneration, and landShortDraft
// for the red banner's「允许显示」). Pure storage: NO model call,
// no scale/refusal/length re-judgement beyond the one floor check
// the caller opted into — with allowShort the exact stored short
// draft lands as-is, whatever it contains (2026-12-29 incident:
// allowing a ~5000-char draft re-entered the write step, the
// model refused, and the refusal landed instead).
async function landGenerationRun(
ctx: Ctx,
args: { runId: number; allowShort?: boolean },
): Promise<{ ok: true }> {
const db = ctx.db<typeof schema>();
const existing = await db
.select({ id: schema.genRuns.id })
.from(schema.genRuns)
.where(eq(schema.genRuns.id, args.runId))
.limit(1);
if (!existing[0]) return { ok: true };
const run = await loadRun(ctx, args.runId);
// Deslop is optional (2026-12-29): the writer's draft lands and
// shows immediately. A run that went through the legacy
// deslopGeneration carries its 去AI化说明 in run.review; a direct
// landing gets a plain status note instead (the section's
// 「去AI化」button can still run the pass afterwards).
// 模型自带的长横线分隔行不进正文数据（生成/续写/多轮都走这里
// 落库）：每节前面只由前端渲染一条整宽分割线，正文里再带一条
// 长线就成了双线，下一节还会照着尾巴模仿。
const finalText = stripSeparatorLines(run.finalText || run.draft);
if (!finalText) throw new Error("正文尚未生成，无法完成。");
// Last landing-floor check, after separator stripping (a section
// that only reached 5400 by counting its separator line is still
// short): under 5400 never lands, whatever path produced it.
const finalChars = countProseChars(finalText);
if (!args.allowShort && finalChars < MIN_OUTPUT_CHARS) {
throw new Error(
`本节最终只有 ${finalChars} 字，低于 ${MIN_OUTPUT_CHARS} 字落库下限，本次没有显示。点「允许显示」可照常显示这一节，或清掉本轮后重新生成。`,
);
}
const timingLine = stepTimingLine(run.stepTimings);
// 允许显示 landing is marked as such in the note, so a short
// section never reads as if it had met the floor.
const shortMark =
args.allowShort && finalChars < MIN_OUTPUT_CHARS
? `未达 ${MIN_OUTPUT_CHARS} 字下限（本节 ${finalChars} 字），已允许显示。`
: "";
const baseReview = [
run.review.trim()
? run.review
: [
"未去AI化：初稿直接显示。",
...(run.anchor.trim()
? [`分支锚点：${run.anchor.trim().replace(/^分支锚点[:：]\s*/, "")}`]
: []),
].join("\n"),
shortMark,
]
.filter(Boolean)
.join("\n");
const reviewWithTiming = timingLine
? `${baseReview}\n${timingLine}`
: baseReview;
const statements: BatchItem<"sqlite">[] = [];
if (run.mode === "continue" && run.targetReadingBookId!= null) {
// Continuing a standalone 阅读 book: append to its own content
// and record the new segment boundary. No conversation turn, no
// undo step — the book simply grows on the shelf.
const rows = await db
.select()
.from(schema.readingBooks)
.where(eq(schema.readingBooks.id, run.targetReadingBookId))
.limit(1);
const target = rows[0];
if (!target) throw new Error("要续写的正文不存在。");
let segments: {
start: number;
kind: string;
at: string;
instruction?: string;
}[] = [];
try {
const v: unknown = JSON.parse(target.segments);
if (Array.isArray(v)) {
segments = v.filter(
(s): s is { start: number; kind: string; at: string; instruction?: string} =>
!!s &&
typeof s === "object" &&
typeof (s as { start: unknown}).start === "number",
);
}
} catch {
// Boundaries unreadable: the new one is still recorded below.
}
const baseContent = stripTrailingSeparatorLines(target.content);
const boundary = baseContent.length + 2;
segments.push({
start: boundary,
kind: "continue",
at: new Date().toISOString(),
// The steering idea this continuation was written from ("" =
// undirected), so the reader's 目录 can show and edit it later.
instruction: run.restoreText,
});
statements.push(
db
.update(schema.readingBooks)
.set({
content: `${baseContent}\n\n${finalText}`,
segments: JSON.stringify(segments),
})
.where(eq(schema.readingBooks.id, target.id)),
db.delete(schema.genRuns).where(eq(schema.genRuns.id, run.id)),
);
} else if (run.mode === "continue" && run.targetMessageId!= null) {
const rows = await db
.select()
.from(schema.messages)
.where(eq(schema.messages.id, run.targetMessageId))
.limit(1);
const target = rows[0];
if (!target) throw new Error("要续写的正文不存在。");
// Only the LATEST segment's note is kept (2026-12-24, user:
// 一堆说明像20多轮）. This used to append every continuation's
// note to the same turn's review, so a long continued 篇 stacked
// 20-30 note blocks in one 说明 — the latest NTR 篇 had 29.
// The undo snapshot (prevReview) still restores the previous
// note on 撤回， so nothing is lost by replacing here.
const mergedReview = reviewWithTiming || target.review;
statements.push(
db
.update(schema.messages)
.set({
content: `${stripTrailingSeparatorLines(target.content)}\n\n${finalText}`,
review: mergedReview,
})
.where(eq(schema.messages.id, target.id)),
// Undo step for this continuation: the snapshot startGeneration
// froze on the run (prevContent/prevReview) restores the draft to
// exactly what it was before this continuation was appended.
db.insert(schema.undoSteps).values({
novelId: run.novelId,
thread: run.thread,
kind: "continue" as const,
userMessageId: null,
assistantMessageId: target.id,
restoreText: run.restoreText,
branchPoint: "",
prevContent: run.prevContent,
prevReview: run.prevReview,
}),
);
} else {
// The undo step needs the new turns' ids, so insert them first
// (returning), then record the step and drop the run in one batch.
const now = new Date();
const userInserted = await db
.insert(schema.messages)
.values({
novelId: run.novelId,
thread: run.thread,
role: "user" as const,
content: run.instruction,
createdAt: now,
})
.returning({ id: schema.messages.id});
const assistantInserted = await db
.insert(schema.messages)
.values({
novelId: run.novelId,
thread: run.thread,
role: "assistant" as const,
content: finalText,
review: reviewWithTiming || null,
createdAt: new Date(now.getTime() + 1),
})
.returning({ id: schema.messages.id});
const userMsg = userInserted[0];
const assistantMsg = assistantInserted[0];
if (!userMsg ||!assistantMsg) {
throw new Error("正文保存失败，请重试。");
}
statements.push(
db.insert(schema.undoSteps).values({
novelId: run.novelId,
thread: run.thread,
kind: "new" as const,
userMessageId: userMsg.id,
assistantMessageId: assistantMsg.id,
restoreText: run.restoreText || run.instruction,
branchPoint: run.branchPoint,
prevContent: null,
prevReview: null,
}),
);
}
// A reading-book continuation touches no conversation state: the
// run row is already deleted in its branch above, and the thread's
// redo stack is left alone.
if (run.targetReadingBookId == null) {
statements.push(
db.delete(schema.genRuns).where(eq(schema.genRuns.id, run.id)),
// A fresh generation forks the thread: generations undone before
// it can no longer be restored over it, so the redo stack of this
// book + thread dies here.
db
.delete(schema.redoSteps)
.where(
and(
eq(schema.redoSteps.thread, run.thread),
bookFilter(schema.redoSteps.novelId, run.novelId, true),
),
),
);
}
const [first,...rest] = statements;
if (first) await db.batch([first,...rest]);
// Rolling-summary maintenance deliberately does NOT run here
// any more: finish is on the user's critical path (the new text
// appears when this returns), and the awaited fold calls were
// pure dead wait after the text was already written — they
// accounted for a visible slice of the multi-minute generation
// time. Folding now happens only through backfillSummaries,
// which the client fires in the background right after finish
// (and loops on open) until coverage reaches the window start.
// Nothing is lost in the interval: buildContext carries any
// not-yet-folded early 正文 verbatim as the gap carry, so the
// next generation sees exactly the same memory — recent 正文
// verbatim, everything older in the summary or, until the
// background fold lands, verbatim in the gap.
ctx.invalidateQueries();
return { ok: true};
}

export const Actions = {
getState: defineAction({
description:
"Returns the bookshelf (every imported book, with the current one flagged), the current book (title, size, whether the full text is stored), its original-character name list (rules-extracted, then verified against the original text by a one-off model check; unverified lists are re-cleaned once on open, failures keep the old list), and the current book's user-added characters.",
request: z.object({}),
response: z.object({
books: z.array(bookShape),
novel: novelShape.nullable(),
names: z.array(novelNameShape),
// True when the name list could only be extracted from an old
// excerpt (no full text stored) — re-importing completes it.
namesFromExcerpt: z.boolean(),
// "verified" once the name list has passed the model check
// against the original text; "failed" when the last check could
// not run and the rules-only list is still shown (retryable).
namesStatus: z.enum(["verified", "failed"]),
characters: z.array(characterShape),
}),
async handler(ctx) {
const db = ctx.db<typeof schema>();
// Meta columns only: this used to select() every book row, dragging
// EVERY book's full text (megabytes) into every open, then read the
// current book's text a second time. Characters are scoped in SQL
// instead of loading all books' and filtering in JS.
const [allBooks, n] = await Promise.all([
db
.select({
id: schema.novel.id,
title: schema.novel.title,
totalChars: schema.novel.totalChars,
})
.from(schema.novel)
.orderBy(asc(schema.novel.id)),
currentNovelMeta(ctx),
]);
const bookId = n?.id ?? null;
const charRows = await db
.select()
.from(schema.characters)
.where(
and(
eq(schema.characters.origin, "added"),
bookFilter(schema.characters.novelId, bookId, n != null),
),
)
.orderBy(asc(schema.characters.id));
const hasFullText = !!n && n.hasFullText === 1;
const ensured = n
? await ensureNames(ctx, n)
: { rows: [] as NovelNameRow[], status: "verified" as NamesStatus};
const nameRows = ensured.rows;
return {
books: allBooks.map((b) => ({
id: b.id,
title: b.title,
totalChars: b.totalChars,
isCurrent: n!= null && b.id === n.id,
})),
novel: n
? {
id: n.id,
title: n.title,
totalChars: n.totalChars,
sampleNote: hasFullText
? `全文共 ${n.totalChars} 字，已保存全文。生成时按你选的人物与分支点实时检索原文，不预先写死任何人物档案。`
: "当前是旧档案，只保存了节选、没有全文，生成时无法检索原文。请重新导入全文——现在导入是秒级的。",
// Import is now instant; any stored row with a full text
// is ready. Old failed/learning rows without a full text
// stay failed so the re-import prompt shows.
status: (hasFullText
? "ready"
: n.status === "ready"
? "failed"
: n.status) as "learning" | "ready" | "failed",
error: hasFullText? null: n.error,
hasFullText,
bookPrompt: n.bookPrompt,
updatedAt: n.updatedAt.toISOString(),
}
: null,
names: nameRows.map((r) => ({
id: r.id,
name: r.name,
origin: r.origin,
freq: r.freq,
note: r.note,
})),
namesFromExcerpt:!!n &&!hasFullText,
namesStatus: ensured.status,
characters: charRows.map(toCharacter),
};
},
}),

importNovel: defineAction({
description:
"Re-imports the CURRENT book: replaces only that book's full text and its extracted names (a fast rules pass proposes candidates and a batched model check against the text keeps only real characters, merging short forms and completing truncated ones; if the check cannot run, the rules-only list is stored and re-cleaned on a later open). The book's user-added characters, hand-added names, setting notes, and both threads' history are kept; every other book on the shelf is untouched. With no book on the shelf yet, this creates the first one.",
request: z.object({
title: z.string().trim().min(1, "请填写书名").max(120),
text: z
.string()
.trim()
.min(200, "小说内容太短，至少粘贴 200 字")
.max(3_000_000),
}),
response: z.object({
ok: z.literal(true),
totalChars: z.number(),
nameCount: z.number(),
}),
async handler(
ctx,
args,
): Promise<{ ok: true; totalChars: number; nameCount: number}> {
const db = ctx.db<typeof schema>();
const now = new Date();
const current = await currentNovelMeta(ctx);
// Names the user deleted from THIS book stay deleted across its
// re-imports (each book keeps its own dismissed list).
const dismissed = new Set(
current? parseDismissed(current.dismissedNames): [],
);
// The user's per-name notes survive a re-import too: a name still
// on the new list keeps the note written for it.
const noteByName = new Map<string, string>();
if (current) {
const oldNameRows = await db
.select()
.from(schema.novelNames)
.where(bookFilter(schema.novelNames.novelId, current.id, true));
for (const r of oldNameRows) {
if (r.note) noteByName.set(r.name, r.note);
}
}
// Rules propose candidates; one model check against the text
// itself decides which are real character names. If the check
// cannot run, fall back to the rules-only list and leave the
// book marked unverified so a later open re-cleans it.
const candidates = extractNameCandidates(args.text).filter(
({ name}) =>!dismissed.has(name),
);
const verifiedNames = await verifyNamesWithModel(ctx, args.text, candidates);
const extracted = (verifiedNames?? extractNames(args.text)).filter(
({ name}) =>!dismissed.has(name),
);
const namesVerified = verifiedNames? 1: 0;
const bookFields = {
title: args.title,
totalChars: args.text.length,
sampleNote: `全文共 ${args.text.length} 字，已保存全文。`,
sampleText: args.text.slice(0, 4000),
fullText: args.text,
hasFullText: args.text.length > 0 ? 1 : 0,
learnTotal: 0,
learnDone: 0,
learnPartials: "[]",
namesExtracted: 1,
namesVerified,
dismissedNames: JSON.stringify([...dismissed]),
world: "",
powerSystem: "",
styleNotes: "",
relationsSummary: "",
status: "ready" as const,
error: null,
updatedAt: now,
};
let bookId: number;
const statements: BatchItem<"sqlite">[] = [];
if (current) {
bookId = current.id;
// Extracted names belong to the old text of THIS book;
// hand-added names of this book stay, other books untouched.
statements.push(
db
.delete(schema.novelNames)
.where(
and(
eq(schema.novelNames.origin, "extracted"),
bookFilter(schema.novelNames.novelId, bookId, true),
),
),
db
.update(schema.novel)
.set(bookFields)
.where(eq(schema.novel.id, bookId)),
);
} else {
const inserted = await db
.insert(schema.novel)
.values({...bookFields, isCurrent: 1, createdAt: now})
.returning({ id: schema.novel.id});
const row = inserted[0];
if (!row) throw new Error("导入失败，请重试。");
bookId = row.id;
}
for (const { name, freq} of extracted) {
statements.push(
db
.insert(schema.novelNames)
.values({
novelId: bookId,
name,
origin: "extracted" as const,
freq,
note: noteByName.get(name)?? "",
createdAt: now,
})
.onConflictDoNothing(),
);
}
const [first,...rest] = statements;
if (first) await db.batch([first,...rest]);
ctx.invalidateQueries();
return { ok: true, totalChars: args.text.length, nameCount: extracted.length};
},
}),

importNewBook: defineAction({
description:
"Imports a NEW book onto the bookshelf without touching any existing book: stores its full text, extracts its character names (rules pass + a batched model check against the text; rules-only fallback is re-cleaned on a later open), and makes the new book the current one.",
request: z.object({
title: z.string().trim().min(1, "请填写书名").max(120),
text: z
.string()
.trim()
.min(200, "小说内容太短，至少粘贴 200 字")
.max(3_000_000),
}),
response: z.object({
ok: z.literal(true),
bookId: z.number(),
totalChars: z.number(),
nameCount: z.number(),
}),
async handler(
ctx,
args,
): Promise<{ ok: true; bookId: number; totalChars: number; nameCount: number}> {
const db = ctx.db<typeof schema>();
const now = new Date();
const candidates = extractNameCandidates(args.text);
const verifiedNames = await verifyNamesWithModel(ctx, args.text, candidates);
const extracted = verifiedNames?? extractNames(args.text);
const namesVerified = verifiedNames? 1: 0;
// The new book becomes current; every other book keeps all its data.
await db
.update(schema.novel)
.set({ isCurrent: 0})
.where(eq(schema.novel.isCurrent, 1));
const inserted = await db
.insert(schema.novel)
.values({
title: args.title,
totalChars: args.text.length,
sampleNote: `全文共 ${args.text.length} 字，已保存全文。`,
sampleText: args.text.slice(0, 4000),
fullText: args.text,
hasFullText: args.text.length > 0 ? 1 : 0,
learnTotal: 0,
learnDone: 0,
learnPartials: "[]",
namesExtracted: 1,
namesVerified,
dismissedNames: "[]",
world: "",
powerSystem: "",
styleNotes: "",
relationsSummary: "",
status: "ready",
error: null,
isCurrent: 1,
createdAt: now,
updatedAt: now,
})
.returning({ id: schema.novel.id});
const row = inserted[0];
if (!row) throw new Error("导入失败，请重试。");
if (extracted.length > 0) {
const statements = extracted.map(
({ name, freq}): BatchItem<"sqlite"> =>
db
.insert(schema.novelNames)
.values({
novelId: row.id,
name,
origin: "extracted" as const,
freq,
createdAt: now,
})
.onConflictDoNothing(),
);
const [first,...rest] = statements;
if (first) await db.batch([first,...rest]);
}
ctx.invalidateQueries();
return {
ok: true,
bookId: row.id,
totalChars: args.text.length,
nameCount: extracted.length,
};
},
}),

switchBook: defineAction({
description:
"Switches the current book on the bookshelf. Only the current-book flag moves: every book keeps its own full text, name list, characters, settings, and both threads' conversations.",
request: z.object({ id: z.number().int().positive()}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
const rows = await db
.select({ id: schema.novel.id})
.from(schema.novel)
.where(eq(schema.novel.id, args.id))
.limit(1);
if (!rows[0]) throw new Error("这本书不存在，可能已被删除。");
await db.batch([
db
.update(schema.novel)
.set({ isCurrent: 0})
.where(eq(schema.novel.isCurrent, 1)),
db
.update(schema.novel)
.set({ isCurrent: 1})
.where(eq(schema.novel.id, args.id)),
]);
ctx.invalidateQueries();
return { ok: true};
},
}),

deleteBook: defineAction({
description:
"Deletes one book from the bookshelf together with ALL of its data: full text, name list, user-added characters, setting notes, both threads' messages, and any unfinished generation runs. Other books are untouched. If the deleted book was current, the newest remaining book becomes current.",
request: z.object({ id: z.number().int().positive()}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
const rows = await db
.select({ id: schema.novel.id, isCurrent: schema.novel.isCurrent })
.from(schema.novel)
.where(eq(schema.novel.id, args.id))
.limit(1);
const target = rows[0];
if (!target) throw new Error("这本书不存在，可能已被删除。");
const scope = eq(schema.novelNames.novelId, args.id);
const statements: BatchItem<"sqlite">[] = [
db.delete(schema.novelNames).where(scope),
db
.delete(schema.characters)
.where(eq(schema.characters.novelId, args.id)),
db.delete(schema.settings).where(eq(schema.settings.novelId, args.id)),
db
.delete(schema.readingBooks)
.where(eq(schema.readingBooks.novelId, args.id)),
db.delete(schema.messages).where(eq(schema.messages.novelId, args.id)),
db
.delete(schema.threadArchives)
.where(eq(schema.threadArchives.novelId, args.id)),
db.delete(schema.genRuns).where(eq(schema.genRuns.novelId, args.id)),
db
.delete(schema.continuationRounds)
.where(eq(schema.continuationRounds.novelId, args.id)),
db.delete(schema.undoSteps).where(eq(schema.undoSteps.novelId, args.id)),
db.delete(schema.redoSteps).where(eq(schema.redoSteps.novelId, args.id)),
db
.delete(schema.threadSummaries)
.where(eq(schema.threadSummaries.novelId, args.id)),
db
.delete(schema.ideaMessages)
.where(eq(schema.ideaMessages.novelId, args.id)),
db
.delete(schema.ideaConversations)
.where(eq(schema.ideaConversations.novelId, args.id)),
db
.delete(schema.ideaPreferences)
.where(eq(schema.ideaPreferences.novelId, args.id)),
db
.delete(schema.deslopVersions)
.where(eq(schema.deslopVersions.novelId, args.id)),
db.delete(schema.novel).where(eq(schema.novel.id, args.id)),
];
const [first,...rest] = statements;
if (first) await db.batch([first,...rest]);
if (target.isCurrent === 1) {
const remaining = await db
.select({ id: schema.novel.id})
.from(schema.novel)
.orderBy(desc(schema.novel.id))
.limit(1);
const next = remaining[0];
if (next) {
await db
.update(schema.novel)
.set({ isCurrent: 1})
.where(eq(schema.novel.id, next.id));
}
}
ctx.invalidateQueries();
return { ok: true};
},
}),

addNovelName: defineAction({
description:
"Adds one original-character name by hand (a name the automatic extraction missed). The name is only a retrieval key into the original text. If the name was previously deleted, it is un-dismissed.",
request: z.object({
name: z.string().trim().min(1, "请填写名字").max(30),
}),
response: z.object({ id: z.number()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const n = await currentNovelMeta(ctx);
if (!n) throw new Error("还没有导入小说。");
const inserted = await db
.insert(schema.novelNames)
.values({
novelId: n.id,
name: args.name,
origin: "manual" as const,
freq: 0,
})
.onConflictDoNothing()
.returning({ id: schema.novelNames.id});
let row = inserted[0];
if (!row) {
const rows = await db
.select()
.from(schema.novelNames)
.where(
and(
eq(schema.novelNames.name, args.name),
bookFilter(schema.novelNames.novelId, n.id, true),
),
)
.limit(1);
row = rows[0];
}
if (!row) throw new Error("添加名字失败，请重试。");
// Un-dismiss so a later re-extraction keeps it too.
if (n) {
const dismissed = parseDismissed(n.dismissedNames).filter(
(x) => x!== args.name,
);
await db
.update(schema.novel)
.set({ dismissedNames: JSON.stringify(dismissed)})
.where(eq(schema.novel.id, n.id));
}
ctx.invalidateQueries();
return { id: row.id};
},
}),

deleteNovelName: defineAction({
description:
"Removes one name from the original-character name list and dismisses it, so automatic extraction never adds it back (including after a re-import).",
request: z.object({ id: z.number().int().positive()}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.novelNames)
.where(eq(schema.novelNames.id, args.id))
.limit(1);
const row = rows[0];
if (row) {
const statements: BatchItem<"sqlite">[] = [
db
.delete(schema.novelNames)
.where(eq(schema.novelNames.id, args.id)),
];
// The dismissal is recorded on the book the name belonged to.
const n =
row.novelId!= null
? await novelMetaById(ctx, row.novelId)
: await currentNovelMeta(ctx);
if (n) {
const dismissed = parseDismissed(n.dismissedNames);
if (!dismissed.includes(row.name)) dismissed.push(row.name);
statements.push(
db
.update(schema.novel)
.set({ dismissedNames: JSON.stringify(dismissed)})
.where(eq(schema.novel.id, n.id)),
);
}
const [first,...rest] = statements;
if (first) await db.batch([first,...rest]);
}
ctx.invalidateQueries();
return { ok: true};
},
}),

updateNovelNameNote: defineAction({
description:
"Saves the user's setting note for one original-character name (written by long-pressing the name's chip in the 出场人物 picker). The note is the only per-character setting stored for original characters: whenever that name is picked for a generation or continuation, or named in the instruction, the note enters the generation context and the character is written to it. An empty note clears it.",
request: z.object({
id: z.number().int().positive(),
note: z.string().trim().max(2000),
}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
await db
.update(schema.novelNames)
.set({ note: args.note})
.where(eq(schema.novelNames.id, args.id));
ctx.invalidateQueries();
return { ok: true};
},
}),

reverifyNames: defineAction({
description:
"Re-extracts the current book's original-character list from its stored full text, even when the list was already verified (wide rules candidates + a batched model check; keeps full names, fixed nicknames and surname-plus-title supporting cast, merges short forms and aliases into full names). Hand-added names and the dismissed list are preserved; on failure the existing list is kept untouched.",
request: z.object({}),
response: z.object({
ok: z.literal(true),
status: z.enum(["verified", "failed"]),
nameCount: z.number(),
}),
async handler(
ctx,
): Promise<{ ok: true; status: NamesStatus; nameCount: number}> {
const n = await currentNovelMeta(ctx);
if (!n) throw new Error("还没有导入小说。");
const { rows, status} = await ensureNames(ctx, n, true);
ctx.invalidateQueries();
return { ok: true, status, nameCount: rows.length};
},
}),

addCharacter: defineAction({
description:
"Adds a user-created character (e.g. a new NTR character) with a simple note: name, role, relations, remark.",
request: z.object({...characterInput}),
response: z.object({ id: z.number()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const current = await currentNovelMeta(ctx);
const inserted = await db
.insert(schema.characters)
.values({
...args,
novelId: current?.id?? null,
origin: "added" as const,
age: null,
personality: "",
speechStyle: "",
habits: "",
desires: "",
interactionStyle: "",
enabled: 1,
})
.returning({ id: schema.characters.id});
const row = inserted[0];
if (!row) throw new Error("添加角色失败，请重试。");
ctx.invalidateQueries();
return { id: row.id};
},
}),

updateCharacter: defineAction({
description: "Updates one user-added character's simple note.",
request: z.object({
id: z.number().int().positive(),
...characterInput,
}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
const { id,...fields} = args;
await db
.update(schema.characters)
.set(fields)
.where(eq(schema.characters.id, id));
ctx.invalidateQueries();
return { ok: true};
},
}),

setCharacterEnabled: defineAction({
description:
"Enables or disables a user-added character; disabled characters leave the generation context.",
request: z.object({
id: z.number().int().positive(),
enabled: z.boolean(),
}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
await db
.update(schema.characters)
.set({ enabled: args.enabled? 1: 0})
.where(eq(schema.characters.id, args.id));
ctx.invalidateQueries();
return { ok: true};
},
}),

deleteCharacter: defineAction({
description: "Deletes one user-added character permanently.",
request: z.object({ id: z.number().int().positive()}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
await db
.delete(schema.characters)
.where(eq(schema.characters.id, args.id));
ctx.invalidateQueries();
return { ok: true};
},
}),

listMessages: defineAction({
description:
"Lists the current book's live (not archived) messages in one thread ('main' or 'ntr'), oldest first. canRedo tells the client whether this thread has an undone generation waiting to be restored (the 恢复 button beside 撤回）.",
request: z.object({ thread: z.enum(["main", "ntr"])}),
response: z.object({
messages: z.array(messageShape),
canRedo: z.boolean(),
}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const current = await currentNovelMeta(ctx);
const rows = await db
.select()
.from(schema.messages)
.where(
and(
eq(schema.messages.thread, args.thread),
bookFilter(schema.messages.novelId, current?.id?? null, true),
isNull(schema.messages.archiveId),
),
)
.orderBy(desc(schema.messages.id))
.limit(1000);
const redoRows = await db
.select({ id: schema.redoSteps.id})
.from(schema.redoSteps)
.where(
and(
eq(schema.redoSteps.thread, args.thread),
bookFilter(schema.redoSteps.novelId, current?.id?? null, true),
),
)
.limit(1);
rows.reverse();
return { messages: rows.map(toMessage), canRedo: redoRows.length > 0 };
},
}),

listInstructionLog: defineAction({
description:
"Lists the current book's instruction records in one thread, in the order they were given — this is what the chat 导出 button writes to its TXT file (instructions only, no generated text). Generation records are the live user turns. Continuation records come from the undo steps (each carries the idea that continuation was steered with; an undirected continuation records as the bare word 续写）: undoing a continuation removes its step, so an undone continuation never appears here, and restoring it (redoGeneration) records the step again, so its record comes back. Generations finished before undo existed have no continuation steps — those ideas were never stored anywhere, so they cannot appear.",
request: z.object({ thread: z.enum(["main", "ntr"])}),
response: instructionLogResponse,
async handler(
ctx,
args,
): Promise<z.infer<typeof instructionLogResponse>> {
const current = await currentNovelMeta(ctx);
const records = await loadInstructionRecords(ctx, {
novelId: current?.id ?? null,
includeOrphans: true,
thread: args.thread,
keepEmptyRecords: true,
});
return {
records: records.map(({ kind, text }) => ({ kind, text })),
};
},
}),

listReadingSegments: defineAction({
description:
"For the 阅读 (reading) segment: returns, for every live assistant turn of the current book (both threads), where each written segment inside that turn starts. A turn's text is one stored string — the initial generation plus every continuation appended to it — but each continuation's undo step froze the turn's content from before that continuation (prevContent), and continuations append with a blank line, so the segment boundaries are exactly recoverable from those snapshots: segment 1 is the original generation, each later segment starts right after a snapshot's length. A turn whose snapshot chain does not line up with its current content (written before undo existed, or edited another way) honestly reports just its first segment — boundaries are never guessed. The client slices the turn's content (from listMessages) at these offsets to render dividers; the stored text itself is never split or changed, and continuing a turn from the reader goes through the ordinary continuation pipeline, so a book on the reading shelf stays writable. Each segment also carries the instruction that produced it (the reader's 目录 long-press view): segment 1's instruction is the paired user turn (userMessageId), a continuation segment's is its undo step's restoreText (stepId; empty = an undirected 续写） — these ids are what updateSegmentInstruction edits.",
request: z.object({}),
response: z.object({
books: z.array(
z.object({
messageId: z.number().int(),
thread: z.enum(["main", "ntr"]),
segments: z.array(
z.object({
start: z.number().int().nonnegative(),
kind: z.enum(["generate", "continue"]),
at: z.string(),
instruction: z.string().nullable(),
userMessageId: z.number().int().nullable(),
stepId: z.number().int().nullable(),
// Optional-deslop state of this section: null = never deslopped
// (button reads「去AI化」), 'deslopped' = showing the Studio 07
// text (button reads「恢复原文」), 'original' = restored, stored
// deslopped text can be re-applied with no model call.
deslopShowing: z.enum(["original", "deslopped"]).nullable(),
}),
),
}),
),
}),
async handler(ctx) {
const db = ctx.db<typeof schema>();
const current = await currentNovelMeta(ctx);
const bookId = current?.id ?? null;
const scope = bookFilter(schema.messages.novelId, bookId, true);
const allLive = await db
.select({
id: schema.messages.id,
thread: schema.messages.thread,
role: schema.messages.role,
content: schema.messages.content,
createdAt: schema.messages.createdAt,
})
.from(schema.messages)
.where(and(scope, isNull(schema.messages.archiveId)))
.orderBy(asc(schema.messages.id));
// Pair each assistant turn with the user turn right before it in
// the same thread — that user turn IS segment 1's instruction.
const instructionByAssistant = new Map<
number,
{ text: string; userMessageId: number }
>();
{
let lastUser: { id: number; content: string; thread: string } | null =
null;
for (const m of allLive) {
if (m.role === "user") {
lastUser = { id: m.id, content: m.content, thread: m.thread };
} else if (lastUser && lastUser.thread === m.thread) {
instructionByAssistant.set(m.id, {
text: lastUser.content,
userMessageId: lastUser.id,
});
}
}
}
const assistants = allLive.filter((m) => m.role === "assistant");
if (assistants.length === 0) return { books: [] };
const steps = await db
.select({
id: schema.undoSteps.id,
assistantMessageId: schema.undoSteps.assistantMessageId,
prevContent: schema.undoSteps.prevContent,
restoreText: schema.undoSteps.restoreText,
createdAt: schema.undoSteps.createdAt,
})
.from(schema.undoSteps)
.where(
and(
eq(schema.undoSteps.kind, "continue"),
bookFilter(schema.undoSteps.novelId, bookId, true),
),
)
.orderBy(asc(schema.undoSteps.id));
const stepsByMessage = new Map<number, typeof steps>();
for (const s of steps) {
const list = stepsByMessage.get(s.assistantMessageId) ?? [];
list.push(s);
stepsByMessage.set(s.assistantMessageId, list);
}
const deslopVersions = await loadDeslopVersionsFor(
ctx,
"message",
assistants.map((m) => m.id),
);
const books = assistants.map((m) => {
const paired = instructionByAssistant.get(m.id);
const segments: {
start: number;
kind: "generate" | "continue";
at: string;
instruction: string | null;
userMessageId: number | null;
stepId: number | null;
}[] = [
{
start: 0,
kind: "generate",
at: m.createdAt.toISOString(),
instruction: paired ? paired.text : null,
userMessageId: paired ? paired.userMessageId : null,
stepId: null,
},
];
let lastStart = 0;
for (const s of stepsByMessage.get(m.id) ?? []) {
const prev = s.prevContent;
if (prev == null || prev.length === 0) break;
// The snapshot must be an exact prefix of the current text and
// the continuation must have been appended after a blank line;
// anything else means the chain no longer describes this text,
// so stop instead of inventing a boundary.
if (!m.content.startsWith(prev)) break;
const boundary =
m.content.slice(prev.length, prev.length + 2) === "\n\n"
? prev.length + 2
: prev.length;
if (boundary <= lastStart || boundary >= m.content.length) break;
segments.push({
start: boundary,
kind: "continue",
at: s.createdAt.toISOString(),
instruction: s.restoreText,
userMessageId: null,
stepId: s.id,
});
lastStart = boundary;
}
return {
messageId: m.id,
thread: m.thread,
segments: segments.map((seg, i) => {
const v = deslopVersions.get(`${m.id}:${i}`);
return {
...seg,
deslopShowing:
v && v.desloppedText.trim() ? v.showing : null,
};
}),
};
});
return { books };
},
}),

listLocalBooks: defineAction({
description:
"Lists the current book's standalone 阅读 books (content added locally by the user, plus any former 设定补充 entries converted when that feature was removed), each with its full text and segment boundaries for the reader. Generated 篇 are not here — the shelf reads those from listMessages.",
request: z.object({}),
response: z.object({
books: z.array(
z.object({
id: z.number().int(),
title: z.string(),
content: z.string(),
thread: z.enum(["main", "ntr"]),
source: z.enum(["local", "settings"]),
segments: z.array(
z.object({
start: z.number().int().nonnegative(),
kind: z.enum(["generate", "continue", "local"]),
at: z.string(),
instruction: z.string().nullable(),
deslopShowing: z.enum(["original", "deslopped"]).nullable(),
}),
),
createdAt: z.string(),
}),
),
}),
async handler(ctx) {
const db = ctx.db<typeof schema>();
const current = await currentNovelMeta(ctx);
const rows = await db
.select()
.from(schema.readingBooks)
.where(bookFilter(schema.readingBooks.novelId, current?.id?? null, true))
.orderBy(asc(schema.readingBooks.id));
const deslopVersions = await loadDeslopVersionsFor(
ctx,
"reading_book",
rows.map((r) => r.id),
);
return {
books: rows.map((r) => {
let segments: {
start: number;
kind: "generate" | "continue" | "local";
at: string;
instruction: string | null;
deslopShowing: "original" | "deslopped" | null;
}[] = [];
try {
const v: unknown = JSON.parse(r.segments);
if (Array.isArray(v)) {
segments = v
.filter(
(s): s is { start: number; kind: "generate" | "continue" | "local"; at: string; instruction?: unknown} =>
!!s &&
typeof s === "object" &&
typeof (s as { start: unknown}).start === "number" &&
((s as { kind: unknown}).kind === "generate" ||
(s as { kind: unknown}).kind === "continue" ||
(s as { kind: unknown}).kind === "local") &&
typeof (s as { at: unknown}).at === "string",
)
.map((s) => ({
start: s.start,
kind: s.kind,
at: s.at,
instruction:
typeof s.instruction === "string"? s.instruction: null,
deslopShowing: null,
}));
}
} catch {
// Fall through with no recorded boundaries.
}
if (segments.length === 0) {
segments = [
{
start: 0,
kind: r.source === "settings"? "generate": "local",
at: r.createdAt.toISOString(),
instruction: null,
deslopShowing: null,
},
];
}
return {
id: r.id,
title: r.title,
content: r.content,
thread: r.thread,
source: r.source,
segments: segments.map((seg, i) => {
const v = deslopVersions.get(`${r.id}:${i}`);
return {
...seg,
deslopShowing:
v && v.desloppedText.trim() ? v.showing : null,
};
}),
createdAt: r.createdAt.toISOString(),
};
}),
};
},
}),

addLocalBook: defineAction({
description:
"Adds one standalone book to the current book's 阅读 shelf from local content (pasted text or an uploaded .txt): it is stored as its own reading book under the given title and thread, readable whole and continuable from the reader; it does not enter either conversation.",
request: z.object({
title: z.string().trim().min(1, "请填写标题").max(120),
content: z.string().trim().min(1, "请先粘贴或选择本地内容").max(1_000_000),
thread: z.enum(["main", "ntr"]).default("main"),
}),
response: z.object({ id: z.number()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const current = await currentNovelMeta(ctx);
if (!current) throw new Error("请先导入一本小说，再添加本地内容。");
const now = new Date();
const inserted = await db
.insert(schema.readingBooks)
.values({
novelId: current.id,
title: args.title,
content: args.content,
thread: args.thread,
source: "local" as const,
segments: JSON.stringify([
{ start: 0, kind: "local", at: now.toISOString()},
]),
createdAt: now,
})
.returning({ id: schema.readingBooks.id});
const row = inserted[0];
if (!row) throw new Error("添加失败，请重试。");
ctx.invalidateQueries();
return { id: row.id};
},
}),

deleteLocalBook: defineAction({
description:
"Deletes one standalone 阅读 book (locally added or converted) of the current book. Generated 篇 are conversation turns and are not affected.",
request: z.object({ id: z.number().int().positive()}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
const current = await currentNovelMeta(ctx);
await db.batch([
db
.delete(schema.deslopVersions)
.where(
and(
eq(schema.deslopVersions.scope, "reading_book"),
eq(schema.deslopVersions.targetId, args.id),
),
),
db
.delete(schema.readingBooks)
.where(
and(
eq(schema.readingBooks.id, args.id),
bookFilter(schema.readingBooks.novelId, current?.id?? null, true),
),
),
]);
ctx.invalidateQueries();
return { ok: true};
},
}),

updateSegmentInstruction: defineAction({
description:
"Edits ONE segment's stored instruction from the reader's 目录 (the generated text itself is never touched). target='userMessage': id is the user turn that produced a generated 篇's first segment — its content is rewritten, and the matching undo step's restoreText follows so a later 撤回/指令记录 stay consistent; the instruction may not be emptied. target='undoStep': id is a continuation's undo step — its restoreText (the steering idea) is rewritten; empty clears the idea back to an undirected 续写. target='localSegment': id is a standalone 阅读 book and segmentIndex picks the segment in its stored boundary list — the segment's recorded instruction is rewritten (segments written before instructions were recorded have none and gain one here).",
request: z.object({
target: z.enum(["userMessage", "undoStep", "localSegment"]),
id: z.number().int().positive(),
segmentIndex: z.number().int().nonnegative().default(0),
text: z.string().trim().max(20000),
}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
const current = await currentNovelMeta(ctx);
const bookId = current?.id?? null;
if (args.target === "userMessage") {
if (!args.text) throw new Error("生成指令不能为空。");
const rows = await db
.select({ id: schema.messages.id})
.from(schema.messages)
.where(
and(
eq(schema.messages.id, args.id),
eq(schema.messages.role, "user"),
bookFilter(schema.messages.novelId, bookId, true),
isNull(schema.messages.archiveId),
),
)
.limit(1);
if (!rows[0]) throw new Error("这段的指令记录不存在。");
await db.batch([
db
.update(schema.messages)
.set({ content: args.text})
.where(eq(schema.messages.id, args.id)),
db
.update(schema.undoSteps)
.set({ restoreText: args.text})
.where(eq(schema.undoSteps.userMessageId, args.id)),
]);
} else if (args.target === "undoStep") {
const rows = await db
.select({ id: schema.undoSteps.id})
.from(schema.undoSteps)
.where(
and(
eq(schema.undoSteps.id, args.id),
eq(schema.undoSteps.kind, "continue"),
bookFilter(schema.undoSteps.novelId, bookId, true),
),
)
.limit(1);
if (!rows[0]) throw new Error("这段的指令记录不存在。");
await db
.update(schema.undoSteps)
.set({ restoreText: args.text})
.where(eq(schema.undoSteps.id, args.id));
} else {
const rows = await db
.select()
.from(schema.readingBooks)
.where(
and(
eq(schema.readingBooks.id, args.id),
bookFilter(schema.readingBooks.novelId, bookId, true),
),
)
.limit(1);
const book = rows[0];
if (!book) throw new Error("这本书不存在。");
let segments: {
start: number;
kind: string;
at: string;
instruction?: string | null;
}[] = [];
try {
const v: unknown = JSON.parse(book.segments);
if (Array.isArray(v)) {
segments = v.filter(
(s): s is { start: number; kind: string; at: string; instruction?: string | null} =>
!!s &&
typeof s === "object" &&
typeof (s as { start: unknown}).start === "number",
);
}
} catch {
// No readable boundaries — nothing to edit.
}
const seg = segments[args.segmentIndex];
if (!seg) throw new Error("这一段不存在。");
seg.instruction = args.text;
await db
.update(schema.readingBooks)
.set({ segments: JSON.stringify(segments)})
.where(eq(schema.readingBooks.id, book.id));
}
ctx.invalidateQueries();
return { ok: true};
},
}),

truncateLocalBook: defineAction({
description:
"Prepares a standalone 阅读 book for regenerating one of its continuation segments: cuts the book's content at that segment's start and drops that segment and every segment after it from the stored boundary list. Only 'continue' segments may be cut (the locally added base text has no instruction to regenerate from). The client then runs the ordinary reader continuation with the (edited) instruction, which appends the freshly written segment in place of the cut ones.",
request: z.object({
id: z.number().int().positive(),
segmentIndex: z.number().int().nonnegative(),
}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
const current = await currentNovelMeta(ctx);
const rows = await db
.select()
.from(schema.readingBooks)
.where(
and(
eq(schema.readingBooks.id, args.id),
bookFilter(schema.readingBooks.novelId, current?.id?? null, true),
),
)
.limit(1);
const book = rows[0];
if (!book) throw new Error("这本书不存在。");
let segments: {
start: number;
kind: string;
at: string;
instruction?: string | null;
}[] = [];
try {
const v: unknown = JSON.parse(book.segments);
if (Array.isArray(v)) {
segments = v.filter(
(s): s is { start: number; kind: string; at: string; instruction?: string | null} =>
!!s &&
typeof s === "object" &&
typeof (s as { start: unknown}).start === "number",
);
}
} catch {
// No readable boundaries — nothing to cut.
}
const seg = segments[args.segmentIndex];
if (!seg) throw new Error("这一段不存在。");
if (seg.kind!== "continue") {
throw new Error("只有续写段可以重新生成。");
}
let cutAt = seg.start;
if (
cutAt >= 2 &&
book.content.slice(cutAt - 2, cutAt) === "\n\n"
) {
cutAt -= 2;
}
await db
.update(schema.readingBooks)
.set({
content: book.content.slice(0, cutAt),
segments: JSON.stringify(segments.slice(0, args.segmentIndex)),
})
.where(eq(schema.readingBooks.id, book.id));
ctx.invalidateQueries();
return { ok: true};
},
}),

archiveThread: defineAction({
description:
"Archives every live message of the current book in one thread as one history group (the top-bar + restart): the turns leave the live conversation and the generation context, and stay readable in 历史记录 under that group until the user deletes the group. Nothing is deleted. Returns how many turns were archived; an empty thread archives nothing and creates no group.",
request: z.object({ thread: z.enum(["main", "ntr"])}),
response: z.object({
ok: z.literal(true),
archivedCount: z.number().int().nonnegative(),
}),
async handler(
ctx,
args,
): Promise<{ ok: true; archivedCount: number}> {
const db = ctx.db<typeof schema>();
const current = await currentNovelMeta(ctx);
const scope = and(
eq(schema.messages.thread, args.thread),
bookFilter(schema.messages.novelId, current?.id?? null, true),
isNull(schema.messages.archiveId),
);
const live = await db
.select({ id: schema.messages.id})
.from(schema.messages)
.where(scope);
if (live.length === 0) return { ok: true, archivedCount: 0};
const now = new Date();
const inserted = await db
.insert(schema.threadArchives)
.values({
novelId: current?.id?? null,
thread: args.thread,
createdAt: now,
})
.returning({ id: schema.threadArchives.id});
const archive = inserted[0];
if (!archive) throw new Error("归档失败，请重试。");
await db
.update(schema.messages)
.set({ archiveId: archive.id})
.where(scope);
// Archived text is history, not undoable: the thread's undo steps
// die with the restart (the turns themselves stay readable), and
// so do its redo steps — an undone generation belongs to the
// conversation that was just archived, not to the fresh one.
await db.batch([
db
.delete(schema.undoSteps)
.where(
and(
eq(schema.undoSteps.thread, args.thread),
bookFilter(schema.undoSteps.novelId, current?.id?? null, true),
),
),
db
.delete(schema.redoSteps)
.where(
and(
eq(schema.redoSteps.thread, args.thread),
bookFilter(schema.redoSteps.novelId, current?.id?? null, true),
),
),
// Queued rounds name the turns just archived, so they cannot
// leak into the restarted conversation either.
db
.delete(schema.continuationRounds)
.where(
and(
eq(schema.continuationRounds.thread, args.thread),
bookFilter(
schema.continuationRounds.novelId,
current?.id?? null,
true,
),
),
),
// The rolling summary digested the turns just archived; the
// restarted conversation starts with a clean memory, so the
// summary dies with the archive too.
db
.delete(schema.threadSummaries)
.where(
and(
eq(schema.threadSummaries.thread, args.thread),
bookFilter(
schema.threadSummaries.novelId,
current?.id?? null,
true,
),
),
),
]);
ctx.invalidateQueries();
return { ok: true, archivedCount: live.length};
},
}),

deleteArchiveGroup: defineAction({
description:
"Permanently deletes one archived conversation group from 历史记录： its thread_archives row and every message archived under it. Live messages and other groups are untouched.",
request: z.object({ archiveId: z.number().int().positive()}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
const archived = await db
.select({ id: schema.messages.id})
.from(schema.messages)
.where(eq(schema.messages.archiveId, args.archiveId));
const archivedIds = archived.map((m) => m.id);
const statements: BatchItem<"sqlite">[] = [
...(archivedIds.length > 0
? [
db
.delete(schema.deslopVersions)
.where(
and(
eq(schema.deslopVersions.scope, "message"),
inArray(schema.deslopVersions.targetId, archivedIds),
),
),
]
: []),
db
.delete(schema.messages)
.where(eq(schema.messages.archiveId, args.archiveId)),
db
.delete(schema.threadArchives)
.where(eq(schema.threadArchives.id, args.archiveId)),
];
const [firstStmt, ...restStmts] = statements;
if (firstStmt) await db.batch([firstStmt, ...restStmts]);
ctx.invalidateQueries();
return { ok: true};
},
}),

deleteMessage: defineAction({
description: "Deletes one message from its thread.",
request: z.object({ id: z.number().int().positive()}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
await db.batch([
db
.delete(schema.continuationRounds)
.where(eq(schema.continuationRounds.targetMessageId, args.id)),
db
.delete(schema.deslopVersions)
.where(
and(
eq(schema.deslopVersions.scope, "message"),
eq(schema.deslopVersions.targetId, args.id),
),
),
db.delete(schema.messages).where(eq(schema.messages.id, args.id)),
]);
ctx.invalidateQueries();
return { ok: true};
},
}),

getPromptRules: defineAction({
description:
"Returns the complete internal instructions the CURRENT book's generation actually runs under, assembled from the same rule blocks the pipeline sends (internal-instructions.ts), with the user's saved edits applied: the flow overview, this book's own per-book prompt, per-step prompt assembly order for 生成/续写/多轮 (write once at the 6000 hard target (5400 hard floor,补写 below it) with in-head middle beats, then lands immediately; deslop is an optional per-section step afterwards), the programmatic count list (light record only), every fixed rule verbatim (shared, NTR, writer, continuation, late execution blocks, deslop), the background summary fold, and the 联想 page's system rules, intent lines and guard — per-run content marked 【动态：…】. Each section carries its editable rule blocks (id, title, current body, built-in defaultBody, edited flag); descriptive sections （流程/拼装/程序清单） have no blocks because they are never sent to the model. Used by the sidebar 内部指令 panel (search, edit, .txt download) — the only place these instructions are shown or edited.",
request: z.object({}),
response: z.object({
sections: z.array(
z.object({
title: z.string(),
body: z.string(),
blocks: z.array(
z.object({
id: z.string(),
title: z.string(),
body: z.string(),
defaultBody: z.string(),
edited: z.boolean(),
}),
),
}),
),
}),
async handler(ctx): Promise<{
sections: InternalInstructionSection[];
}> {
await loadRuleOverrides(ctx);
const current = await currentNovelMeta(ctx);
return {
sections: buildInternalInstructionSections({
bookTitle: current? current.title: null,
bookPrompt: current?.bookPrompt?? "",
}),
};
},
}),

updateRuleBlock: defineAction({
description:
"Saves the user's edited text for ONE internal instruction rule block (by block id from getPromptRules; id 'book-prompt' saves the current book's own prompt instead). The edit is stored server-side in rule_overrides and every generation step loads it before assembling its prompt, so the next 生成/续写/多轮/联想 actually sends the edited version. Saving the built-in default text verbatim removes the override. An empty body deletes that rule from generation until reset.",
request: z.object({
id: z.string().min(1).max(200),
body: z.string().max(30000, "这一块太长了（上限 30000 字）"),
}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
if (args.id === "book-prompt") {
if (args.body.length > 20000) {
throw new Error("专属提示词太长了（上限 20000 字）");
}
const current = await currentNovelMeta(ctx);
if (!current) throw new Error("还没有导入小说，无法保存专属提示词。");
await db
.update(schema.novel)
.set({ bookPrompt: args.body, updatedAt: new Date()})
.where(eq(schema.novel.id, current.id));
ctx.invalidateQueries();
return { ok: true};
}
const block = allRuleBlocks().find((b) => b.id === args.id);
if (!block) throw new Error("这一块指令不存在，刷新后再试。");
if (args.body === block.body) {
await db
.delete(schema.ruleOverrides)
.where(eq(schema.ruleOverrides.id, args.id));
} else {
await db
.insert(schema.ruleOverrides)
.values({ id: args.id, body: args.body, updatedAt: new Date()})
.onConflictDoUpdate({
target: schema.ruleOverrides.id,
set: { body: args.body, updatedAt: new Date()},
});
}
await loadRuleOverrides(ctx);
ctx.invalidateQueries();
return { ok: true};
},
}),

resetRuleBlock: defineAction({
description:
"Restores ONE internal instruction rule block to its built-in default by deleting the user's saved edit (id 'book-prompt' clears the current book's own prompt). Generation sends the default text again from the next run.",
request: z.object({
id: z.string().min(1).max(200),
}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
if (args.id === "book-prompt") {
const current = await currentNovelMeta(ctx);
if (!current) throw new Error("还没有导入小说。");
await db
.update(schema.novel)
.set({ bookPrompt: "", updatedAt: new Date()})
.where(eq(schema.novel.id, current.id));
ctx.invalidateQueries();
return { ok: true};
}
if (!allRuleBlocks().some((b) => b.id === args.id)) {
throw new Error("这一块指令不存在，刷新后再试。");
}
await db
.delete(schema.ruleOverrides)
.where(eq(schema.ruleOverrides.id, args.id));
await loadRuleOverrides(ctx);
ctx.invalidateQueries();
return { ok: true};
},
}),

listHistory: defineAction({
description:
"Lists the current book's conversation history grouped for the history segment: each thread's live conversation as one group (id null), plus one group per archived conversation (id = archive id, archivedAt = archive time). Groups are ordered newest first by their latest activity; messages inside a group are chronological.",
request: z.object({
limit: z.number().int().positive().max(2000).default(1000),
}),
response: historyResponse,
async handler(ctx, args): Promise<z.infer<typeof historyResponse>> {
const db = ctx.db<typeof schema>();
const current = await currentNovelMeta(ctx);
const bookId = current?.id?? null;
const scope = bookFilter(schema.messages.novelId, bookId, true);
const rows = await db
.select()
.from(schema.messages)
.where(scope)
.orderBy(desc(schema.messages.id))
.limit(args.limit);
const archiveRows = await db
.select()
.from(schema.threadArchives)
.where(bookFilter(schema.threadArchives.novelId, bookId, true));
const archiveById = new Map(archiveRows.map((a) => [a.id, a]));
const byKey = new Map<string, HistoryGroup>();
for (const row of rows) {
const archive =
row.archiveId!= null? archiveById.get(row.archiveId): undefined;
const key =
row.archiveId!= null && archive
? `a${row.archiveId}`
: `live-${row.thread}`;
let group = byKey.get(key);
if (!group) {
group = {
id: archive? archive.id: null,
thread: row.thread,
archivedAt: archive? archive.createdAt.toISOString(): null,
messages: [],
};
byKey.set(key, group);
}
group.messages.push(toMessage(row));
}
const groups = [...byKey.values()];
for (const g of groups) g.messages.reverse();
const groupTime = (g: HistoryGroup): number => {
if (g.archivedAt) return new Date(g.archivedAt).getTime();
const last = g.messages[g.messages.length - 1];
return last? new Date(last.createdAt).getTime(): 0;
};
groups.sort((a, b) => groupTime(b) - groupTime(a));
return { groups};
},
}),

// -------------------------------------------------------------------------
// Minimal generation pipeline. The client calls these in order so it
// can show which pipeline step is running: write (one inference
// call) → finish (lands the draft immediately, shown as-is).
// Deslop is optional afterwards, per landed section
// (deslop-versions.ts); deslopGeneration remains only as the
// legacy run-level pass for runs started before that change.
// -------------------------------------------------------------------------

startGeneration: defineAction({
description:
"Starts a generation run (single-pass pipeline; deslop optional per section since 2026-12-29): stores the user instruction, the picked character names (the retrieval keys into the original text), and the optional branch point, and computes the run's cast roster — scoped by whether the user directed this run: directed runs roster only the picked names plus names the user's own text names; only an undirected continuation (empty input box) also sweeps in known names from the tail being continued. NO model call happens here (the old scene-setup/beat call is deleted; an undirected writer picks its one new event inside its single writing call). In continue mode content carries the optional steering idea, or the plain word 续写 for undirected. The typed text is classified 'direction' (short steer, read by intent) or 'expand' (long concrete draft, expanded beat by beat stopping at the user's endpoint). Follow with writeGeneration (ONE call: writer splits 3-5 middle beats in-head — who acts / what changes / new info or consequence — and writes the complete section at the hard length target, ~6000 chars, 5400 hard floor — fixed head/tail fills the middle with causal bridges, cutaways and written-through process before the endpoint, never stopping after one stage), then finishGeneration, which lands the draft immediately and shows it as-is — one model call per segment normally. Deslop is optional afterwards: each landed section's「去AI化」button (deslopMessageSection) runs the Studio 07 pass on that section only, with「恢复原文」toggling back. A draft under 5400 always gets补写 with NEW beats/cutaways (expand drafts included, inside the endpoint, never returned as-is, up to 3 passes); only if still short does it error to the red banner where「允许显示」lands it. 主线/NTR/生成/续写/多轮 alike.",
request: z.object({
thread: z.enum(["main", "ntr"]),
content: z.string().trim().min(1, "请先输入剧情指令").max(12000),
participantNames: z
.array(z.string().trim().min(1).max(30))
.max(12)
.default([]),
branchPoint: z.string().trim().max(500).default(""),
mode: z.enum(["new", "continue"]).default("new"),
targetMessageId: z.number().int().positive().nullable().default(null),
// Continue mode against a standalone 阅读 book instead of a
// conversation turn (the reader's 续写 for locally added books).
targetReadingBookId: z.number().int().positive().nullable().default(null),
// New mode only: the 阅读 book the user checked as this generation's
// reference — a generated 篇 (kind 'generated', id = its message id)
// or a standalone book (kind 'local', id = its reading_books id).
// Resolved server-side against the current book; a stale or foreign
// id fails loudly instead of silently generating without it.
readingRef: z
.object({
kind: z.enum(["generated", "local"]),
id: z.number().int().positive(),
})
.nullable()
.default(null),
}),
response: z.object({ runId: z.number()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
// The run is pinned to the current book: generation retrieves only
// from this book's text, even if the user switches books mid-run.
const current = await currentNovelMeta(ctx);
const bookId = current?.id?? null;
let instruction = args.content;
// How this run reads the user's typed text, classified from the
// text itself: a short steer is a 'direction' (read by intent
// along the prior text's causal chain); a long, concrete stretch
// is 'expand' — the user's own draft, to be expanded beat by
// beat in order, stopping at the last beat they wrote. Frozen on
// the run so the writer and the polish editor read the input the
// same way.
const inputKind = classifyUserInput(args.content);
let targetMessageId: number | null = null;
let targetReadingBookId: number | null = null;
let refText = "";
// Undo bookkeeping, frozen on the run and copied into an undo_steps
// row by finishGeneration. For 'new', undo returns the instruction
// itself to the composer. For 'continue', undo restores the target's
// pre-continuation snapshot (taken HERE, before anything is appended)
// and returns only the steering idea — an undirected continuation has
// no idea to give back.
let restoreText = args.content;
let prevContent: string | null = null;
let prevReview: string | null = null;
if (args.mode === "continue") {
if (args.targetReadingBookId!= null) {
// Continuing a standalone 阅读 book: it must belong to the
// current book and to this thread (its continuations run this
// thread's pipeline). No undo snapshot is taken — the reader
// appends directly and has no 撤回.
const rows = await db
.select()
.from(schema.readingBooks)
.where(eq(schema.readingBooks.id, args.targetReadingBookId))
.limit(1);
const target = rows[0];
if (
!target ||
target.thread!== args.thread ||
(target.novelId!= null && target.novelId!== bookId)
) {
throw new Error("没有可续写的正文。");
}
instruction = continueInstruction(args.content, inputKind);
targetReadingBookId = target.id;
prevContent = target.content;
const idea = args.content.trim();
restoreText = /^续写[。.!！\s]*$/.test(idea)? "": idea;
} else {
if (args.targetMessageId == null) {
throw new Error("没有可续写的正文。");
}
const rows = await db
.select()
.from(schema.messages)
.where(eq(schema.messages.id, args.targetMessageId))
.limit(1);
const target = rows[0];
if (
!target ||
target.role!== "assistant" ||
target.thread!== args.thread ||
(target.novelId!= null && target.novelId!== bookId)
) {
throw new Error("没有可续写的正文。");
}
instruction = continueInstruction(args.content, inputKind);
targetMessageId = target.id;
prevContent = target.content;
prevReview = target.review;
const idea = args.content.trim();
restoreText = /^续写[。.!！\s]*$/.test(idea)? "": idea;
}
}
if (args.mode === "new" && args.readingRef) {
// Resolve the checked 阅读 reference against THIS book only and
// freeze it on the run (title + tail: the ending is what a new
// generation builds on; the cap keeps the context bounded).
const REF_CAP = 8000;
if (args.readingRef.kind === "local") {
const rows = await db
.select()
.from(schema.readingBooks)
.where(eq(schema.readingBooks.id, args.readingRef.id))
.limit(1);
const ref = rows[0];
if (!ref || (ref.novelId!= null && ref.novelId!== bookId)) {
throw new Error("勾选的参考内容不存在，请回阅读里重新勾选。");
}
refText = `《${ref.title}》\n${ref.content.slice(-REF_CAP)}`;
} else {
const rows = await db
.select()
.from(schema.messages)
.where(eq(schema.messages.id, args.readingRef.id))
.limit(1);
const ref = rows[0];
if (
!ref ||
ref.role!== "assistant" ||
(ref.novelId!= null && ref.novelId!== bookId)
) {
throw new Error("勾选的参考内容不存在，请回阅读里重新勾选。");
}
// A generated 篇 is titled by the instruction that produced it:
// the newest user turn before it in its own thread.
const userRows = await db
.select()
.from(schema.messages)
.where(
and(
eq(schema.messages.thread, ref.thread),
eq(schema.messages.role, "user"),
bookFilter(schema.messages.novelId, bookId, true),
lt(schema.messages.id, ref.id),
),
)
.orderBy(desc(schema.messages.id))
.limit(1);
const title =
userRows[0]?.content.trim().slice(0, 40) || "生成内容";
refText = `《${title}》\n${ref.content.slice(-REF_CAP)}`;
}
}
// Picked names ride along in BOTH modes: a continuation keeps the
// characters the user picked, so retrieval and the leads rule still
// key on them instead of falling back to guessing from the text.
const participantNames = [
...new Set(args.participantNames.map((n) => n.trim()).filter(Boolean)),
];
// Directed = the user typed an instruction/direction of their
// own (any new segment, or a continuation whose box held steering
// text). Only an undirected continuation (empty box) is undirected.
// The on-stage cast is derived HERE from data — never left for the
// writer to infer from prose — but WHAT it is derived from follows
// the mode:
// - Directed: picked names plus names the user's own text names
//   (the instruction / the continuation direction). People who
//   merely appear in the previous text's tail are NOT forced in:
//   the roster used to sweep them up and oblige every one of them
//   to speak and be answered, which is how a direction like
//   「别让家里人发现，我在这等你」 still produced the father
//   interrogating him in the living room — the family was on the
//   roster, so the scene kept them in it.
// - Undirected: picked names, plus every known name (this book's
//   extracted/manual name list and the user's added characters)
//   that actually appears in the tail of the text being continued.
//   Without this roster the writer only ever saw the picked pair,
//   and a five-person scene collapsed onto two people while the
//   rest stood as background. Ordered by last appearance in the
//   tail, most recently active last.
const directed =
args.mode === "new" || instruction!== CONTINUE_INSTRUCTION;
const castScanText =
args.mode === "continue"
? directed
? args.content
: (prevContent?? "").slice(-6000)
: `${args.content}\n${refText}`;
const candidateNames = new Set<string>(participantNames);
if (bookId != null) {
const [bookNameRows, bookCharRows] = await Promise.all([
db
.select({ name: schema.novelNames.name })
.from(schema.novelNames)
.where(bookFilter(schema.novelNames.novelId, bookId, true)),
db
.select({ name: schema.characters.name })
.from(schema.characters)
.where(
and(
eq(schema.characters.origin, "added"),
bookFilter(schema.characters.novelId, bookId, true),
),
),
]);
for (const r of bookNameRows) candidateNames.add(r.name);
for (const r of bookCharRows) candidateNames.add(r.name);
}
const onStage = [...candidateNames]
.map((name) => ({ name, at: castScanText.lastIndexOf(name)}))
.filter((x) => x.at >= 0)
.sort((a, b) => a.at - b.at)
.map((x) => x.name);
const castNames = [
...new Set([...participantNames,...onStage]),
].slice(0, 8);
// No scene-setup model call (2026-12-26 单次管线）: beat/extras
// columns stay for old runs' data, new runs leave them empty and
// the writer decides its one new event inside its single call.
const castExtras: { label: string; keys: string[] }[] = [];
const inserted = await db
.insert(schema.genRuns)
.values({
novelId: bookId,
thread: args.thread,
instruction,
branchPoint: args.mode === "continue"? "": args.branchPoint,
participantNames: JSON.stringify(participantNames),
castNames: JSON.stringify(castNames),
castExtras: JSON.stringify(castExtras),
beat: "",
inputKind,
mode: args.mode,
targetMessageId,
targetReadingBookId,
refText,
restoreText,
prevContent,
prevReview,
})
.returning({ id: schema.genRuns.id});
const row = inserted[0];
if (!row) throw new Error("生成启动失败，请重试。");
return { runId: row.id};
},
}),

writeGeneration: defineAction({
description:
"Pipeline step 1 （写作）: retrieves the original passages for the picked characters and branch point, fixes the branch anchor, and splits 3-5 middle beats in-head (who acts / what changes / new info or consequence; fixed head/tail bridged causally, no circling) and writes the COMPLETE section at the HARD length target (~6000 non-whitespace chars, 5400 hard floor, longer uncapped; fixed head/tail fills the middle with causal bridges, cutaways and written-through process before the endpoint — never stops after one stage; the hard-length block rides LAST) matching the original's style and voice; scale follows max(verbatim instruction-record scale, current requested scale). ANY draft under 5400 gets补写 with genuinely missing NEW beats/cutaways (expand drafts included, inside the endpoint, never returned as-is, no repetition padding, up to 3 passes, no-progress passes still retry). Only if still under 5400 after filling does the step error to the「允许显示」banner, and nothing lands without that tap. Directed runs carry the scoped roster; an undirected continuation's closing block assigns one new event after the ending, no re-performance. Returns the draft's prose char count.",
request: z.object({
runId: z.number().int().positive(),
allowShort: z.boolean().optional(),
}),
response: z.object({ ok: z.literal(true), chars: z.number()}),
async handler(ctx, args): Promise<{ ok: true; chars: number}> {
const startedAt = Date.now();
const db = ctx.db<typeof schema>();
const run = await loadRun(ctx, args.runId);
if (run.draft.trim()) {
const storedText = run.finalText || run.draft;
const storedChars = countProseChars(storedText);
// Idempotent resume only for a draft that already meets the
// 5400 landing floor (or an explicit allowShort landing).
if (args.allowShort || storedChars >= MIN_OUTPUT_CHARS) {
return { ok: true as const, chars: storedChars };
}
// A stored SHORT draft re-enters the write step on the stored
// text itself (2026-12-29 run 441 dead loop: the reversed
// 1059-char draft sat on the run, 继续本轮 skipped writing and
// hit the finish floor forever, and this handler threw instead
// of repairing — 生成 worked because it was a fresh run with no
// stored draft, 续写 stayed blocked on the old one). Repair /
// 补写 run on the stored draft; it is only ever replaced by a
// better version, so 「允许显示」 can still land it verbatim if
// every pass fails.
const { text: draft, anchor } = await runWriteStep(ctx, run, {
existingDraft: storedText,
});
await recordStepTiming(ctx, run, "write", startedAt);
await db
.update(schema.genRuns)
.set({ draft, finalText: draft, anchor: anchor || run.anchor })
.where(eq(schema.genRuns.id, run.id));
const draftChars = countProseChars(draft);
if (draftChars < MIN_OUTPUT_CHARS) {
throw new Error(
`本节写了 ${draftChars} 字，低于 ${MIN_OUTPUT_CHARS} 字落库下限，本次没有显示。点「允许显示」可照常显示这一节，或继续本轮再试。`,
);
}
return { ok: true as const, chars: draftChars };
}
// 允许显示 with no stored draft must NEVER fall through to a
// fresh model write (2026-12-29: that is exactly how a refusal
// replaced the user's ~5000-char section). Allow means land the
// stored text; no stored text, no generation, honest error.
if (args.allowShort) {
throw new Error(
"短稿不存在，无法允许显示。本次没有重新生成，请继续本轮或放弃本轮后重新发送。",
);
}
const { text: draft, anchor} = await runWriteStep(ctx, run);
await recordStepTiming(ctx, run, "write", startedAt);
await db
.update(schema.genRuns)
.set({ draft, finalText: draft, anchor: anchor || run.anchor})
.where(eq(schema.genRuns.id, run.id));
const draftChars = countProseChars(draft);
if (!args.allowShort && draftChars < MIN_OUTPUT_CHARS) {
// The short draft is stored on the run first (above), so the
// banner's「允许显示」lands this exact text through finish
// with allowShort; without that tap nothing lands.
throw new Error(
`本节写了 ${draftChars} 字，低于 ${MIN_OUTPUT_CHARS} 字落库下限，本次没有显示。点「允许显示」可照常显示这一节，或重试。`,
);
}
return { ok: true, chars: draftChars};
},
}),

deslopGeneration: defineAction({
description:
"Legacy run-level deslop （去AI化， the ONE Chinese Novel Studio 07 pass; the client no longer calls this automatically — generation lands the draft directly and deslop is optional per landed section via deslopMessageSection; this remains for runs started before that change): takes the writer's complete section and de-AIs its expression only — plot, event order, character choices, scale and endpoint unchanged, dialogue personality/verbal habits/emotion shifts preserved (never flattened to robot Q&A or condition announcement), output floor 90% of draft (plus 5400 when the draft reaches it; allowShort short sections keep only the 90% rule; a shorter deslop is discarded for the draft); no补写， no扩写， no softening, no closing. Program counts are a LIGHT RECORD and never trigger another model call; the deslop pre-screen clues plus dialogue-tone / condition-announcement findings ride into this call, with this book's own prompt (style exemptions), the hard boundary, and the user's instruction verbatim as endpoint/scale guard. The direction-reversal guard is retained: deslopped text that admits softening or newly introduces a reversal/closure cluster absent from instruction and draft is dropped and the draft delivered with the note saying so; a draft itself already reversed from a concrete instruction errors honestly, nothing lands. On deslop failure the draft lands with the note stating 去AI化未完成. Exactly one inference call; follow with finishGeneration.",
request: z.object({
runId: z.number().int().positive(),
// 允许显示： user explicitly allowed this short section to land.
allowShort: z.boolean().optional(),
}),
response: z.object({
ok: z.literal(true),
review: z.string(),
chars: z.number(),
}),
async handler(
ctx,
args,
): Promise<{ ok: true; review: string; chars: number}> {
const startedAt = Date.now();
const db = ctx.db<typeof schema>();
const run = await loadRun(ctx, args.runId);
const anchor = run.anchor || run.branchPoint || "";
const draftText = run.finalText || run.draft;
if (!draftText.trim()) throw new Error("正文尚未生成，无法去AI化。");
// Final-floor guard before any fallback can deliver the draft:
// deslop failure / divergence both land the draft, so a draft
// under 5400 (legacy short run) errors here instead of landing.
const draftChars = countProseChars(draftText);
if (!args.allowShort && draftChars < MIN_OUTPUT_CHARS) {
throw new Error(
`本节初稿只有 ${draftChars} 字，低于 ${MIN_OUTPUT_CHARS} 字落库下限，本次没有显示。点「允许显示」可照常显示这一节，或清掉本轮后重新生成。`,
);
}
// 允许显示 never calls the model on any path (2026-12-29): the
// stored short draft is kept verbatim for finish to land; deslop
// stays available afterwards per landed section.
if (args.allowShort) {
const review = run.review.trim() || "未去AI化：初稿直接显示。";
await db
.update(schema.genRuns)
.set({ finalText: draftText, review })
.where(eq(schema.genRuns.id, run.id));
return { ok: true as const, review, chars: draftChars };
}
// Light program-count record: counted once, stated in the note,
// never a rewrite trigger. Only the deslop pre-screen clues go to
// the model — expression is its one job (collectDeslopIssues,
// shared with the per-section optional deslop).
const previousText = await loadPreviousText(ctx, run).catch(() => "");
const { deslopIssues, scanLine } = collectDeslopIssues({
draftText,
instruction: run.instruction,
thread: run.thread,
previousText,
castNames: parseNames(run.castNames),
castExtras: parseCastExtras(run.castExtras),
inputKind: run.inputKind,
});
const store = async (finalText: string, review: string) => {
const finalChars = countProseChars(finalText);
if (!args.allowShort && finalChars < MIN_OUTPUT_CHARS) {
throw new Error(
`本节去AI化后只有 ${finalChars} 字，低于 ${MIN_OUTPUT_CHARS} 字落库下限，本次没有显示。点「允许显示」可照常显示这一节，或重试。`,
);
}
await db
.update(schema.genRuns)
.set({ finalText, review})
.where(eq(schema.genRuns.id, run.id));
await recordStepTiming(ctx, run, "deslop", startedAt);
return { ok: true as const, review, chars: finalChars };
};
try {
const { text, note } = await runDeslopStep(
ctx,
{
novelId: run.novelId,
thread: run.thread,
draftText,
instruction: run.instruction,
inputKind: run.inputKind,
},
deslopIssues,
args.allowShort ?? false,
);
// Direction-reversal guard, retained from the old pipeline: a
// deslop pass that softened/closed/reversed the segment on its
// own authority is dropped for the draft; a draft that itself
// reversed away from a concrete instruction lands neither text.
const guard = deslopDivergenceGuard({
instruction: run.instruction,
draft: draftText,
deslopped: text,
note,
});
if (guard.action === "reject-both") {
const err = new Error(
`${guard.reason}，去AI化也没能改回来。本次没有落库，指令已保留，请重试。`,
);
err.name = "DeslopDivergenceReject";
throw err;
}
if (guard.action === "use-draft") {
return store(
draftText,
formatDeslopReview(
anchor,
`${guard.reason}，已弃用去AI化稿，本次直接交付初稿。`,
false,
scanLine,
),
);
}
return store(text, formatDeslopReview(anchor, note, false, scanLine));
} catch (e) {
if (e instanceof Error && e.name === "DeslopDivergenceReject") throw e;
// 去AI化失败：直接交付初稿并注明，绝不整单失败、不丢指令；
// 唯一的例外是初稿本身已偏离具体指令（守卫 reject-both）。
const draftGuard = deslopDivergenceGuard({
instruction: run.instruction,
draft: draftText,
deslopped: draftText,
note: "",
});
if (draftGuard.action === "reject-both") {
throw new Error(
`${draftGuard.reason}，去AI化又未完成。本次没有落库，指令已保留，请重试。`,
);
}
return store(draftText, formatDeslopReview(anchor, "", true, scanLine));
}
},
}),

finishGeneration: defineAction({
description:
"Pipeline final step: stores the written draft immediately (shown as-is; deslop is optional afterwards per section) — as a new user/assistant turn pair, or appended to the target draft in continue mode — together with its note, records an undo step for it (undoGeneration), clears the thread's redo steps (a fresh generation forks the thread, so previously undone generations can no longer be restored over it), and removes the run. Default landing floor: after separator lines are stripped, a final text under 5400 non-whitespace chars errors to the「允许显示」banner and lands only with allowShort (生成/续写/多轮 alike).",
request: z.object({
runId: z.number().int().positive(),
allowShort: z.boolean().optional(),
}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
return landGenerationRun(ctx, args);
},
}),

landShortDraft: defineAction({
description:
"「允许显示」for a section that generated under the 5400-char landing floor: lands the EXACT short draft already stored on the run, immediately, with ZERO model calls — never rewrites, never补写， never re-judges scale or refusal wording, and the length floor does not re-apply; the landed note marks it 未达下限已允许显示. If no draft is stored on the run it errors honestly and generates nothing (the run is kept for 继续本轮/放弃）. 主线/NTR/生成/续写/多轮/阅读续写 all land through this same action from the red banner.",
request: z.object({ runId: z.number().int().positive()}),
response: z.object({ ok: z.literal(true), chars: z.number()}),
async handler(ctx, args): Promise<{ ok: true; chars: number}> {
const db = ctx.db<typeof schema>();
const rows = await db
.select({ draft: schema.genRuns.draft, finalText: schema.genRuns.finalText })
.from(schema.genRuns)
.where(eq(schema.genRuns.id, args.runId))
.limit(1);
const row = rows[0];
// Run already gone: a double tap / lost response after the
// draft landed — success, nothing regenerates.
if (!row) return { ok: true, chars: 0 };
const text = stripSeparatorLines(row.finalText || row.draft);
if (!text.trim()) {
throw new Error(
"短稿不存在，无法允许显示。本次没有重新生成，请继续本轮或放弃本轮后重新发送。",
);
}
await landGenerationRun(ctx, { runId: args.runId, allowShort: true });
return { ok: true, chars: countProseChars(text) };
},
}),

backfillSummaries: defineAction({
description:
"Silently advances the current book's rolling thread summaries (both threads) toward the verbatim window start, folding a bounded batch of early 正文 per call. The client calls it repeatedly in the background when the space opens and right after each finished generation until allCaughtUp, so a long thread's early backlog converges quickly without ever sitting on a generation's critical path (finishGeneration no longer folds); each call reports exactly where coverage ends versus where the window starts. Idempotent and best-effort: a failed fold keeps whatever chunks already landed.",
request: z.object({}),
response: backfillResponse,
async handler(ctx): Promise<z.infer<typeof backfillResponse>> {
const current = await currentNovelMeta(ctx);
const bookId = current?.id?? null;
const main = await maintainThreadSummary(
ctx,
{ novelId: bookId, includeOrphans: true, thread: "main"},
{ maxChunks: 10, deadlineMs: 120000},
);
const ntr = await maintainThreadSummary(
ctx,
{ novelId: bookId, includeOrphans: true, thread: "ntr"},
{ maxChunks: 10, deadlineMs: 120000},
);
return {
ok: true as const,
main,
ntr,
allCaughtUp: main.caughtUp && ntr.caughtUp,
};
},
}),

cancelGeneration: defineAction({
description:
"Discards an unfinished generation run after an earlier pipeline step failed; nothing is written to the conversation.",
request: z.object({ runId: z.number().int().positive()}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const db = ctx.db<typeof schema>();
await db
.delete(schema.genRuns)
.where(eq(schema.genRuns.id, args.runId));
return { ok: true};
},
}),

generationRunState: defineAction({
description:
"Reports where an unfinished generation run stands — which pipeline stage a resume should re-enter （写作 when no draft is stored OR the stored draft is under the 5400 floor, so 继续本轮 re-runs scale-repair/补写 on the stored text instead of dead-looping into the finish floor; 收尾 only when a stored draft already meets the floor; deslop is optional after landing, never a resume stage) and its current prose char count — so a failed or interrupted segment resumes from the step that broke instead of restarting and discarding finished steps.",
request: z.object({ runId: z.number().int().positive()}),
response: z.object({
exists: z.boolean(),
stage: z.enum(["write", "deslop", "finish"]),
chars: z.number(),
}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const rows = await db
.select({
draft: schema.genRuns.draft,
finalText: schema.genRuns.finalText,
review: schema.genRuns.review,
})
.from(schema.genRuns)
.where(eq(schema.genRuns.id, args.runId))
.limit(1);
const run = rows[0];
if (!run) return { exists: false, stage: "write" as const, chars: 0 };
const chars = countProseChars(run.finalText || run.draft);
// A stored draft under the landing floor resumes at WRITE, not
// finish (2026-12-29 run 441: draft stored -> stage finish ->
// finish throws under-5400 -> banner -> 继续本轮 -> finish… a
// dead loop that never re-ran repair/补写）. writeGeneration
// re-enters repair/fill on the stored text; only a draft that
// already meets the floor goes straight to finish.
const stage =
!run.draft.trim() || chars < MIN_OUTPUT_CHARS
? ("write" as const)
: ("finish" as const);
return { exists: true, stage, chars };
},
}),

undoGeneration: defineAction({
description:
"Undoes the current book's latest generation step in one thread (the 撤回 button beside 续写 on the newest assistant turn). A recorded step is reversed exactly: a new generation's user+assistant turns are deleted and its instruction returned for the composer; a continuation restores the draft's pre-continuation content/review snapshot and returns the steering idea. Steps stack, so repeated calls walk back one generation at a time; undone text leaves the conversation entirely (never the history or the generation context). Every successful undo also records a redo step (redo_steps) holding the removed text verbatim, so 恢复 (redoGeneration) can put the generation back exactly. A latest turn generated before undo existed has no snapshot: the first call answers needsConfirm and deletes nothing; only a call with confirmWhole=true then deletes that whole turn (plus its instruction turn) and returns the instruction — that path records a redo step too. An undo that deletes a turn the rolling-summary cache had folded also drops that cache row: the summary is a cache, never the memory itself, so rolled-back text cannot linger in it; redoGeneration is unaffected and restores the real text verbatim whenever the user wants to look at it again.",
request: z.object({
thread: z.enum(["main", "ntr"]),
confirmWhole: z.boolean().default(false),
}),
response: undoResponse,
async handler(
ctx,
args,
): Promise<z.infer<typeof undoResponse>> {
const db = ctx.db<typeof schema>();
const current = await currentNovelMeta(ctx);
const bookId = current?.id?? null;
const scope = and(
eq(schema.messages.thread, args.thread),
bookFilter(schema.messages.novelId, bookId, true),
isNull(schema.messages.archiveId),
);
// The rolling summary is a CACHE of folded early 正文， never
// the memory itself (the live messages are the memory). When
// this undo deletes a turn the cache has folded, the cache row
// covering that turn is dropped along with it — rolled-back
// text must not linger in a cache a later generation might
// read. (Coverage validation would refuse the stale row
// anyway; dropping it makes the rollback complete, and the
// background backfill rebuilds coverage over the surviving
// text while buildContext gap-carries the region verbatim.)
// A continuation undo needs no drop: folding only ever reaches
// the verbatim window's start and a continuation appends AFTER
// that point, so the folded prefix is byte-identical before
// and after the restore — the cache holds nothing that was
// rolled back. 恢复 (redoGeneration) is untouched either way:
// it restores the real text, which is what the user reads and
// what generation rebuilds from. Best-effort throughout.
const dropSummaryCovering = async (assistantId: number) => {
try {
const sumRows = await db
.select()
.from(schema.threadSummaries)
.where(
and(
eq(schema.threadSummaries.thread, args.thread),
bookFilter(schema.threadSummaries.novelId, bookId, true),
),
)
.orderBy(desc(schema.threadSummaries.id))
.limit(1);
const sumRow = sumRows[0];
if (
sumRow &&
sumRow.coveredMsgId!= null &&
(sumRow.coveredMsgId === assistantId ||
parseCoveredIds(sumRow.coveredIds).includes(assistantId))
) {
await db
.delete(schema.threadSummaries)
.where(eq(schema.threadSummaries.id, sumRow.id));
}
} catch {
// Cache maintenance never blocks an undo.
}
};
// The newest live assistant turn of this thread is the only
// undoable one.
const latestRows = await db
.select()
.from(schema.messages)
.where(and(scope, eq(schema.messages.role, "assistant")))
.orderBy(desc(schema.messages.id))
.limit(1);
const latest = latestRows[0];
if (!latest) return { status: "empty", restoreText: "", branchPoint: ""};
const stepRows = await db
.select()
.from(schema.undoSteps)
.where(
and(
eq(schema.undoSteps.assistantMessageId, latest.id),
eq(schema.undoSteps.thread, args.thread),
bookFilter(schema.undoSteps.novelId, bookId, true),
),
)
.orderBy(desc(schema.undoSteps.id))
.limit(1);
const step = stepRows[0];
if (step && step.kind === "continue" && step.prevContent!= null) {
// Continuation with a snapshot: restore the draft exactly. The
// redo step keeps the full pre-undo content/review so 恢复 can
// write them back onto this same turn.
await db.batch([
db
.update(schema.messages)
.set({ content: step.prevContent, review: step.prevReview})
.where(eq(schema.messages.id, latest.id)),
db
.delete(schema.undoSteps)
.where(eq(schema.undoSteps.id, step.id)),
db.insert(schema.redoSteps).values({
novelId: step.novelId,
thread: args.thread,
kind: "continue" as const,
assistantMessageId: latest.id,
assistantContent: latest.content,
assistantReview: latest.review,
assistantCreatedAt: latest.createdAt,
restoreText: step.restoreText,
branchPoint: "",
prevContent: step.prevContent,
prevReview: step.prevReview,
}),
]);
ctx.invalidateQueries();
return {
status: "undone",
restoreText: step.restoreText,
branchPoint: "",
};
}
if (step && step.kind === "new" && step.userMessageId!= null) {
// Fresh generation: both turns go, the instruction comes back.
// The redo step keeps both turns verbatim (content + original
// timestamps) so 恢复 can re-insert them exactly.
const userRows = await db
.select()
.from(schema.messages)
.where(eq(schema.messages.id, step.userMessageId))
.limit(1);
const userTurn = userRows[0];
await db.batch([
db
.delete(schema.messages)
.where(eq(schema.messages.id, latest.id)),
db
.delete(schema.messages)
.where(eq(schema.messages.id, step.userMessageId)),
db
.delete(schema.undoSteps)
.where(eq(schema.undoSteps.id, step.id)),
db.insert(schema.redoSteps).values({
novelId: step.novelId,
thread: args.thread,
kind: "new" as const,
// The deleted turn's id, kept only so its deslop version rows
// can follow the re-inserted turn on redo.
assistantMessageId: latest.id,
userContent: userTurn? userTurn.content: null,
userCreatedAt: userTurn? userTurn.createdAt: null,
assistantContent: latest.content,
assistantReview: latest.review,
assistantCreatedAt: latest.createdAt,
restoreText: step.restoreText,
branchPoint: step.branchPoint,
prevContent: null,
prevReview: null,
}),
]);
await dropSummaryCovering(latest.id);
ctx.invalidateQueries();
return {
status: "undone",
restoreText: step.restoreText,
branchPoint: step.branchPoint,
};
}
// No usable snapshot (a pre-undo generation, possibly continued
// many times into this one turn): never delete silently — the
// client confirms first, explaining only the whole turn can go.
if (!args.confirmWhole) {
return { status: "needsConfirm", restoreText: "", branchPoint: ""};
}
// The instruction turn paired with this text: the newest user turn
// older than it in the same live thread.
const userRows = await db
.select()
.from(schema.messages)
.where(
and(
scope,
eq(schema.messages.role, "user"),
lt(schema.messages.id, latest.id),
),
)
.orderBy(desc(schema.messages.id))
.limit(1);
const userTurn = userRows[0];
const deletes: BatchItem<"sqlite">[] = [
db
.delete(schema.messages)
.where(eq(schema.messages.id, latest.id)),
];
if (userTurn) {
deletes.push(
db
.delete(schema.messages)
.where(eq(schema.messages.id, userTurn.id)),
);
}
if (step) {
deletes.push(
db
.delete(schema.undoSteps)
.where(eq(schema.undoSteps.id, step.id)),
);
}
// Even a legacy whole-turn undo is restorable: the redo step
// keeps both turns verbatim, and redo re-inserts them as one
// 'new' step.
deletes.push(
db.insert(schema.redoSteps).values({
novelId: bookId,
thread: args.thread,
kind: "new" as const,
assistantMessageId: latest.id,
userContent: userTurn? userTurn.content: null,
userCreatedAt: userTurn? userTurn.createdAt: null,
assistantContent: latest.content,
assistantReview: latest.review,
assistantCreatedAt: latest.createdAt,
restoreText: userTurn? userTurn.content: "",
branchPoint: "",
prevContent: null,
prevReview: null,
}),
);
const [firstDelete,...restDeletes] = deletes;
if (firstDelete) await db.batch([firstDelete,...restDeletes]);
await dropSummaryCovering(latest.id);
ctx.invalidateQueries();
return {
status: "undone",
restoreText: userTurn? userTurn.content: "",
branchPoint: "",
};
},
}),

redoGeneration: defineAction({
description:
"Restores the current book's most recently undone generation in one thread (the 恢复 button beside 撤回）. Pops the newest redo step undoGeneration recorded: a 'new' step's user+assistant turns are re-inserted verbatim with their original timestamps; a 'continue' step writes the saved full content/review back onto its still-existing turn. Either way the matching undo step is re-recorded, so the restored generation can be undone again. Steps stack, so repeated calls re-apply undone generations in their original order. Answers 'empty' when nothing is waiting to be restored (a fresh generation or an archive clears the stack).",
request: z.object({ thread: z.enum(["main", "ntr"])}),
response: redoResponse,
async handler(
ctx,
args,
): Promise<z.infer<typeof redoResponse>> {
const db = ctx.db<typeof schema>();
const current = await currentNovelMeta(ctx);
const bookId = current?.id?? null;
const redoRows = await db
.select()
.from(schema.redoSteps)
.where(
and(
eq(schema.redoSteps.thread, args.thread),
bookFilter(schema.redoSteps.novelId, bookId, true),
),
)
.orderBy(desc(schema.redoSteps.id))
.limit(1);
const step = redoRows[0];
if (!step) return { status: "empty"};
if (step.kind === "continue") {
// The turn the continuation was appended to must still be live;
// if it is gone (deleted or archived meanwhile) the redo step is
// stale — drop it rather than write the text onto another turn.
const targetRows =
step.assistantMessageId!= null
? await db
.select()
.from(schema.messages)
.where(eq(schema.messages.id, step.assistantMessageId))
.limit(1)
: [];
const target = targetRows[0];
if (
!target ||
target.role!== "assistant" ||
target.thread!== args.thread ||
target.archiveId!= null
) {
await db
.delete(schema.redoSteps)
.where(eq(schema.redoSteps.id, step.id));
return { status: "empty"};
}
await db.batch([
db
.update(schema.messages)
.set({
content: step.assistantContent,
review: step.assistantReview,
})
.where(eq(schema.messages.id, target.id)),
db.insert(schema.undoSteps).values({
novelId: step.novelId,
thread: args.thread,
kind: "continue" as const,
userMessageId: null,
assistantMessageId: target.id,
restoreText: step.restoreText,
branchPoint: "",
prevContent: step.prevContent,
prevReview: step.prevReview,
}),
db
.delete(schema.redoSteps)
.where(eq(schema.redoSteps.id, step.id)),
]);
ctx.invalidateQueries();
return { status: "redone"};
}
// kind='new': re-insert both turns verbatim. Original timestamps
// keep the pair in its original place in the conversation.
const now = new Date();
let userMessageId: number | null = null;
if (step.userContent!= null) {
const userInserted = await db
.insert(schema.messages)
.values({
novelId: step.novelId,
thread: args.thread,
role: "user" as const,
content: step.userContent,
createdAt: step.userCreatedAt?? now,
})
.returning({ id: schema.messages.id});
userMessageId = userInserted[0]?.id?? null;
}
const assistantInserted = await db
.insert(schema.messages)
.values({
novelId: step.novelId,
thread: args.thread,
role: "assistant" as const,
content: step.assistantContent,
review: step.assistantReview,
createdAt:
step.assistantCreatedAt?? new Date(now.getTime() + 1),
})
.returning({ id: schema.messages.id});
const assistantMsg = assistantInserted[0];
if (!assistantMsg) throw new Error("恢复失败，请重试。");
// Deslop version rows were keyed by the deleted turn's id; move
// them onto the re-inserted turn so「恢复原文」still finds both
// stored texts. (Rows from before this existed have no old id.)
if (step.assistantMessageId!= null) {
await db
.update(schema.deslopVersions)
.set({ targetId: assistantMsg.id })
.where(
and(
eq(schema.deslopVersions.scope, "message"),
eq(schema.deslopVersions.targetId, step.assistantMessageId),
),
);
}
await db.batch([
db.insert(schema.undoSteps).values({
novelId: step.novelId,
thread: args.thread,
kind: "new" as const,
userMessageId,
assistantMessageId: assistantMsg.id,
restoreText: step.restoreText,
branchPoint: step.branchPoint,
prevContent: null,
prevReview: null,
}),
db
.delete(schema.redoSteps)
.where(eq(schema.redoSteps.id, step.id)),
]);
ctx.invalidateQueries();
return { status: "redone"};
},
}),

// Persistent multi-round continuation queue (continuation-queue.ts):
// round order/state only; every round still runs the ordinary
// generation actions above.
...continuationQueueActions,

// 联想对话 (idea-chat.ts): the instruction-writing partner beside the
// story — one model call per round, per book + branch, never writing
// story text itself.
...ideaChatActions,

// Optional per-section deslop (deslop-versions.ts): generation
// lands the draft directly; these run Studio 07 on one landed
// section only when tapped and toggle 恢复原文 from stored texts.
...deslopVersionActions,
} satisfies ActionsModule;
