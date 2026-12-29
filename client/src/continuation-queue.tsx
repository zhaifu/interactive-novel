// Multi-round continuation: the persistent queue panel and the small loop
// around the ordinary continuation pipeline. A round is claimed from
// storage, its exact content is fed to startGeneration in continue mode
// (empty content uses the existing empty-input 续写), chat.tsx drives the
// unchanged write/finish steps (deslop optional per landed section), and only after the server
// confirms the prose and undo step landed does the loop claim the next
// round. No generation rules live here.

import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
ChevronDown,
Loader2,
Pause,
Pencil,
Play,
Plus,
Trash2,
} from "lucide-react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";
import { errText } from "./download";
import {
  generationEnded,
  generationStarted,
  type Thread,
} from "./chat-place";
import {
haltKind,
type GenerationStatusController,
} from "./generation-status";

const FIELDS = actionFields<typeof Actions>();

type ContinuationRound =
  ApiResponse<typeof api, "listContinuationQueue">["rounds"][number];
export type PipelineResult = "finished";
export type StartGenerationArgs = Parameters<typeof api.startGeneration>[0];

const STATUS_LABEL: Record<ContinuationRound["status"], string> = {
  pending: "待写",
  running: "生成中",
  paused: "已暂停",
  failed: "失败",
  done: "完成",
};

