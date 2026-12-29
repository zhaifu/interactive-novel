// The ONE client pipeline driver, shared by every writing path —
// 生成 (composer send), 续写 (under a turn and in 阅读）, and 多轮续写
// (the queue loop) — so a fix to interruption handling lands on all
// four at once instead of drifting between copies (chat.tsx and
// reading.tsx each used to carry their own driver, and both deleted
// the whole run on any step failure: one timed-out call discarded
// every finished step and the user restarted from zero).
//
// Resilience contract:
// - Each step that fails transiently (timeout / inference error /
//   lost response) is retried ONCE in place, on the same run,
//   before anything surfaces. Server steps are idempotent where a
//   lost response could double-pay (write returns the stored
//   draft, finish treats an already-landed run as success).
// - A step that still fails throws PipelineFailure carrying the
//   runId; the run is NOT cancelled. The caller keeps it resumable
//   （继续本轮 / queue round keeps its run) and drivePipeline with
//   resume re-enters at the stage the server says the run stands
//   at — finished steps are never redone.
// - Only the user's own 停止/暂停/清掉 (GenerationHalt) abandons a
//   run, and the caller decides that; 重试本步 resumes the same run.

import { api } from "./api";
import { generationEnded, generationStarted } from "./chat-place";
import {
  haltKind,
  type GenerationStatusController,
  type GenStage,
} from "./generation-status";

export class PipelineFailure extends Error {
  readonly runId: number;
  readonly stage: GenStage;
  constructor(runId: number, stage: GenStage, cause: unknown) {
    super(
      cause instanceof Error && cause.message
        ? cause.message
        : "生成中断，可继续本轮。",
    );
    this.runId = runId;
    this.stage = stage;
  }
}

export function pipelineFailure(e: unknown): PipelineFailure | null {
  return e instanceof PipelineFailure ? e : null;
}

// The 5400-char landing-floor error (the red banner): the short
// draft is stored on its run, so the banner can offer「允许显示」
// to land that exact text (drivePipeline with allowShort).
export function isShortDraftError(message: string): boolean {
  return message.includes("5400 字落库下限");
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => window.setTimeout(resolve, ms));

// One pipeline step with a single in-place retry on transient
// failure. A user halt is never retried.
async function stepWithRetry<T>(
  generation: GenerationStatusController,
  runId: number,
  stage: GenStage,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await generation.step(stage, fn);
  } catch (e) {
    if (haltKind(e)) throw e;
    // The short-draft floor error is deterministic, not transient:
    // the draft is already stored on the run and the red banner's
    // 「允许显示」lands it. Retrying the step here only re-entered
    // the write step (2026-12-29 incident).
    if (e instanceof Error && isShortDraftError(e.message)) {
      throw new PipelineFailure(runId, stage, e);
    }
    await sleep(800);
    try {
      return await generation.step(stage, fn);
    } catch (e2) {
      if (haltKind(e2)) throw e2;
      throw new PipelineFailure(runId, stage, e2);
    }
  }
}

export async function drivePipeline(
  generation: GenerationStatusController,
  runId: number,
  opts: { resume?: boolean; allowShort?: boolean; onFinished?: () => void } = {},
): Promise<"finished"> {
  // Hold the backfill gate for the whole run so background summary
  // folds never compete with this generation (see chat-place.ts).
  generationStarted();
  try {
    // Where to enter: a fresh run starts at 写作； a resume asks the
    // server where the run actually stands (a step may have landed
    // after the client gave up on it) and re-enters there.
    let entry: "write" | "finish" = "write";
    if (opts.resume) {
      const state = await stepWithRetry(generation, runId, "prepare", () =>
        api.generationRunState({ runId }),
      );
      if (!state.exists) {
        throw new PipelineFailure(
          runId,
          "prepare",
          new Error("本轮已不存在，请重新发送。"),
        );
      }
      // A run stored before deslop became optional may still
      // report the old deslop stage; its draft simply lands.
      // A stored SHORT draft reports stage "write" so 继续本轮
      // re-runs repair/补写 on it instead of dead-looping into
      // the finish floor (2026-12-29 run 441).
      entry = state.stage === "write" ? "write" : "finish";
      // 允许显示 means land the stored short draft — it must
      // never re-enter the write step and generate again (the
      // banner now calls landShortDraft directly; this guards
      // any other caller). With a stored draft it goes straight
      // to finish even though the stage says write; with none
      // there is nothing to allow.
      if (opts.allowShort) {
        if (state.chars <= 0) {
          throw new PipelineFailure(
            runId,
            "prepare",
            new Error("短稿不存在，无法允许显示。本次没有重新生成。"),
          );
        }
        entry = "finish";
      }
    }

    // Single-pass pipeline (2026-12-26; deslop optional since
    // 2026-12-29): ONE writing call (6000 chars hard target,
    // 5400 hard floor; a draft under it gets补写 inside the
    // write step, up to 3 passes, expand drafts included,
    // then an explicit error), then land immediately — the draft
    // shows as-is, no automatic deslop wait. Each landed
    // section's「去AI化」button runs Studio 07 afterwards only if
    // tapped. 生成/续写/多轮 all drive this same pipeline.
    if (entry === "write") {
      await stepWithRetry(generation, runId, "write", () =>
        api.writeGeneration({ runId, allowShort: opts.allowShort }),
      );
    }
    await stepWithRetry(generation, runId, "finish", () =>
      api.finishGeneration({ runId, allowShort: opts.allowShort }),
    );
    opts.onFinished?.();
    return "finished";
  } finally {
    generationEnded();
  }
}

// startGeneration under the halt/timeout race, with one in-place
// retry on transient failure. If an attempt is abandoned mid-call
// the server may still insert its run a moment later; that late run
// is deleted the instant it appears so it can never land prose.
export async function startRunWithRetry(
  generation: GenerationStatusController,
  args: Parameters<typeof api.startGeneration>[0],
): Promise<{ runId: number }> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let started: Promise<{ runId: number }> | null = null;
    try {
      return await generation.step("prepare", () => {
        started = api.startGeneration(args);
        return started;
      });
    } catch (e) {
      if (started) {
        void (started as Promise<{ runId: number }>)
          .then(({ runId }) => api.cancelGeneration({ runId }))
          .catch(() => undefined);
      }
      if (haltKind(e)) throw e;
      lastError = e;
      if (attempt === 0) await sleep(800);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("生成启动失败，请重试。");
}
