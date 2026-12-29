// Place-keeping across page reloads, per book: the localStorage keys
// and the saved composer/reading place for one conversation thread.
// Split out of App.tsx (mechanical move, no logic change). See
// MODULES.md at the artifact root for the map.

export type Thread = "main" | "ntr";

// ---------------------------------------------------------------------------
// Place-keeping across page reloads.
//
// The shell can reload this page at any time (a new build being
// published, Android reclaiming the WebView while the app is in the
// background). Everything the reader cares about — which segment
// they were on, the half-typed instruction, the picked names, how
// far they had scrolled — used to live only in component state, so
// every reload dumped them back on 主线剧情 with a blank composer:
// the "突然闪回主页" flash. These bits are now mirrored to
// localStorage and restored on mount, and the segments stay mounted
// (hidden, not unmounted) so switching segments keeps them too.
// ---------------------------------------------------------------------------

// Place keys are per book: every book on the shelf restores its own
// segment, drafts, picks and reading position, and switching books
// never mixes them up. Keys written before the bookshelf existed
// (no book suffix) belong to the then-only book and are adopted as
// a fallback for whichever book is current first.
export const bookSuffix = (bookId: number | null) =>
bookId == null? "none": String(bookId);
export const segmentKey = (bookId: number | null) =>
`jx-place:segment:${bookSuffix(bookId)}`;
export const threadKey = (bookId: number | null) =>
`jx-place:thread:${bookSuffix(bookId)}`;
export const readingRefKey = (bookId: number | null) =>
`jx-place:reading-ref:${bookSuffix(bookId)}`;
export const chatKey = (bookId: number | null, thread: Thread) =>
`jx-place:chat:${bookSuffix(bookId)}:${thread}`;
export const LEGACY_SEGMENT_KEY = "jx-place:segment";
const legacyChatKey = (thread: Thread) => `jx-place:chat:${thread}`;

export function storageGet(key: string): string | null {
try {
return window.localStorage.getItem(key);
} catch {
return null;
}
}

export function storageSet(key: string, value: string) {
try {
window.localStorage.setItem(key, value);
} catch {
// Storage full or blocked: in-memory state still works.
}
}

// ---------------------------------------------------------------------------
// Generation-in-flight gate for the background summary backfill.
//
// The rolling-summary backfill (App on open, and the kick after each
// finished generation) fires inference calls of its own. Left alone
// it runs CONCURRENTLY with a generation the user starts right
// after opening the space, and the two compete for the same
// inference backend — part of why a generation could take minutes.
// The pipeline drivers bracket themselves with
// generationStarted/generationEnded, and every backfill loop waits
// for the gate to go idle before each of its calls. The backfill
// loses nothing by waiting: until a fold lands, the next
// generation's context carries the not-yet-folded text verbatim.
// ---------------------------------------------------------------------------

let generationsInFlight = 0;

export function generationStarted(): void {
generationsInFlight += 1;
}

export function generationEnded(): void {
generationsInFlight = Math.max(0, generationsInFlight - 1);
}

// Resolves as soon as no generation is running; gives up waiting
// after maxMs so a stuck flag can never starve the backfill.
export async function waitForGenerationIdle(maxMs = 240000): Promise<void> {
const start = Date.now();
while (generationsInFlight > 0 && Date.now() - start < maxMs) {
await new Promise((r) => setTimeout(r, 1500));
}
}

export type ChatPlace = {
draft: string;
branchPoint: string;
selectedNames: string[];
nameSearch: string;
participantsOpen: boolean;
// Legacy pixel place, kept only so places saved before the anchor
// existed still restore once and convert; new saves write anchor.
scrollTop: number | null;
anchor: ReadingAnchor | null;
};

const EMPTY_CHAT_PLACE: ChatPlace = {
draft: "",
branchPoint: "",
selectedNames: [],
nameSearch: "",
participantsOpen: false,
scrollTop: null,
anchor: null,
};

