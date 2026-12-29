import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
BookOpen,
Check,
ChevronLeft,
ChevronDown,
ChevronUp,
Copy,
Download,
FileUp,
List,
Loader2,
PenLine,
Plus,
RotateCcw,
Sparkles,
Trash2,
X,
} from "lucide-react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";
import { downloadTxt, errText } from "./download";
import { formatTime, sectionTextHash, stripSeparatorLines } from "./story-text";
import {
waitForGenerationIdle,
} from "./chat-place";
import { LIFT_REST_EVENT, useKeyboardLift } from "./viewport";
import {
GenerationStatusBar,
haltKind,
useGenerationStatus,
} from "./generation-status";
import {
drivePipeline as driveSharedPipeline,
isShortDraftError,
pipelineFailure,
startRunWithRetry,
} from "./pipeline-driver";

const FIELDS = actionFields<typeof Actions>();

// Same background summary convergence as the conversation view:
// after a finished generation, fold whatever the new text pushed
// out of the verbatim window without making the user wait for
// it (finishGeneration no longer folds). Unawaited and
// failure-silent; not-yet-folded text is carried verbatim by
// the next generation's context in the meantime.
function kickSummaryBackfill(): void {
  void (async () => {
    for (let i = 0; i < 8; i++) {
      // Never compete with a live generation for the inference
      // backend: wait for the gate to go idle before each fold.
      await waitForGenerationIdle();
      try {
        const r = await api.backfillSummaries({});
        if (r.allCaughtUp) break;
      } catch {
        break;
      }
    }
  })();
}

// ---------------------------------------------------------------------------
// 阅读 (reading shelf): every finished 篇 of the current imported
// novel is one "book" here, in two kinds that behave identically for
// the reader:
// - 'generated': a live conversation turn (the same message the
//   conversation segments show — nothing is copied; continuing it
//   here appends to that exact turn).
// - 'local': a standalone book stored on its own (reading_books) —
//   content the user added locally (paste / .txt), plus the former
//   设定补充 entries that were converted when that feature was
//   removed. It never enters a conversation, but its reader 续写
//   runs the same pipeline in its own thread and appends to itself.
// The reader's bottom bar continues THIS book in place; the
// conversation segments keep their own per-turn 续写 button too —
// both run the same pipeline on the same stored turn, so a
// continuation made in either place shows up in both.
//
// Checking a book (勾选作参考) is the bridge back to generation: the
// shell keeps the single checked book (per imported novel) and both
// conversation composers show it; a new generation in 主线 or NTR
// then resolves it server-side and writes with that book's content
// as its basis. Unchecking (here or at the composer) turns it off.
//
// Buttons on this surface are deliberately small and compact — the
// reader is on a phone and the text is the point.
// ---------------------------------------------------------------------------

export type ReadingRef = {
  kind: "generated" | "local";
  id: number;
  title: string;
};

type Thread = "main" | "ntr";
type Message = ApiResponse<typeof api, "listMessages">["messages"][number];
type SegInfo =
  ApiResponse<typeof api, "listReadingSegments">["books"][number]["segments"][number];
type LocalBook = ApiResponse<typeof api, "listLocalBooks">["books"][number];

type SegKind = "generate" | "continue" | "local";

type BookSegment = {
  start: number;
  kind: SegKind;
  at: string;
  text: string;
  chars: number;
  // The instruction that produced this segment, as recorded
  // server-side (null = none was recorded — older local segments,
  // converted settings entries). For generated books, userMessageId
  // (first segment) / stepId (continuations) locate the record an
  // edit writes back to; both are null for local books, whose
  // records live in the book's own segment list by index.
  instruction: string | null;
  userMessageId: number | null;
  stepId: number | null;
  // Optional-deslop state: null = never deslopped, 'deslopped' =
  // showing Studio 07 text, 'original' = restored.
  deslopShowing: "original" | "deslopped" | null;
};

type Book = {
  key: string;
  kind: "generated" | "local";
  id: number;
  thread: Thread;
  title: string;
  content: string;
  segments: BookSegment[];
  chars: number;
  updatedAt: string;
};

function charCount(s: string): number {
  return s.replace(/\s/g, "").length;
}

const threadLabel = (t: Thread) => (t === "main" ? "主线剧情" : "NTR扩展");
const segKindLabel = (k: SegKind) =>
  k === "generate" ? "生成" : k === "continue" ? "续写" : "本地内容";

function sliceSegments(
  content: string,
  infos: {
    start: number;
    kind: SegKind;
    at: string;
    instruction?: string | null;
    userMessageId?: number | null;
    stepId?: number | null;
    deslopShowing?: "original" | "deslopped" | null;
  }[],
): BookSegment[] {
  return infos.map((info, i) => {
    const end =
      i + 1 < infos.length
        ? (infos[i + 1]?.start ?? content.length)
        : content.length;
    const text = content.slice(info.start, end);
    return {
      start: info.start,
      kind: info.kind,
      at: info.at,
      text,
      chars: charCount(text),
      instruction: info.instruction ?? null,
      userMessageId: info.userMessageId ?? null,
      stepId: info.stepId ?? null,
      deslopShowing: info.deslopShowing ?? null,
    };
  });
}

// Pair each live assistant turn with the user turn that produced it
// and slice its content into segments at the server-given offsets.
function buildGeneratedBooks(
  messages: Message[],
  segMap: Map<number, SegInfo[]>,
): Book[] {
  const books: Book[] = [];
  let lastUser = "";
  for (const m of messages) {
    if (m.role === "user") {
      lastUser = m.content;
      continue;
    }
    const infos = segMap.get(m.id) ?? [
      {
        start: 0,
        kind: "generate" as const,
        at: m.createdAt,
        instruction: lastUser || null,
        userMessageId: null,
        stepId: null,
        deslopShowing: null,
      },
    ];
    const segments = sliceSegments(m.content, infos);
    const lastSeg = segments[segments.length - 1];
    books.push({
      key: `g-${m.id}`,
      kind: "generated",
      id: m.id,
      thread: m.thread,
      title: lastUser.trim() || "生成内容",
      content: m.content,
      segments,
      chars: charCount(m.content),
      updatedAt: lastSeg ? lastSeg.at : m.createdAt,
    });
  }
  return books;
}