export function useContinuationQueue({
  bookId,
  thread,
  targetId,
  generation,
  startRun,
  runPipeline,
  onRoundFinished,
  onError,
}: {
  bookId: number | null;
  thread: Thread;
  targetId: number | null;
  // Stage/timer/halt control shared with the chat status bar
  // (generation-status.tsx); startRun is chat.tsx's raced
  // startGeneration, which cancels a run that lands after a halt.
  generation: GenerationStatusController;
  startRun: (args: StartGenerationArgs) => Promise<{ runId: number }>;
  runPipeline: (
    runId: number,
    opts?: { resume?: boolean },
  ) => Promise<PipelineResult>;
  onRoundFinished: () => Promise<void>;
  // failure carries the failed round + its kept run so the chat
  // banner's「允许显示」can land a short round and complete it.
  onError: (
    message: string,
    failure?: { runId: number; roundId: number },
  ) => void;
}) {
  const queryClient = useQueryClient();
  const [runningTargetId, setRunningTargetId] = useState<number | null>(null);
  const runningRef = useRef(false);
  const runningIdRef = useRef<number | null>(null);

  const queueKey = (id: number) =>
    ["continuationQueue", bookId, thread, id] as const;

  const query = useQuery({
    queryKey: ["continuationQueue", bookId, thread, targetId],
    queryFn: async () => {
      if (targetId == null) return { rounds: [] as ContinuationRound[] };
      return api.listContinuationQueue({ thread, targetMessageId: targetId });
    },
    enabled: targetId != null,
  });

  const refresh = async (id: number) => {
    const data = await api.listContinuationQueue({
      thread,
      targetMessageId: id,
    });
    queryClient.setQueryData(queueKey(id), data);
    return data;
  };

  const addRound = async (id: number, content: string) => {
    await api.addContinuationRound({
      thread,
      targetMessageId: id,
      content: content.trim(),
    });
    await refresh(id);
  };

  const updateRound = async (id: number, roundId: number, content: string) => {
    await api.updateContinuationRound({ id: roundId, content: content.trim() });
    await refresh(id);
  };

  const deleteRound = async (id: number, roundId: number) => {
    await api.deleteContinuationRound({ id: roundId });
    await refresh(id);
  };

  // 暂停 and 清掉 act at once, mid-step: the halt abandons the
  // in-flight call (generation-status.tsx), the loop below deletes
  // the unfinished run and then pauses the round or clears the
  // queue, so landed rounds stay and no half segment ever lands.
  const pause = () => {
    if (runningRef.current) generation.halt("pause");
  };

  const clear = async (id: number) => {
    if (runningRef.current && runningIdRef.current === id) {
      generation.halt("clear");
      return;
    }
    // Idle, done, paused, failed or stuck after a reload: one tap
    // deletes the queue and the thread's unfinished runs.
    await api.clearGenerationState({ thread, targetMessageId: id });
    await refresh(id);
  };

  const start = async (id: number, participantNames: string[]) => {
    if (runningRef.current) return;
    let failureInfo: { runId: number; roundId: number } | undefined;
    runningRef.current = true;
    runningIdRef.current = id;
    setRunningTargetId(id);
    onError("");
    // Hold the backfill gate for the WHOLE queue loop, not just each
    // round's pipeline (drivePipeline brackets itself per round):
    // between rounds the gate used to open, the summary backfill
    // woke within its 1.5s poll and started folding inference calls
    // that then competed with the next round's writing — the second
    // round added to a queue was the one that stalled or failed
    // while the first, started from idle, had run clean.
    generationStarted();
    try {
      generation.begin();
      // A running row with no local loop belongs to a page that went
      // away. The server first reconciles it if its prose already
      // landed; only an unfinished run is explicitly recovered.
      const initial = await refresh(id);
      let recoverRunning = initial.rounds.some((r) => r.status === "running");

      // The outer loop exists for 重试 on a stuck claim: the inner
      // loop's halt lands here, the clock and control start fresh,
      // and the running row is reconciled or reclaimed, never
      // written twice.
      while (true) {
        try {
          while (true) {
            const { round } = await generation.step("prepare", () =>
              api.claimContinuationRound({
                thread,
                targetMessageId: id,
                recoverRunning,
              }),
            );
            recoverRunning = false;
            if (!round) {
              // A round added while the previous one was finishing
              // (after the claim that just came back empty) must
              // still be picked up by this loop instead of sitting
              // pending until the user finds 继续 again.
              const latest = await refresh(id);
              if (latest.rounds.some((r) => r.status === "pending")) {
                continue;
              }
              return;
            }
            await refresh(id);

            // One round, resumed in place: a round that already has
            // an unfinished run attached (interrupted, paused, or
            // failed last time) re-enters that run's pipeline at the
            // broken step — finished steps are never redone and the
            // round never restarts from zero. 重试本步 does the same;
            // only 清掉 discards the run.
            let outcome: "finished" | "paused" | "cleared";
            let runId: number | null = round.runId;
            let resume = runId != null;
            while (true) {
              try {
                if (runId == null) {
                  const content = round.content.trim();
                  const started = await startRun({
                    thread,
                    // Exactly the ordinary 续写 button's reading of the box:
                    // empty (or just 续写) is undirected; anything else is the
                    // round's own input, classified server-side as before.
                    content:
                      content && !/^续写[。.!！\s]*$/.test(content)
                        ? content
                        : "续写",
                    participantNames,
                    mode: "continue",
                    targetMessageId: id,
                  });
                  runId = started.runId;
                  resume = false;
                  await generation.step("prepare", () =>
                    api.attachContinuationRun({
                      id: round.id,
                      runId: started.runId,
                    }),
                  );
                }
                await runPipeline(runId, { resume });
                outcome = "finished";
                break;
              } catch (e) {
                const kind = haltKind(e);
                if (kind === "retry") {
                  const landed = await api
                    .completeContinuationRound({ id: round.id })
                    .then(() => true)
                    .catch(() => false);
                  if (landed) {
                    outcome = "finished";
                    break;
                  }
                  generation.begin();
                  resume = runId != null;
                  continue;
                }
                if (kind === "pause" || kind === "stop") {
                  outcome = "paused";
                  break;
                }
                if (kind === "clear") {
                  outcome = "cleared";
                  break;
                }
                // Failure or hard timeout: the round keeps its exact
                // input as 失败, so 继续 runs it again as written.
                await api
                  .failContinuationRound({
                    id: round.id,
                    error: errText(e).slice(0, 500),
                  })
                  .catch(() => undefined);
                if (runId != null) {
                  failureInfo = { runId, roundId: round.id };
                }
                throw e;
              }
            }

            if (outcome === "paused") {
              await api.pauseContinuationQueue({
                thread,
                targetMessageId: id,
                roundId: round.id,
              });
              return;
            }
            if (outcome === "cleared") {
              await api.clearGenerationState({ thread, targetMessageId: id });
              return;
            }

            // The prose is already finished at this point. Retry only the
            // queue bookkeeping; never mark the round failed or generate it
            // again because this small update hit a transient error. If it
            // still cannot land, the running row is reconciled from the
            // stored undo step on the next explicit resume.
            let completed = false;
            let completeError: unknown = null;
            for (let attempt = 0; attempt < 3 && !completed; attempt++) {
              try {
                await api.completeContinuationRound({ id: round.id });
                completed = true;
              } catch (e) {
                completeError = e;
                if (attempt < 2) {
                  await new Promise((resolve) => setTimeout(resolve, 600));
                }
              }
            }
            if (!completed) throw completeError;

            await onRoundFinished();
            await refresh(id);
            // A halt asked for during the bookkeeping throws at the
            // next claim, before anything new is sent.
          }
        } catch (e) {
          const kind = haltKind(e);
          if (kind === "retry") {
            generation.begin();
            recoverRunning = true;
            continue;
          }
          if (kind === "pause" || kind === "stop") {
            await api
              .pauseContinuationQueue({
                thread,
                targetMessageId: id,
                roundId: null,
              })
              .catch(() => undefined);
            return;
          }
          if (kind === "clear") {
            await api
              .clearGenerationState({ thread, targetMessageId: id })
              .catch(() => undefined);
            return;
          }
          throw e;
        }
      }
    } catch (e) {
      onError(errText(e), failureInfo);
    } finally {
      generationEnded();
      runningRef.current = false;
      runningIdRef.current = null;
      setRunningTargetId(null);
      generation.end();
      await refresh(id).catch(() => undefined);
    }
  };

  return {
    query,
    runningTargetId,
    addRound,
    updateRound,
    deleteRound,
    pause,
    clear,
    start,
  };
}

