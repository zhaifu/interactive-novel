// Multi-round continuation queue: persistent round order and state only.
// Generation itself is deliberately not reimplemented here — the client
// loop claims one round, feeds its exact content to the ordinary
// startGeneration continuation ("" becomes the existing empty-input
// 续写), drives the unchanged write/finish pipeline (deslop optional per landed section), then
// records where that round landed before claiming the next one.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq } from "drizzle-orm";
import { bookFilter, currentNovelMeta } from "./books";
import * as schema from "./schema";

type Thread = "main" | "ntr";
type RoundRow = typeof schema.continuationRounds.$inferSelect;
type MessageRow = typeof schema.messages.$inferSelect;

const threadInput = z.enum(["main", "ntr"]);
const roundContent = z.string().trim().max(12000);

const roundShape = z.object({
  id: z.number().int(),
  targetMessageId: z.number().int(),
  position: z.number().int(),
  content: z.string(),
  status: z.enum(["pending", "running", "paused", "failed", "done"]),
  runId: z.number().int().nullable(),
  beforeLength: z.number().int().nullable(),
  afterLength: z.number().int().nullable(),
  undoStepId: z.number().int().nullable(),
  error: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
});

function serializeRound(row: RoundRow) {
  return {
    id: row.id,
    targetMessageId: row.targetMessageId,
    position: row.position,
    content: row.content,
    status: row.status,
    runId: row.runId,
    beforeLength: row.beforeLength,
    afterLength: row.afterLength,
    undoStepId: row.undoStepId,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

// A queue can only ever name one live assistant turn in the current book
// and the requested branch. This check is repeated by every action, so a
// stale id from another book, the other thread, or an archived
// conversation cannot be read or run through the queue.
async function loadTarget(
  ctx: Ctx,
  thread: Thread,
  targetMessageId: number,
): Promise<{ bookId: number | null; message: MessageRow }> {
  const db = ctx.db<typeof schema>();
  const current = await currentNovelMeta(ctx);
  const rows = await db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, targetMessageId))
    .limit(1);
  const message = rows[0];
  if (
    !message ||
    message.role !== "assistant" ||
    message.thread !== thread ||
    message.archiveId != null ||
    (message.novelId != null && message.novelId !== (current?.id ?? null))
  ) {
    throw new Error("没有可续写的正文。");
  }
  return { bookId: current?.id ?? message.novelId ?? null, message };
}

async function listRounds(
  ctx: Ctx,
  bookId: number | null,
  thread: Thread,
  targetMessageId: number,
): Promise<RoundRow[]> {
  const db = ctx.db<typeof schema>();
  return db
    .select()
    .from(schema.continuationRounds)
    .where(
      and(
        bookFilter(schema.continuationRounds.novelId, bookId, false),
        eq(schema.continuationRounds.thread, thread),
        eq(schema.continuationRounds.targetMessageId, targetMessageId),
      ),
    )
    .orderBy(
      asc(schema.continuationRounds.position),
      asc(schema.continuationRounds.id),
    );
}

async function roundById(ctx: Ctx, id: number): Promise<RoundRow | undefined> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.continuationRounds)
    .where(eq(schema.continuationRounds.id, id))
    .limit(1);
  return rows[0];
}

async function loadRound(
  ctx: Ctx,
  id: number,
): Promise<{ bookId: number | null; message: MessageRow; round: RoundRow }> {
  const current = await currentNovelMeta(ctx);
  const round = await roundById(ctx, id);
  if (!round || round.novelId !== (current?.id ?? null)) {
    throw new Error("这一轮不存在。");
  }
  const target = await loadTarget(ctx, round.thread, round.targetMessageId);
  return { ...target, round };
}

function expectedRestoreText(content: string): string {
  const text = content.trim();
  return text && !/^续写[。.!！\s]*$/.test(text) ? text : "";
}