export function loadChatPlace(bookId: number | null, thread: Thread): ChatPlace {
const raw =
storageGet(chatKey(bookId, thread))??
(bookId!= null? storageGet(legacyChatKey(thread)): null);
if (!raw) return EMPTY_CHAT_PLACE;
try {
const v = JSON.parse(raw) as Partial<ChatPlace>;
return {
draft: typeof v.draft === "string"? v.draft: "",
branchPoint: typeof v.branchPoint === "string"? v.branchPoint: "",
selectedNames: Array.isArray(v.selectedNames)
? v.selectedNames.filter(
(n): n is string => typeof n === "string",
)
: [],
nameSearch: typeof v.nameSearch === "string"? v.nameSearch: "",
participantsOpen: v.participantsOpen === true,
scrollTop:
typeof v.scrollTop === "number" && Number.isFinite(v.scrollTop)
? v.scrollTop
: null,
anchor: parseReadingAnchor(v.anchor),
};
} catch {
return EMPTY_CHAT_PLACE;
}
}
// One 联想 handoff on its way into a branch's ChatView: an instruction
// segment or candidate the user tapped 填入输入 (fill the composer) or
// 直接生成 (run the ordinary pipeline on it) for. Pinned to one book +
// one branch and consumed exactly once by that ChatView, so a book or
// branch switch can never deliver it to the wrong conversation.
export type IdeaHandoff = {
  id: number;
  bookId: number;
  thread: Thread;
  kind: "fill" | "generate";
  text: string;
};

// ---------------------------------------------------------------------------
// Reading anchor (2026-12-26, user: NTR 生成对话每次加载都停留在
// 中间，我想要的是阅读到哪里停留到哪里).
//
// The place used to be a raw scrollTop pixel count. That cannot
// survive a reload: long blocks render with content-visibility
// estimates until they have been on screen once, the serif font
// loads late, and the composer padding settles after mount — so
// the same pixel lands in a different part of the story every
// load (worst in the long NTR thread), and the scroll event the
// clamped/shifted restore fired then SAVED that middle position
// over the real one. The anchor instead names the message block
// at the top of the viewport plus how far through that block the
// reader had scrolled; restoring positions that block, whatever
// the estimated heights above it currently are.
// ---------------------------------------------------------------------------

type ReadingAnchor = {
  msgId: number;
  /** 0..1 — how far through the anchor block the viewport top sits. */
  ratio: number;
  /** Reader was at the newest text; restore to the bottom. */
  atBottom: boolean;
};

export interface AnchorBlock {
  id: number;
  /** Block top in scroller-content coordinates. */
  top: number;
  height: number;
}

/** The anchor for a scroll position: first block whose bottom is
 *  below the viewport top. Null when there are no blocks. */
export function anchorFromBlocks(
  blocks: AnchorBlock[],
  scrollTop: number,
  maxScrollTop: number,
): ReadingAnchor | null {
  if (blocks.length === 0) return null;
  const atBottom = maxScrollTop - scrollTop <= 8;
  for (const b of blocks) {
    if (b.top + b.height > scrollTop + 4) {
      const ratio =
        b.height > 0
          ? Math.min(1, Math.max(0, (scrollTop - b.top) / b.height))
          : 0;
      return { msgId: b.id, ratio, atBottom };
    }
  }
  const last = blocks[blocks.length - 1];
  if (!last) return null;
  return { msgId: last.id, ratio: 1, atBottom: true };
}

/** ScrollTop that puts the anchor block back where it was. */
export function scrollTopForAnchor(
  block: AnchorBlock,
  anchor: ReadingAnchor,
): number {
  return Math.max(0, block.top + anchor.ratio * block.height);
}

export function parseReadingAnchor(v: unknown): ReadingAnchor | null {
  if (!v || typeof v !== "object") return null;
  const a = v as Partial<ReadingAnchor>;
  if (typeof a.msgId !== "number" || !Number.isFinite(a.msgId)) return null;
  const ratio =
    typeof a.ratio === "number" && Number.isFinite(a.ratio)
      ? Math.min(1, Math.max(0, a.ratio))
      : 0;
  return { msgId: a.msgId, ratio, atBottom: a.atBottom === true };
}
