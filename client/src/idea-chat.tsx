// 联想独立页：沿用 AI Chat Interface UI 与北欧主题，但有自己独立的
// 对话列表、历史、输入框和草稿，不共用主页生成对话，也不出现
// 主线/NTR 切换。主页当前选中的分支只作后台上下文范围：进入时
// 自动跟随，页顶只留短状态标签。这里只产出指令段和候选走向，
// 不写正文；每条产出仍能一键填入主页生成输入或直接走原生成管线。
// 对话列表与长期偏好存服务端，按书+后台分支隔离；勾选人物与
// 分支点在发送那一刻从该分支的位置记忆里读。输入框两个发送按钮
// 三按钮语义定死不混（2026-12-27 用户举例）：「生成」从输入第一句
// 按顺序扩写到最后一句、然后自然延伸（明确提问/要候选时才聊/候选）；
// 「往后延伸」输入原文不动不重写、不接尾巴原文，根据结尾内容直接
// 往后写新内容；「再改一版」根据整段原文重新改写一版，不是接尾巴。
// 产出仍是同一种指令段（填入/直接生成/复制不变）；生成直接显示，
// 每条产出底部「去AI化」可选（点按才过 Studio 07，「恢复原文」
// 切回初稿）。「去AI味」勾选
// （与插入/不生成大尺度互斥）：勾上输入旧联想点生成，只去AI味处理
// 原文交回全文；往后延伸/下一段走向/再改一版/展开成指令此时禁用。

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
ArrowUp,
Check,
Copy,
History,
Lightbulb,
Loader2,
MoveRight,
PenLine,
Pencil,
Play,
Plus,
RefreshCcw,
RotateCcw,
Sparkles,
SlidersHorizontal,
Trash2,
X,
} from "lucide-react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";
import { errText } from "./download";
import {
loadChatPlace,
storageGet,
storageSet,
type Thread,
} from "./chat-place";
import { LIFT_REST_EVENT, useKeyboardLift } from "./viewport";

const FIELDS = actionFields<typeof Actions>();

type IdeaMessage =
  ApiResponse<typeof api, "listIdeaChat">["messages"][number];
type IdeaConversation =
  ApiResponse<typeof api, "listIdeaChat">["conversations"][number];
// undefined only before the first list answer (open the newest);
// null is an explicit blank new conversation.
type ConversationSelection = number | null | undefined;

type SendVars = {
  content: string;
  intent: "auto" | "instruction" | "candidates" | "revise" | "extend";
  sourceText?: string;
  candidateSeed?: boolean;
  // The typed draft this round took out of the box, restored on failure.
  typed?: string;
};

const actionButton =
  "inline-flex min-h-9 items-center gap-1 rounded-full px-2.5 text-xs text-[var(--dim)] hover:bg-[var(--accent-soft)] hover:text-[var(--text)] disabled:opacity-50";
const iconButton =
  "flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-[var(--accent-soft)] disabled:opacity-50";

// 填入输入 / 直接生成：候选与指令段共用同一对按钮。
function FillGenerateButtons({
  text,
  label,
  onFill,
  onGenerate,
}: {
  text: string;
  label?: string;
  onFill: (text: string) => void;
  onGenerate: (text: string) => void;
}) {
  return (
    <>
      <button
        type="button"
        aria-label={label ? `填入主页输入：${label}` : "填入主页生成输入"}
        onClick={() => onFill(text)}
        className={actionButton}
      >
        <PenLine className="h-4 w-4" strokeWidth={1.7} />
        填入输入
      </button>
      <button
        type="button"
        aria-label={label ? `直接生成：${label}` : "按这段指令直接生成下一段"}
        onClick={() => onGenerate(text)}
        className={actionButton}
      >
        <Play className="h-4 w-4" strokeWidth={1.7} />
        直接生成
      </button>
    </>
  );
}

