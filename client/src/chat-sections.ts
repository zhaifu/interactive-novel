// Conversation sections for the folded reading view (2026-12-26,
// user: 只显示最新生成的一段剩下的折叠起来，撤回后又显示上一段
// 生成的然后恢复又显示出来).
//
// One 节 is one generation step: the first generation of a turn, or
// one continuation / multi-round round appended to it. Boundaries
// come from segmentTexts (server snapshots, see chat.tsx); this
// module only numbers the sections across the whole thread and
// decides which are expanded. Default (expandedKeys === null) is
// exactly the latest section; tapping a folded row expands it (any
// number may stay open), tapping again folds it. A new section, an
// undo or a redo resets expandedKeys to null in chat.tsx, so the
// newest remaining section is always the one showing. There are no
// divider lines any more — the folded row itself (第N节 · 字数 ·
// 开头一句) is what separates sections.

export type ChatSection = {
  /** Stable within a thread: `${msgId}:${indexInMsg}`. */
  key: string;
  msgId: number;
  indexInMsg: number;
  /** 1-based number across the whole thread, in reading order. */
  number: number;
  text: string;
};

export function buildChatSections(
  messages: readonly { id: number; role: string }[],
  segmentTexts: ReadonlyMap<number, string[]>,
): {
  byMsg: Map<number, ChatSection[]>;
  all: ChatSection[];
  latest: ChatSection | null;
} {
  const byMsg = new Map<number, ChatSection[]>();
  const all: ChatSection[] = [];
  for (const m of messages) {
    if (m.role === "user") continue;
    const texts = segmentTexts.get(m.id) ?? [];
    const sections = texts.map((text, indexInMsg) => {
      const section: ChatSection = {
        key: `${m.id}:${indexInMsg}`,
        msgId: m.id,
        indexInMsg,
        number: all.length + indexInMsg + 1,
        text,
      };
      return section;
    });
    byMsg.set(m.id, sections);
    all.push(...sections);
  }
  return { byMsg, all, latest: all[all.length - 1] ?? null };
}

export function isSectionExpanded(
  expandedKeys: ReadonlySet<string> | null,
  latestKey: string | null,
  key: string,
): boolean {
  return expandedKeys ? expandedKeys.has(key) : key === latestKey;
}

/** Flip one section, starting from the default (latest only) when
 *  the reader has not touched anything yet. */
export function toggleSectionExpanded(
  expandedKeys: ReadonlySet<string> | null,
  latestKey: string | null,
  key: string,
): Set<string> {
  const next = new Set(
    expandedKeys ?? (latestKey ? [latestKey] : []),
  );
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** The folded row's 开头一句: first sentence, flattened and capped. */
export function sectionPreview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const sentence = flat.match(/^[^。！？!?…]{1,80}[。！？!?…]?/)?.[0] ?? flat;
  if (sentence.length > 36) return `${sentence.slice(0, 36)}…`;
  return flat.length > sentence.length ? `${sentence}…` : sentence;
}