function buildLocalBooks(rows: LocalBook[]): Book[] {
  return rows.map((r) => {
    const segments = sliceSegments(r.content, r.segments);
    const lastSeg = segments[segments.length - 1];
    return {
      key: `l-${r.id}`,
      kind: "local" as const,
      id: r.id,
      thread: r.thread,
      title: r.title,
      content: r.content,
      segments,
      chars: charCount(r.content),
      updatedAt: lastSeg ? lastSeg.at : r.createdAt,
    };
  });
}

// Pipeline stage labels (same wording as the chat view).
// Generation is write-only now; deslop is optional per segment.
type GenStage = "write";
const STAGE_LABEL: Record<GenStage, string> = {
  write: "写作中…",
};


const smallBtn =
  "inline-flex min-h-9 shrink-0 items-center gap-1 rounded-full px-2.5 text-xs";

export function ReadingPanel({
  bookId,
  selectedRef,
  onSelectRef,
}: {
  bookId: number | null;
  selectedRef: ReadingRef | null;
  onSelectRef: (ref: ReadingRef | null) => void;
}) {
  const queryClient = useQueryClient();
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(
    null,
  );

  const mainQuery = useQuery({
    queryKey: ["messages", bookId, "main"],
    queryFn: () => api.listMessages({ thread: "main" }),
  });
  const ntrQuery = useQuery({
    queryKey: ["messages", bookId, "ntr"],
    queryFn: () => api.listMessages({ thread: "ntr" }),
  });
  const segmentsQuery = useQuery({
    queryKey: ["readingSegments", bookId],
    queryFn: () => api.listReadingSegments({}),
  });
  const localQuery = useQuery({
    queryKey: ["localBooks", bookId],
    queryFn: () => api.listLocalBooks({}),
  });

  const books = useMemo(() => {
    const segMap = new Map<number, SegInfo[]>();
    for (const b of segmentsQuery.data?.books ?? []) {
      segMap.set(b.messageId, b.segments);
    }
    const all = [
      ...buildGeneratedBooks(mainQuery.data?.messages ?? [], segMap),
      ...buildGeneratedBooks(ntrQuery.data?.messages ?? [], segMap),
      ...buildLocalBooks(localQuery.data?.books ?? []),
    ];
    // Most recently written-to book first.
    all.sort(
      (a, b) =>
        new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
    return all;
  }, [mainQuery.data, ntrQuery.data, segmentsQuery.data, localQuery.data]);

  // A checked book that no longer exists (deleted here, or its turn
  // was archived/undone) must not keep feeding generation.
  const loaded =
    !mainQuery.isPending &&
    !ntrQuery.isPending &&
    !segmentsQuery.isPending &&
    !localQuery.isPending;
  useEffect(() => {
    if (!loaded || !selectedRef) return;
    const stillThere = books.some(
      (b) => b.kind === selectedRef.kind && b.id === selectedRef.id,
    );
    if (!stillThere) onSelectRef(null);
  }, [loaded, books, selectedRef, onSelectRef]);

  const deleteMut = useMutation({
    mutationFn: async (id: number) => await api.deleteLocalBook({ id }),
    onSuccess: (_data, id) => {
      setConfirmDeleteKey(null);
      if (selectedRef?.kind === "local" && selectedRef.id === id) {
        onSelectRef(null);
      }
      if (openKey === `l-${id}`) setOpenKey(null);
      queryClient.invalidateQueries({ queryKey: ["localBooks", bookId] });
    },
  });

  const openBook = books.find((b) => b.key === openKey) ?? null;
  const loading = !loaded;
  const loadError =
    mainQuery.isError || ntrQuery.isError || localQuery.isError;

  const isChecked = (b: Book) =>
    selectedRef?.kind === b.kind && selectedRef.id === b.id;

  return (
    <div className="mx-auto w-full max-w-3xl px-3 pt-3 pb-6">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-story text-base font-semibold text-[var(--text)]">
          阅读
        </h2>
        <button
          type="button"
          aria-label="添加本地内容"
          aria-expanded={adding}
          onClick={() => setAdding((v) => !v)}
          className={`${smallBtn} border border-[var(--border)] text-[var(--text)]`}
        >
          {adding ? (
            <X className="h-3.5 w-3.5" />
          ) : (
            <Plus className="h-3.5 w-3.5" />
          )}
          添加本地内容
        </button>
      </div>

      {adding && (
        <AddLocalForm
          onDone={() => {
            setAdding(false);
            queryClient.invalidateQueries({
              queryKey: ["localBooks", bookId],
            });
          }}
        />
      )}

      {loading && (
        <p className="py-10 text-center text-sm text-[var(--dim)]">加载中…</p>
      )}
      {loadError && (
        <p className="py-10 text-center text-sm text-[var(--danger)]">
          加载失败，
          <button
            type="button"
            className="underline"
            onClick={() => {
              void mainQuery.refetch();
              void ntrQuery.refetch();
              void segmentsQuery.refetch();
              void localQuery.refetch();
            }}
          >
            点此重试
          </button>
        </p>
      )}
      {!loading && !loadError && books.length === 0 && (
        <p className="py-10 text-center text-sm leading-6 text-[var(--dim)]">
          暂无内容
        </p>
      )}

      <ul className="mt-2 space-y-2">
        {books.map((b) => {
          const checked = isChecked(b);
          return (
            <li
              key={b.key}
              className={`rounded-[var(--radius)] border bg-[var(--surface)] p-3 ${
                checked
                  ? "border-[var(--accent)]"
                  : "border-[var(--border)]"
              }`}
            >
              <button
                type="button"
                aria-label={`打开阅读：${b.title.slice(0, 30)}`}
                onClick={() => setOpenKey(b.key)}
                className="block w-full text-left"
              >
                <div className="flex items-start justify-between gap-2">
                  <p className="font-story line-clamp-2 min-w-0 text-sm font-semibold text-[var(--text)]">
                    {b.title}
                  </p>
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 text-[11px] leading-4 ${
                      b.thread === "ntr"
                        ? "bg-[var(--bg)] text-[var(--vermilion)]"
                        : "bg-[var(--accent-soft)] text-[var(--accent)]"
                    }`}
                  >
                    {threadLabel(b.thread)}
                  </span>
                </div>
                <p className="mt-1 flex items-center gap-1 text-[11px] leading-4 text-[var(--dim)]">
                  <BookOpen className="h-3 w-3" />
                  {b.kind === "local" ? "本地 · " : ""}
                  {b.chars} 字 · 共 {b.segments.length} 段 ·{" "}
                  {formatTime(b.updatedAt)}
                </p>
              </button>
              <div className="mt-1.5 flex items-center gap-2">
                <label className="flex min-h-9 cursor-pointer items-center gap-1.5 text-xs text-[var(--dim)]">
                  <input
                    type="checkbox"
                    aria-label={`勾选《${b.title.slice(0, 20)}》作生成参考`}
                    className="h-4 w-4 accent-[var(--accent)]"
                    checked={checked}
                    onChange={(e) =>
                      onSelectRef(
                        e.target.checked
                          ? { kind: b.kind, id: b.id, title: b.title }
                          : null,
                      )
                    }
                  />
                  勾选作参考
                </label>
                                {b.kind === "local" &&
                  (confirmDeleteKey === b.key ? (
                    <span className="ml-auto flex items-center gap-1">
                      <button
                        type="button"
                        aria-label="确认删除这本"
                        disabled={deleteMut.isPending}
                        onClick={() => deleteMut.mutate(b.id)}
                        className={`${smallBtn} bg-[var(--danger)] text-[var(--on-danger)] disabled:opacity-50`}
                      >
                        确认删除
                      </button>
                      <button
                        type="button"
                        aria-label="取消删除"
                        onClick={() => setConfirmDeleteKey(null)}
                        className={`${smallBtn} border border-[var(--border)] text-[var(--text)]`}
                      >
                        取消
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      aria-label={`删除《${b.title.slice(0, 20)}》`}
                      onClick={() => setConfirmDeleteKey(b.key)}
                      className={`${smallBtn} ml-auto text-[var(--danger)]`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      删除
                    </button>
                  ))}
              </div>
            </li>
          );
        })}
      </ul>

      {openBook && (
        <ReaderOverlay
          key={openBook.key}
          book={openBook}
          isLatestInThread={
            openBook.kind === "generated" &&
            !books.some(
              (b) =>
                b.kind === "generated" &&
                b.thread === openBook.thread &&
                b.id > openBook.id,
            )
          }
          onClose={() => setOpenKey(null)}
          onContinued={(thread) => {
            queryClient.invalidateQueries({
              queryKey: ["messages", bookId, thread],
            });
            queryClient.invalidateQueries({
              queryKey: ["readingSegments", bookId],
            });
            queryClient.invalidateQueries({
              queryKey: ["localBooks", bookId],
            });
            queryClient.invalidateQueries({ queryKey: ["history", bookId] });
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Add local content: paste text or pick a .txt file, give it a title
// and the thread its continuations will belong to. It becomes a
// standalone book on the shelf — not a conversation turn.
// ---------------------------------------------------------------------------

function AddLocalForm({ onDone }: { onDone: () => void }) {
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [thread, setThread] = useState<Thread>("main");
  const [titleError, setTitleError] = useState("");
  const [contentError, setContentError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  const addMut = useMutation({
    mutationFn: async () =>
      await api.addLocalBook({
        title: title.trim(),
        content: content.trim(),
        thread,
      }),
    onSuccess: onDone,
    onError: (e) => setContentError(errText(e)),
  });

  const onFile = async (file: File) => {
    try {
      const text = await file.text();
      setContent(text);
      setContentError("");
      if (!title.trim()) setTitle(file.name.replace(/\.txt$/i, ""));
    } catch {
      setContentError("文件读取失败，请换一个 .txt 文件或直接粘贴。");
    }
  };

  const submit = () => {
    let ok = true;
    if (!title.trim()) {
      setTitleError("请填写标题");
      ok = false;
    } else setTitleError("");
    if (!content.trim()) {
      setContentError("请先粘贴内容或选择 .txt 文件");
      ok = false;
    } else setContentError("");
    if (!ok) return;
    addMut.mutate();
  };

  const inputCls =
    "w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]";

  return (
    <div className="mt-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3">
      <div>
        <label
          htmlFor="local-title"
          className="mb-1 block text-xs text-[var(--dim)]"
        >
          标题
        </label>
        <input
          id="local-title"
          {...FIELDS.addLocalBook.title}
          className={inputCls}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="标题"
        />
        {titleError && (
          <p className="mt-1 text-xs text-[var(--danger)]">{titleError}</p>
        )}
      </div>
      <div className="mt-2 flex items-center gap-1.5">
        <span className="text-xs text-[var(--dim)]">续写归属</span>
        {(
          [
            ["main", "主线剧情"],
            ["ntr", "NTR扩展"],
          ] as [Thread, string][]
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={thread === key}
            onClick={() => setThread(key)}
            className={`${smallBtn} ${
              thread === key
                ? "bg-[var(--accent)] font-medium text-[var(--on-accent)]"
                : "border border-[var(--border)] text-[var(--text)]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="mt-2">
        <label
          htmlFor="local-content"
          className="mb-1 block text-xs text-[var(--dim)]"
        >
          内容
        </label>
        <textarea
          id="local-content"
          {...FIELDS.addLocalBook.content}
          className={`${inputCls} font-story leading-6`}
          rows={6}
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder="内容"
        />
        <div className="mt-1 flex items-center justify-between">
          <span className="text-[11px] text-[var(--dim)]">
            {content.length > 0 ? `已输入 ${content.length} 字` : ""}
          </span>
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className={`${smallBtn} border border-[var(--border)] text-[var(--text)]`}
          >
            <FileUp className="h-3.5 w-3.5" />
            选择 .txt 文件
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".txt,text/plain"
            className="hidden"
            aria-label="选择本地文本文件"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onFile(f);
              e.target.value = "";
            }}
          />
        </div>
        {contentError && (
          <p role="alert" className="mt-1 text-xs text-[var(--danger)]">
            {contentError}
          </p>
        )}
      </div>
      <button
        type="button"
        onClick={submit}
        disabled={addMut.isPending}
        className="mt-2 flex min-h-9 w-full items-center justify-center gap-1.5 rounded-[var(--radius)] bg-[var(--accent)] text-sm font-medium text-[var(--on-accent)] disabled:opacity-50"
      >
        {addMut.isPending ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <Plus className="h-4 w-4" />
        )}
        添加到书架
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Whole-book reader: the full text, continuous, with a divider at
// each segment boundary. The bottom bar continues THIS book in
// place. Compact chrome: small buttons, small type, the text gets
// the room.
//
// 目录 (table of contents): one entry per segment — the segments
// ARE the chapters here (each was written by one instruction), but
// they are listed as 第 N 段， never as 章. The header's 目录 button
// opens the list; tapping an entry jumps to that segment, and the
// slim 上一段 / 下一段 row under the header flips one segment at a
// time. Long-pressing a 目录 entry (or tapping its small 指令
// button) opens that segment's instruction sheet: the instruction
// can be viewed, copied, edited (the record only — the written
// text never changes), or used to 重新生成 that segment.
// ---------------------------------------------------------------------------

// Why a segment cannot be regenerated in place, or null when it
// can. Regeneration reuses the exact machinery that wrote the
// segment (undo + the same pipeline), so it inherits its limits:
// a generated 篇's segment can only be redone while it is the
// last segment of the newest 篇 in its thread; a local book's
// continuation segments can always be redone (their boundaries
// are stored, so the book is cut there and re-continued), but the
// locally added base text has no instruction to regenerate from.
function regenBlockReason(
  book: Book,
  index: number,
  isLatestInThread: boolean,
): string | null {
  const seg = book.segments[index];
  if (!seg) return "这一段不存在。";
  if (book.kind === "local") {
    if (seg.kind !== "continue") {
      return "本地正文，不能重新生成";
    }
    return null;
  }
  if (index !== book.segments.length - 1) {
    return "只能重新生成最后一段";
  }
  if (!isLatestInThread) {
    return "只能重新生成最新一篇的最后一段";
  }
  return null;
}

function ReaderOverlay({
  book,
  isLatestInThread,
  onClose,
  onContinued,
}: {
  book: Book;
  isLatestInThread: boolean;
  onClose: () => void;
  onContinued: (thread: Thread) => void;
}) {
  const [direction, setDirection] = useState("");
  // Stage, elapsed clock and 停止/清掉/重试 halts, shared with the
  // chat view (generation-status.tsx). The sheet and the busy line
  // still read the writing stages by their old names.
  const generation = useGenerationStatus();
  const stage: GenStage | null =
    generation.status?.stage === "write" ? "write" : null;
  const [error, setError] = useState("");
  const [tocOpen, setTocOpen] = useState(false);
  const [currentSeg, setCurrentSeg] = useState(0);
  const [sheetIndex, setSheetIndex] = useState<number | null>(null);
  const [regenError, setRegenError] = useState("");
  // Same keyboard design as the chat composer (viewport.ts): the
  // 续写 bar floats absolute over the text's bottom edge and is the
  // only thing the keyboard moves, by transform; the text area is
  // never squeezed and its scroll position is never written. Its
  // bottom padding tracks the bar's height, except while lifted.
  const barRef = useKeyboardLift();
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bar = barRef.current;
    const scroller = scrollRef.current;
    if (!bar || !scroller) return;
    const apply = () => {
      if (bar.style.transform) return;
      scroller.style.paddingBottom = `${bar.offsetHeight + 8}px`;
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(bar);
    // Keyboard closing only clears the transform; re-sync padding
    // then too (the lift handler was registered first).
    const vv = window.visualViewport;
    vv?.addEventListener("resize", apply);
    // The lift glides (viewport.ts); sync again when it rests.
    bar.addEventListener(LIFT_REST_EVENT, apply);
    return () => {
      ro.disconnect();
      vv?.removeEventListener("resize", apply);
      bar.removeEventListener(LIFT_REST_EVENT, apply);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const segRefs = useRef<(HTMLDivElement | null)[]>([]);

  // The shared pipeline driver (pipeline-driver.ts), same as the
  // conversation view: in-place step retry, resume from the broken
  // step, finished steps never redone. Only 停止/清掉 abandons a run.
  const drivePipeline = async (
    runId: number,
    opts: { resume?: boolean; allowShort?: boolean } = {},
  ) =>
    driveSharedPipeline(generation, runId, {
      resume: opts.resume,
      allowShort: opts.allowShort,
      onFinished: kickSummaryBackfill,
    });

  const startRun = async (
    args: Parameters<typeof api.startGeneration>[0],
  ): Promise<{ runId: number }> => startRunWithRetry(generation, args);

  // An interrupted continuation kept for 继续本轮 (see chat.tsx).
  const [resumableRunId, setResumableRunId] = useState<number | null>(null);
  const abandonResumable = () => {
    if (resumableRunId != null) {
      void api
        .cancelGeneration({ runId: resumableRunId })
        .catch(() => undefined);
      setResumableRunId(null);
    }
  };
  const resumeMut = useMutation({
    mutationFn: async (args: { runId: number; allowShort?: boolean }) => {
      const { runId } = args;
      generation.begin();
      try {
        while (true) {
          try {
            await drivePipeline(runId, {
              resume: true,
              allowShort: args.allowShort,
            });
            return "finished" as const;
          } catch (e) {
            const kind = haltKind(e);
            if (kind === "retry") {
              generation.begin();
              continue;
            }
            if (kind === "stop" || kind === "pause") {
              await api.cancelGeneration({ runId }).catch(() => undefined);
              return "stopped" as const;
            }
            if (kind === "clear") {
              await api
                .clearGenerationState({
                  thread: book.thread,
                  targetMessageId: null,
                })
                .catch(() => undefined);
              return "cleared" as const;
            }
            throw e;
          }
        }
      } finally {
        generation.end();
      }
    },
    onSuccess: () => {
      setResumableRunId(null);
      setError("");
      setRegenError("");
      onContinued(book.thread);
    },
    onError: (e) => {
      const failure = pipelineFailure(e);
      if (failure) setResumableRunId(failure.runId);
      setError(errText(e));
    },
  });

  // 允许显示： land the stored short draft directly, no pipeline
  // resume and no model call (see chat.tsx allowShortMut).
  const allowShortMut = useMutation({
    mutationFn: async (args: { runId: number }) =>
      api.landShortDraft({ runId: args.runId }),
    onSuccess: () => {
      setResumableRunId(null);
      setError("");
      setRegenError("");
      onContinued(book.thread);
    },
    onError: (e) => {
      setError(errText(e));
    },
  });

  // The idea typed here steers the continuation; an empty box (or
  // just the word 续写） continues exactly as before. Generated books
  // continue their conversation turn; local books append to their
  // own stored content — same pipeline either way.
  // Like the chat composer (chat.tsx takeDraft), the idea is
  // captured and the box emptied in the same tap, so submitted text
  // never sits in the input during or after the generation; only a
  // failed run puts it back into a still-empty box.
  const contMut = useMutation({
    mutationFn: async (
      raw: string,
    ): Promise<"finished" | "stopped" | "cleared"> => {
      const idea = raw.trim();
      abandonResumable();
      generation.begin();
      try {
        const { runId } = await startRun({
          thread: book.thread,
          content:
            idea && !/^续写[。.!！\s]*$/.test(idea) ? idea : "续写",
          participantNames: [],
          branchPoint: "",
          mode: "continue",
          targetMessageId: book.kind === "generated" ? book.id : null,
          targetReadingBookId: book.kind === "local" ? book.id : null,
        });
        let resume = false;
        while (true) {
          try {
            await drivePipeline(runId, { resume });
            return "finished";
          } catch (e) {
            const kind = haltKind(e);
            if (kind === "retry") {
              generation.begin();
              resume = true;
              continue;
            }
            if (kind === "stop" || kind === "pause") {
              await api.cancelGeneration({ runId }).catch(() => undefined);
              return "stopped";
            }
            if (kind === "clear") {
              await api
                .clearGenerationState({
                  thread: book.thread,
                  targetMessageId: null,
                })
                .catch(() => undefined);
              return "cleared";
            }
            throw e;
          }
        }
      } catch (e) {
        const kind = haltKind(e);
        if (kind === "stop" || kind === "pause" || kind === "retry") {
          return "stopped";
        }
        if (kind === "clear") {
          await api
            .clearGenerationState({
              thread: book.thread,
              targetMessageId: null,
            })
            .catch(() => undefined);
          return "cleared";
        }
        throw e;
      } finally {
        generation.end();
      }
    },
    onSuccess: (result, raw) => {
      if (result === "stopped" && raw.trim()) {
        setDirection((prev) => (prev.trim() ? prev : raw));
      }
      setError("");
      onContinued(book.thread);
    },
    onError: (e, raw) => {
      if (raw.trim()) {
        setDirection((prev) => (prev.trim() ? prev : raw));
      }
      const failure = pipelineFailure(e);
      if (failure) setResumableRunId(failure.runId);
      setError(errText(e));
    },
  });

  // 重新生成 one segment with the (possibly edited) instruction
  // from its sheet. Generated 篇: undo that segment through the
  // ordinary 撤回 machinery, then write it again — a first segment
  // goes through a fresh generation (the turn pair is replaced, so
  // this reader closes back to the shelf), a continuation segment
  // through a continuation on the same turn. Local book: cut the
  // book at the segment (truncateLocalBook) and re-continue it.
  const regenMut = useMutation({
    mutationFn: async (args: { index: number; text: string }) => {
      generation.begin();
      try {
      const seg = book.segments[args.index];
      if (!seg) throw new Error("这一段不存在。");
      const text = args.text.trim();
      if (book.kind === "generated" && seg.kind === "generate") {
        if (!text) throw new Error("生成指令不能为空。");
        let r = await api.undoGeneration({ thread: book.thread });
        if (r.status === "needsConfirm") {
          // A single-segment 篇 written before undo existed: the
          // whole turn IS this segment, so confirming the whole
          // delete is exactly regenerating this segment.
          r = await api.undoGeneration({
            thread: book.thread,
            confirmWhole: true,
          });
        }
        if (r.status !== "undone") {
          throw new Error("原段撤回失败，不能重新生成。");
        }
        const { runId } = await startRun({
          thread: book.thread,
          content: text,
          participantNames: [],
          branchPoint: r.branchPoint ?? "",
          mode: "new",
          targetMessageId: null,
          targetReadingBookId: null,
        });
        await drivePipeline(runId);
      } else if (book.kind === "generated") {
        const r = await api.undoGeneration({ thread: book.thread });
        if (r.status !== "undone") {
          throw new Error("这段没有可用的撤回记录，无法单独重新生成。");
        }
        const { runId } = await startRun({
          thread: book.thread,
          content: text || "续写",
          participantNames: [],
          branchPoint: "",
          mode: "continue",
          targetMessageId: book.id,
          targetReadingBookId: null,
        });
        await drivePipeline(runId);
      } else {
        await api.truncateLocalBook({
          id: book.id,
          segmentIndex: args.index,
        });
        const { runId } = await startRun({
          thread: book.thread,
          content: text || "续写",
          participantNames: [],
          branchPoint: "",
          mode: "continue",
          targetMessageId: null,
          targetReadingBookId: book.id,
        });
        await drivePipeline(runId);
      }
      } finally {
        generation.end();
      }
    },
    onSuccess: () => {
      setRegenError("");
      setSheetIndex(null);
      onContinued(book.thread);
    },
    onError: (e) => {
      const failure = pipelineFailure(e);
      if (failure) setResumableRunId(failure.runId);
      setRegenError(errText(e));
    },
  });

  const busy =
    contMut.isPending ||
    regenMut.isPending ||
    resumeMut.isPending ||
    allowShortMut.isPending;

  // Optional per-segment deslop: generation showed the draft
  // directly; this button runs Studio 07 on one segment only,
  // then reads「恢复原文」and toggles between stored texts.
  // Failure keeps the original and states why, retryable.
  const [deslopErrors, setDeslopErrors] = useState<Record<number, string>>({});
  const deslopMut = useMutation({
    mutationFn: async (vars: { index: number; hash: string }) =>
      book.kind === "generated"
        ? api.deslopMessageSection({
            thread: book.thread,
            messageId: book.id,
            sectionIndex: vars.index,
            expectedHash: vars.hash,
          })
        : api.deslopReadingBookSection({
            readingBookId: book.id,
            sectionIndex: vars.index,
            expectedHash: vars.hash,
          }),
    onSuccess: (res, vars) => {
      setDeslopErrors((prev) => ({
        ...prev,
        [vars.index]: res.applied ? "" : res.message,
      }));
      onContinued(book.thread);
    },
    onError: (e, vars) => {
      setDeslopErrors((prev) => ({
        ...prev,
        [vars.index]: `去AI化未完成，原文已保留，可重试。（${errText(e)}）`,
      }));
    },
  });

  const jumpTo = (index: number) => {
    const clamped = Math.max(
      0,
      Math.min(index, book.segments.length - 1),
    );
    setCurrentSeg(clamped);
    setTocOpen(false);
    segRefs.current[clamped]?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  };

  // Keep the 第 X 段 indicator honest while the user scrolls.
  const handleScroll = () => {
    const container = scrollRef.current;
    if (!container) return;
    const top = container.scrollTop + 96;
    let idx = 0;
    segRefs.current.forEach((el, i) => {
      if (el && el.offsetTop <= top) idx = i;
    });
    setCurrentSeg((prev) => (prev === idx ? prev : idx));
  };

  const sheetSeg =
    sheetIndex != null ? (book.segments[sheetIndex] ?? null) : null;

  // Portaled to the body root (like the bookshelf overlay): the
  // shelf itself lives inside the segment's scroll container, and a
  // fixed overlay nested in a scrollable ancestor can be clipped by
  // it in some WebViews — at the root it always covers the screen.
  return createPortal(
    <div className="pt-safe fixed inset-0 z-30 flex flex-col bg-[var(--bg)]">
      <header className="border-b border-[var(--border)]">
        <div className="flex items-center gap-1 px-2 py-1">
          <button
            type="button"
            aria-label="返回书架"
            onClick={onClose}
            className={`${smallBtn} text-[var(--text)]`}
          >
            <ChevronLeft className="h-4 w-4" />
            书架
          </button>
          <p className="min-w-0 flex-1 truncate text-xs text-[var(--dim)]">
            {threadLabel(book.thread)} · {book.chars} 字 · 共{" "}
            {book.segments.length} 段
          </p>
          <button
            type="button"
            aria-label="打开目录"
            aria-expanded={tocOpen}
            onClick={() => setTocOpen((v) => !v)}
            className={`${smallBtn} ${
              tocOpen
                ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                : "text-[var(--text)]"
            }`}
          >
            <List className="h-3.5 w-3.5" />
            目录
          </button>
          <button
            type="button"
            aria-label="下载这本全文"
            onClick={() =>
              downloadTxt(`${threadLabel(book.thread)}-全文.txt`, book.content)
            }
            className={`${smallBtn} text-[var(--dim)]`}
          >
            <Download className="h-3.5 w-3.5" />
            下载
          </button>
        </div>
        <div className="flex items-center justify-between px-2 pb-1">
          <button
            type="button"
            aria-label="上一段"
            disabled={currentSeg <= 0}
            onClick={() => jumpTo(currentSeg - 1)}
            className={`${smallBtn} text-[var(--text)] disabled:opacity-50`}
          >
            <ChevronUp className="h-3.5 w-3.5" />
            上一段
          </button>
          <span className="text-[11px] text-[var(--dim)]">
            第 {Math.min(currentSeg + 1, book.segments.length)} 段 / 共{" "}
            {book.segments.length} 段
          </span>
          <button
            type="button"
            aria-label="下一段"
            disabled={currentSeg >= book.segments.length - 1}
            onClick={() => jumpTo(currentSeg + 1)}
            className={`${smallBtn} text-[var(--text)] disabled:opacity-50`}
          >
            下一段
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
        </div>
        {tocOpen && (
          <nav
            aria-label="目录"
            className="max-h-[45dvh] overflow-y-auto border-t border-[var(--border)] bg-[var(--surface)] px-2 py-1.5"
          >
            <ul className="mx-auto max-w-3xl space-y-0.5">
              {book.segments.map((seg, i) => (
                <TocEntry
                  key={seg.start}
                  index={i}
                  seg={seg}
                  active={i === currentSeg}
                  onJump={() => jumpTo(i)}
                  onShowInstruction={() => {
                    setRegenError("");
                    setSheetIndex(i);
                  }}
                />
              ))}
            </ul>
                      </nav>
        )}
      </header>

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="message-area relative min-h-0 flex-1 overflow-y-auto px-4 pt-3"
      >
        <div className="mx-auto max-w-3xl">
          {book.segments.map((seg, i) => (
            <div
              key={seg.start}
              ref={(el) => {
                segRefs.current[i] = el;
              }}
              style={{ scrollMarginTop: 8 }}
            >
              <div
                className={`flex items-center gap-2 ${i === 0 ? "pb-2" : "py-3"}`}
              >
                <span className="h-px flex-1 bg-[var(--border)]" />
                <span className="shrink-0 text-[11px] text-[var(--dim)]">
                  第 {i + 1} 段 · {segKindLabel(seg.kind)} · {seg.chars} 字
                </span>
                <span className="h-px flex-1 bg-[var(--border)]" />
              </div>
              <p className="font-story whitespace-pre-wrap text-base leading-8 text-[var(--text)]">
                {seg.text}
              </p>
              <div className="-ml-2 flex flex-wrap items-center gap-1 pt-1">
                <button
                  type="button"
                  aria-label={`第${i + 1}段${seg.deslopShowing === "deslopped" ? "恢复原文" : "去AI化"}`}
                  disabled={busy || deslopMut.isPending}
                  onClick={() =>
                    deslopMut.mutate({
                      index: i,
                      hash: sectionTextHash(stripSeparatorLines(seg.text)),
                    })
                  }
                  className="inline-flex min-h-9 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)] disabled:opacity-50"
                >
                  {deslopMut.isPending &&
                  deslopMut.variables?.index === i ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : seg.deslopShowing === "deslopped" ? (
                    <RotateCcw className="h-4 w-4" />
                  ) : (
                    <Sparkles className="h-4 w-4" />
                  )}
                  {deslopMut.isPending && deslopMut.variables?.index === i
                    ? seg.deslopShowing === "deslopped"
                      ? "恢复中…"
                      : "去AI化中…"
                    : seg.deslopShowing === "deslopped"
                      ? "恢复原文"
                      : "去AI化"}
                </button>
                {deslopErrors[i] && (
                  <p role="alert" className="w-full px-2 text-xs text-[var(--danger)]">
                    {deslopErrors[i]}
                  </p>
                )}
              </div>
            </div>
          ))}
          {busy && (
            <p className="flex items-center gap-2 pt-3 text-xs text-[var(--dim)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {stage ? STAGE_LABEL[stage] : "处理中…"}
              {generation.status ? ` · ${generation.elapsed}` : ""}
            </p>
          )}
        </div>
      </div>

      <div ref={barRef} className="pb-safe absolute inset-x-0 bottom-0 z-10 border-t border-[var(--border)] bg-[var(--surface)] px-3 pt-1.5 pb-1.5">
        <div className="mx-auto max-w-3xl">
          {error && (
            <div
              role="alert"
              className="mb-1.5 rounded-[var(--radius)] border border-[var(--danger)] px-2.5 py-1.5 text-xs text-[var(--danger)]"
            >
              <p>{error}</p>
              {resumableRunId != null &&
                isShortDraftError(error) &&
                !busy && (
                  <button
                    type="button"
                    aria-label="允许显示这一节"
                    onClick={() =>
                      allowShortMut.mutate({
                        runId: resumableRunId,
                      })
                    }
                    className={`mt-1.5 inline-flex min-h-9 items-center rounded-full px-4 text-sm font-medium ${
                      book.thread === "ntr"
                        ? "bg-[var(--vermilion)] text-[var(--on-vermilion)]"
                        : "bg-[var(--accent)] text-[var(--on-accent)]"
                    }`}
                  >
                    允许显示
                  </button>
                )}
            </div>
          )}
          {(contMut.isPending || resumeMut.isPending) && (
            <GenerationStatusBar generation={generation} />
          )}
          {resumableRunId != null &&
            !contMut.isPending &&
            !resumeMut.isPending && (
              <div className="mb-1.5 flex items-center gap-2">
                {isShortDraftError(regenError) && !isShortDraftError(error) && (
                  <button
                    type="button"
                    aria-label="允许显示这一节"
                    onClick={() =>
                      allowShortMut.mutate({
                        runId: resumableRunId,
                      })
                    }
                    className={`inline-flex min-h-9 items-center rounded-full px-3.5 text-xs font-medium ${
                      book.thread === "ntr"
                        ? "bg-[var(--vermilion)] text-[var(--on-vermilion)]"
                        : "bg-[var(--accent)] text-[var(--on-accent)]"
                    }`}
                  >
                    允许显示
                  </button>
                )}
                <button
                  type="button"
                  aria-label="继续本轮生成"
                  onClick={() => resumeMut.mutate({ runId: resumableRunId })}
                  className="inline-flex min-h-9 items-center rounded-full bg-[var(--accent)] px-3.5 text-xs font-medium text-[var(--on-accent)]"
                >
                  继续本轮
                </button>
                <button
                  type="button"
                  aria-label="放弃本轮生成"
                  onClick={abandonResumable}
                  className="inline-flex min-h-9 items-center rounded-full border border-[var(--border)] px-3 text-xs text-[var(--dim)]"
                >
                  放弃本轮
                </button>
              </div>
            )}
          <div className="flex items-stretch gap-1.5">
            <div className="min-w-0 flex-1">
              <label htmlFor={`reader-direction-${book.key}`} className="sr-only">
                续写想法
              </label>
              <textarea
                id={`reader-direction-${book.key}`}
                {...FIELDS.startGeneration.content}
                rows={2}
                value={direction}
                onChange={(e) => setDirection(e.target.value)}
                placeholder="续写想法"
                className="font-story max-h-36 min-h-[3rem] w-full resize-none overflow-y-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm leading-6 text-[var(--text)] outline-none focus:border-[var(--accent)]"
              />
            </div>
            <button
              type="button"
              aria-label="续写这本"
              disabled={busy}
              onClick={() => {
                setError("");
                const raw = direction;
                setDirection("");
                contMut.mutate(raw);
              }}
              className={`flex shrink-0 items-center justify-center gap-1 rounded-[var(--radius)] px-3 text-sm font-medium whitespace-nowrap disabled:opacity-50 ${
                book.thread === "ntr"
                  ? "bg-[var(--vermilion)] text-[var(--on-vermilion)]"
                  : "bg-[var(--accent)] text-[var(--on-accent)]"
              }`}
            >
              {contMut.isPending ? (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
              ) : (
                <PenLine className="h-4 w-4 shrink-0" />
              )}
              续写
            </button>
          </div>
        </div>
      </div>

      {sheetSeg && sheetIndex != null && (
        <SegmentInstructionSheet
          book={book}
          index={sheetIndex}
          seg={sheetSeg}
          isLatestInThread={isLatestInThread}
          regenPending={regenMut.isPending}
          regenStage={stage}
          regenError={regenError}
          onClose={() => setSheetIndex(null)}
          onSaved={() => onContinued(book.thread)}
          onRegenerate={(text) =>
            regenMut.mutate({ index: sheetIndex, text })
          }
        />
      )}
    </div>,
    document.body,
  );
}

// One 目录 entry: tap jumps to the segment; long-press (≈550ms,
// same pattern as the 出场人物 name chips) opens the segment's
// instruction sheet — the click that follows a fired long-press
// is swallowed so it never also jumps. The small 指令 button is
// the same sheet for anyone who doesn't find the long-press.
function TocEntry({
  index,
  seg,
  active,
  onJump,
  onShowInstruction,
}: {
  index: number;
  seg: BookSegment;
  active: boolean;
  onJump: () => void;
  onShowInstruction: () => void;
}) {
  const pressTimerRef = useRef<number | null>(null);
  const longPressedRef = useRef(false);
  const clearPressTimer = () => {
    if (pressTimerRef.current != null) {
      window.clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
  };
  const startPress = () => {
    clearPressTimer();
    longPressedRef.current = false;
    pressTimerRef.current = window.setTimeout(() => {
      pressTimerRef.current = null;
      longPressedRef.current = true;
      onShowInstruction();
    }, 550);
  };
  const handleClick = () => {
    if (longPressedRef.current) {
      longPressedRef.current = false;
      return;
    }
    onJump();
  };
  const preview = seg.text.replace(/\s+/g, " ").trim().slice(0, 28);
  return (
    <li>
      <div
        className={`flex items-center gap-1 rounded-[var(--radius)] px-1.5 py-1 ${
          active ? "bg-[var(--accent-soft)]" : ""
        }`}
      >
        <button
          type="button"
          aria-label={`跳到第 ${index + 1} 段`}
          onClick={handleClick}
          onPointerDown={startPress}
          onPointerUp={clearPressTimer}
          onPointerLeave={clearPressTimer}
          onPointerCancel={clearPressTimer}
          onContextMenu={(e) => e.preventDefault()}
          className="min-w-0 flex-1 text-left select-none"
        >
          <span className="block truncate text-xs text-[var(--text)]">
            <span className={active ? "font-semibold" : ""}>
              第 {index + 1} 段
            </span>
            <span className="text-[var(--dim)]">
              {" "}
              · {segKindLabel(seg.kind)} · {seg.chars} 字
              {preview ? ` · ${preview}…` : ""}
            </span>
          </span>
        </button>
        <button
          type="button"
          aria-label={`查看第 ${index + 1} 段的指令`}
          onClick={onShowInstruction}
          className={`${smallBtn} shrink-0 text-[var(--dim)]`}
        >
          指令
        </button>
      </div>
    </li>
  );
}

// The long-press sheet for one segment: its instruction, editable
// (the record only — the written text never changes), copyable,
// and — where regenBlockReason allows — a 重新生成 that rewrites
// just this segment with the instruction as it now stands.
function SegmentInstructionSheet({
  book,
  index,
  seg,
  isLatestInThread,
  regenPending,
  regenStage,
  regenError,
  onClose,
  onSaved,
  onRegenerate,
}: {
  book: Book;
  index: number;
  seg: BookSegment;
  isLatestInThread: boolean;
  regenPending: boolean;
  regenStage: GenStage | null;
  regenError: string;
  onClose: () => void;
  onSaved: () => void;
  onRegenerate: (text: string) => void;
}) {
  // A record can be edited when its server-side home is known:
  // generated segments point at their user turn / undo step; local
  // segments are edited by index, which also lets an old segment
  // with no recorded instruction gain one.
  const canEdit =
    book.kind === "local"
      ? true
      : seg.kind === "generate"
        ? seg.userMessageId != null
        : seg.stepId != null;
  const [text, setText] = useState(seg.instruction ?? "");
  const [saveError, setSaveError] = useState("");
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [confirmingRegen, setConfirmingRegen] = useState(false);

  const saveMut = useMutation({
    mutationFn: async () => {
      const value = text.trim();
      if (book.kind === "generated" && seg.kind === "generate") {
        if (seg.userMessageId == null) {
          throw new Error("这段的指令记录不存在。");
        }
        await api.updateSegmentInstruction({
          target: "userMessage",
          id: seg.userMessageId,
          text: value,
        });
      } else if (book.kind === "generated") {
        if (seg.stepId == null) {
          throw new Error("这段的指令记录不存在。");
        }
        await api.updateSegmentInstruction({
          target: "undoStep",
          id: seg.stepId,
          text: value,
        });
      } else {
        await api.updateSegmentInstruction({
          target: "localSegment",
          id: book.id,
          segmentIndex: index,
          text: value,
        });
      }
    },
    onSuccess: () => {
      setSaveError("");
      setSaved(true);
      onSaved();
    },
    onError: (e) => setSaveError(errText(e)),
  });

  const blockReason = regenBlockReason(book, index, isLatestInThread);
  const laterCount = book.segments.length - 1 - index;
  const dirty = text.trim() !== (seg.instruction ?? "").trim();
  const copyText = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setSaveError("复制失败，请长按文字手动复制。");
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/45 sm:items-center">
      <div className="pb-safe max-h-[86dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl bg-[var(--surface)] p-3 sm:rounded-2xl">
        <div className="flex items-center gap-2">
          <h3 className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--text)]">
            第 {index + 1} 段 · 指令
          </h3>
          <span className="shrink-0 text-[11px] text-[var(--dim)]">
            {segKindLabel(seg.kind)} · {seg.chars} 字 ·{" "}
            {formatTime(seg.at)}
          </span>
          <button
            type="button"
            aria-label="关闭指令"
            onClick={onClose}
            className={`${smallBtn} text-[var(--dim)]`}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {!canEdit ? (
          <p className="pt-3 pb-2 text-sm leading-6 text-[var(--dim)]">
            无指令
          </p>
        ) : (
          <>
                                    <label
              htmlFor={`seg-instruction-${book.key}-${index}`}
              className="sr-only"
            >
              第 {index + 1} 段的指令
            </label>
            <textarea
              id={`seg-instruction-${book.key}-${index}`}
              {...FIELDS.updateSegmentInstruction.text}
              rows={5}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setSaved(false);
              }}
              placeholder={
                seg.kind === "continue"
                  ? "续写想法"
                  : "指令"
              }
              className="font-story mt-2 max-h-[40dvh] w-full resize-none overflow-y-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm leading-6 text-[var(--text)] outline-none focus:border-[var(--accent)]"
            />
                        {(saveError || regenError) && (
              <p
                role="alert"
                className="mt-1.5 rounded-[var(--radius)] border border-[var(--danger)] px-2.5 py-1.5 text-xs text-[var(--danger)]"
              >
                {saveError || regenError}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-1.5 pt-2.5">
              <button
                type="button"
                aria-label="复制指令"
                onClick={() => void copyText()}
                className={`${smallBtn} border border-[var(--border)] text-[var(--text)]`}
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                {copied ? "已复制" : "复制"}
              </button>
              <button
                type="button"
                aria-label="保存指令修改"
                disabled={!dirty || saveMut.isPending || regenPending}
                onClick={() => saveMut.mutate()}
                className={`${smallBtn} border border-[var(--border)] text-[var(--text)] disabled:opacity-50`}
              >
                {saveMut.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : saved && !dirty ? (
                  <Check className="h-3.5 w-3.5" />
                ) : null}
                {saved && !dirty ? "已保存" : "保存修改"}
              </button>
              {blockReason ? (
                <p className="w-full pt-1 text-[11px] leading-4 text-[var(--dim)]">
                  {blockReason}
                </p>
              ) : confirmingRegen ? (
                <>
                  <span className="text-xs text-[var(--danger)]">
                    {laterCount > 0
                      ? `重新生成？后面 ${laterCount} 段会删掉。`
                      : "重新生成？"}
                  </span>
                  <button
                    type="button"
                    aria-label="确认重新生成这一段"
                    disabled={regenPending}
                    onClick={() => onRegenerate(text)}
                    className={`${smallBtn} bg-[var(--danger)] text-[var(--on-danger)] disabled:opacity-50`}
                  >
                    {regenPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RotateCcw className="h-3.5 w-3.5" />
                    )}
                    {regenPending
                      ? regenStage
                        ? STAGE_LABEL[regenStage]
                        : "重新生成中…"
                      : "确认重新生成"}
                  </button>
                  <button
                    type="button"
                    aria-label="取消重新生成"
                    disabled={regenPending}
                    onClick={() => setConfirmingRegen(false)}
                    className={`${smallBtn} border border-[var(--border)] text-[var(--text)] disabled:opacity-50`}
                  >
                    取消
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  aria-label="按指令重新生成这一段"
                  disabled={saveMut.isPending}
                  onClick={() => setConfirmingRegen(true)}
                  className={`${smallBtn} bg-[var(--accent)] font-medium text-[var(--on-accent)] disabled:opacity-50`}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  重新生成这一段
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
