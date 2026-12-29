// Generation status control (2026-12-16): which pipeline stage is
// running, for how long, and the buttons that end it — 停止/暂停,
// 清掉, and, once a stage has not changed for 90 seconds, 疑似中断
// with 重试/清掉. The pipeline itself stays where it was (chat.tsx /
// reading.tsx drive the same server actions); this module only
// races each step against the user's halt and a hard per-stage
// timeout, so a stuck step can never load forever. Halting abandons
// the in-flight call on the client at once; the caller then deletes
// the unfinished run server-side, so the late inference result
// updates no row and finishGeneration is never called for it —
// landed prose stays, an unfinished segment never lands half-done.

import { useEffect, useRef, useState } from "react";
import { Loader2, Pause, RotateCcw, Square, Trash2 } from "lucide-react";

// Generation stages only: deslop is optional per landed section
// afterwards and carries its own button state, not this bar.
export type GenStage = "prepare" | "write" | "finish";

const GEN_STAGE_LABEL: Record<GenStage, string> = {
  prepare: "准备",
  write: "写作",
  finish: "落库",
};

// A stage running this long reads 耗时较长 and offers 重试本步/清掉.
// The old flat 90s 疑似中断 fired during perfectly normal writing
// steps (one inference call legitimately runs 2–4 minutes against
// its 280s server deadline), so the user kept being told a healthy
// generation had broken — and tapping 重试 then restarted the whole
// pipeline from zero. The suspicion now sits just before each
// stage's own server deadline, and 重试本步 resumes the same run
// from the current step instead of discarding finished steps.
const SUSPECT_MS: Record<GenStage, number> = {
  prepare: 120_000,
  write: 270_000,
  finish: 60_000,
};
const STAGE_TIMEOUT_MS: Record<GenStage, number> = {
  prepare: 180_000,
  write: 330_000,
  finish: 120_000,
};

type HaltKind = "stop" | "pause" | "clear" | "retry" | "timeout";

export class GenerationHalt extends Error {
  readonly kind: HaltKind;
  constructor(kind: HaltKind) {
    super(kind === "timeout" ? "生成超时" : "已停止");
    this.kind = kind;
  }
}

export function haltKind(e: unknown): HaltKind | null {
  return e instanceof GenerationHalt ? e.kind : null;
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

type Status = { stage: GenStage; startedAt: number; stageStartedAt: number };
type Control = {
  halted: HaltKind | null;
  reject: (e: Error) => void;
  promise: Promise<never>;
};

export function useGenerationStatus() {
  const [status, setStatus] = useState<Status | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const controlRef = useRef<Control | null>(null);

  const active = status != null;
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    // Monotonic: a throttled background interval catches up from
    // the wall clock, and the displayed clock never stalls or goes
    // backwards while a step is in flight.
    const t = window.setInterval(
      () => setNow((prev) => Math.max(Date.now(), prev + 1000)),
      1000,
    );
    return () => window.clearInterval(t);
  }, [active]);

  // A fresh control and clock: at submit, and again on 重试 (the old
  // control is already halted). The total elapsed runs from here;
  // each step resets only the stage clock.
  const begin = () => {
    let reject: (e: Error) => void = () => undefined;
    const promise = new Promise<never>((_resolve, rej) => {
      reject = rej;
    });
    // Halting between steps must not surface as an unhandled
    // rejection; the race in step() still sees it.
    promise.catch(() => undefined);
    controlRef.current = { halted: null, reject, promise };
    const at = Date.now();
    setNow(at);
    setStatus({ stage: "prepare", startedAt: at, stageStartedAt: at });
  };

  const end = () => {
    controlRef.current = null;
    setStatus(null);
  };

  const halt = (kind: HaltKind) => {
    const control = controlRef.current;
    if (!control || control.halted) return;
    control.halted = kind;
    control.reject(new GenerationHalt(kind));
  };

  // One pipeline step: name the stage, then race the call against
  // the user's halt and the stage timeout. The call is a factory so
  // a halt asked for between steps throws before anything new is
  // sent to the server.
  const step = async <T,>(stage: GenStage, fn: () => Promise<T>): Promise<T> => {
    const control = controlRef.current;
    if (control?.halted) throw new GenerationHalt(control.halted);
    const at = Date.now();
    setNow(at);
    setStatus((prev) =>
      prev
        ? { ...prev, stage, stageStartedAt: at }
        : { stage, startedAt: at, stageStartedAt: at },
    );
    let timer: number | undefined;
    const timeout = new Promise<never>((_resolve, rej) => {
      timer = window.setTimeout(
        () => rej(new GenerationHalt("timeout")),
        STAGE_TIMEOUT_MS[stage],
      );
    });
    try {
      return await Promise.race([
        fn(),
        timeout,
        ...(control ? [control.promise] : []),
      ]);
    } finally {
      window.clearTimeout(timer);
    }
  };

  return {
    status,
    suspected:
      status != null && now - status.stageStartedAt >= SUSPECT_MS[status.stage],
    elapsed: status ? formatElapsed(now - status.startedAt) : "0:00",
    begin,
    end,
    halt,
    step,
  };
}

