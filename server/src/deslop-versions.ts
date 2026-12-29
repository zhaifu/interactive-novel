// Optional deslop (2026-12-29, user: 内容生成后可以选择去ai化
// 可以不去，不去直接显示出来）. Generation lands the writer's
// draft immediately — no automatic Studio 07 pass waits between
// writing and display. Each landed section carries a「去AI化」
// button; tapping it runs the SAME deslop the pipeline used to
// run automatically (same rules, pre-screen clues, shrink/scale/
// divergence guards) on that one section and replaces it in
// place. Both texts are stored in deslop_versions, so the button
// then reads「恢复原文」and toggles back with no model call;
// later continuations read whichever version is showing, because
// the showing text is what stays in messages/reading_books.
//
// Replacing a section inside a concatenated turn must keep every
// derived record honest: undo/redo snapshots and in-flight run
// snapshots that contain the section are spliced the same way
// (so segment boundaries recovered from snapshots still line up
// and undoing a later continuation does not silently revert an
// earlier section's deslop), and continuation-queue lengths move
// by the same delta. The rolling summary detects the changed
// boundary fingerprint and rebuilds in the background as usual.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, isNull, lt } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { bookFilter, currentNovelMeta } from "./books";
import { deslopCheck, stripSeparatorLines } from "./deslop";
import {
  CONTINUE_INSTRUCTION,
  classifyUserInput,
  continueInstruction,
  countProseChars,
  deslopDivergenceGuard,
  formatDeslopReview,
  hardCheckDraft,
  runDeslopStep,
} from "./pipeline";
import * as schema from "./schema";

export type DeslopScope = "message" | "reading_book" | "idea";
export type DeslopShowing = "original" | "deslopped";
type VersionRow = typeof schema.deslopVersions.$inferSelect;
type MessageRow = typeof schema.messages.$inferSelect;
type ReadingBookRow = typeof schema.readingBooks.$inferSelect;