type ContinuationQueueController = ReturnType<
  typeof useContinuationQueue
>;

export function ContinuationQueuePanel({
  thread,
  targetId,
  controller,
  participantNames,
  otherBusy,
  onClose,
}: {
  thread: Thread;
  targetId: number;
  controller: ContinuationQueueController;
  participantNames: string[];
  otherBusy: boolean;
  onClose: () => void;
}) {
  const [newContent, setNewContent] = useState("");
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editContent, setEditContent] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");

  const rounds = controller.query.data?.rounds ?? [];
  const unfinished = rounds.some((r) => r.status !== "done");
  const runningThis = controller.runningTargetId === targetId;
  const runningOther =
    controller.runningTargetId != null && controller.runningTargetId !== targetId;
  const accentButton =
    thread === "ntr"
      ? "bg-[var(--vermilion)] text-[var(--on-vermilion)]"
      : "bg-[var(--accent)] text-[var(--on-accent)]";
  const ghostButton =
    "inline-flex min-h-9 items-center gap-1 rounded-full border border-[var(--border)] px-3 text-xs text-[var(--text)] disabled:opacity-50";
  const inputClass =
    "w-full resize-y rounded-[var(--radius)] border-none px-3 py-2 text-base leading-6 text-[var(--text)] shadow-none outline-none placeholder:text-[var(--dim)] focus:outline-none focus:ring-0 focus-visible:outline-none";

  const operate = async (key: string, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section
      aria-label="多轮续写"
      className="mb-2 max-h-[540px] min-h-0 overflow-y-auto rounded-[24px] bg-[var(--surface)] p-3 shadow-[var(--shadow-soft)]"
    >
      <div className="sticky top-0 z-10 -mx-3 -mt-3 flex min-h-10 flex-wrap items-center gap-2 bg-[var(--surface)] px-3 pt-3 pb-1">
        <h2 className="text-sm font-medium text-[var(--text)]">多轮续写</h2>
        {rounds.length > 0 && (
          <span className="text-xs text-[var(--dim)]">{rounds.length} 轮</span>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          {runningThis ? (
            <button
              type="button"
              aria-label="暂停多轮续写"
              onClick={controller.pause}
              className={ghostButton}
            >
              <Pause className="h-4 w-4" strokeWidth={1.7} />
              暂停
            </button>
          ) : unfinished ? (
            <button
              type="button"
              aria-label="开始多轮续写"
              disabled={otherBusy || runningOther || busy != null}
              onClick={() => {
                setError("");
                void controller.start(targetId, [...participantNames]);
              }}
              className={`inline-flex min-h-9 items-center gap-1 rounded-full px-3.5 text-xs font-medium disabled:opacity-50 ${accentButton}`}
            >
              <Play className="h-4 w-4" strokeWidth={1.7} />
              {rounds.some((r) => r.status !== "pending") ? "继续" : "开始"}
            </button>
          ) : null}
          {rounds.length > 0 && (
            <button
              type="button"
              aria-label="清掉多轮队列"
              disabled={busy != null || runningOther}
              onClick={() =>
                runningThis
                  ? void controller.clear(targetId)
                  : void operate("clear", async () => {
                      await controller.clear(targetId);
                      setEditingId(null);
                      setConfirmDeleteId(null);
                    })
              }
              className={`${ghostButton} text-[var(--danger)]`}
            >
              {busy === "clear" ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Trash2 className="h-4 w-4" strokeWidth={1.7} />
              )}
              清掉
            </button>
          )}
          <button
            type="button"
            aria-label="收起多轮续写"
            onClick={onClose}
            className="inline-flex min-h-9 items-center gap-0.5 rounded-full px-2 text-xs text-[var(--dim)]"
          >
            <ChevronDown className="h-4 w-4" strokeWidth={1.7} />
            收起
          </button>
        </div>
      </div>

      {controller.query.isPending ? (
        <p className="py-3 text-sm text-[var(--dim)]">加载中…</p>
      ) : controller.query.isError ? (
        <p className="py-3 text-sm text-[var(--danger)]">
          加载失败，
          <button
            type="button"
            className="underline"
            onClick={() => void controller.query.refetch()}
          >
            点此重试
          </button>
        </p>
      ) : rounds.length > 0 ? (
        <ol className="space-y-2 pt-1">
          {rounds.map((round, index) => {
            const unrun = ["pending", "paused", "failed"].includes(round.status);
            const editing = editingId === round.id;
            return (
              <li key={round.id} className="rounded-[18px] bg-[var(--bg)] p-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--dim)]">
                  <span className="font-medium text-[var(--text)]">
                    第 {index + 1} 轮
                  </span>
                  <span>
                    {runningThis && round.status === "running"
                      ? "生成中"
                      : STATUS_LABEL[round.status]}
                  </span>
                  {round.status === "running" && runningThis && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  )}
                </div>

                {editing ? (
                  <div className="pt-2">
                    <label
                      htmlFor={`continuation-round-${round.id}`}
                      className="sr-only"
                    >
                      第 {index + 1} 轮剧情
                    </label>
                    <textarea
                      id={`continuation-round-${round.id}`}
                      {...FIELDS.updateContinuationRound.content}
                      rows={3}
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                      placeholder="本轮剧情"
                      className={`${inputClass} bg-[var(--surface)]`}
                    />
                    <div className="flex flex-wrap gap-1.5 pt-2">
                      <button
                        type="button"
                        aria-label={`保存第 ${index + 1} 轮`}
                        disabled={busy != null}
                        onClick={() =>
                          void operate(`edit-${round.id}`, async () => {
                            await controller.updateRound(
                              targetId,
                              round.id,
                              editContent,
                            );
                            setEditingId(null);
                          })
                        }
                        className={`inline-flex min-h-9 items-center rounded-full px-3.5 text-xs font-medium disabled:opacity-50 ${accentButton}`}
                      >
                        {busy === `edit-${round.id}` ? "保存中…" : "保存"}
                      </button>
                      <button
                        type="button"
                        aria-label={`取消编辑第 ${index + 1} 轮`}
                        disabled={busy != null}
                        onClick={() => setEditingId(null)}
                        className={ghostButton}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <p className="pt-1.5 text-sm leading-6 whitespace-pre-wrap text-[var(--text)]">
                      {round.content || "自主续写"}
                    </p>
                    {round.status === "failed" && round.error && (
                      <p role="alert" className="pt-1 text-xs text-[var(--danger)]">
                        {round.error}
                      </p>
                    )}
                    {unrun && (
                      <div className="flex flex-wrap gap-1.5 pt-2">
                        <button
                          type="button"
                          aria-label={`编辑第 ${index + 1} 轮`}
                          disabled={busy != null}
                          onClick={() => {
                            setEditingId(round.id);
                            setEditContent(round.content);
                            setConfirmDeleteId(null);
                            setError("");
                          }}
                          className={ghostButton}
                        >
                          <Pencil className="h-4 w-4" strokeWidth={1.7} />
                          编辑
                        </button>
                        {confirmDeleteId === round.id ? (
                          <>
                            <button
                              type="button"
                              aria-label={`确认删除第 ${index + 1} 轮`}
                              disabled={busy != null}
                              onClick={() =>
                                void operate(`delete-${round.id}`, async () => {
                                  await controller.deleteRound(targetId, round.id);
                                  setConfirmDeleteId(null);
                                })
                              }
                              className="inline-flex min-h-9 items-center rounded-full bg-[var(--danger)] px-3 text-xs font-medium text-[var(--on-danger)] disabled:opacity-50"
                            >
                              {busy === `delete-${round.id}`
                                ? "删除中…"
                                : "确认删除"}
                            </button>
                            <button
                              type="button"
                              aria-label={`取消删除第 ${index + 1} 轮`}
                              disabled={busy != null}
                              onClick={() => setConfirmDeleteId(null)}
                              className={ghostButton}
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            aria-label={`删除第 ${index + 1} 轮`}
                            disabled={busy != null}
                            onClick={() => setConfirmDeleteId(round.id)}
                            className={`${ghostButton} text-[var(--danger)]`}
                          >
                            <Trash2 className="h-4 w-4" strokeWidth={1.7} />
                            删除
                          </button>
                        )}
                      </div>
                    )}
                  </>
                )}
              </li>
            );
          })}
        </ol>
      ) : null}

      {error && (
        <p role="alert" className="pt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      )}

      <div className="pt-3">
        <label
          htmlFor={`continuation-next-${thread}-${targetId}`}
          className="block pb-1 text-xs text-[var(--dim)]"
        >
          下一轮
        </label>
        <textarea
          id={`continuation-next-${thread}-${targetId}`}
          {...FIELDS.addContinuationRound.content}
          rows={3}
          value={newContent}
          onChange={(e) => setNewContent(e.target.value)}
          placeholder="本轮剧情"
          className={`${inputClass} bg-[var(--bg)]`}
        />
        <button
          type="button"
          aria-label="添加一轮"
          disabled={busy != null || controller.query.isPending}
          onClick={() => {
            if (busy) return;
            // The round's text leaves the box in the same tap, like
            // the composer (chat.tsx takeDraft): it is captured
            // first, the input is emptied at once, and only a failed
            // add puts it back into a still-empty box for a retry.
            const submitted = newContent;
            setNewContent("");
            void operate("add", async () => {
              try {
                await controller.addRound(targetId, submitted);
              } catch (e) {
                setNewContent((prev) => (prev.trim() ? prev : submitted));
                throw e;
              }
            });
          }}
          className={`${ghostButton} mt-2`}
        >
          {busy === "add" ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Plus className="h-4 w-4" strokeWidth={1.7} />
          )}
          添加一轮
        </button>
      </div>
    </section>
  );
}