export type GenerationStatusController = ReturnType<typeof useGenerationStatus>;

// The always-visible status line above the composer: short status
// and button names only. Normal: 暂停 (queue) or 停止, plus 清掉.
// 疑似中断: 重试 plus 清掉. 落库 is seconds of plain storage, so
// 停止/暂停 waits it out instead of racing the save; a 落库 stuck
// past 90s still gets 重试/清掉.
export function GenerationStatusBar({
  generation,
  queue = false,
}: {
  generation: GenerationStatusController;
  queue?: boolean;
}) {
  const { status, suspected, elapsed } = generation;
  if (!status) return null;
  const button =
    "inline-flex min-h-9 shrink-0 items-center gap-1 rounded-full border border-[var(--border)] px-3 text-xs text-[var(--text)] disabled:opacity-50";
  return (
    <div
      role="status"
      aria-label="生成状态"
      className="mb-2 flex shrink-0 flex-wrap items-center gap-2 rounded-full bg-[var(--surface)] py-1 pr-1 pl-3.5 shadow-[var(--shadow-soft)]"
    >
      <span
        className={`flex min-w-0 flex-1 items-center gap-2 text-xs whitespace-nowrap ${
          suspected ? "text-[var(--danger)]" : "text-[var(--dim)]"
        }`}
      >
        {!suspected && <Loader2 className="h-4 w-4 shrink-0 animate-spin" />}
        {suspected ? "耗时较长 · " : ""}
        {GEN_STAGE_LABEL[status.stage]} · {elapsed}
      </span>
      {suspected ? (
        <button
          type="button"
          aria-label="重试本步"
          onClick={() => generation.halt("retry")}
          className={button}
        >
          <RotateCcw className="h-4 w-4" strokeWidth={1.7} />
          重试本步
        </button>
      ) : queue ? (
        <button
          type="button"
          aria-label="暂停生成"
          disabled={status.stage === "finish"}
          onClick={() => generation.halt("pause")}
          className={button}
        >
          <Pause className="h-4 w-4" strokeWidth={1.7} />
          暂停
        </button>
      ) : (
        <button
          type="button"
          aria-label="停止生成"
          disabled={status.stage === "finish"}
          onClick={() => generation.halt("stop")}
          className={button}
        >
          <Square className="h-4 w-4" strokeWidth={1.7} />
          停止
        </button>
      )}
      <button
        type="button"
        aria-label="清掉生成状态"
        onClick={() => generation.halt("clear")}
        className={`${button} text-[var(--danger)]`}
      >
        <Trash2 className="h-4 w-4" strokeWidth={1.7} />
        清掉
      </button>
    </div>
  );
}