export function IdeaChatView({
  bookId,
  bookTitle,
  thread,
  active,
  onFill,
  onGenerate,
}: {
  bookId: number;
  bookTitle: string;
  thread: Thread;
  active: boolean;
  // Hand the text to this branch's ChatView: fill its composer, or
  // generate the next segment through the ordinary pipeline.
  onFill: (text: string) => void;
  onGenerate: (text: string) => void;
}) {
  const queryClient = useQueryClient();
  const selectionKey = `jx-place:idea-conversation:${bookId}:${thread}`;
  const legacyDraftKey = `jx-place:idea:${bookId}:${thread}`;
  const draftKeyFor = (id: number | null) =>
    `jx-place:idea:${bookId}:${thread}:${id ?? "new"}`;
  const [selection, setSelection] = useState<ConversationSelection>(() => {
    const raw = storageGet(selectionKey);
    if (raw === "new") return null;
    const id = Number(raw);
    return Number.isInteger(id) && id > 0 ? id : undefined;
  });
  const [draft, setDraft] = useState(
    () =>
      (selection === undefined
        ? storageGet(legacyDraftKey)
        : (storageGet(draftKeyFor(selection)) ??
          (selection !== null ? storageGet(legacyDraftKey) : null))) ?? "",
  );
  const [draftError, setDraftError] = useState("");
  const [sendError, setSendError] = useState("");
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<IdeaConversation | null>(
    null,
  );
  const [deleteError, setDeleteError] = useState("");
  const [copiedKey, setCopiedKey] = useState("");
  // 「不生成大尺度」「插入大尺度」「去AI味」三开关互斥、状态都记住
  // （全局，不随书/分支变）：勾一个自动关另外两个，旧开关的残留
  // 状态不许误伤新勾选（2026-12-27 用户：勾不勾都不生成大尺度；
  // 以前生成的联想有AI味，勾去AI味输入旧联想只处理原文）。
  // 插入是通用机制、所有联想模式任意输入都生效；不勾保持现在效果。
  const [deslopOnly, setDeslopOnly] = useState(
    () => storageGet("jx-place:idea-deslop-only") === "1",
  );
  const [insertExplicit, setInsertExplicit] = useState(
    () =>
      storageGet("jx-place:idea-insert-explicit") === "1" &&
      storageGet("jx-place:idea-deslop-only") !== "1",
  );
  const [noExplicit, setNoExplicit] = useState(
    () =>
      storageGet("jx-place:idea-no-explicit") === "1" &&
      storageGet("jx-place:idea-insert-explicit") !== "1" &&
      storageGet("jx-place:idea-deslop-only") !== "1",
  );
  const clearDeslopOnly = () => {
    setDeslopOnly(false);
    storageSet("jx-place:idea-deslop-only", "0");
  };
  const toggleNoExplicit = () => {
    const next = !noExplicit;
    setNoExplicit(next);
    storageSet("jx-place:idea-no-explicit", next ? "1" : "0");
    if (next) {
      setInsertExplicit(false);
      storageSet("jx-place:idea-insert-explicit", "0");
      clearDeslopOnly();
    }
  };
  const toggleInsertExplicit = () => {
    const next = !insertExplicit;
    setInsertExplicit(next);
    storageSet("jx-place:idea-insert-explicit", next ? "1" : "0");
    if (next) {
      setNoExplicit(false);
      storageSet("jx-place:idea-no-explicit", "0");
      clearDeslopOnly();
    }
  };
  const toggleDeslopOnly = () => {
    const next = !deslopOnly;
    setDeslopOnly(next);
    storageSet("jx-place:idea-deslop-only", next ? "1" : "0");
    if (next) {
      setNoExplicit(false);
      storageSet("jx-place:idea-no-explicit", "0");
      setInsertExplicit(false);
      storageSet("jx-place:idea-insert-explicit", "0");
    }
  };

  useEffect(() => {
    storageSet(
      selection === undefined ? legacyDraftKey : draftKeyFor(selection),
      draft,
    );
    // draftKeyFor is derived only from bookId/thread above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, thread, selection, draft, legacyDraftKey]);

  const chatQuery = useQuery({
    queryKey: [
      "ideaChat",
      bookId,
      thread,
      selection === undefined ? "latest" : (selection ?? "new"),
    ],
    queryFn: () =>
      selection === undefined
        ? api.listIdeaChat({ thread })
        : api.listIdeaChat({ thread, conversationId: selection }),
  });
  const conversations = chatQuery.data?.conversations ?? [];
  const currentId = chatQuery.data
    ? chatQuery.data.conversationId
    : (selection ?? null);
  const currentConversation =
    conversations.find((c) => c.id === currentId) ?? null;
  const messages = chatQuery.data?.messages ?? [];
  const preferences = chatQuery.data?.preferences ?? [];

  // First open resolves "latest" to a concrete conversation (or a
  // blank one), so + / history / drafts all work on explicit state.
  useEffect(() => {
    const data = chatQuery.data;
    if (!data) return;
    if (selection === undefined) {
      setSelection(data.conversationId);
      storageSet(
        selectionKey,
        data.conversationId === null ? "new" : String(data.conversationId),
      );
    } else if (selection !== null && data.conversationId === null) {
      setSelection(null);
      storageSet(selectionKey, "new");
      setDraft(storageGet(`jx-place:idea:${bookId}:${thread}:new`) ?? "");
    }
  }, [bookId, chatQuery.data, selection, selectionKey, thread]);
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["ideaChat", bookId, thread] });

  const sendMut = useMutation({
    mutationFn: async (vars: SendVars) => {
      const place = loadChatPlace(bookId, thread);
      return api.sendIdeaMessage({
        thread,
        conversationId: currentId,
        content: vars.content,
        intent: vars.intent,
        sourceText: vars.sourceText ?? "",
        participantNames: place.selectedNames.slice(0, 12),
        branchPoint: place.branchPoint,
        candidateSeed: vars.candidateSeed ?? false,
        noExplicit,
        insertExplicit,
        deslopOnly,
      });
    },
    onSuccess: (data) => {
      setSendError("");
      if (selection !== data.conversationId) {
        setSelection(data.conversationId);
        storageSet(selectionKey, String(data.conversationId));
      }
      void invalidate();
    },
    onError: (e, vars) => {
      if (vars.typed?.trim()) {
        setDraft((prev) => (prev.trim() ? prev : (vars.typed ?? "")));
      }
      setSendError(errText(e));
    },
  });
  const busy = sendMut.isPending;
  // Single-flight (2026-12-27, user: 为什么要生成两个版本）: busy is
  // render state, so a fast double-tap could fire mutate twice before
  // the buttons disabled — two rounds, two versions. This ref flips
  // synchronously; every send entry point goes through sendOnce.
  const sendingRef = useRef(false);
  const sendOnce = (vars: SendVars) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    sendMut.mutate(vars, {
      onSettled: () => {
        sendingRef.current = false;
      },
    });
  };

  const chooseConversation = (id: number | null, nextDraft?: string) => {
    setSelection(id);
    storageSet(selectionKey, id === null ? "new" : String(id));
    setDraft(nextDraft ?? storageGet(draftKeyFor(id)) ?? "");
    setDraftError("");
    setSendError("");
    setHistoryOpen(false);
    setPreferencesOpen(false);
  };
  const startNewConversation = () => {
    if (busy) return;
    storageSet(draftKeyFor(null), "");
    chooseConversation(null, "");
  };
  const deleteMut = useMutation({
    mutationFn: async (target: IdeaConversation) =>
      api.deleteIdeaConversation({ thread, id: target.id }),
    onSuccess: (_data, target) => {
      storageSet(draftKeyFor(target.id), "");
      setDeleteTarget(null);
      setDeleteError("");
      if (target.id === currentId) {
        storageSet(draftKeyFor(null), "");
        chooseConversation(null, "");
      }
      void invalidate();
    },
    onError: (e) => setDeleteError(errText(e)),
  });

  // 生成 (auto: expand first→last, then extend) and 往后延伸 (extend:
  // new content from the ending, tail never repeated) share clear/restore;
  // only the intent and the empty-input wording differ.
  const submit = (intent: "auto" | "extend") => {
    if (busy) return;
    const text = draft.trim();
    if (!text) {
      setDraftError(
        intent === "extend"
          ? "请先输入要往后延伸的段落"
          : deslopOnly
            ? "请先输入要去AI味的旧联想"
            : "请先输入内容",
      );
      return;
    }
    setDraftError("");
    setSendError("");
    const typed = draft;
    setDraft("");
    sendOnce({ content: text, intent, typed });
  };

  // Optional per-output deslop: generation shows directly; the
  // button under each output runs Studio 07 on that output only,
  // then reads「恢复原文」and toggles between stored texts.
  // Failure keeps the original and states why, retryable.
  const [deslopErrors, setDeslopErrors] = useState<Record<string, string>>({});
  const deslopMut = useMutation({
    mutationFn: async (vars: {
      key: string;
      messageId: number;
      candidateIndex: number | null;
    }) =>
      api.deslopIdeaMessage({
        thread,
        messageId: vars.messageId,
        candidateIndex: vars.candidateIndex,
      }),
    onSuccess: (res, vars) => {
      setDeslopErrors((prev) => ({
        ...prev,
        [vars.key]: res.applied ? "" : res.message,
      }));
      void invalidate();
    },
    onError: (e, vars) => {
      setDeslopErrors((prev) => ({
        ...prev,
        [vars.key]: `去AI化未完成，原文已保留，可重试。（${errText(e)}）`,
      }));
    },
  });
  const deslopButton = (m: IdeaMessage, candidateIndex: number | null) => {
    const key = `deslop-${m.id}-${candidateIndex ?? "content"}`;
    const showing = m.deslopStates.find(
      (st) => st.candidateIndex === candidateIndex,
    )?.showing;
    const pending =
      deslopMut.isPending && deslopMut.variables?.key === key;
    return (
      <>
        <button
          type="button"
          aria-label={
            showing === "deslopped" ? "恢复原文" : "去AI化这条产出"
          }
          disabled={busy || deslopMut.isPending}
          onClick={() =>
            deslopMut.mutate({
              key,
              messageId: m.id,
              candidateIndex,
            })
          }
          className={actionButton}
        >
          {pending ? (
            <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.7} />
          ) : showing === "deslopped" ? (
            <RotateCcw className="h-4 w-4" strokeWidth={1.7} />
          ) : (
            <Sparkles className="h-4 w-4" strokeWidth={1.7} />
          )}
          {pending
            ? showing === "deslopped"
              ? "恢复中…"
              : "去AI化中…"
            : showing === "deslopped"
              ? "恢复原文"
              : "去AI化"}
        </button>
        {deslopErrors[key] && (
          <p role="alert" className="w-full px-1 text-xs text-[var(--danger)]">
            {deslopErrors[key]}
          </p>
        )}
      </>
    );
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(""), 1600);
    } catch {
      setSendError("复制失败");
    }
  };

  // Floating composer geometry, same as chat.tsx: the message area
  // fills the column and carries the floating block's height as
  // bottom padding; the keyboard lifts only the block, by transform.
  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const composerBlockRef = useKeyboardLift(active);
  useLayoutEffect(() => {
    const block = composerBlockRef.current;
    const scroller = scrollRef.current;
    if (!block || !scroller) return;
    const apply = () => {
      if (block.style.transform) return;
      scroller.style.paddingBottom = `${block.offsetHeight + 8}px`;
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(block);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", apply);
    block.addEventListener(LIFT_REST_EVENT, apply);
    return () => {
      ro.disconnect();
      vv?.removeEventListener("resize", apply);
      block.removeEventListener(LIFT_REST_EVENT, apply);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!el || el.clientWidth === 0) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 40), 144)}px`;
  }, [draft, active]);

  // A chat opens at its newest turn and follows new rounds.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && active) el.scrollTop = el.scrollHeight;
  }, [messages.length, busy, active, chatQuery.isPending]);

  const composerTall = draft.includes("\n") || draft.length > 34;
  const accentButton =
    thread === "ntr"
      ? "bg-[var(--vermilion)] text-[var(--on-vermilion)]"
      : "bg-[var(--accent)] text-[var(--on-accent)]";

  const renderMessage = (m: IdeaMessage) => {
    if (m.role === "user") {
      return (
        <div key={m.id} className="flex justify-end">
          <div className="max-w-[85%] rounded-[var(--radius)] rounded-br-sm bg-[var(--accent-soft)] px-3.5 py-2.5">
            <p className="text-sm leading-6 whitespace-pre-wrap text-[var(--text)]">
              {m.content}
            </p>
            {/* 用户气泡复制按钮（2026-12-28）：气泡底部复制该条
                已发送的输入内容原文；NTR 页同款在 chat.tsx。 */}
            <div className="-mr-1.5 flex justify-end pt-0.5">
              <button
                type="button"
                aria-label={
                  copiedKey === `user-${m.id}`
                    ? "已复制这条输入内容"
                    : "复制这条输入内容"
                }
                onClick={() => void copyText(`user-${m.id}`, m.content)}
                className="inline-flex min-h-9 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)] hover:text-[var(--text)]"
              >
                {copiedKey === `user-${m.id}` ? (
                  <Check className="h-4 w-4" strokeWidth={1.7} />
                ) : (
                  <Copy className="h-4 w-4" strokeWidth={1.7} />
                )}
                {copiedKey === `user-${m.id}` ? "已复制" : "复制"}
              </button>
            </div>
          </div>
        </div>
      );
    }
    if (m.kind === "candidates") {
      return (
        <div key={m.id} className="space-y-2">
          {m.reply && (
            <p className="px-1 text-xs text-[var(--dim)]">{m.reply}</p>
          )}
          {m.candidates.map((c, i) => (
            <div
              key={`${m.id}-${i}`}
              className="rounded-[var(--radius)] rounded-bl-sm border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
            >
              <p className="text-sm font-medium text-[var(--text)]">
                {i + 1}. {c.title}
              </p>
              {c.difference && (
                <p className="pt-0.5 text-xs leading-5 text-[var(--dim)]">
                  {c.difference}
                </p>
              )}
              <p className="font-story pt-1.5 text-base leading-7 whitespace-pre-wrap text-[var(--text)]">
                {c.text}
              </p>
              <div className="flex flex-wrap items-center gap-1 pt-2">
                <button
                  type="button"
                  aria-label={`展开成指令：${c.title}`}
                  disabled={busy || deslopOnly}
                  onClick={() =>
                    sendOnce({
                      content: `展开「${c.title}」`,
                      intent: "instruction",
                      sourceText: c.text,
                    })
                  }
                  className={actionButton}
                >
                  <Lightbulb className="h-4 w-4" strokeWidth={1.7} />
                  展开成指令
                </button>
                <FillGenerateButtons
                  text={c.text}
                  label={c.title}
                  onFill={onFill}
                  onGenerate={onGenerate}
                />
                {deslopButton(m, i)}
              </div>
            </div>
          ))}
        </div>
      );
    }
    if (m.kind === "instruction") {
      const key = `instruction-${m.id}`;
      return (
        <div key={m.id}>
          {m.reply && (
            <p className="px-1 pb-1 text-xs text-[var(--dim)]">{m.reply}</p>
          )}
          <div className="rounded-[var(--radius)] rounded-bl-sm border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
            <p className="pb-1.5 text-xs text-[var(--dim)]">指令段</p>
            <p className="font-story text-base leading-7 whitespace-pre-wrap text-[var(--text)]">
              {m.content}
            </p>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1">
            <FillGenerateButtons
              text={m.content}
              onFill={onFill}
              onGenerate={onGenerate}
            />
            <button
              type="button"
              aria-label="复制指令段"
              onClick={() => void copyText(key, m.content)}
              className={actionButton}
            >
              {copiedKey === key ? (
                <Check className="h-4 w-4" strokeWidth={1.7} />
              ) : (
                <Copy className="h-4 w-4" strokeWidth={1.7} />
              )}
              {copiedKey === key ? "已复制" : "复制"}
            </button>
            <button
              type="button"
              aria-label="再改一版指令"
              disabled={busy || deslopOnly}
              onClick={() => {
                // 再改一版＝根据整段原文重新改写一版（不是接尾巴）；输入框意见最高优先
                const opinion = draft.trim();
                if (opinion) setDraft("");
                sendOnce({
                  content: opinion ? `再改一版：${opinion}` : "再改一版",
                  intent: "revise",
                  sourceText: m.content,
                  typed: opinion ? draft : undefined,
                });
              }}
              className={actionButton}
            >
              <RefreshCcw className="h-4 w-4" strokeWidth={1.7} />
              再改一版
            </button>
            {deslopButton(m, null)}
          </div>
        </div>
      );
    }
    return (
      <div key={m.id}>
        <div className="flex">
          <div className="max-w-[92%] rounded-[var(--radius)] rounded-bl-sm border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
            <p className="text-base leading-7 whitespace-pre-wrap text-[var(--text)]">
              {m.content}
            </p>
          </div>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1">
          {deslopButton(m, null)}
        </div>
      </div>
    );
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div className="relative z-20 flex shrink-0 items-center gap-1 px-3 pt-1 pb-2 sm:px-4">
        <p className="min-w-0 flex-1 truncate px-1 text-xs text-[var(--dim)]">
          {bookTitle.startsWith("《") ? bookTitle : `《${bookTitle}》`} ·{" "}
          {thread === "ntr" ? "NTR" : "主线"}
        </p>
        <button
          type="button"
          aria-label="联想对话历史"
          aria-expanded={historyOpen}
          onClick={() => setHistoryOpen((v) => !v)}
          className={`${iconButton} ${
            historyOpen
              ? "bg-[var(--accent-soft)] text-[var(--accent-strong)]"
              : "text-[var(--dim)] hover:text-[var(--text)]"
          }`}
        >
          <History className="h-5 w-5" strokeWidth={1.7} />
        </button>
        {currentConversation && (
          <button
            type="button"
            aria-label="清空当前联想对话"
            disabled={busy || deleteMut.isPending}
            onClick={() => {
              setDeleteError("");
              setDeleteTarget(currentConversation);
            }}
            className={`${iconButton} text-[var(--dim)] hover:text-[var(--danger)]`}
          >
            <Trash2 className="h-5 w-5" strokeWidth={1.7} />
          </button>
        )}
        <button
          type="button"
          aria-label="新联想对话"
          disabled={busy}
          onClick={startNewConversation}
          className={`${iconButton} text-[var(--dim)] hover:text-[var(--text)]`}
        >
          <Plus className="h-5 w-5" strokeWidth={1.7} />
        </button>

        {historyOpen && (
          <div className="absolute top-full right-3 left-3 z-30 rounded-[24px] bg-[var(--surface)] p-2 shadow-[var(--shadow-composer)] sm:right-4 sm:left-auto sm:w-96">
            <div className="flex items-center justify-between px-2 pt-1 pb-1">
              <p className="text-xs text-[var(--dim)]">历史</p>
              <button
                type="button"
                aria-label="关闭联想对话历史"
                onClick={() => setHistoryOpen(false)}
                className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--accent-soft)]"
              >
                <X className="h-4 w-4" strokeWidth={1.7} />
              </button>
            </div>
            {conversations.length === 0 ? (
              <p className="px-2 py-3 text-xs text-[var(--dim)]">暂无</p>
            ) : (
              <div className="max-h-[58dvh] space-y-0.5 overflow-y-auto">
                {conversations.map((c) => {
                  const current = c.id === currentId;
                  const at = new Date(c.updatedAt);
                  return (
                    <div
                      key={c.id}
                      className={`flex items-center gap-1 rounded-[var(--radius)] ${
                        current
                          ? "bg-[var(--accent-soft)]"
                          : "hover:bg-[var(--bg)]"
                      }`}
                    >
                      <button
                        type="button"
                        aria-label={`打开联想对话：${c.title}`}
                        aria-current={current ? "true" : undefined}
                        disabled={busy}
                        onClick={() => chooseConversation(c.id)}
                        className="min-h-11 min-w-0 flex-1 rounded-[var(--radius)] px-3 py-2 text-left disabled:opacity-50"
                      >
                        <span className="block truncate text-sm text-[var(--text)]">
                          {c.title}
                        </span>
                        <span className="block pt-0.5 text-xs text-[var(--dim)]">
                          {Number.isNaN(at.getTime())
                            ? ""
                            : at.toLocaleString("zh-CN", {
                                month: "numeric",
                                day: "numeric",
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label={`删除联想对话：${c.title}`}
                        disabled={busy || deleteMut.isPending}
                        onClick={() => {
                          setDeleteError("");
                          setDeleteTarget(c);
                        }}
                        className="mr-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--surface)] hover:text-[var(--danger)] disabled:opacity-50"
                      >
                        <Trash2 className="h-4 w-4" strokeWidth={1.7} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto px-3 sm:px-4"
      >
        {chatQuery.isPending ? (
          <p className="py-10 text-center text-sm text-[var(--dim)]">加载中…</p>
        ) : chatQuery.isError ? (
          <p className="py-10 text-center text-sm text-[var(--danger)]">
            加载失败，
            <button
              type="button"
              className="underline"
              onClick={() => chatQuery.refetch()}
            >
              点此重试
            </button>
          </p>
        ) : messages.length === 0 && !busy ? (
          <div className="flex flex-col items-center gap-2 py-16 text-[var(--dim)]">
            <Lightbulb className="h-6 w-6" strokeWidth={1.5} />
            <p className="text-sm">联想</p>
          </div>
        ) : (
          <div className="mx-auto max-w-3xl space-y-4">
            {messages.map(renderMessage)}
            {busy && sendMut.variables && (
              <>
                <div className="flex justify-end">
                  <div className="max-w-[85%] rounded-[var(--radius)] rounded-br-sm bg-[var(--accent-soft)] px-3.5 py-2.5">
                    <p className="text-sm leading-6 whitespace-pre-wrap text-[var(--text)]">
                      {sendMut.variables.content}
                    </p>
                    <div className="-mr-1.5 flex justify-end pt-0.5">
                      <button
                        type="button"
                        aria-label={
                          copiedKey === "user-pending"
                            ? "已复制这条输入内容"
                            : "复制这条输入内容"
                        }
                        onClick={() =>
                          void copyText(
                            "user-pending",
                            sendMut.variables.content,
                          )
                        }
                        className="inline-flex min-h-9 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)] hover:text-[var(--text)]"
                      >
                        {copiedKey === "user-pending" ? (
                          <Check className="h-4 w-4" strokeWidth={1.7} />
                        ) : (
                          <Copy className="h-4 w-4" strokeWidth={1.7} />
                        )}
                        {copiedKey === "user-pending" ? "已复制" : "复制"}
                      </button>
                    </div>
                  </div>
                </div>
                <p
                  role="status"
                  className="flex items-center gap-2 px-1 text-xs text-[var(--dim)]"
                >
                  <Loader2 className="h-4 w-4 animate-spin" />
                  联想中…
                </p>
              </>
            )}
          </div>
        )}
      </div>

      <div
        ref={composerBlockRef}
        className="composer-block pb-safe absolute inset-x-0 bottom-0 z-10 flex max-h-full flex-col px-3 pt-2 sm:px-4"
      >
        <div className="mx-auto mb-3 flex min-h-0 w-full max-w-3xl flex-col">
          {preferencesOpen && (
            <PreferencesPanel
              thread={thread}
              preferences={preferences}
              accentButton={accentButton}
              onClose={() => setPreferencesOpen(false)}
              onChanged={() => void invalidate()}
            />
          )}
          {sendError && (
            <p
              role="alert"
              className="mb-2 shrink-0 rounded-[var(--radius)] border border-[var(--danger)] px-3 py-2 text-sm text-[var(--danger)]"
            >
              {sendError}
            </p>
          )}
          <div className="mb-2 flex shrink-0 flex-wrap gap-2">
            <button
              type="button"
              aria-label="联想下一段走向"
              disabled={busy || deslopOnly}
              onClick={() => {
                if (busy) return;
                setDraftError("");
                setSendError("");
                const seed = draft.trim();
                if (seed) {
                  // Text already in the box is the seed, verbatim:
                  // it becomes the user turn, the box clears like an
                  // ordinary send, and failure restores it via typed.
                  const typed = draft;
                  setDraft("");
                  sendOnce({
                    content: seed,
                    intent: "candidates",
                    candidateSeed: true,
                    typed,
                  });
                  return;
                }
                sendOnce({
                  content: "联想下一段走向",
                  intent: "candidates",
                });
              }}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-full bg-[var(--surface)] px-3.5 text-xs text-[var(--text)] shadow-[var(--shadow-soft)] disabled:opacity-50"
            >
              <Lightbulb className="h-4 w-4" strokeWidth={1.7} />
              下一段走向
            </button>
            <button
              type="button"
              aria-label="长期偏好"
              aria-expanded={preferencesOpen}
              onClick={() => setPreferencesOpen((v) => !v)}
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-full px-3.5 text-xs shadow-[var(--shadow-soft)] ${
                preferencesOpen
                  ? "bg-[var(--accent-soft)] font-medium text-[var(--accent-strong)]"
                  : "bg-[var(--surface)] text-[var(--text)]"
              }`}
            >
              <SlidersHorizontal className="h-4 w-4" strokeWidth={1.7} />
              偏好{preferences.length > 0 ? ` · ${preferences.length}` : ""}
            </button>
            <button
              type="button"
              aria-label="不生成大尺度"
              aria-pressed={noExplicit}
              onClick={toggleNoExplicit}
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-full px-3.5 text-xs shadow-[var(--shadow-soft)] ${
                noExplicit
                  ? "bg-[var(--accent-soft)] font-medium text-[var(--accent-strong)]"
                  : "bg-[var(--surface)] text-[var(--text)]"
              }`}
            >
              <Check
                className={`h-4 w-4 ${noExplicit ? "" : "opacity-0"}`}
                strokeWidth={1.7}
              />
              不生成大尺度
            </button>
            <button
              type="button"
              aria-label="插入大尺度"
              aria-pressed={insertExplicit}
              onClick={toggleInsertExplicit}
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-full px-3.5 text-xs shadow-[var(--shadow-soft)] ${
                insertExplicit
                  ? "bg-[var(--accent-soft)] font-medium text-[var(--accent-strong)]"
                  : "bg-[var(--surface)] text-[var(--text)]"
              }`}
            >
              <Check
                className={`h-4 w-4 ${insertExplicit ? "" : "opacity-0"}`}
                strokeWidth={1.7}
              />
              插入大尺度
            </button>
            <button
              type="button"
              aria-label="去AI味"
              aria-pressed={deslopOnly}
              onClick={toggleDeslopOnly}
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-full px-3.5 text-xs shadow-[var(--shadow-soft)] ${
                deslopOnly
                  ? "bg-[var(--accent-soft)] font-medium text-[var(--accent-strong)]"
                  : "bg-[var(--surface)] text-[var(--text)]"
              }`}
            >
              <Check
                className={`h-4 w-4 ${deslopOnly ? "" : "opacity-0"}`}
                strokeWidth={1.7}
              />
              去AI味
            </button>
          </div>

          <div
            className={`composer-capsule flex shrink-0 gap-1 rounded-[28px] border-none bg-[var(--surface)] p-1.5 shadow-[var(--shadow-composer)] outline-none ${
              composerTall ? "flex-wrap items-center" : "items-end"
            }`}
          >
            <div
              className={
                composerTall ? "order-1 w-full min-w-0" : "min-w-0 flex-1"
              }
            >
              <label htmlFor={`idea-composer-${thread}`} className="sr-only">
                联想输入
              </label>
              <textarea
                id={`idea-composer-${thread}`}
                {...FIELDS.sendIdeaMessage.content}
                rows={1}
                ref={composerRef}
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setDraftError("");
                }}
                placeholder={deslopOnly ? "旧联想" : "走向，或聊剧情"}
                className="font-story block max-h-36 min-h-10 w-full resize-none overflow-y-auto border-none bg-transparent px-2.5 py-2 text-base leading-6 text-[var(--text)] shadow-none outline-none placeholder:text-[var(--dim)] focus:outline-none focus:ring-0 focus-visible:outline-none"
              />
              {draftError && (
                <p className="px-2.5 pt-0.5 pb-1 text-xs text-[var(--danger)]">
                  {draftError}
                </p>
              )}
            </div>
            <div
              className={`flex shrink-0 items-center gap-1.5 ${
                composerTall ? "order-2 ml-auto" : ""
              }`}
            >
              <button
                type="button"
                aria-label="往后延伸"
                onClick={(e) => {
                  e.stopPropagation();
                  submit("extend");
                }}
                disabled={busy || deslopOnly}
                className="inline-flex h-10 shrink-0 items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2.5 text-sm whitespace-nowrap text-[var(--accent-strong)] disabled:opacity-50"
              >
                <MoveRight className="h-4 w-4 shrink-0" strokeWidth={1.9} />
                往后延伸
              </button>
              <button
                type="button"
                aria-label="联想生成"
                onClick={(e) => {
                  e.stopPropagation();
                  submit("auto");
                }}
                disabled={busy}
                className={`inline-flex h-10 shrink-0 items-center gap-1 rounded-full px-3 text-sm font-medium whitespace-nowrap disabled:opacity-50 ${accentButton}`}
              >
                {busy ? (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                ) : (
                  <ArrowUp className="h-4 w-4 shrink-0" strokeWidth={2} />
                )}
                生成
              </button>
            </div>
          </div>
        </div>
      </div>
      {deleteTarget && (
        <div
          className="pt-safe fixed inset-0 z-40 flex items-center justify-center bg-black/40 px-6"
          onClick={(e) => {
            if (e.target === e.currentTarget && !deleteMut.isPending) {
              setDeleteTarget(null);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={
              deleteTarget.id === currentId ? "清空当前对话" : "删除对话"
            }
            className="w-full max-w-sm rounded-[var(--radius)] bg-[var(--surface)] p-4"
          >
            <p className="text-base font-medium text-[var(--text)]">
              {deleteTarget.id === currentId
                ? "清空当前对话？"
                : "删除这条对话？"}
            </p>
            {deleteError && (
              <p role="alert" className="pt-2 text-sm text-[var(--danger)]">
                {deleteError}
              </p>
            )}
            <div className="flex gap-2 pt-4">
              <button
                type="button"
                aria-label="取消删除联想对话"
                disabled={deleteMut.isPending}
                onClick={() => setDeleteTarget(null)}
                className="min-h-11 flex-1 rounded-[var(--radius)] border border-[var(--border)] text-sm text-[var(--text)] disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                aria-label={
                  deleteTarget.id === currentId
                    ? "确认清空当前联想对话"
                    : "确认删除联想对话"
                }
                disabled={deleteMut.isPending}
                onClick={() => deleteMut.mutate(deleteTarget)}
                className="min-h-11 flex-1 rounded-[var(--radius)] bg-[var(--danger)] text-sm font-medium text-[var(--on-danger)] disabled:opacity-50"
              >
                {deleteMut.isPending
                  ? "处理中…"
                  : deleteTarget.id === currentId
                    ? "清空"
                    : "删除"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// 长期偏好面板：这本书这条分支存下的规矩，可看、可改、可删、可手加。
// 对话里说「以后……」存下的也在这里。
function PreferencesPanel({
  thread,
  preferences,
  accentButton,
  onClose,
  onChanged,
}: {
  thread: Thread;
  preferences: ApiResponse<typeof api, "listIdeaChat">["preferences"];
  accentButton: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [newText, setNewText] = useState("");
  const [newError, setNewError] = useState("");
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editText, setEditText] = useState("");
  const [error, setError] = useState("");

  const addMut = useMutation({
    mutationFn: async () =>
      api.addIdeaPreference({ thread, content: newText.trim() }),
    onSuccess: () => {
      setNewText("");
      setError("");
      onChanged();
    },
    onError: (e) => setError(errText(e)),
  });
  const updateMut = useMutation({
    mutationFn: async (id: number) =>
      api.updateIdeaPreference({ thread, id, content: editText.trim() }),
    onSuccess: () => {
      setEditingId(null);
      setError("");
      onChanged();
    },
    onError: (e) => setError(errText(e)),
  });
  const deleteMut = useMutation({
    mutationFn: async (id: number) => api.deleteIdeaPreference({ thread, id }),
    onSuccess: () => {
      setError("");
      onChanged();
    },
    onError: (e) => setError(errText(e)),
  });

  return (
    <div className="mb-2 min-h-0 overflow-y-auto rounded-[24px] bg-[var(--surface)] p-3 shadow-[var(--shadow-soft)]">
      <div className="flex items-center justify-between pb-1">
        <p className="text-xs text-[var(--dim)]">偏好</p>
        <button
          type="button"
          aria-label="关闭偏好"
          onClick={onClose}
          className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--accent-soft)]"
        >
          <X className="h-4 w-4" strokeWidth={1.7} />
        </button>
      </div>
      {preferences.length === 0 ? (
        <p className="py-1 text-xs text-[var(--dim)]">暂无</p>
      ) : (
        <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
          {preferences.map((p) =>
            editingId === p.id ? (
              <div key={p.id} className="rounded-[var(--radius)] bg-[var(--bg)] p-2.5">
                <label htmlFor={`idea-preference-edit-${p.id}`} className="sr-only">
                  修改偏好
                </label>
                <textarea
                  id={`idea-preference-edit-${p.id}`}
                  {...FIELDS.updateIdeaPreference.content}
                  rows={2}
                  value={editText}
                  onChange={(e) => setEditText(e.target.value)}
                  className="w-full rounded-[var(--radius)] border-none bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] shadow-none outline-none focus:outline-none focus:ring-0 focus-visible:outline-none"
                />
                <div className="flex gap-2 pt-2">
                  <button
                    type="button"
                    aria-label="保存偏好"
                    disabled={updateMut.isPending || !editText.trim()}
                    onClick={() => updateMut.mutate(p.id)}
                    className={`min-h-9 rounded-full px-4 text-sm font-medium disabled:opacity-50 ${accentButton}`}
                  >
                    保存
                  </button>
                  <button
                    type="button"
                    aria-label="取消修改偏好"
                    onClick={() => setEditingId(null)}
                    className="min-h-9 rounded-full border border-[var(--border)] px-4 text-sm text-[var(--text)]"
                  >
                    取消
                  </button>
                </div>
              </div>
            ) : (
              <div
                key={p.id}
                className="flex items-start gap-1 rounded-[var(--radius)] bg-[var(--bg)] px-3 py-2"
              >
                <p className="min-w-0 flex-1 text-sm leading-6 whitespace-pre-wrap text-[var(--text)]">
                  {p.content}
                </p>
                <button
                  type="button"
                  aria-label={`修改偏好：${p.content}`}
                  onClick={() => {
                    setEditingId(p.id);
                    setEditText(p.content);
                  }}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--accent-soft)]"
                >
                  <Pencil className="h-4 w-4" strokeWidth={1.7} />
                </button>
                <button
                  type="button"
                  aria-label={`删除偏好：${p.content}`}
                  disabled={deleteMut.isPending}
                  onClick={() => deleteMut.mutate(p.id)}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--danger)] hover:bg-[var(--accent-soft)] disabled:opacity-50"
                >
                  <Trash2 className="h-4 w-4" strokeWidth={1.7} />
                </button>
              </div>
            ),
          )}
        </div>
      )}
      <div className="flex items-end gap-2 pt-2">
        <div className="min-w-0 flex-1">
          <label htmlFor={`idea-preference-new-${thread}`} className="sr-only">
            新增偏好
          </label>
          <textarea
            id={`idea-preference-new-${thread}`}
            {...FIELDS.addIdeaPreference.content}
            rows={1}
            value={newText}
            onChange={(e) => {
              setNewText(e.target.value);
              setNewError("");
            }}
            placeholder="以后……"
            className="block w-full resize-none rounded-[var(--radius)] border-none bg-[var(--bg)] px-3 py-2 text-sm leading-6 text-[var(--text)] shadow-none outline-none placeholder:text-[var(--dim)] focus:outline-none focus:ring-0 focus-visible:outline-none"
          />
          {newError && (
            <p className="pt-1 text-xs text-[var(--danger)]">{newError}</p>
          )}
        </div>
        <button
          type="button"
          aria-label="添加偏好"
          disabled={addMut.isPending}
          onClick={() => {
            if (!newText.trim()) {
              setNewError("请填写偏好");
              return;
            }
            addMut.mutate();
          }}
          className={`inline-flex min-h-10 shrink-0 items-center gap-1 rounded-full px-3.5 text-sm font-medium disabled:opacity-50 ${accentButton}`}
        >
          <Plus className="h-4 w-4" strokeWidth={1.7} />
          添加
        </button>
      </div>
      {error && (
        <p role="alert" className="pt-2 text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
    </div>
  );
}
