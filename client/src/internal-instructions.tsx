// 内部指令 panel (sidebar entry): the complete internal
// instructions generation actually runs under — flow overview,
// per-step prompt assembly, every fixed rule verbatim, dynamic
// parts marked — searchable by keyword (filter + highlight + hit
// count + prev/next jump), editable block by block (saved edits
// are what generation sends next; 恢复默认 returns to the
// built-in), and downloadable as one .txt. Data comes from
// getPromptRules, assembled server-side from the same rule blocks
// the pipeline sends, with saved edits applied. Descriptive
// sections （流程/拼装/程序清单） have no editable blocks: they are
// never sent to the model, so editing them could not take effect.

import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Pencil,
  RotateCcw,
  ScrollText,
  Search,
  X,
} from "lucide-react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();
import { downloadTxt, errText } from "./download";
import { countOccurrences, splitByQuery } from "./instruction-search";

type Section = ApiResponse<typeof api, "getPromptRules">["sections"][number];
type Block = Section["blocks"][number];

function HighlightedText({
  text,
  query,
  offset,
  currentHit,
}: {
  text: string;
  query: string;
  offset: number;
  currentHit: number;
}) {
  if (!query) return <>{text}</>;
  let hitIndex = offset;
  return (
    <>
      {splitByQuery(text, query).map((part, i) => {
        if (!part.hit) return <span key={i}>{part.text}</span>;
        const index = hitIndex;
        hitIndex += 1;
        const current = index === currentHit;
        return (
          <mark
            key={i}
            data-hit-index={index}
            className={
              current
                ? "rounded-sm bg-[var(--vermilion)] px-0.5 text-[var(--on-vermilion)]"
                : "rounded-sm bg-[var(--accent-soft)] px-0.5 text-[var(--text)]"
            }
          >
            {part.text}
          </mark>
        );
      })}
    </>
  );
}