// finishGeneration records the ordinary continuation undo step in the
// same batch as the appended prose. Matching that step by its frozen
// pre-continuation length and steering text proves this exact round is
// the text now at the end of the target; it also lets a reload reconcile
// "prose finished, queue update interrupted" without writing it twice.
async function markDoneIfLanded(
  ctx: Ctx,
  round: RoundRow,
  message: MessageRow,
): Promise<RoundRow | null> {
  if (round.status === "done") return round;
  if (
    round.beforeLength == null ||
    message.content.length <= round.beforeLength
  ) {
    return null;
  }
  const db = ctx.db<typeof schema>();
  const steps = await db
    .select()
    .from(schema.undoSteps)
    .where(
      and(
        bookFilter(schema.undoSteps.novelId, round.novelId, true),
        eq(schema.undoSteps.thread, round.thread),
        eq(schema.undoSteps.kind, "continue"),
        eq(schema.undoSteps.assistantMessageId, round.targetMessageId),
      ),
    )
    .orderBy(desc(schema.undoSteps.id))
    .limit(20);
  const step = steps.find(
    (s) =>
      s.prevContent?.length === round.beforeLength &&
      s.restoreText === expectedRestoreText(round.content),
  );
  if (!step) return null;
  const now = new Date();
  await db
    .update(schema.continuationRounds)
    .set({
      status: "done",
      afterLength: message.content.length,
      undoStepId: step.id,
      error: "",
      updatedAt: now,
      completedAt: now,
    })
    .where(eq(schema.continuationRounds.id, round.id));
  return (await roundById(ctx, round.id)) ?? null;
}

async function claimRound(
  ctx: Ctx,
  round: RoundRow,
  message: MessageRow,
): Promise<RoundRow> {
  const db = ctx.db<typeof schema>();
  // An attached run that still exists is this round's interrupted
  // generation: keep it (and its frozen beforeLength) so the client
  // resumes the pipeline from the step that broke. Only a round
  // with no live run starts fresh.
  let keepRunId: number | null = null;
  if (round.runId != null) {
    const runs = await db
      .select({ id: schema.genRuns.id })
      .from(schema.genRuns)
      .where(eq(schema.genRuns.id, round.runId))
      .limit(1);
    if (runs[0]) keepRunId = round.runId;
  }
  await db
    .update(schema.continuationRounds)
    .set({
      status: "running",
      runId: keepRunId,
      beforeLength:
        keepRunId != null && round.beforeLength != null
          ? round.beforeLength
          : message.content.length,
      afterLength: null,
      undoStepId: null,
      error: "",
      updatedAt: new Date(),
      completedAt: null,
    })
    .where(eq(schema.continuationRounds.id, round.id));
  const claimed = await roundById(ctx, round.id);
  if (!claimed) throw new Error("这一轮不存在。");
  return claimed;
}