// FNV-1a over UTF-16 code units + length. The client computes the
// same hash over the section text it rendered (story-text.ts
// sectionTextHash) so a tap on a stale render — the section moved
// or changed since — is refused instead of deslopping wrong text.
export function sectionTextHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${text.length.toString(36)}-${h.toString(36)}`;
}

export async function loadDeslopVersion(
  ctx: Ctx,
  scope: DeslopScope,
  targetId: number,
  sectionIndex: number,
): Promise<VersionRow | null> {
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.deslopVersions)
    .where(
      and(
        eq(schema.deslopVersions.scope, scope),
        eq(schema.deslopVersions.targetId, targetId),
        eq(schema.deslopVersions.sectionIndex, sectionIndex),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

// A stored version only toggles when the text currently showing is
// exactly the version it claims to show. Undo + a fresh continuation
// can put a different section at the same index; a stale row must
// never swap that new section for the old one's text — it falls
// through to a fresh deslop and is overwritten instead.
export function versionMatchesShowing(
  version: { showing: DeslopShowing; originalText: string; desloppedText: string },
  showingText: string,
): boolean {
  const expected =
    version.showing === "deslopped"
      ? version.desloppedText
      : version.originalText;
  return stripSeparatorLines(expected) === showingText;
}

export async function loadDeslopVersionsFor(
  ctx: Ctx,
  scope: DeslopScope,
  targetIds: number[],
): Promise<Map<string, VersionRow>> {
  const map = new Map<string, VersionRow>();
  if (targetIds.length === 0) return map;
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.deslopVersions)
    .where(eq(schema.deslopVersions.scope, scope));
  const wanted = new Set(targetIds);
  for (const row of rows) {
    if (wanted.has(row.targetId)) {
      map.set(`${row.targetId}:${row.sectionIndex}`, row);
    }
  }
  return map;
}

export async function upsertDeslopVersion(
  ctx: Ctx,
  values: {
    scope: DeslopScope;
    targetId: number;
    sectionIndex: number;
    novelId: number | null;
    thread: "main" | "ntr" | null;
    originalText: string;
    desloppedText: string;
    showing: DeslopShowing;
    review?: string;
    context?: string;
  },
): Promise<VersionRow> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const existing = await loadDeslopVersion(
    ctx,
    values.scope,
    values.targetId,
    values.sectionIndex,
  );
  if (existing) {
    const updated = await db
      .update(schema.deslopVersions)
      .set({
        novelId: values.novelId,
        thread: values.thread,
        originalText: values.originalText,
        desloppedText: values.desloppedText,
        showing: values.showing,
        review: values.review ?? existing.review,
        context: values.context ?? existing.context,
        updatedAt: now,
      })
      .where(eq(schema.deslopVersions.id, existing.id))
      .returning();
    const row = updated[0];
    if (!row) throw new Error("去AI化版本保存失败，请重试。");
    return row;
  }
  const inserted = await db
    .insert(schema.deslopVersions)
    .values({
      scope: values.scope,
      targetId: values.targetId,
      sectionIndex: values.sectionIndex,
      novelId: values.novelId,
      thread: values.thread,
      originalText: values.originalText,
      desloppedText: values.desloppedText,
      showing: values.showing,
      review: values.review ?? "",
      context: values.context ?? "",
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  const row = inserted[0];
  if (!row) throw new Error("去AI化版本保存失败，请重试。");
  return row;
}

// The deslop pre-screen clues + light program-count record, exactly
// as the old automatic step collected them (shared with the legacy
// run-level deslopGeneration so the two never drift).
export function collectDeslopIssues(args: {
  draftText: string;
  instruction: string;
  thread: "main" | "ntr";
  previousText: string;
  castNames: string[];
  castExtras: { label: string; keys: string[] }[];
  inputKind: string;
}): { deslopIssues: string[]; scanLine: string } {
  try {
    const checked = hardCheckDraft(
      args.draftText,
      args.castNames,
      args.castExtras,
      args.previousText,
      {
        checkReplay: args.inputKind !== "expand",
        protectedText: args.instruction,
        thread: args.thread,
      },
    );
    const deslop = deslopCheck(args.draftText, {
      protectedText: args.instruction,
    });
    const dialogueIssues = checked.issues.filter(
      (i) =>
        i.startsWith("程序核查：对白语气") ||
        i.startsWith("程序核查：对白宣读条件"),
    );
    const privateIssues = checked.issues.filter((i) =>
      i.startsWith("程序核查：旁人读私下沟通"),
    );
    const bodyIssues = checked.issues.filter(
      (i) =>
        i.startsWith("程序核查：身体状态") ||
        i.startsWith("程序核查：同一身体状态") ||
        i.startsWith("程序核查：套话「涨得发亮」") ||
        i.startsWith("程序核查：套话「又酸又软」"),
    );
    const otherCount = Math.max(
      0,
      checked.issues.length -
        deslop.issues.length -
        dialogueIssues.length -
        bodyIssues.length -
        privateIssues.length,
    );
    return {
      deslopIssues: [
        ...deslop.issues,
        ...dialogueIssues,
        ...bodyIssues,
        ...privateIssues,
      ],
      scanLine: `程序计数（轻量记录，不触发重写）：初稿 ${countProseChars(args.draftText)} 字，计数命中 ${otherCount} 类，去AI预筛必改 ${deslop.mustCount} 类、建议复核 ${deslop.advisoryCount} 类。`,
    };
  } catch {
    // Counting is a record, never a blocker.
    return { deslopIssues: [], scanLine: "" };
  }
}

export type StoryDeslopResult =
  | { applied: true; text: string; review: string }
  | { applied: false; message: string };

// Run the existing Studio 07 deslop on one already-landed section.
// Guards照旧： a deslopped text that shrank under 90% or collapsed
// the scale markers is discarded (runDeslopStep), and the
// direction-reversal guard still decides which text may show.
// Difference from the old automatic step: failure or a discarded
// deslop keeps the showing original and reports why, so the user
// can retry — nothing is silently delivered as "deslopped". The
// 5400 landing floor does not re-apply (the section already
// landed; allowShort keeps only the 90% shrink guard), otherwise
// a legitimately short old section could never be deslopped.
export async function deslopStorySection(
  ctx: Ctx,
  args: {
    novelId: number | null;
    thread: "main" | "ntr";
    draftText: string;
    instruction: string;
    inputKind: string;
    previousText: string;
  },
): Promise<StoryDeslopResult> {
  const { deslopIssues, scanLine } = collectDeslopIssues({
    draftText: args.draftText,
    instruction: args.instruction,
    thread: args.thread,
    previousText: args.previousText,
    castNames: [],
    castExtras: [],
    inputKind: args.inputKind,
  });
  let text: string;
  let note: string;
  let discarded: boolean;
  try {
    ({ text, note, discarded } = await runDeslopStep(
      ctx,
      {
        novelId: args.novelId,
        thread: args.thread,
        draftText: args.draftText,
        instruction: args.instruction,
        inputKind: args.inputKind,
      },
      deslopIssues,
      true,
    ));
  } catch {
    return {
      applied: false,
      message: "去AI化未完成，原文已保留，可重试。",
    };
  }
  if (discarded) {
    return { applied: false, message: `${note}原文已保留，可重试。` };
  }
  const guard = deslopDivergenceGuard({
    instruction: args.instruction,
    draft: args.draftText,
    deslopped: text,
    note,
  });
  if (guard.action !== "accept") {
    return {
      applied: false,
      message: `${guard.reason}，已保留原文，可重试。`,
    };
  }
  const cleaned = stripSeparatorLines(text);
  if (!cleaned.trim()) {
    return { applied: false, message: "去AI化未完成，原文已保留，可重试。" };
  }
  return {
    applied: true,
    text: cleaned,
    review: formatDeslopReview("", note, false, scanLine),
  };
}

// ---------------------------------------------------------------------------
// Section boundaries inside one concatenated turn (same recovery as
// listReadingSegments: continuation undo snapshots are exact
// prefixes, boundaries right after them; a broken chain honestly
// reports one section, never a guessed boundary).
// ---------------------------------------------------------------------------

export type MessageSection = {
  start: number;
  end: number;
  kind: "generate" | "continue";
  instruction: string;
  inputKind: string;
};

export async function messageSections(
  ctx: Ctx,
  bookId: number | null,
  message: MessageRow,
): Promise<MessageSection[]> {
  const db = ctx.db<typeof schema>();
  const userRows = await db
    .select({ content: schema.messages.content })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.thread, message.thread),
        eq(schema.messages.role, "user"),
        bookFilter(schema.messages.novelId, bookId, true),
        isNull(schema.messages.archiveId),
        lt(schema.messages.id, message.id),
      ),
    )
    .orderBy(desc(schema.messages.id))
    .limit(1);
  const firstInstruction = userRows[0]?.content ?? "";
  const sections: MessageSection[] = [
    {
      start: 0,
      end: message.content.length,
      kind: "generate",
      instruction: firstInstruction,
      inputKind: classifyUserInput(firstInstruction),
    },
  ];
  const steps = await db
    .select()
    .from(schema.undoSteps)
    .where(
      and(
        eq(schema.undoSteps.kind, "continue"),
        eq(schema.undoSteps.assistantMessageId, message.id),
        bookFilter(schema.undoSteps.novelId, bookId, true),
      ),
    )
    .orderBy(asc(schema.undoSteps.id));
  let lastStart = 0;
  for (const s of steps) {
    const prev = s.prevContent;
    if (prev == null || prev.length === 0) break;
    if (!message.content.startsWith(prev)) break;
    const boundary =
      message.content.slice(prev.length, prev.length + 2) === "\n\n"
        ? prev.length + 2
        : prev.length;
    if (boundary <= lastStart || boundary >= message.content.length) break;
    const idea = s.restoreText.trim();
    sections.push({
      start: boundary,
      end: message.content.length,
      kind: "continue",
      instruction: idea
        ? continueInstruction(idea, classifyUserInput(idea))
        : CONTINUE_INSTRUCTION,
      inputKind: classifyUserInput(idea),
    });
    lastStart = boundary;
  }
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    const next = sections[i + 1];
    if (sec) sec.end = next ? next.start : message.content.length;
  }
  return sections;
}

// Splice one section replacement into a snapshot text that contains
// the section (prefix snapshots end right at the section's trimmed
// end; full snapshots carry the "\n\n" join after it). Returns the
// spliced text, or null when the snapshot does not contain this
// exact section text (leave it alone rather than guess).
function spliceSnapshot(
  text: string,
  start: number,
  trimmedOld: string,
  newText: string,
): string | null {
  if (text.slice(start, start + trimmedOld.length) !== trimmedOld) {
    return null;
  }
  const after = text.slice(start + trimmedOld.length);
  if (after !== "" && !after.startsWith("\n\n")) return null;
  return text.slice(0, start) + newText + after;
}

async function spliceMessageSection(
  ctx: Ctx,
  message: MessageRow,
  section: MessageSection,
  newText: string,
  review: string | null,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rawOld = message.content.slice(section.start, section.end);
  const trimmedOld = rawOld.replace(/\n\n$/, "");
  const cleanNew = newText.trim();
  const trailing = section.end < message.content.length ? "\n\n" : "";
  const newContent =
    message.content.slice(0, section.start) +
    cleanNew +
    trailing +
    message.content.slice(section.end);
  const delta = cleanNew.length - trimmedOld.length;
  const trimEnd = section.start + trimmedOld.length;
  const statements: BatchItem<"sqlite">[] = [
    db
      .update(schema.messages)
      .set(
        review == null
          ? { content: newContent }
          : { content: newContent, review },
      )
      .where(eq(schema.messages.id, message.id)),
  ];
  const undoRows = await db
    .select()
    .from(schema.undoSteps)
    .where(eq(schema.undoSteps.assistantMessageId, message.id));
  for (const row of undoRows) {
    if (row.prevContent == null) continue;
    const spliced = spliceSnapshot(
      row.prevContent,
      section.start,
      trimmedOld,
      cleanNew,
    );
    if (spliced != null && spliced !== row.prevContent) {
      statements.push(
        db
          .update(schema.undoSteps)
          .set({ prevContent: spliced })
          .where(eq(schema.undoSteps.id, row.id)),
      );
    }
  }
  const redoRows = await db
    .select()
    .from(schema.redoSteps)
    .where(eq(schema.redoSteps.assistantMessageId, message.id));
  for (const row of redoRows) {
    const set: { assistantContent?: string; prevContent?: string } = {};
    const a = spliceSnapshot(
      row.assistantContent,
      section.start,
      trimmedOld,
      cleanNew,
    );
    if (a != null && a !== row.assistantContent) set.assistantContent = a;
    if (row.prevContent != null) {
      const p = spliceSnapshot(
        row.prevContent,
        section.start,
        trimmedOld,
        cleanNew,
      );
      if (p != null && p !== row.prevContent) set.prevContent = p;
    }
    if (Object.keys(set).length > 0) {
      statements.push(
        db
          .update(schema.redoSteps)
          .set(set)
          .where(eq(schema.redoSteps.id, row.id)),
      );
    }
  }
  const runRows = await db
    .select()
    .from(schema.genRuns)
    .where(eq(schema.genRuns.targetMessageId, message.id));
  for (const row of runRows) {
    if (row.prevContent == null) continue;
    const spliced = spliceSnapshot(
      row.prevContent,
      section.start,
      trimmedOld,
      cleanNew,
    );
    if (spliced != null && spliced !== row.prevContent) {
      statements.push(
        db
          .update(schema.genRuns)
          .set({ prevContent: spliced })
          .where(eq(schema.genRuns.id, row.id)),
      );
    }
  }
  if (delta !== 0) {
    const rounds = await db
      .select()
      .from(schema.continuationRounds)
      .where(eq(schema.continuationRounds.targetMessageId, message.id));
    for (const row of rounds) {
      const set: { beforeLength?: number; afterLength?: number } = {};
      if (row.beforeLength != null && row.beforeLength >= trimEnd) {
        set.beforeLength = row.beforeLength + delta;
      }
      if (row.afterLength != null && row.afterLength >= trimEnd) {
        set.afterLength = row.afterLength + delta;
      }
      if (Object.keys(set).length > 0) {
        statements.push(
          db
            .update(schema.continuationRounds)
            .set(set)
            .where(eq(schema.continuationRounds.id, row.id)),
        );
      }
    }
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

type ReadingSegmentInfo = {
  start: number;
  kind: string;
  at: string;
  instruction?: string;
};

function parseReadingSegments(json: string): ReadingSegmentInfo[] {
  try {
    const v: unknown = JSON.parse(json);
    if (!Array.isArray(v)) return [];
    return v.filter(
      (s): s is ReadingSegmentInfo =>
        !!s &&
        typeof s === "object" &&
        typeof (s as { start: unknown }).start === "number",
    );
  } catch {
    return [];
  }
}

async function spliceReadingBookSection(
  ctx: Ctx,
  book: ReadingBookRow,
  sectionIndex: number,
  start: number,
  end: number,
  newText: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const cleanNew = newText.trim();
  const trailing = end < book.content.length ? "\n\n" : "";
  const newContent =
    book.content.slice(0, start) + cleanNew + trailing + book.content.slice(end);
  const rawOld = book.content.slice(start, end).replace(/\n\n$/, "");
  const delta = cleanNew.length - rawOld.length;
  const segments = parseReadingSegments(book.segments).map((s, i) =>
    i > sectionIndex && delta !== 0 ? { ...s, start: s.start + delta } : s,
  );
  const statements: BatchItem<"sqlite">[] = [
    db
      .update(schema.readingBooks)
      .set({ content: newContent, segments: JSON.stringify(segments) })
      .where(eq(schema.readingBooks.id, book.id)),
  ];
  const runRows = await db
    .select()
    .from(schema.genRuns)
    .where(eq(schema.genRuns.targetReadingBookId, book.id));
  for (const row of runRows) {
    if (row.prevContent == null) continue;
    const spliced = spliceSnapshot(row.prevContent, start, rawOld, cleanNew);
    if (spliced != null && spliced !== row.prevContent) {
      statements.push(
        db
          .update(schema.genRuns)
          .set({ prevContent: spliced })
          .where(eq(schema.genRuns.id, row.id)),
      );
    }
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

const deslopSectionResponse = z.object({
  applied: z.boolean(),
  showing: z.enum(["original", "deslopped"]),
  message: z.string(),
});

export const deslopVersionActions = {
  deslopMessageSection: defineAction({
    description:
      "Optional deslop for one landed section of a live assistant turn （每节底部的「去AI化」/「恢复原文」按钮）: generation now lands the writer's draft directly, and this runs the existing Chinese Novel Studio 07 deslop (same rules, pre-screen clues, 90% shrink guard, scale-collapse and direction-reversal guards) on exactly that section only when tapped, replacing it in place and storing both the original and deslopped texts. Tapping again （恢复原文） swaps the stored original back with no model call, and tapping once more re-applies the stored deslopped text; later continuations read whichever version is showing. Old sections work the same. On deslop failure or a guard discarding the deslopped text, the showing original is kept untouched and applied=false with the reason, so it can be retried. expectedHash is the client's hash of the section text it rendered; a mismatch (the section changed since) refuses rather than deslopping the wrong text.",
    request: z.object({
      thread: z.enum(["main", "ntr"]),
      messageId: z.number().int().positive(),
      sectionIndex: z.number().int().nonnegative(),
      expectedHash: z.string().trim().min(1).max(64),
    }),
    response: deslopSectionResponse,
    async handler(
      ctx,
      args,
    ): Promise<z.infer<typeof deslopSectionResponse>> {
      const db = ctx.db<typeof schema>();
      const current = await currentNovelMeta(ctx);
      const bookId = current?.id ?? null;
      const rows = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, args.messageId))
        .limit(1);
      const message = rows[0];
      if (
        !message ||
        message.role !== "assistant" ||
        message.thread !== args.thread ||
        message.archiveId != null ||
        (message.novelId != null && message.novelId !== bookId)
      ) {
        throw new Error("没有可去AI化的正文。");
      }
      const sections = await messageSections(ctx, bookId, message);
      const section = sections[args.sectionIndex];
      if (!section) throw new Error("这一节不存在，请刷新后重试。");
      const showingText = stripSeparatorLines(
        message.content.slice(section.start, section.end),
      );
      if (sectionTextHash(showingText) !== args.expectedHash) {
        return {
          applied: false,
          showing: "original" as const,
          message: "正文已变化，请刷新后重试。",
        };
      }
      const version = await loadDeslopVersion(
        ctx,
        "message",
        message.id,
        args.sectionIndex,
      );
      const isLatest = args.sectionIndex === sections.length - 1;
      // Toggle between the two stored versions, no model call.
      if (
        version &&
        version.desloppedText.trim() &&
        versionMatchesShowing(version, showingText)
      ) {
        const nextShowing: DeslopShowing =
          version.showing === "deslopped" ? "original" : "deslopped";
        const nextText =
          nextShowing === "deslopped"
            ? version.desloppedText
            : version.originalText;
        await spliceMessageSection(
          ctx,
          message,
          section,
          nextText,
          isLatest
            ? nextShowing === "deslopped"
              ? version.review || message.review
              : "已恢复原文：本节显示去AI化前的初稿。"
            : null,
        );
        await upsertDeslopVersion(ctx, {
          scope: "message",
          targetId: message.id,
          sectionIndex: args.sectionIndex,
          novelId: message.novelId,
          thread: message.thread,
          originalText: version.originalText,
          desloppedText: version.desloppedText,
          showing: nextShowing,
        });
        ctx.invalidateQueries();
        return { applied: true, showing: nextShowing, message: "" };
      }
      // First deslop of this section: run Studio 07 on it now.
      let previousText = message.content.slice(0, section.start);
      if (!previousText.trim()) {
        const prevRows = await db
          .select({ content: schema.messages.content })
          .from(schema.messages)
          .where(
            and(
              eq(schema.messages.thread, message.thread),
              eq(schema.messages.role, "assistant"),
              bookFilter(schema.messages.novelId, bookId, true),
              isNull(schema.messages.archiveId),
              lt(schema.messages.id, message.id),
            ),
          )
          .orderBy(desc(schema.messages.id))
          .limit(1);
        previousText = prevRows[0]?.content ?? "";
      }
      const startedAt = Date.now();
      const result = await deslopStorySection(ctx, {
        novelId: message.novelId,
        thread: message.thread,
        draftText: showingText,
        instruction: section.instruction,
        inputKind: section.inputKind,
        previousText,
      });
      if (!result.applied) {
        return {
          applied: false,
          showing: "original" as const,
          message: result.message,
        };
      }
      const review = `${result.review}\n耗时：去AI化 ${Math.round((Date.now() - startedAt) / 1000)} 秒。`;
      await spliceMessageSection(
        ctx,
        message,
        section,
        result.text,
        isLatest ? review : null,
      );
      await upsertDeslopVersion(ctx, {
        scope: "message",
        targetId: message.id,
        sectionIndex: args.sectionIndex,
        novelId: message.novelId,
        thread: message.thread,
        originalText: showingText,
        desloppedText: result.text,
        showing: "deslopped",
        review,
      });
      ctx.invalidateQueries();
      return { applied: true, showing: "deslopped" as const, message: "" };
    },
  }),

  deslopReadingBookSection: defineAction({
    description:
      "Optional deslop for one segment of a standalone 阅读 book (the reader's per-segment「去AI化」/「恢复原文」button), same contract as deslopMessageSection: runs the existing Studio 07 deslop on that segment only when tapped, stores both versions, toggles back with no model call, keeps the original untouched on failure or guard discard so it can be retried, and refuses on an expectedHash mismatch. Later segment boundaries move by the length delta.",
    request: z.object({
      readingBookId: z.number().int().positive(),
      sectionIndex: z.number().int().nonnegative(),
      expectedHash: z.string().trim().min(1).max(64),
    }),
    response: deslopSectionResponse,
    async handler(
      ctx,
      args,
    ): Promise<z.infer<typeof deslopSectionResponse>> {
      const db = ctx.db<typeof schema>();
      const current = await currentNovelMeta(ctx);
      const bookId = current?.id ?? null;
      const rows = await db
        .select()
        .from(schema.readingBooks)
        .where(eq(schema.readingBooks.id, args.readingBookId))
        .limit(1);
      const book = rows[0];
      if (!book || (book.novelId != null && book.novelId !== bookId)) {
        throw new Error("没有可去AI化的正文。");
      }
      const infos = parseReadingSegments(book.segments);
      const starts = [
        ...new Set(
          (infos.length > 0 ? infos.map((s) => s.start) : [0]).filter(
            (s) => s >= 0 && s < book.content.length,
          ),
        ),
      ].sort((a, b) => a - b);
      if (starts.length === 0 || starts[0] !== 0) starts.unshift(0);
      const start = starts[args.sectionIndex];
      if (start == null) throw new Error("这一段不存在，请刷新后重试。");
      const end = starts[args.sectionIndex + 1] ?? book.content.length;
      const showingText = stripSeparatorLines(book.content.slice(start, end));
      if (sectionTextHash(showingText) !== args.expectedHash) {
        return {
          applied: false,
          showing: "original" as const,
          message: "正文已变化，请刷新后重试。",
        };
      }
      const version = await loadDeslopVersion(
        ctx,
        "reading_book",
        book.id,
        args.sectionIndex,
      );
      if (
        version &&
        version.desloppedText.trim() &&
        versionMatchesShowing(version, showingText)
      ) {
        const nextShowing: DeslopShowing =
          version.showing === "deslopped" ? "original" : "deslopped";
        await spliceReadingBookSection(
          ctx,
          book,
          args.sectionIndex,
          start,
          end,
          nextShowing === "deslopped"
            ? version.desloppedText
            : version.originalText,
        );
        await upsertDeslopVersion(ctx, {
          scope: "reading_book",
          targetId: book.id,
          sectionIndex: args.sectionIndex,
          novelId: book.novelId,
          thread: book.thread,
          originalText: version.originalText,
          desloppedText: version.desloppedText,
          showing: nextShowing,
        });
        ctx.invalidateQueries();
        return { applied: true, showing: nextShowing, message: "" };
      }
      const info = infos[args.sectionIndex];
      const idea = (info?.instruction ?? "").trim();
      const instruction =
        info?.kind === "continue"
          ? idea
            ? continueInstruction(idea, classifyUserInput(idea))
            : CONTINUE_INSTRUCTION
          : idea;
      const result = await deslopStorySection(ctx, {
        novelId: book.novelId,
        thread: book.thread,
        draftText: showingText,
        instruction,
        inputKind: classifyUserInput(idea),
        previousText: book.content.slice(0, start),
      });
      if (!result.applied) {
        return {
          applied: false,
          showing: "original" as const,
          message: result.message,
        };
      }
      await spliceReadingBookSection(
        ctx,
        book,
        args.sectionIndex,
        start,
        end,
        result.text,
      );
      await upsertDeslopVersion(ctx, {
        scope: "reading_book",
        targetId: book.id,
        sectionIndex: args.sectionIndex,
        novelId: book.novelId,
        thread: book.thread,
        originalText: showingText,
        desloppedText: result.text,
        showing: "deslopped",
        review: result.review,
      });
      ctx.invalidateQueries();
      return { applied: true, showing: "deslopped" as const, message: "" };
    },
  }),
};