export function InternalInstructionsPanel({
  bookId,
  onClose,
}: {
  bookId: number | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [openSection, setOpenSection] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [search, setSearch] = useState("");
  const [currentHit, setCurrentHit] = useState(0);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [editError, setEditError] = useState("");
  const [confirmResetId, setConfirmResetId] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const promptRules = useQuery({
    queryKey: ["promptRules", bookId],
    queryFn: () => api.getPromptRules({}),
  });
  const sections = promptRules.data?.sections ?? [];
  const fullText = sections
    .map((s) => `【${s.title}】\n${s.body}`)
    .join("\n\n");
  const firstTitle = sections[0]?.title ?? null;
  const effectiveOpen = openSection ?? firstTitle;

  const query = search.trim();
  const searching = query.length > 0;

  // Display model: searching filters to sections (and edit rows)
  // containing the keyword, all expanded; hit offsets are assigned
  // in render order (section title, then body) so the count, the
  // highlights and prev/next jumps always agree.
  const display = useMemo(() => {
    let cursor = 0;
    const rows: {
      section: Section;
      blocks: Block[];
      titleOffset: number;
      bodyOffset: number;
      blockTitleOffsets: Map<string, number>;
    }[] = [];
    for (const section of sections) {
      const titleHits = searching ? countOccurrences(section.title, query) : 0;
      const bodyHits = searching ? countOccurrences(section.body, query) : 0;
      const blocks = searching
        ? section.blocks.filter(
            (b) =>
              countOccurrences(b.title, query) +
                countOccurrences(b.body, query) >
              0,
          )
        : section.blocks;
      if (searching && titleHits + bodyHits === 0 && blocks.length === 0) {
        continue;
      }
      const titleOffset = cursor;
      cursor += titleHits;
      const bodyOffset = cursor;
      cursor += bodyHits;
      const blockTitleOffsets = new Map<string, number>();
      if (searching) {
        for (const b of blocks) {
          blockTitleOffsets.set(b.id, cursor);
          cursor += countOccurrences(b.title, query);
        }
      }
      rows.push({ section, blocks, titleOffset, bodyOffset, blockTitleOffsets });
    }
    return { rows, totalHits: cursor };
  }, [sections, query, searching]);
  const totalHits = display.totalHits;

  useEffect(() => {
    setCurrentHit(0);
  }, [query]);

  // Jump to the current hit (first hit shortly after typing, so
  // the reader lands on it without tapping next).
  useEffect(() => {
    if (!searching || totalHits === 0) return;
    const timer = window.setTimeout(() => {
      panelRef.current
        ?.querySelector(`[data-hit-index="${currentHit}"]`)
        ?.scrollIntoView({ block: "center" });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [currentHit, query, searching, totalHits]);

  const jumpHit = (delta: number) => {
    if (totalHits === 0) return;
    setCurrentHit((c) => (c + delta + totalHits) % totalHits);
  };

  const copyAll = async () => {
    if (!fullText) return;
    try {
      await navigator.clipboard.writeText(fullText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      downloadTxt("内部指令.txt", fullText);
    }
  };

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["promptRules", bookId] });
  const saveMut = useMutation({
    mutationFn: async (args: { id: string; body: string }) =>
      api.updateRuleBlock(args),
    onSuccess: () => {
      setEditingId(null);
      setEditError("");
      void invalidate();
    },
    onError: (e) => setEditError(errText(e)),
  });
  const resetMut = useMutation({
    mutationFn: async (id: string) => api.resetRuleBlock({ id }),
    onSuccess: () => {
      setConfirmResetId(null);
      setEditingId(null);
      setEditError("");
      void invalidate();
    },
    onError: (e) => setEditError(errText(e)),
  });

  const startEdit = (block: Block) => {
    setEditingId(block.id);
    setDraft(block.body);
    setEditError("");
    setConfirmResetId(null);
  };

  return (
    <div
      ref={panelRef}
      className="pb-safe mx-auto w-full max-w-3xl px-4 pt-4 pb-6"
    >
      <div className="sticky top-0 z-10 -mx-4 bg-[var(--bg)] px-4 pt-1 pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-label="返回"
            onClick={onClose}
            className="inline-flex min-h-9 items-center gap-1 rounded-full border border-[var(--border)] px-3 text-sm text-[var(--text)]"
          >
            <ChevronDown className="h-4 w-4 rotate-90" />
            返回
          </button>
          <span className="inline-flex min-h-9 items-center gap-1.5 rounded-full bg-[var(--accent)] px-4 text-sm font-medium text-[var(--on-accent)]">
            <ScrollText className="h-4 w-4" />
            内部指令
          </span>
          <span className="flex-1" />
          <button
            type="button"
            aria-label="复制全部内部指令"
            onClick={() => void copyAll()}
            disabled={!promptRules.data}
            className="inline-flex min-h-9 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)] disabled:opacity-50"
          >
            {copied ? (
              <Check className="h-4 w-4" />
            ) : (
              <Copy className="h-4 w-4" />
            )}
            {copied ? "已复制" : "复制全部"}
          </button>
          <button
            type="button"
            aria-label="下载内部指令 TXT"
            onClick={() => downloadTxt("内部指令.txt", fullText)}
            disabled={!promptRules.data}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-[var(--border)] px-4 text-sm text-[var(--text)] disabled:opacity-50"
          >
            <Download className="h-4 w-4" />
            下载TXT
          </button>
        </div>
        <div className="mt-2 flex items-center gap-1.5">
          <div className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-full bg-[var(--surface)] px-3 shadow-[var(--shadow-soft)]">
            <Search className="h-4 w-4 shrink-0 text-[var(--dim)]" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  jumpHit(e.shiftKey ? -1 : 1);
                }
              }}
              placeholder="搜索关键词"
              aria-label="搜索内部指令"
              enterKeyHint="search"
              className="min-w-0 flex-1 bg-transparent text-base text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
              style={{ boxShadow: "none" }}
            />
            {searching && (
              <>
                <span className="shrink-0 text-xs whitespace-nowrap text-[var(--dim)]">
                  {totalHits > 0
                    ? `${Math.min(currentHit + 1, totalHits)}/${totalHits}`
                    : "无命中"}
                </span>
                <button
                  type="button"
                  aria-label="清除搜索"
                  onClick={() => setSearch("")}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--dim)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </>
            )}
          </div>
          <button
            type="button"
            aria-label="上一个命中"
            onClick={() => jumpHit(-1)}
            disabled={!searching || totalHits === 0}
            className="flex h-11 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--surface)] text-[var(--dim)] shadow-[var(--shadow-soft)] disabled:opacity-40"
          >
            <ChevronUp className="h-5 w-5" />
          </button>
          <button
            type="button"
            aria-label="下一个命中"
            onClick={() => jumpHit(1)}
            disabled={!searching || totalHits === 0}
            className="flex h-11 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--surface)] text-[var(--dim)] shadow-[var(--shadow-soft)] disabled:opacity-40"
          >
            <ChevronDown className="h-5 w-5" />
          </button>
        </div>
      </div>

      <div className="mt-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
        {promptRules.isPending && (
          <p className="py-6 text-center text-sm text-[var(--dim)]">加载中…</p>
        )}
        {promptRules.isError && (
          <p className="py-6 text-center text-sm text-[var(--danger)]">
            内部指令加载失败，
            <button
              type="button"
              className="underline"
              onClick={() => promptRules.refetch()}
            >
              点此重试
            </button>
          </p>
        )}
        {promptRules.data && searching && display.rows.length === 0 && (
          <p className="py-6 text-center text-sm text-[var(--dim)]">无命中</p>
        )}
        {promptRules.data &&
          display.rows.map(({ section, blocks, titleOffset, bodyOffset, blockTitleOffsets }, i) => {
            const open = searching || effectiveOpen === section.title;
            return (
              <section
                key={section.title}
                className={i === 0 ? "" : "border-t border-[var(--border)]"}
              >
                <button
                  type="button"
                  aria-expanded={open}
                  aria-label={section.title}
                  onClick={() =>
                    setOpenSection(open && !searching ? "" : section.title)
                  }
                  className="flex min-h-10 w-full items-center gap-2 py-1 text-left"
                >
                  <ChevronDown
                    className={`h-4 w-4 shrink-0 text-[var(--dim)] transition-transform ${open ? "rotate-180" : ""}`}
                  />
                  <span className="text-sm font-medium text-[var(--accent)]">
                    <HighlightedText
                      text={section.title}
                      query={query}
                      offset={titleOffset}
                      currentHit={currentHit}
                    />
                  </span>
                  {section.blocks.some((b) => b.edited) && (
                    <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-xs text-[var(--accent-strong)]">
                      已改
                    </span>
                  )}
                </button>
                {open && (
                  <div className="flex flex-col pb-3">
                    <p className={`whitespace-pre-wrap text-sm leading-6 text-[var(--text)] ${searching ? "order-2" : ""}`}>
                      <HighlightedText
                        text={section.body}
                        query={query}
                        offset={bodyOffset}
                        currentHit={currentHit}
                      />
                    </p>
                    {blocks.length > 0 && (
                      <div className={searching ? "order-1 mb-2 border-b border-[var(--border)] pb-1" : "mt-3 border-t border-[var(--border)] pt-2"}>
                        {blocks.map((block) => (
                          <div
                            key={block.id}
                            className="border-b border-[var(--border)] py-2 last:border-b-0"
                          >
                            <div className="flex items-center gap-2">
                              <span className="min-w-0 flex-1 truncate text-sm text-[var(--text)]">
                                <HighlightedText
                                  text={block.title}
                                  query={query}
                                  offset={blockTitleOffsets.get(block.id) ?? 0}
                                  currentHit={currentHit}
                                />
                              </span>
                              {block.edited && (
                                <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-xs text-[var(--accent-strong)]">
                                  已改
                                </span>
                              )}
                              {editingId !== block.id && (
                                <button
                                  type="button"
                                  aria-label={`编辑${block.title}`}
                                  onClick={() => startEdit(block)}
                                  className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)]"
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                  编辑
                                </button>
                              )}
                              {block.edited &&
                                confirmResetId !== block.id && (
                                  <button
                                    type="button"
                                    aria-label={`恢复默认${block.title}`}
                                    onClick={() =>
                                      setConfirmResetId(block.id)
                                    }
                                    className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)]"
                                  >
                                    <RotateCcw className="h-3.5 w-3.5" />
                                    恢复默认
                                  </button>
                                )}
                              {confirmResetId === block.id && (
                                <>
                                  <button
                                    type="button"
                                    aria-label={`确认恢复默认${block.title}`}
                                    disabled={resetMut.isPending}
                                    onClick={() => resetMut.mutate(block.id)}
                                    className="min-h-9 shrink-0 rounded-full bg-[var(--danger)] px-3 text-xs font-medium text-[var(--on-danger)] disabled:opacity-50"
                                  >
                                    {resetMut.isPending
                                      ? "恢复中…"
                                      : "确认恢复"}
                                  </button>
                                  <button
                                    type="button"
                                    aria-label="取消恢复默认"
                                    onClick={() => setConfirmResetId(null)}
                                    className="min-h-9 shrink-0 rounded-full px-2 text-xs text-[var(--dim)]"
                                  >
                                    取消
                                  </button>
                                </>
                              )}
                            </div>
                            {editingId === block.id && (
                              <div className="pt-2">
                                <textarea
                                  {...FIELDS.updateRuleBlock.body}
                                  value={draft}
                                  onChange={(e) => setDraft(e.target.value)}
                                  aria-label={`编辑${block.title}内容`}
                                  rows={Math.min(
                                    16,
                                    Math.max(
                                      4,
                                      Math.ceil(draft.length / 28),
                                    ),
                                  )}
                                  className="w-full rounded-[var(--radius)] bg-[var(--bg)] px-3 py-2 text-base leading-6 text-[var(--text)] outline-none"
                                  style={{ boxShadow: "none" }}
                                />
                                {editError && (
                                  <p
                                    role="alert"
                                    className="pt-1 text-sm text-[var(--danger)]"
                                  >
                                    {editError}
                                  </p>
                                )}
                                <div className="flex gap-2 pt-2">
                                  <button
                                    type="button"
                                    aria-label={`保存${block.title}`}
                                    disabled={saveMut.isPending}
                                    onClick={() =>
                                      saveMut.mutate({
                                        id: block.id,
                                        body: draft,
                                      })
                                    }
                                    className="min-h-11 flex-1 rounded-[var(--radius)] bg-[var(--accent)] text-sm font-medium text-[var(--on-accent)] disabled:opacity-50"
                                  >
                                    {saveMut.isPending ? "保存中…" : "保存"}
                                  </button>
                                  <button
                                    type="button"
                                    aria-label="取消编辑"
                                    disabled={saveMut.isPending}
                                    onClick={() => {
                                      setEditingId(null);
                                      setEditError("");
                                    }}
                                    className="min-h-11 flex-1 rounded-[var(--radius)] border border-[var(--border)] text-sm text-[var(--text)] disabled:opacity-50"
                                  >
                                    取消
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </section>
            );
          })}
      </div>
    </div>
  );
}