export const continuationQueueActions = {
  listContinuationQueue: defineAction({
    description:
      "Lists the persistent multi-round continuation queue for one live assistant turn in the current book and branch, in round order.",
    request: z.object({
      thread: threadInput,
      targetMessageId: z.number().int().positive(),
    }),
    response: z.object({ rounds: z.array(roundShape) }),
    async handler(ctx, args) {
      const { bookId } = await loadTarget(
        ctx,
        args.thread,
        args.targetMessageId,
      );
      const rounds = await listRounds(
        ctx,
        bookId,
        args.thread,
        args.targetMessageId,
      );
      return { rounds: rounds.map(serializeRound) };
    },
  }),

  addContinuationRound: defineAction({
    description:
      "Adds one round to the end of a turn's continuation queue, where empty content means the existing empty-input continuation and filled content is that round's exact plot input.",
    request: z.object({
      thread: threadInput,
      targetMessageId: z.number().int().positive(),
      content: roundContent,
    }),
    response: z.object({ round: roundShape }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const { bookId } = await loadTarget(
        ctx,
        args.thread,
        args.targetMessageId,
      );
      const rounds = await listRounds(
        ctx,
        bookId,
        args.thread,
        args.targetMessageId,
      );
      const now = new Date();
      const inserted = await db
        .insert(schema.continuationRounds)
        .values({
          novelId: bookId,
          thread: args.thread,
          targetMessageId: args.targetMessageId,
          position: Math.max(0, ...rounds.map((r) => r.position)) + 1,
          content: args.content,
          status: "pending",
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      const round = inserted[0];
      if (!round) throw new Error("添加失败，请重试。");
      ctx.invalidateQueries();
      return { round: serializeRound(round) };
    },
  }),

  updateContinuationRound: defineAction({
    description:
      "Edits the exact input of one continuation round that has not produced prose yet.",
    request: z.object({
      id: z.number().int().positive(),
      content: roundContent,
    }),
    response: z.object({ round: roundShape }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const { round } = await loadRound(ctx, args.id);
      if (!["pending", "paused", "failed"].includes(round.status)) {
        throw new Error("这一轮已经不能修改。");
      }
      await db
        .update(schema.continuationRounds)
        .set({
          content: args.content,
          status: round.status === "paused" ? "paused" : "pending",
          runId: null,
          beforeLength: null,
          afterLength: null,
          undoStepId: null,
          error: "",
          updatedAt: new Date(),
          completedAt: null,
        })
        .where(eq(schema.continuationRounds.id, round.id));
      const updated = await roundById(ctx, round.id);
      if (!updated) throw new Error("这一轮不存在。");
      ctx.invalidateQueries();
      return { round: serializeRound(updated) };
    },
  }),

  deleteContinuationRound: defineAction({
    description:
      "Deletes one continuation round that has not produced prose yet.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const { round } = await loadRound(ctx, args.id);
      if (!["pending", "paused", "failed"].includes(round.status)) {
        throw new Error("这一轮已经不能删除。");
      }
      await db
        .delete(schema.continuationRounds)
        .where(eq(schema.continuationRounds.id, round.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  claimContinuationRound: defineAction({
    description:
      "Claims the first unfinished round of one turn's continuation queue in order, reconciling an interrupted finished round from its stored undo step before any new generation can start.",
    request: z.object({
      thread: threadInput,
      targetMessageId: z.number().int().positive(),
      recoverRunning: z.boolean().default(false),
    }),
    response: z.object({ round: roundShape.nullable() }),
    async handler(ctx, args) {
      const { bookId, message } = await loadTarget(
        ctx,
        args.thread,
        args.targetMessageId,
      );
      let rounds = await listRounds(
        ctx,
        bookId,
        args.thread,
        args.targetMessageId,
      );
      const running = rounds.find((r) => r.status === "running");
      if (running) {
        const landed = await markDoneIfLanded(ctx, running, message);
        if (landed) {
          rounds = await listRounds(
            ctx,
            bookId,
            args.thread,
            args.targetMessageId,
          );
        } else {
          if (!args.recoverRunning) throw new Error("队列正在生成。");
          // Explicit resume after the page that owned this round went
          // away: claim the same round again, keeping its unfinished
          // run so the pipeline resumes from the broken step.
          const claimed = await claimRound(ctx, running, message);
          ctx.invalidateQueries();
          return { round: serializeRound(claimed) };
        }
      }
      const next = rounds.find((r) => r.status !== "done");
      if (!next) return { round: null };
      const claimed = await claimRound(ctx, next, message);
      ctx.invalidateQueries();
      return { round: serializeRound(claimed) };
    },
  }),

  attachContinuationRun: defineAction({
    description:
      "Attaches the ordinary continuation generation run to its claimed queue round after checking that book, branch, and target turn all match.",
    request: z.object({
      id: z.number().int().positive(),
      runId: z.number().int().positive(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const { round } = await loadRound(ctx, args.id);
      if (round.status !== "running") throw new Error("这一轮不在生成中。");
      const runs = await db
        .select()
        .from(schema.genRuns)
        .where(eq(schema.genRuns.id, args.runId))
        .limit(1);
      const run = runs[0];
      if (
        !run ||
        run.mode !== "continue" ||
        run.novelId !== round.novelId ||
        run.thread !== round.thread ||
        run.targetMessageId !== round.targetMessageId
      ) {
        throw new Error("本轮生成与队列不一致。");
      }
      await db
        .update(schema.continuationRounds)
        .set({
          runId: run.id,
          beforeLength: run.prevContent?.length ?? round.beforeLength,
          updatedAt: new Date(),
        })
        .where(eq(schema.continuationRounds.id, round.id));
      return { ok: true };
    },
  }),

  completeContinuationRound: defineAction({
    description:
      "Marks a claimed continuation round done only after its appended prose and ordinary undo step are both present in storage.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ round: roundShape }),
    async handler(ctx, args) {
      const { message, round } = await loadRound(ctx, args.id);
      if (round.status === "done") return { round: serializeRound(round) };
      if (round.status !== "running") throw new Error("这一轮不在生成中。");
      const done = await markDoneIfLanded(ctx, round, message);
      if (!done) throw new Error("本轮正文尚未落库，请重试。");
      ctx.invalidateQueries();
      return { round: serializeRound(done) };
    },
  }),

  pauseContinuationQueue: defineAction({
    description:
      "Pauses either the interrupted running round or, when the current round has just finished, the next pending round of one turn's queue.",
    request: z.object({
      thread: threadInput,
      targetMessageId: z.number().int().positive(),
      roundId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({ rounds: z.array(roundShape) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const { bookId } = await loadTarget(
        ctx,
        args.thread,
        args.targetMessageId,
      );
      const rounds = await listRounds(
        ctx,
        bookId,
        args.thread,
        args.targetMessageId,
      );
      const firstUnfinished = rounds.find((r) => r.status !== "done");
      const row =
        args.roundId != null
          ? rounds.find((r) => r.id === args.roundId && r.status === "running")
          : firstUnfinished &&
              ["pending", "running"].includes(firstUnfinished.status)
            ? firstUnfinished
            : undefined;
      if (row) {
        await db
          .update(schema.continuationRounds)
          .set({
            status: "paused",
            error: "",
            updatedAt: new Date(),
          })
          .where(eq(schema.continuationRounds.id, row.id));
      }
      ctx.invalidateQueries();
      const refreshed = await listRounds(
        ctx,
        bookId,
        args.thread,
        args.targetMessageId,
      );
      return { rounds: refreshed.map(serializeRound) };
    },
  }),

  failContinuationRound: defineAction({
    description:
      "Records a claimed continuation round's generation failure without changing the target prose or later rounds.",
    request: z.object({
      id: z.number().int().positive(),
      error: z.string().trim().max(500),
    }),
    response: z.object({ round: roundShape }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const { round } = await loadRound(ctx, args.id);
      if (round.status === "running") {
        await db
          .update(schema.continuationRounds)
          .set({
            status: "failed",
            error: args.error || "生成失败，请重试。",
            updatedAt: new Date(),
          })
          .where(eq(schema.continuationRounds.id, round.id));
      }
      const updated = await roundById(ctx, round.id);
      if (!updated) throw new Error("这一轮不存在。");
      ctx.invalidateQueries();
      return { round: serializeRound(updated) };
    },
  }),

  clearGenerationState: defineAction({
    description:
      "Clears one thread's generation state back to idle in the current book: every unfinished generation run and the continuation queue (one turn's when targetMessageId is given, otherwise the thread's), whatever state the rows are in — done, running, paused, failed or stuck. Landed prose, books, names and characters are never touched; an in-flight inference whose run row is deleted here updates nothing and is never finished.",
    request: z.object({
      thread: threadInput,
      targetMessageId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const current = await currentNovelMeta(ctx);
      const bookId = current?.id ?? null;
      // No loadTarget check: clearing must also work when the rows
      // are stuck or their turn is gone. Scope alone (current book
      // + thread, plus the turn when named) bounds what can go.
      await db
        .delete(schema.genRuns)
        .where(
          and(
            bookFilter(schema.genRuns.novelId, bookId, true),
            eq(schema.genRuns.thread, args.thread),
          ),
        );
      await db
        .delete(schema.continuationRounds)
        .where(
          and(
            bookFilter(schema.continuationRounds.novelId, bookId, true),
            eq(schema.continuationRounds.thread, args.thread),
            ...(args.targetMessageId != null
              ? [
                  eq(
                    schema.continuationRounds.targetMessageId,
                    args.targetMessageId,
                  ),
                ]
              : []),
          ),
        );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
};
