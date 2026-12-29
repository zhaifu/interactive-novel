// One conversation thread (主线 or NTR): the message list, the composer,
// the 出场人物 picker with per-name notes, and the generation
// pipeline driver (write -> finish, draft shows immediately;
// deslop optional per section afterwards), plus undo/redo and the
// instruction-log export. Split out of App.tsx (mechanical move,
// no logic change). See MODULES.md for the map.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
ArrowUp,
Check,
ChevronDown,
Copy,
Download,
ListOrdered,
Loader2,
PenLine,
Plus,
Redo2,
RotateCcw,
Sparkles,
SlidersHorizontal,
Undo2,
X,
} from "lucide-react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";
import { downloadTxt, errText } from "./download";
import { sectionTextHash, stripSeparatorLines } from "./story-text";
import {
buildChatSections,
isSectionExpanded,
sectionPreview,
toggleSectionExpanded,
type ChatSection,
} from "./chat-sections";
import { CharacterNoteTemplateButton } from "./character-note-template";
import type { Character, NovelName } from "./panels";
import type { ReadingRef } from "./reading";
import {
anchorFromBlocks,
chatKey,
loadChatPlace,
scrollTopForAnchor,
storageSet,
waitForGenerationIdle,
type AnchorBlock,
type ChatPlace,
type IdeaHandoff,
type Thread,
} from "./chat-place";
import { LIFT_REST_EVENT, useKeyboardLift } from "./viewport";
import {
ContinuationQueuePanel,
useContinuationQueue,
type PipelineResult,
type StartGenerationArgs,
} from "./continuation-queue";
import {
GenerationStatusBar,
haltKind,
useGenerationStatus,
} from "./generation-status";
import {
drivePipeline,
isShortDraftError,
pipelineFailure,
startRunWithRetry,
} from "./pipeline-driver";

const FIELDS = actionFields<typeof Actions>();


// Converge the rolling thread summaries in the BACKGROUND:
// finishGeneration no longer waits for summary folding (that
// wait was part of why a generation took minutes), so after a
// finish — and on open, see the effect in App — the client
// fires bounded backfill calls until coverage reaches the
// verbatim window start. Unawaited and failure-silent: any
// not-yet-folded early 正文 is carried verbatim by the next
// generation's context in the meantime, so memory is never
// behind a hole while this catches up.
export function kickSummaryBackfill(): void {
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


export type Message = ApiResponse<typeof api, "listMessages">["messages"][number];

// ---------------------------------------------------------------------------
// One conversation thread (main or ntr) — fully separate state per thread.
// ---------------------------------------------------------------------------

// Estimated height of one long generated block for
// content-visibility:auto (theme.css .message-block): off-screen
// chapters skip reflow and repaint entirely, and this estimate —
// text length over the characters that fit a line at the current
// width, plus paragraph waste, the card and its button row — keeps
// the scroll height honest until the block has rendered once, after
// which the browser remembers its exact size (the `auto` keyword).
function estimateTextHeight(text: string): number {
const width = Math.min(window.innerWidth, 768) - 66;
const perLine = Math.max(10, Math.floor(width / 16));
const lines = Math.ceil((text.length / perLine) * 1.12) + 1;
return lines * 32;
}
// Folded sections render as one header row (~45px); only expanded
// sections take their full text height. Estimating the whole turn
// as expanded (the old behaviour) would inflate the scroll height
// with text that is folded away and throw the reading anchor off.
function messageIntrinsicSize(
sections: readonly ChatSection[],
expanded: (key: string) => boolean,
): string {
let height = 96;
for (const sec of sections) {
height += expanded(sec.key) ? estimateTextHeight(sec.text) + 45 : 45;
}
return `auto ${height}px`;
}

export function charCount(s: string): number {
return s.replace(/\s/g, "").length;
}

export function ChatView({
thread,
bookId,
active,
characters,
pickerNames,
nameList,
resetSignal,
readingRef,
onClearRef,
onNewConversation,
ideaHandoff,
onIdeaHandoffDone,
}: {
thread: Thread;
// The book this conversation belongs to. The parent remounts this
// view (key) whenever the current book changes, so each book's
// place is loaded fresh from its own storage key.
bookId: number | null;
active: boolean;
characters: Character[];
pickerNames: string[];
// The book's full name list (id + the user's per-name note), used
// by the long-press note editor on the picker chips.
nameList: NovelName[];
hasNovel: boolean;
// Bumped by the shell when the user confirms the top-bar「+」
// restart for THIS thread (its messages were just archived
// server-side into 历史记录）: the composer draft is wiped and the reading
// position returns to the top with the bottom bar restored, while
// the picked names and branch point are kept so the user can
// immediately retry with a different direction.
resetSignal: number;
// The 阅读 book checked as this generation's reference (set in the
// reading shelf, shown above the composer, cleared from here).
readingRef: ReadingRef | null;
onClearRef: () => void;
// The composer-left「+」: the former top-bar new-conversation button
// (2026-12-16 three-button rotation — this plus took the extras
// plus's old spot, the extras plus took the export spot beside
// send, and export moved up to the top bar). Opens the shell's
// restart confirm for THIS thread; archiving logic is unchanged.
onNewConversation: () => void;
// A 联想 instruction segment / candidate handed to THIS branch
// (idea-chat.tsx via the shell): 填入输入 puts it in the composer,
// 直接生成 runs it through the ordinary pipeline below — continuing
// the newest 正文 when one exists, a fresh generation when not —
// with this branch's current picks, branch point and reference.
// Consumed exactly once, then reported done so the shell clears it.
ideaHandoff: IdeaHandoff | null;
onIdeaHandoffDone: (id: number) => void;
}) {
const queryClient = useQueryClient();
// Restored once on mount from the saved place (see loadChatPlace);
// every change below is mirrored back so a page reload lands the
// reader exactly where they were.
const [place] = useState<ChatPlace>(() => loadChatPlace(bookId, thread));
const placeRef = useRef(place);
const [draft, setDraft] = useState(place.draft);
const [branchPoint, setBranchPoint] = useState(place.branchPoint);
const [draftError, setDraftError] = useState("");
const [sendError, setSendError] = useState("");
// NTR 用户气泡复制按钮（2026-12-28）：在已发送的输入内容气泡
// 底部复制该条原文，成功后短暂变「已复制」；主线不加。
// 联想页同款在 idea-chat.tsx。
const [copiedUserId, setCopiedUserId] = useState<number | null>(null);
const copyUserMessage = async (id: number, content: string) => {
try {
await navigator.clipboard.writeText(content);
setCopiedUserId(id);
window.setTimeout(
() => setCopiedUserId((v) => (v === id ? null : v)),
1600,
);
} catch {
setSendError("复制失败");
}
};
const [selectedNames, setSelectedNames] = useState<string[]>(
place.selectedNames,
);
const [nameSearch, setNameSearch] = useState(place.nameSearch);
const [participantsOpen, setParticipantsOpen] = useState(
place.participantsOpen,
);
// Stage, elapsed clock and 停止/暂停/清掉/重试 halts for every
// generation in this thread (generation-status.tsx).
const generation = useGenerationStatus();
// Focus changes NOTHING in the layout (2026-12-16 flash fix):
// there is no composerFocused state. The summary pill and the
// extras panel used to fold away the instant the textarea took
// focus and come back on blur, so every tap on the input resized
// the bottom block and the message area — the visible flash/
// jump. They now simply stay; when the keyboard leaves too
// little room, the panel (min-h-0, its own scroll) is the one
// row flex shrinks, so the capsule can never be pushed out.
// AI Chat Interface composer (2026-12-16): the bottom input is one
// floating capsule — plus button on the left, the textarea in the
// middle, a round filled send button on the right. The participant
// picker and branch point that used to sit as always-visible rows
// above it now live in a floating panel the function button opens;
// their state, persistence and generation wiring are unchanged, a
// count badge on the plus (and a summary pill while something is
// set) keeps the current picks visible.
const [extrasOpen, setExtrasOpen] = useState(false);
// The assistant turn whose persistent multi-round queue is open above
// the composer. The queue itself lives server-side; this is only which
// turn's panel is showing.
const [queueTargetId, setQueueTargetId] = useState<number | null>(null);
// Undo (the 撤回 button beside 续写 on the newest generated turn):
// undoError shows beside the composer like sendError; the confirm
// dialog only opens for a pre-undo legacy turn, which the server
// refuses to delete without an explicit whole-turn confirmation.
// Redo (the 恢复 button beside 撤回）: lastUndoRef remembers exactly
// what the latest undo put back into the composer, so a successful
// redo can take it back out — but only while the fields still hold
// that exact text; anything the user typed since is never touched.
const [undoError, setUndoError] = useState("");
const [undoConfirmOpen, setUndoConfirmOpen] = useState(false);
const lastUndoRef = useRef<{
restoreText: string;
branchPoint: string;
} | null>(null);
// Sticky Bottom Composer, out of the flow (2026-12-16 whole-page
// jump fix, see viewport.ts): the composer block is ABSOLUTE over
// the story's bottom edge, not a flex row under it. In the flow it
// squeezed the story shorter whenever the keyboard lifted it —
// the jump the user saw. Now the story fills the whole column at a
// constant height, carries only bottom padding so its newest text
// can scroll clear of the capsule, and the keyboard moves nothing
// but the floating block, by transform. Scrolling the story still
// never moves, folds or hides the input.
const [reviewOpenId, setReviewOpenId] = useState<number | null>(null);
const scrollRef = useRef<HTMLDivElement>(null);
const composerRef = useRef<HTMLTextAreaElement>(null);
const composerBlockRef = useKeyboardLift(active);
// The story's bottom padding tracks the floating block's height
// (capsule alone, plus a summary pill, plus the open panel), written
// straight to the DOM. While the block is lifted above the keyboard
// the padding is left alone: the panel may be capped to the visible
// strip then, and shrinking the scroll content could clamp the
// reader's scroll position — the story must not move for the
// keyboard in any way.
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
// Closing the keyboard only clears the transform — the block's size
// may not change, so the observer alone would leave padding stale
// after typing grew the capsule while lifted. The lift handler was
// registered first, so by this listener the transform is current.
const vv = window.visualViewport;
vv?.addEventListener("resize", apply);
// The lift glides now (viewport.ts), so the transform clears a
// few hundred ms after the last resize event; the rest event is
// the moment the padding may sync again.
block.addEventListener(LIFT_REST_EVENT, apply);
return () => {
ro.disconnect();
vv?.removeEventListener("resize", apply);
block.removeEventListener(LIFT_REST_EVENT, apply);
};
// eslint-disable-next-line react-hooks/exhaustive-deps
}, [active]);

// Composer grows with its content: one line tall by default
// inside the floating capsule, taller as the reader types,
// capped by the max-h class (then it scrolls). It never shrinks
// below the one-line floor. Two guards keep the line being typed visible
// on long inputs: the height set here never exceeds the CSS cap
// (a FIXED 9rem — it used to be min(9rem, 34dvh), and a keyboard
// that resizes the window shrinks dvh, so a tall draft's capsule
// changed height the instant the keyboard opened: one of the
// 输入框跳 snaps, 2026-12-16), and after every resize the box is
// scrolled back to
// the caret — resetting the height alone used to leave the
// internal scroll at the top, hiding the newest lines while
// typing.
// Sizing runs ONLY when the draft or the layout flip changes —
// never on a keyboard resize. The former visualViewport listener
// re-measured the box and forced the story's scrollTop to the
// bottom on every keyboard event, one of the jump sources
// (viewport.ts). The CSS cap still bounds the box, and focus itself
// has no handler and changes no state anywhere.

// AI Chat Interface typing layout: one line stays a compact row
// (buttons beside the text); once the content no longer fits one
// line, the text takes the capsule's full width on top and the
// buttons dock in a row along the capsule's bottom edge, so long
// input is never squeezed narrow between the buttons. Same DOM
// children either way (flex order only) — the textarea never
// remounts, so focus and the keyboard survive the switch.
const [composerTall, setComposerTall] = useState(false);
// Mirror of composerTall so the sizing function only calls setState
// when the layout actually flips — a same-value setState can still
// cost a render pass on every keystroke.
const composerTallRef = useRef(false);

// Pure DOM sizing: reads and writes the textarea (and, when the
// reader sits at the newest text, the scroller) synchronously, so
// the layout effect after a draft change — everything
// settles BEFORE the browser paints that frame. The only state it
// can touch is the compact<->tall flip, and only on a real flip.
const sizeComposer = () => {
const el = composerRef.current;
// Hidden thread (display:none): nothing to measure, and measuring
// would write a bogus height the thread would flash on return.
if (!el || el.clientWidth === 0) return;
const caretAtEnd = el.selectionStart === el.value.length;
const prevScrollTop = el.scrollTop;
// Only a reader sitting EXACTLY at the newest text is kept there
// while typing grows the capsule. A looser "near the bottom" test
// yanked the story by up to that margin on the first keystroke.
const scroller = scrollRef.current;
const wasAtBottom =
scroller != null &&
scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 8;
el.style.height = "auto";
// Decide tall/compact at the COMPACT text width (capsule minus
// padding, three 40px buttons and gaps) whichever layout is on
// screen now: text that wraps squeezed but fits full-width would
// otherwise flip the layout back and forth forever.
const capsule = el.parentElement?.parentElement;
let compactFull = el.scrollHeight;
if (capsule) {
const compactW = capsule.clientWidth - 144;
if (compactW > 40) {
el.style.width = `${compactW}px`;
compactFull = el.scrollHeight;
el.style.width = "";
}
}
const tall = compactFull > 44;
if (tall !== composerTallRef.current) {
composerTallRef.current = tall;
setComposerTall(tall);
}
const cap = Number.parseFloat(window.getComputedStyle(el).maxHeight);
const full = el.scrollHeight;
// The CSS cap alone bounds the box; no visible-viewport arithmetic
// here, so the keyboard can never change the textarea's height.
const capped = Math.min(full, Number.isFinite(cap)? cap: full);
el.style.height = `${Math.max(capped, 40)}px`;
el.scrollTop = caretAtEnd? el.scrollHeight: prevScrollTop;
if (wasAtBottom && scroller) scroller.scrollTop = scroller.scrollHeight;
};
const sizeComposerRef = useRef(sizeComposer);
sizeComposerRef.current = sizeComposer;

// useLayoutEffect, not useEffect: after a draft change the height
// (and a compact<->tall flip, whose setState React flushes from a
// layout effect) must settle BEFORE the browser paints. As a plain
// effect this ran after paint, so a line wrap painted one frame at
// the old height, one at the compact-width height and only then
// the right one — a flicker on the first multi-line input.
// composerTall: re-measure the height at the new text width after a
// layout switch; active: a thread restored while hidden measured 0.
useLayoutEffect(() => {
sizeComposerRef.current();
}, [draft, composerTall, active]);

// No keyboard listener here at all: opening or closing it lifts
// only the floating block by transform (viewport.ts) and touches
// neither this textarea's height nor the story's scroll position.
const restoredRef = useRef(false);
const restoringRef = useRef(false);
const restoreCancelRef = useRef<(() => void) | null>(null);
const userScrollRef = useRef(false);
const saveTimerRef = useRef<number | null>(null);
const prevActiveRef = useRef(false);
const prevSigRef = useRef<{ len: number; lastId: number; lastLen: number } | null>(null);
// Section focusing (folded view): after a generation / undo / redo
// the newest remaining section expands and the view scrolls to its
// first line — not the bottom, so reading starts where the new
// text starts. focusSectionKeyRef is the restore loop's target;
// pendingFocusRef waits for the segment split to catch up with the
// message list (a continuation lands in the messages first, its
// boundary a beat later); pendingScrollRef defers the scroll when
// the change happened while this thread was hidden.
const focusSectionKeyRef = useRef<string | null>(null);
const pendingFocusRef = useRef(false);
const pendingScrollRef = useRef(false);
const lastLatestKeyRef = useRef<string | null>(null);
const focusFallbackRef = useRef<number | null>(null);

const writePlace = () => {
storageSet(
chatKey(bookId, thread),
JSON.stringify(placeRef.current),
);
};

useEffect(() => {
placeRef.current = {
...placeRef.current,
draft,
branchPoint,
selectedNames,
nameSearch,
participantsOpen,
};
writePlace();
// eslint-disable-next-line react-hooks/exhaustive-deps
}, [draft, branchPoint, selectedNames, nameSearch, participantsOpen, thread]);

const messagesQuery = useQuery({
queryKey: ["messages", bookId, thread],
queryFn: () => api.listMessages({ thread}),
});
const messages = messagesQuery.data?.messages?? [];
// 显示/下载用的正文：去掉正文自带的长横线分隔行（旧节数据里可能
// 还在），折叠行就是节与节的区分，不再画任何分割线。按 messages
// 引用缓存，输入框打字重渲染时不重扫每节长文。
const displayContents = useMemo(
() => new Map(messages.map((m) => [m.id, stripSeparatorLines(m.content)])),
[messages],
);
// 一条正文 = 首次生成 + 每次续写/多轮拼在后面的一节，节与节之间
// 原来只有空行，看不出新节从哪开始。节的边界服务端按续写前的
// 快照精确恢复（listReadingSegments，与阅读页同一份数据、同一
// 缓存键，生成完成时已有的失效逻辑会刷新它）；这里按边界把原文
// 切成一节一段、逐节清理长横线，渲染时按节折叠（chat-sections.ts）：
// 默认只展开最新一节，之前的每节折叠成一行。边界恢复不了的旧条
// （续写快照不存在）服务端只报一节，整条就是一节，绝不猜边界。
// 下载仍用 displayContents 整条全文，折叠只影响显示。
const segmentsQuery = useQuery({
queryKey: ["readingSegments", bookId],
queryFn: () => api.listReadingSegments({}),
});
// Per-section optional-deslop state from the same segments query:
// null/absent = never deslopped (button「去AI化」), 'deslopped' =
// showing the Studio 07 text (button「恢复原文」), 'original' =
// restored (button re-applies the stored deslopped text).
const deslopShowingByKey = useMemo(() => {
const map = new Map<string, "original" | "deslopped">();
for (const b of segmentsQuery.data?.books ?? []) {
b.segments.forEach((seg, i) => {
if (seg.deslopShowing) map.set(`${b.messageId}:${i}`, seg.deslopShowing);
});
}
return map;
}, [segmentsQuery.data]);
const segmentTexts = useMemo(() => {
const startsById = new Map<number, number[]>();
for (const b of segmentsQuery.data?.books ?? []) {
startsById.set(
b.messageId,
b.segments.map((s) => s.start),
);
}
const map = new Map<number, string[]>();
for (const m of messages) {
if (m.role === "user") continue;
const starts = [
...new Set(
(startsById.get(m.id) ?? [0]).filter(
(s) => s >= 0 && s < m.content.length,
),
),
].sort((a, b) => a - b);
if (starts.length === 0 || starts[0] !== 0) starts.unshift(0);
const parts = starts
.map((start, i) =>
stripSeparatorLines(
m.content.slice(start, starts[i + 1] ?? m.content.length),
),
)
.filter((t) => t.length > 0);
map.set(
m.id,
parts.length > 0
? parts
: [displayContents.get(m.id) ?? m.content],
);
}
return map;
}, [messages, segmentsQuery.data, displayContents]);
// Folded reading view: sections numbered across the whole thread,
// default expanded = latest only (expandedKeys null). Tapping a
// folded row expands it (several may stay open); a new section /
// undo / redo resets to null below, so whatever generation step
// just landed — or remains after an undo — is the one showing.
const { byMsg: sectionsByMsg, latest: latestSection } = useMemo(
() => buildChatSections(messages, segmentTexts),
[messages, segmentTexts],
);
const latestSectionKey = latestSection?.key ?? null;
const [expandedKeys, setExpandedKeys] =
useState<ReadonlySet<string> | null>(null);
const sectionExpanded = (key: string) =>
isSectionExpanded(expandedKeys, latestSectionKey, key);
const toggleSection = (key: string) =>
setExpandedKeys((prev) =>
toggleSectionExpanded(prev, latestSectionKey, key),
);
// While the segment boundaries are still loading, every turn would
// render as one giant section and then fold — a full-text flash and
// a scroll jump. Hold the list until they land (refetches keep the
// previous data, so this only gates the first load).
const sectionsGate = messages.length > 0 && segmentsQuery.isPending;

// Reading place: anchored to a message block + ratio through it
// (chat-place.ts), never a raw pixel. Restore re-applies the anchor
// every frame until layout settles (content-visibility estimates,
// late serif font, composer padding), and while restoring NOTHING
// saves — the old code saved the clamped middle position its own
// restore landed on, so every load of the long NTR thread drifted
// further into the middle. Saves happen only from the reader's own
// scrolling (touch/wheel/pointer first), debounced, plus pagehide.
const measureBlocks = (): AnchorBlock[] => {
const el = scrollRef.current;
if (!el) return [];
const scrollerTop = el.getBoundingClientRect().top;
return Array.from(el.querySelectorAll<HTMLElement>("[data-msg-id]")).map(
(node) => {
const rect = node.getBoundingClientRect();
return {
id: Number(node.dataset.msgId),
top: rect.top - scrollerTop + el.scrollTop,
height: rect.height,
};
},
);
};
const saveAnchorNow = () => {
const el = scrollRef.current;
// Hidden segment (display:none) measures zero — never overwrite
// the saved anchor with a bogus position from a hidden thread.
if (!el || el.clientHeight === 0) return;
if (!restoredRef.current || restoringRef.current) return;
const anchor = anchorFromBlocks(
measureBlocks(),
el.scrollTop,
el.scrollHeight - el.clientHeight,
);
if (!anchor) return;
placeRef.current = { ...placeRef.current, anchor, scrollTop: null };
writePlace();
};
const cancelRestore = () => {
restoreCancelRef.current?.();
restoreCancelRef.current = null;
restoringRef.current = false;
};
const startRestore = () => {
const el = scrollRef.current;
if (!el || el.clientHeight === 0) return;
cancelRestore();
restoringRef.current = true;
const startedAt = Date.now();
let raf = 0;
let stableFrames = 0;
let lastTarget: number | null = null;
const finish = () => {
cancelAnimationFrame(raf);
restoreCancelRef.current = null;
restoringRef.current = false;
// Convert a legacy pixel place (or a fresh bottom landing) into
// an anchor from the settled position — only now, never from an
// intermediate frame. A section focus (new/undone/redone section)
// likewise re-anchors to where it landed, so a reload returns to
// the expanded section instead of the pre-generation place.
const hadFocus = focusSectionKeyRef.current !== null;
focusSectionKeyRef.current = null;
if (hadFocus || !placeRef.current.anchor) saveAnchorNow();
};
restoreCancelRef.current = () => cancelAnimationFrame(raf);
const frame = () => {
const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
const anchor = placeRef.current.anchor;
let target: number;
const focusNode = focusSectionKeyRef.current
? el.querySelector<HTMLElement>(
`[data-seg-key="${focusSectionKeyRef.current}"]`,
)
: null;
if (focusNode) {
target =
focusNode.getBoundingClientRect().top -
el.getBoundingClientRect().top +
el.scrollTop -
8;
} else if (anchor?.atBottom) {
target = maxScroll;
} else if (anchor) {
const blocks = measureBlocks();
const block =
blocks.find((b) => b.id === anchor.msgId) ??
blocks.find((b) => b.id > anchor.msgId);
target = block
? block.id === anchor.msgId
? scrollTopForAnchor(block, anchor)
: block.top
: maxScroll;
} else if (placeRef.current.scrollTop !== null) {
target = placeRef.current.scrollTop;
} else {
target = maxScroll;
}
const effective = Math.min(target, maxScroll);
if (Math.abs(el.scrollTop - effective) > 1) {
el.scrollTop = effective;
stableFrames = 0;
} else if (lastTarget !== null && Math.abs(effective - lastTarget) <= 1) {
stableFrames += 1;
} else {
stableFrames = 0;
}
lastTarget = effective;
const elapsed = Date.now() - startedAt;
if ((stableFrames >= 5 && elapsed >= 450) || elapsed >= 3000) {
finish();
return;
}
raf = requestAnimationFrame(frame);
};
raf = requestAnimationFrame(frame);
};
const scrollToSection = (key: string) => {
focusSectionKeyRef.current = key;
startRestore();
};
// Expand only the newest remaining section and scroll to its first
// line. Called once the segment split reflects the change (see the
// latest-key effect below), or by the fallback timer when no new
// boundary ever arrives (legacy turn without a snapshot).
const applyPendingFocus = () => {
pendingFocusRef.current = false;
if (focusFallbackRef.current !== null) {
window.clearTimeout(focusFallbackRef.current);
focusFallbackRef.current = null;
}
setExpandedKeys(null);
if (!latestSectionKey) {
// Every section undone: nothing to expand, back to the top.
const el = scrollRef.current;
if (el && active) el.scrollTop = 0;
return;
}
if (active) scrollToSection(latestSectionKey);
else pendingScrollRef.current = true;
};
const segmentsFetchingRef = useRef(false);
segmentsFetchingRef.current = segmentsQuery.isFetching;
const requestSectionFocus = () => {
pendingFocusRef.current = true;
if (focusFallbackRef.current !== null) {
window.clearTimeout(focusFallbackRef.current);
}
let attempts = 0;
const fallback = () => {
focusFallbackRef.current = null;
if (!pendingFocusRef.current) return;
// Boundaries still refetching: wait for the split (the latest-key
// effect applies the focus the moment it lands) instead of
// scrolling to the still-merged previous section.
if (segmentsFetchingRef.current && attempts < 10) {
attempts += 1;
focusFallbackRef.current = window.setTimeout(fallback, 800);
return;
}
applyPendingFocus();
};
focusFallbackRef.current = window.setTimeout(fallback, 1600);
};
// First layout after (re)mount, and every return to this segment:
// restore the anchored reading place. While hidden, scroll
// positions are meaningless (display:none), so restoring waits
// until this thread is the visible one.
useEffect(() => {
const wasActive = prevActiveRef.current;
prevActiveRef.current = active;
if (!active) {
if (saveTimerRef.current !== null) {
window.clearTimeout(saveTimerRef.current);
saveTimerRef.current = null;
}
cancelRestore();
return;
}
if (messagesQuery.isPending || sectionsGate) return;
if (!restoredRef.current || !wasActive) {
const firstRestore = !restoredRef.current;
restoredRef.current = true;
const last = [...messages].reverse().find((m) => m.role === "assistant");
const sig = {
len: messages.length,
lastId: last?.id ?? 0,
lastLen: last?.content.length ?? 0,
};
const prev = prevSigRef.current;
prevSigRef.current = sig;
// A generation / undo / redo landed while this thread was hidden
// (or its scroll was deferred): show the newest remaining section
// from its first line instead of the stale anchor. The very first
// restore keeps the saved reading place, which under folding is
// the expanded section the reader left.
const changedWhileHidden =
!firstRestore &&
prev !== null &&
(sig.len !== prev.len ||
sig.lastId !== prev.lastId ||
sig.lastLen !== prev.lastLen);
if (pendingScrollRef.current || changedWhileHidden) {
pendingScrollRef.current = false;
setExpandedKeys(null);
if (latestSectionKey) scrollToSection(latestSectionKey);
else startRestore();
} else {
startRestore();
}
}
// eslint-disable-next-line react-hooks/exhaustive-deps
}, [active, messagesQuery.isPending, sectionsGate]);
// Generation finished (new turn, or a continuation grew the last
// turn in place), an undo shrank it, or a redo put it back, while
// the reader is here: expand only the newest remaining section and
// scroll to its first line. The actual focus waits for the segment
// split to catch up (requestSectionFocus + the latest-key effect).
// Changes while on another segment do not yank: prevSig only
// advances while active, and the return-restore above compares it.
useEffect(() => {
if (!active || !restoredRef.current || messagesQuery.isPending) return;
const last = [...messages].reverse().find((m) => m.role === "assistant");
const sig = {
len: messages.length,
lastId: last?.id ?? 0,
lastLen: last?.content.length ?? 0,
};
const prev = prevSigRef.current;
prevSigRef.current = sig;
if (!prev) return;
const grew =
sig.len > prev.len ||
(sig.lastId === prev.lastId && sig.lastLen > prev.lastLen) ||
(sig.lastId > prev.lastId && sig.len >= prev.len);
const shrank = sig.len < prev.len || sig.lastLen < prev.lastLen;
if (grew || shrank) requestSectionFocus();
// eslint-disable-next-line react-hooks/exhaustive-deps
}, [messages, active, messagesQuery.isPending]);
// The segment split caught up with a pending focus: the latest
// section key moved (new section appended, or the undone one gone),
// so expand it and scroll to its first line now. Declared after
// the growth effect so a same-commit key change applies at once.
useEffect(() => {
const prevKey = lastLatestKeyRef.current;
lastLatestKeyRef.current = latestSectionKey;
if (pendingFocusRef.current && latestSectionKey !== prevKey) {
applyPendingFocus();
}
// eslint-disable-next-line react-hooks/exhaustive-deps
}, [latestSectionKey]);
// Last-chance save when the shell backgrounds/reloads the page.
useEffect(() => {
if (!active) return;
const save = () => saveAnchorNow();
const onVisibility = () => {
if (document.visibilityState === "hidden") save();
};
window.addEventListener("pagehide", save);
document.addEventListener("visibilitychange", onVisibility);
return () => {
window.removeEventListener("pagehide", save);
document.removeEventListener("visibilitychange", onVisibility);
};
// eslint-disable-next-line react-hooks/exhaustive-deps
}, [active]);
const markUserScroll = () => {
userScrollRef.current = true;
if (restoringRef.current) {
focusSectionKeyRef.current = null;
// The reader grabbed the story mid-restore: their position wins.
cancelRestore();
saveAnchorNow();
}
};
const handleScroll = () => {
if (!restoredRef.current || restoringRef.current) return;
// Layout-induced scroll events (estimates rendering, padding,
// font) must never overwrite the anchor; only the reader's own
// scrolling records the place.
if (!userScrollRef.current) return;
if (saveTimerRef.current !== null) {
window.clearTimeout(saveTimerRef.current);
}
saveTimerRef.current = window.setTimeout(() => {
saveTimerRef.current = null;
saveAnchorNow();
window.setTimeout(() => {
userScrollRef.current = false;
}, 800);
}, 120);
};

// Functional pipeline (no personas), driven by the shared
// pipeline-driver.ts — 生成， 续写 and 多轮续写 all run the same
// driver, so interruption handling (in-place step retry, resume
// from the broken step, finished steps never redone) is identical
// on every path. A halt （停止/清掉） is the only thing that
// abandons a run; a step failure keeps the run resumable below.
const runPipeline = async (
runId: number,
opts: { resume?: boolean; allowShort?: boolean } = {},
): Promise<PipelineResult> =>
drivePipeline(generation, runId, {
resume: opts.resume,
allowShort: opts.allowShort,
onFinished: kickSummaryBackfill,
});

const startRun = async (
args: StartGenerationArgs,
): Promise<{ runId: number }> => startRunWithRetry(generation, args);

// An interrupted run kept for 继续本轮： the run row (with its
// finished steps) stays server-side, the submitted input is back
// in the composer, and resuming re-enters the pipeline where it
// broke. Sending something new abandons it explicitly.
const [resumableRunId, setResumableRunId] = useState<number | null>(null);
// 字数不够5400的红色弹窗（2026-12-27, user）：短稿已存在 run 上，
// 弹窗里「允许显示」把这一节照常落库显示；不点保持原样。
// queueRoundId set when the short section is a 多轮 round, so
// allowing it also completes that round.
const [shortRun, setShortRun] = useState<{
runId: number;
queueRoundId?: number;
} | null>(null);
const abandonResumable = () => {
if (resumableRunId != null) {
void api.cancelGeneration({ runId: resumableRunId }).catch(() => undefined);
setResumableRunId(null);
}
setShortRun(null);
};

// One single generation (发送 or 续写） with its status controls:
// 重试本步 resumes the same run from the current step, 停止 ends it
// (the caller puts the input back), 清掉 deletes the thread's
// queue and unfinished runs and restores nothing, and a step
// failure throws PipelineFailure so the caller restores the input
// and offers 继续本轮 on the kept run.
const runSingle = async (
args: StartGenerationArgs,
): Promise<"finished" | "stopped" | "cleared"> => {
abandonResumable();
generation.begin();
try {
const { runId } = await startRun(args);
let resume = false;
while (true) {
try {
await runPipeline(runId, { resume });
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
.clearGenerationState({ thread, targetMessageId: null })
.catch(() => undefined);
return "cleared";
}
throw e;
}
}
} catch (e) {
const kind = haltKind(e);
if (kind === "stop" || kind === "pause") return "stopped";
if (kind === "clear") {
await api
.clearGenerationState({ thread, targetMessageId: null })
.catch(() => undefined);
return "cleared";
}
if (kind === "retry") {
// Halted during 准备 before a run existed: nothing to resume;
// surface as stopped so the input comes back for a resend.
return "stopped";
}
throw e;
} finally {
generation.end();
}
};

// 继续本轮： resume the kept run from the step that broke.
const resumeMut = useMutation({
mutationFn: async (args: {
runId: number;
allowShort?: boolean;
queueRoundId?: number;
}) => {
const { runId } = args;
generation.begin();
try {
while (true) {
try {
await runPipeline(runId, {
resume: true,
allowShort: args.allowShort,
});
if (args.queueRoundId != null) {
await api
.completeContinuationRound({ id: args.queueRoundId })
.catch(() => undefined);
}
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
.clearGenerationState({ thread, targetMessageId: null })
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
setShortRun(null);
setSendError("");
queryClient.invalidateQueries({ queryKey: ["messages", bookId, thread]});
queryClient.invalidateQueries({ queryKey: ["history", bookId]});
queryClient.invalidateQueries({ queryKey: ["readingSegments", bookId]});
queryClient.invalidateQueries({
queryKey: ["continuationQueue", bookId, thread],
});
},
onError: (e, args) => {
const failure = pipelineFailure(e);
if (failure) setResumableRunId(failure.runId);
const message = errText(e);
setShortRun(
failure && isShortDraftError(message)
? { runId: failure.runId, queueRoundId: args.queueRoundId }
: null,
);
setSendError(message);
},
});

// 允许显示 (2026-12-29 incident): land the stored short draft
// DIRECTLY via landShortDraft — no pipeline resume, no write
// step, no model call. The old path resumed the generic pipeline
// with allowShort, which could re-enter writing when the draft
// was not yet stored and land a fresh refusal instead of the
// ~5000-char section. On failure the banner and button stay
// (the draft is still stored); only success or 放弃 clears it.
const allowShortMut = useMutation({
mutationFn: async (args: { runId: number; queueRoundId?: number }) => {
await api.landShortDraft({ runId: args.runId });
if (args.queueRoundId != null) {
await api
.completeContinuationRound({ id: args.queueRoundId })
.catch(() => undefined);
}
return "finished" as const;
},
onSuccess: () => {
setResumableRunId(null);
setShortRun(null);
setSendError("");
queryClient.invalidateQueries({ queryKey: ["messages", bookId, thread]});
queryClient.invalidateQueries({ queryKey: ["history", bookId]});
queryClient.invalidateQueries({ queryKey: ["readingSegments", bookId]});
queryClient.invalidateQueries({
queryKey: ["continuationQueue", bookId, thread],
});
},
onError: (e) => {
setSendError(errText(e));
},
});

// Multi-round continuation is only a persistent queue plus a loop
// around runPipeline above (continuation-queue.tsx). Each finished
// round refreshes the same conversation/history/reading data as the
// ordinary 续写 button before the next round is claimed.
const continuationQueue = useContinuationQueue({
bookId,
thread,
targetId: queueTargetId,
generation,
startRun,
runPipeline,
onRoundFinished: async () => {
await Promise.all([
queryClient.invalidateQueries({ queryKey: ["messages", bookId, thread]}),
queryClient.invalidateQueries({ queryKey: ["history", bookId]}),
queryClient.invalidateQueries({ queryKey: ["readingSegments", bookId]}),
]);
},
onError: (message, failure) => {
setShortRun(
failure && isShortDraftError(message)
? { runId: failure.runId, queueRoundId: failure.roundId }
: null,
);
setSendError(message);
},
});

// Submitting takes the plot text OUT of the composer at once
// (2026-12-16): the box used to keep the submitted text for the
// whole generation and clear only on success, so the last plot sat
// in the input for minutes — and a reload in between restored it
// from the saved draft. Now the text is captured into the mutation
// variables and the box (and this thread's saved draft, written
// synchronously) is emptied in the same tap, leaving only the
// 剧情走向 placeholder while generating and after; a reload cannot
// bring submitted text back. Each thread is its own ChatView with
// its own draft and storage key, so 主线 and NTR never clear or
// restore each other. Success deliberately does NOT clear again —
// anything typed for the next round during the generation stays.
// Only a failed/timed-out run puts the submitted text back, and
// only into a still-empty box, so it can be resent without ever
// overwriting newer typing.
const takeDraft = (): string => {
const raw = draft;
setDraft("");
placeRef.current = { ...placeRef.current, draft: ""};
writePlace();
return raw;
};
const restoreDraft = (raw: string) => {
if (raw.trim()) {
setDraft((prev) => (prev.trim()? prev: raw));
}
};

const sendMut = useMutation({
mutationFn: async (submitted: {
raw: string;
branchPoint: string;
participantNames: string[];
}) =>
runSingle({
thread,
content: submitted.raw.trim(),
participantNames: submitted.participantNames,
branchPoint: submitted.branchPoint.trim(),
mode: "new",
readingRef: readingRef
? { kind: readingRef.kind, id: readingRef.id }
: null,
}),
onSuccess: (result, submitted) => {
// The draft was already emptied at submit. 停止 puts the plot
// back for a resend; 清掉 restores nothing; a finished run
// clears the branch point as before, unless it changed mid-run.
if (result === "stopped") restoreDraft(submitted.raw);
if (result === "finished") {
setBranchPoint((prev) => (prev === submitted.branchPoint? "": prev));
}
setSendError("");
queryClient.invalidateQueries({ queryKey: ["messages", bookId, thread]});
queryClient.invalidateQueries({ queryKey: ["history", bookId]});
queryClient.invalidateQueries({ queryKey: ["readingSegments", bookId]});
queryClient.invalidateQueries({
queryKey: ["continuationQueue", bookId, thread],
});
},
onError: (e, submitted) => {
restoreDraft(submitted.raw);
const failure = pipelineFailure(e);
if (failure) setResumableRunId(failure.runId);
const message = errText(e);
setShortRun(
failure && isShortDraftError(message)
? { runId: failure.runId }
: null,
);
setSendError(message);
},
});

// 续写 under a generated turn: continues THAT turn in place (the new
// text appends to it, so the 阅读 shelf sees the same longer book).
// Whatever is typed in this thread's composer steers the
// continuation as its idea; an empty box (or just the word 续写）
// is the plain undirected continuation. Like 发送， the idea leaves
// the box the moment 续写 is tapped (see takeDraft) and comes back
// only if the run fails.
const continueMut = useMutation({
mutationFn: async (submitted: {
targetMessageId: number;
raw: string;
participantNames: string[];
}) => {
const idea = submitted.raw.trim();
return runSingle({
thread,
content:
idea &&!/^续写[。.!！\s]*$/.test(idea)? idea: "续写",
participantNames: submitted.participantNames,
mode: "continue",
targetMessageId: submitted.targetMessageId,
});
},
onSuccess: (result, submitted) => {
if (result === "stopped") restoreDraft(submitted.raw);
setSendError("");
queryClient.invalidateQueries({ queryKey: ["messages", bookId, thread]});
queryClient.invalidateQueries({ queryKey: ["history", bookId]});
queryClient.invalidateQueries({ queryKey: ["readingSegments", bookId]});
queryClient.invalidateQueries({
queryKey: ["continuationQueue", bookId, thread],
});
},
onError: (e, submitted) => {
restoreDraft(submitted.raw);
const failure = pipelineFailure(e);
if (failure) setResumableRunId(failure.runId);
const message = errText(e);
setShortRun(
failure && isShortDraftError(message)
? { runId: failure.runId }
: null,
);
setSendError(message);
},
});

const genBusy =
sendMut.isPending ||
continueMut.isPending ||
resumeMut.isPending ||
allowShortMut.isPending ||
continuationQueue.runningTargetId != null;

// Undo the latest generation step of THIS thread. The server
// reverses the recorded step exactly (new: both turns deleted,
// instruction back in the composer; continue: the pre-continuation
// snapshot restored, the steering idea back in the composer) and
// steps stack, so repeated taps walk back one generation at a time.
// A pre-undo legacy turn has no snapshot: the server answers
// needsConfirm and deletes nothing — the confirm dialog explains
// only the whole turn can go, and confirming re-calls with
// confirmWhole so the deletion is never silent.
const undoMut = useMutation({
mutationFn: async (confirmWhole: boolean) =>
api.undoGeneration({ thread, confirmWhole }),
onSuccess: (res) => {
if (res.status === "needsConfirm") {
setUndoConfirmOpen(true);
return;
}
setUndoConfirmOpen(false);
if (res.status === "undone") {
setUndoError("");
lastUndoRef.current = {
restoreText: res.restoreText,
branchPoint: res.branchPoint,
};
if (res.restoreText) setDraft(res.restoreText);
// The branch point comes back only into an empty field — text
// the user has since typed there is never overwritten.
if (res.branchPoint &&!branchPoint.trim()) {
setBranchPoint(res.branchPoint);
}
}
queryClient.invalidateQueries({ queryKey: ["messages", bookId, thread]});
queryClient.invalidateQueries({ queryKey: ["history", bookId]});
queryClient.invalidateQueries({ queryKey: ["readingSegments", bookId]});
},
onError: (e) => {
setUndoConfirmOpen(false);
setUndoError(errText(e));
},
});

// Restore the most recently undone generation of THIS thread (the
// 恢复 button beside 撤回）. The server puts the removed text back
// verbatim and re-records its undo step, so a restored generation
// can be undone again; undos stack, so repeated taps re-apply them
// in their original order. When the composer still holds exactly
// what the undo put back, redo takes it out again — the restored
// text is back in the conversation, so the instruction no longer
// needs to sit in the box.
const redoMut = useMutation({
mutationFn: async () => api.redoGeneration({ thread}),
onSuccess: (res) => {
if (res.status === "redone") {
setUndoError("");
const last = lastUndoRef.current;
if (last) {
if (last.restoreText && draft === last.restoreText) {
setDraft("");
}
if (last.branchPoint && branchPoint === last.branchPoint) {
setBranchPoint("");
}
lastUndoRef.current = null;
}
}
queryClient.invalidateQueries({ queryKey: ["messages", bookId, thread]});
queryClient.invalidateQueries({ queryKey: ["history", bookId]});
queryClient.invalidateQueries({ queryKey: ["readingSegments", bookId]});
},
onError: (e) => setUndoError(errText(e)),
});

// Optional per-section deslop (2026-12-29): generation lands the
// draft directly; each expanded section's「去AI化」button runs
// Studio 07 on that section only, then reads「恢复原文」and
// toggles between the two stored texts. Failure keeps the
// original showing and states why beside the button, retryable.
const [deslopErrors, setDeslopErrors] = useState<Record<string, string>>({});
const deslopMut = useMutation({
mutationFn: async (vars: {
key: string;
messageId: number;
sectionIndex: number;
hash: string;
}) =>
api.deslopMessageSection({
thread,
messageId: vars.messageId,
sectionIndex: vars.sectionIndex,
expectedHash: vars.hash,
}),
onSuccess: (res, vars) => {
setDeslopErrors((prev) => ({
...prev,
[vars.key]: res.applied ? "" : res.message,
}));
queryClient.invalidateQueries({ queryKey: ["messages", bookId, thread]});
queryClient.invalidateQueries({ queryKey: ["readingSegments", bookId]});
},
onError: (e, vars) => {
setDeslopErrors((prev) => ({
...prev,
[vars.key]: `去AI化未完成，原文已保留，可重试。（${errText(e)}）`,
}));
},
});

// Restart (top-bar「+」, messages already archived server-side):
// wipe the composer draft and any stale error, and return the
// reading position to the top. Picked
// names and the branch point deliberately survive — the point of
// restarting is to retry the same setup with a new direction.
const resetSeenRef = useRef(resetSignal);
useEffect(() => {
if (resetSignal === resetSeenRef.current) return;
resetSeenRef.current = resetSignal;
setDraft("");
setDraftError("");
setSendError("");
setUndoError("");
setUndoConfirmOpen(false);
setQueueTargetId(null);
lastUndoRef.current = null;
setExpandedKeys(null);
pendingFocusRef.current = false;
pendingScrollRef.current = false;
focusSectionKeyRef.current = null;
cancelRestore();
const el = scrollRef.current;
if (el) el.scrollTop = 0;
placeRef.current = { ...placeRef.current, scrollTop: 0, anchor: null };
writePlace();
// eslint-disable-next-line react-hooks/exhaustive-deps
}, [resetSignal]);

const lastAssistant = [...messages]
.reverse()
.find((m) => m.role === "assistant");

// 恢复 availability comes from the server with the message list: it
// is true exactly while this thread has an undone generation waiting
// (a fresh generation or an archive clears it server-side).
const canRedo = messagesQuery.data?.canRedo?? false;
const redoButton = (
<button
type="button"
aria-label="恢复刚撤回的生成"
disabled={genBusy || undoMut.isPending || redoMut.isPending}
onClick={() => {
setUndoError("");
redoMut.mutate();
}}
className="inline-flex min-h-9 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)] disabled:opacity-50"
>
{redoMut.isPending? (
<Loader2 className="h-4 w-4 animate-spin" />
): (
<Redo2 className="h-4 w-4" />
)}
恢复
</button>
);

// 联想 handoff (see the prop): fill lands the text in this branch's
// composer exactly as written; generate feeds it to the same
// mutations the 发送 / 续写 buttons drive, so classification, picks,
// status bar, undo snapshot and the whole pipeline are the ordinary
// ones. It waits for the message list (to know whether a 正文 exists
// to continue) and for any running generation, and the ref makes a
// re-render unable to run it twice. A failed or stopped run puts the
// text back into the composer through the mutations' own restore.
const ideaSeenRef = useRef<number | null>(null);
useEffect(() => {
if (!ideaHandoff || ideaSeenRef.current === ideaHandoff.id) return;
if (ideaHandoff.bookId !== bookId || ideaHandoff.thread !== thread) return;
if (messagesQuery.isPending) return;
if (ideaHandoff.kind === "generate" && genBusy) return;
ideaSeenRef.current = ideaHandoff.id;
onIdeaHandoffDone(ideaHandoff.id);
setDraftError("");
setSendError("");
if (ideaHandoff.kind === "fill") {
setDraft(ideaHandoff.text);
return;
}
if (lastAssistant) {
continueMut.mutate({
targetMessageId: lastAssistant.id,
raw: ideaHandoff.text,
participantNames: [...selectedNames],
});
} else {
sendMut.mutate({
raw: ideaHandoff.text,
branchPoint,
participantNames: [...selectedNames],
});
}
// eslint-disable-next-line react-hooks/exhaustive-deps
}, [ideaHandoff, messagesQuery.isPending, genBusy]);

const submit = () => {
const text = draft.trim();
if (!text) {
setDraftError("请先输入剧情指令");
return;
}
setDraftError("");
setSendError("");
sendMut.mutate({
raw: takeDraft(),
branchPoint,
participantNames: [...selectedNames],
});
};

const toggleParticipant = (name: string) => {
setSelectedNames((prev) =>
prev.includes(name)
? prev.filter((n) => n!== name)
: [...prev, name],
);
};

// Per-name note: long-pressing a picker chip opens a small editor
// for that name's setting note (stored on the name itself; it rides
// into the generation context whenever the name is picked or named
// in the instruction). Tap, search, delete and the names themselves
// are unchanged — and the click that follows a fired long-press is
// swallowed, so opening the editor never also toggles the pick.
// Names that only exist as user-added characters have no note row
// here; their notes live in 角色管理 as before.
const nameByName = new Map(nameList.map((n) => [n.name, n]));
const [noteEdit, setNoteEdit] = useState<{
id: number;
name: string;
} | null>(null);
const [noteText, setNoteText] = useState("");
const [noteError, setNoteError] = useState("");
const pressTimerRef = useRef<number | null>(null);
const longPressedRef = useRef(false);
const clearPressTimer = () => {
if (pressTimerRef.current != null) {
window.clearTimeout(pressTimerRef.current);
pressTimerRef.current = null;
}
};
const startPress = (name: string) => {
const entry = nameByName.get(name);
if (!entry) return;
clearPressTimer();
longPressedRef.current = false;
pressTimerRef.current = window.setTimeout(() => {
pressTimerRef.current = null;
longPressedRef.current = true;
setNoteText(entry.note);
setNoteError("");
setNoteEdit({ id: entry.id, name: entry.name});
}, 550);
};
const handleChipClick = (name: string) => {
if (longPressedRef.current) {
longPressedRef.current = false;
return;
}
toggleParticipant(name);
};
const noteMut = useMutation({
mutationFn: async (args: { id: number; note: string}) =>
await api.updateNovelNameNote(args),
onSuccess: () => {
setNoteEdit(null);
setNoteError("");
queryClient.invalidateQueries({ queryKey: ["state"]});
},
onError: (e) => setNoteError(errText(e)),
});

// Pickable names: the extracted/hand-added original-character names
// first, then enabled user-added characters not already listed.
const allPickerNames = [
...pickerNames,
...characters
.filter((c) => c.enabled &&!pickerNames.includes(c.name))
.map((c) => c.name),
];
const shownPickerNames = nameSearch.trim()
? allPickerNames.filter((n) => n.includes(nameSearch.trim()))
: allPickerNames;

return (
<div className="relative min-h-0 flex-1">
<div
ref={scrollRef}
onScroll={handleScroll}
onTouchStart={markUserScroll}
onWheel={markUserScroll}
onPointerDown={markUserScroll}
className="message-area absolute inset-0 overflow-y-auto px-4 pt-4"
>
{(messagesQuery.isPending || sectionsGate) && (
<p className="py-10 text-center text-sm text-[var(--dim)]">
加载中…
</p>
)}
{messagesQuery.isError && (
<p className="py-10 text-center text-sm text-[var(--danger)]">
加载失败，
<button
type="button"
className="underline"
onClick={() => messagesQuery.refetch()}
>
点此重试
</button>
</p>
)}
{!sectionsGate && (
<div className="mx-auto max-w-3xl space-y-4">
{messages.map((m) =>
m.role === "user"? (
<div key={m.id} data-msg-id={m.id} className="flex justify-end">
<div className="max-w-[85%] rounded-[var(--radius)] rounded-br-sm bg-[var(--accent-soft)] px-3.5 py-2.5">
<p className="whitespace-pre-wrap text-sm leading-6 text-[var(--text)]">
{m.content}
</p>
{thread === "ntr" && (
<div className="-mr-1.5 flex justify-end pt-0.5">
<button
type="button"
aria-label={copiedUserId === m.id ? "已复制这条输入内容" : "复制这条输入内容"}
onClick={() => void copyUserMessage(m.id, m.content)}
className="inline-flex min-h-9 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)] hover:text-[var(--text)]"
>
{copiedUserId === m.id ? (
<Check className="h-4 w-4" strokeWidth={1.7} />
) : (
<Copy className="h-4 w-4" strokeWidth={1.7} />
)}
{copiedUserId === m.id ? "已复制" : "复制"}
</button>
</div>
)}
</div>
</div>
): (
<div key={m.id} data-msg-id={m.id} className="message-block group" style={{ containIntrinsicSize: messageIntrinsicSize(sectionsByMsg.get(m.id) ?? [], sectionExpanded) }}>
{/* 按节折叠（chat-sections.ts）：默认只展开最新一节，之前的
    每节折叠成一行（第N节 · 字数 · 开头一句），点开展开、再点
    收起，可同时展开多节。没有分割线/下划线，靠折叠行区分节；
    折叠只影响显示，下载仍是整条全文。 */}
<div className="rounded-[var(--radius)] rounded-bl-sm border border-[var(--border)] bg-[var(--surface)] px-4 py-1">
{(sectionsByMsg.get(m.id) ?? []).map((sec) => {
const expanded = sectionExpanded(sec.key);
return (
<div key={sec.key} data-seg-key={sec.key}>
<button
type="button"
aria-expanded={expanded}
aria-label={`第${sec.number}节，${expanded ? "收起" : "展开"}`}
onClick={() => toggleSection(sec.key)}
className="flex min-h-11 w-full items-center gap-2 py-2 text-left"
>
<span
className={`shrink-0 text-sm ${
expanded
? "font-medium text-[var(--accent-strong)]"
: "text-[var(--dim)]"
}`}
>
第{sec.number}节
</span>
<span className="shrink-0 text-xs text-[var(--dim)]">
{charCount(sec.text)}字
</span>
{!expanded && (
<span className="min-w-0 flex-1 truncate text-sm text-[var(--dim)]">
{sectionPreview(sec.text)}
</span>
)}
<ChevronDown
className={`ml-auto h-4 w-4 shrink-0 text-[var(--dim)] transition-transform ${expanded ? "rotate-180" : ""}`}
/>
</button>
{expanded && (
<>
<p className="font-story whitespace-pre-wrap text-base leading-8 text-[var(--text)]">
{sec.text}
</p>
{/* Optional deslop for THIS section (old sections too):
    generation showed the draft directly; tapping runs
    Studio 07 on this section only, then the button reads
    恢复原文 and toggles between the stored texts. */}
<div className="-ml-2 flex flex-wrap items-center gap-1 pb-2">
<button
type="button"
aria-label={`第${sec.number}节${deslopShowingByKey.get(sec.key) === "deslopped" ? "恢复原文" : "去AI化"}`}
disabled={deslopMut.isPending}
onClick={() =>
deslopMut.mutate({
key: sec.key,
messageId: sec.msgId,
sectionIndex: sec.indexInMsg,
hash: sectionTextHash(sec.text),
})
}
className="inline-flex min-h-9 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)] disabled:opacity-50"
>
{deslopMut.isPending &&
deslopMut.variables?.key === sec.key ? (
<Loader2 className="h-4 w-4 animate-spin" />
) : deslopShowingByKey.get(sec.key) === "deslopped" ? (
<RotateCcw className="h-4 w-4" />
) : (
<Sparkles className="h-4 w-4" />
)}
{deslopMut.isPending && deslopMut.variables?.key === sec.key
? deslopShowingByKey.get(sec.key) === "deslopped"
? "恢复中…"
: "去AI化中…"
: deslopShowingByKey.get(sec.key) === "deslopped"
? "恢复原文"
: "去AI化"}
</button>
{deslopErrors[sec.key] && (
<p role="alert" className="w-full px-2 text-xs text-[var(--danger)]">
{deslopErrors[sec.key]}
</p>
)}
</div>
</>
)}
</div>
);
})}
</div>
{m.review && (
<div className="mt-1">
<button
type="button"
aria-expanded={reviewOpenId === m.id}
aria-label="去AI化说明"
onClick={() =>
setReviewOpenId(reviewOpenId === m.id? null: m.id)
}
className="inline-flex min-h-9 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)]"
>
<ChevronDown
className={`h-4 w-4 transition-transform ${reviewOpenId === m.id? "rotate-180": ""}`}
/>
去AI化说明
</button>
{reviewOpenId === m.id && (
<p className="whitespace-pre-wrap px-2 pb-1 text-xs leading-5 text-[var(--dim)]">
{/* Only the latest note block shows: continuations used to
append each note to the same turn (20-30 stacked blocks
read as 20+ rounds); new continuations replace it
server-side, this trims the legacy stack on display. */}
{m.review.split(/\n{3,}/).at(-1)}
</p>
)}
</div>
)}
<div className="mt-1 flex flex-wrap items-center gap-1">
<button
type="button"
aria-label="下载这段正文"
onClick={() => downloadTxt("剧情片段.txt", displayContents.get(m.id) ?? m.content)}
className="inline-flex min-h-9 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)]"
>
<Download className="h-4 w-4" />
下载
</button>
{/* 续写： every generated turn carries it, in the row right
    under its own text. It continues THIS turn in place; the
    composer text (if any) steers it as the idea. */}
<button
type="button"
aria-label="续写这段正文"
disabled={genBusy || undoMut.isPending || redoMut.isPending}
onClick={() => {
setSendError("");
continueMut.mutate({
targetMessageId: m.id,
raw: takeDraft(),
participantNames: [...selectedNames],
});
}}
className="inline-flex min-h-9 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)] disabled:opacity-50"
>
{continueMut.isPending && continueMut.variables?.targetMessageId === m.id? (
<Loader2 className="h-4 w-4 animate-spin" />
): (
<PenLine className="h-4 w-4" />
)}
续写
</button>
{/* 多轮： this turn's persistent queue. Rounds can be prepared
    while another generation is running; starting the queue waits
    until the thread is idle. */}
<button
type="button"
aria-label="多轮续写这段正文"
aria-expanded={queueTargetId === m.id}
onClick={() => {
setExtrasOpen(false);
setQueueTargetId(m.id);
}}
className={`inline-flex min-h-9 items-center gap-1 rounded-full px-2 text-xs ${
queueTargetId === m.id
? "bg-[var(--accent-soft)] font-medium text-[var(--accent-strong)]"
: "text-[var(--dim)]"
}`}
>
{continuationQueue.runningTargetId === m.id? (
<Loader2 className="h-4 w-4 animate-spin" />
): (
<ListOrdered className="h-4 w-4" />
)}
多轮
</button>
{/* 撤回： only the newest generated turn carries it. One tap
    reverses exactly the last step (see
    undoGeneration); a legacy turn without a snapshot detours
    through the confirm dialog below instead of deleting. */}
{m.id === lastAssistant?.id && (
<button
type="button"
aria-label="撤回上一步生成"
disabled={genBusy || undoMut.isPending}
onClick={() => {
setUndoError("");
undoMut.mutate(false);
}}
className="inline-flex min-h-9 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)] disabled:opacity-50"
>
{undoMut.isPending? (
<Loader2 className="h-4 w-4 animate-spin" />
): (
<Undo2 className="h-4 w-4" />
)}
撤回
</button>
)}
{/* 恢复： beside 撤回 on the newest turn, shown only while an
    undone generation is waiting to be restored. */}
{m.id === lastAssistant?.id && canRedo && redoButton}
<span className="ml-auto px-1 text-xs text-[var(--dim)]">
{charCount(displayContents.get(m.id) ?? m.content)} 字
</span>
</div>
</div>
),
)}
{/* Every turn undone: no message row is left to carry 恢复， so
    it gets its own row at the end of the conversation. */}
{canRedo &&!lastAssistant && (
<div className="flex items-center gap-1">{redoButton}</div>
)}
</div>
)}
</div>

{/* Sticky Bottom Composer + Floating Composer + Safe Area
    Insets, OUT of the flow: absolute over the story's bottom edge
    (the story fills the column at a constant height and carries
    this block's height as bottom padding), 12px clear of the
    left/right edges and 12px plus the bottom safe-area inset
    (pb-safe) clear of the bottom, so the gesture bar never covers
    it. The keyboard lifts this block alone, by transform
    (viewport.ts); nothing else on the page moves. */}
<div ref={composerBlockRef} className="composer-block pb-safe absolute inset-x-0 bottom-0 z-10 flex max-h-full flex-col px-3 pt-2 sm:px-4">
<div className="mx-auto mb-3 flex min-h-0 w-full max-w-3xl flex-col">
{readingRef && (
<div className="mb-2 flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface)] py-1 pr-1 pl-3.5 shadow-[var(--shadow-soft)]">
<span className="min-w-0 flex-1 truncate text-xs text-[var(--dim)]">
参考：《{readingRef.title}》
</span>
<button
type="button"
aria-label="取消勾选参考"
onClick={onClearRef}
className="inline-flex min-h-8 shrink-0 items-center rounded-full px-2.5 text-xs text-[var(--text)] hover:bg-[var(--accent-soft)]"
>
取消
</button>
</div>
)}
{/* Current picks stay visible while the extras panel is closed:
    one summary pill, tapping it opens the panel. */}
{!extrasOpen &&
queueTargetId == null &&
(selectedNames.length > 0 || branchPoint.trim()) && (
<button
type="button"
aria-label="打开本段出场与分支点"
onClick={() => {
setParticipantsOpen(true);
setExtrasOpen(true);
}}
className="mb-2 flex min-h-9 w-full shrink-0 items-center rounded-full bg-[var(--surface)] px-3.5 text-left shadow-[var(--shadow-soft)]"
>
<span className="min-w-0 truncate text-xs text-[var(--dim)]">
{[
selectedNames.length > 0
? `本段出场 · ${selectedNames.join("、")}`
: "",
branchPoint.trim()? `分支点 · ${branchPoint.trim()}`: "",
]
.filter(Boolean)
.join("　")}
</span>
</button>
)}
{queueTargetId != null && (
<ContinuationQueuePanel
key={queueTargetId}
thread={thread}
targetId={queueTargetId}
controller={continuationQueue}
participantNames={selectedNames}
otherBusy={
sendMut.isPending ||
continueMut.isPending ||
undoMut.isPending ||
redoMut.isPending
}
onClose={() => setQueueTargetId(null)}
/>
)}
{/* Picker + branch point, in the floating panel the capsule's
    function button opens. It stays put while typing (focus
    changes nothing); min-h-0 + its own scroll make it the row
    flex shrinks when the keyboard leaves too little room, so
    the capsule below always stays fully visible. */}
{extrasOpen && (
<div className="mb-2 min-h-0 overflow-y-auto rounded-[24px] bg-[var(--surface)] p-3 shadow-[var(--shadow-soft)]">
{/* Participant picker (both threads): names extracted from the
    original text, point-and-pick with a search box — no typing
    names by hand. Collapsed by default so it never covers the
    conversation. */}
<div className="pb-1.5">
<button
type="button"
aria-expanded={participantsOpen}
aria-label="本段出场人物"
onClick={() => setParticipantsOpen((v) =>!v)}
className="flex min-h-9 w-full items-center justify-between gap-2 text-left"
>
<span className="min-w-0 truncate text-xs text-[var(--dim)]">
本段出场
{selectedNames.length > 0
? ` · 已选 ${selectedNames.length} 人：${selectedNames.join("、")}`
: " · 未选择"}
</span>
<ChevronDown
className={`h-4 w-4 shrink-0 text-[var(--dim)] transition-transform ${participantsOpen? "rotate-180": ""}`}
/>
</button>
{participantsOpen && (
<div className="pt-1.5">
{allPickerNames.length > 6 && (
<div className="pb-2">
<label htmlFor={`name-search-${thread}`} className="sr-only">
搜索人物名字
</label>
<input
id={`name-search-${thread}`}
value={nameSearch}
onChange={(e) => setNameSearch(e.target.value)}
placeholder="搜索名字"
className="w-full rounded-[var(--radius)] border-none bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)] shadow-none outline-none focus:outline-none focus:ring-0 focus-visible:outline-none"
/>
</div>
)}
{shownPickerNames.length > 0? (
<div className="flex max-h-48 flex-wrap gap-1.5 overflow-y-auto pr-1">
{shownPickerNames.map((name) => {
const active = selectedNames.includes(name);
const entry = nameByName.get(name);
return (
<button
key={name}
type="button"
aria-pressed={active}
aria-label={`出场人物 ${name}`}
onClick={() => handleChipClick(name)}
onPointerDown={() => startPress(name)}
onPointerUp={clearPressTimer}
onPointerLeave={clearPressTimer}
onPointerCancel={clearPressTimer}
onContextMenu={(e) => e.preventDefault()}
className={`min-h-9 rounded-full px-3 text-sm ${
active
? thread === "ntr"
? "bg-[var(--vermilion)] font-medium text-[var(--on-vermilion)]"
: "bg-[var(--accent)] font-medium text-[var(--on-accent)]"
: "border border-[var(--border)] text-[var(--text)]"
}`}
>
{name}
{entry?.note? (
<span
aria-hidden="true"
className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-current align-middle opacity-70"
/>
): null}
</button>
);
})}
</div>
): (
<p className="text-xs leading-5 text-[var(--dim)]">
{allPickerNames.length === 0
? "暂无名字"
: "无匹配"}
</p>
)}
{noteEdit && (
<div className="mt-2 rounded-[var(--radius)] bg-[var(--bg)] p-3">
<label
htmlFor={`name-note-${thread}`}
className="block pb-1 text-xs text-[var(--dim)]"
>
给「{noteEdit.name}」的设定备注
</label>
<textarea
id={`name-note-${thread}`}
{...FIELDS.updateNovelNameNote.note}
rows={6}
value={noteText}
onChange={(e) => setNoteText(e.target.value)}
placeholder="备注"
className="w-full rounded-[var(--radius)] border-none bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] shadow-none outline-none focus:outline-none focus:ring-0 focus-visible:outline-none"
/>
<CharacterNoteTemplateButton value={noteText} onChange={setNoteText} />
{noteError && (
<p role="alert" className="mt-1 text-xs text-[var(--danger)]">
{noteError}
</p>
)}
<div className="mt-2 flex gap-2">
<button
type="button"
disabled={noteMut.isPending}
onClick={() => {
setNoteError("");
noteMut.mutate({ id: noteEdit.id, note: noteText});
}}
className="min-h-9 rounded-full bg-[var(--accent)] px-4 text-sm font-medium text-[var(--on-accent)] disabled:opacity-50"
>
保存
</button>
<button
type="button"
onClick={() => setNoteEdit(null)}
className="min-h-9 rounded-full border border-[var(--border)] px-4 text-sm text-[var(--text)]"
>
取消
</button>
</div>
</div>
)}
{selectedNames.length > 0 && (
<div className="flex flex-wrap gap-1.5 pt-2">
{selectedNames.map((name) => (
<button
key={name}
type="button"
aria-label={`移除出场人物 ${name}`}
onClick={() => toggleParticipant(name)}
className={`inline-flex min-h-9 items-center gap-1 rounded-full px-3 text-sm font-medium ${
thread === "ntr"
? "bg-[var(--vermilion)] text-[var(--on-vermilion)]"
: "bg-[var(--accent)] text-[var(--on-accent)]"
}`}
>
{name}
<X className="h-4 w-4" />
</button>
))}
</div>
)}
</div>
)}
</div>

<div className="pb-1.5">
<label
htmlFor={`branch-${thread}`}
className="pb-1 block text-xs text-[var(--dim)]"
>
分支点
</label>
<input
id={`branch-${thread}`}
{...FIELDS.startGeneration.branchPoint}
value={branchPoint}
onChange={(e) => setBranchPoint(e.target.value)}
placeholder="分支点"
className="w-full rounded-[var(--radius)] border-none bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)] shadow-none outline-none focus:outline-none focus:ring-0 focus-visible:outline-none"
/>
</div>
</div>
)}

{sendError && (
<div
role="alert"
className="mb-2 shrink-0 rounded-[var(--radius)] border border-[var(--danger)] px-3 py-2 text-sm text-[var(--danger)]"
>
<p>{sendError}</p>
{shortRun && !genBusy && (
<button
type="button"
aria-label="允许显示这一节"
onClick={() =>
allowShortMut.mutate({
runId: shortRun.runId,
queueRoundId: shortRun.queueRoundId,
})
}
className={`mt-2 inline-flex min-h-9 items-center rounded-full px-4 text-sm font-medium ${
thread === "ntr"
? "bg-[var(--vermilion)] text-[var(--on-vermilion)]"
: "bg-[var(--accent)] text-[var(--on-accent)]"
}`}
>
允许显示
</button>
)}
</div>
)}

{undoError && (
<p
role="alert"
className="mb-2 shrink-0 rounded-[var(--radius)] border border-[var(--danger)] px-3 py-2 text-sm text-[var(--danger)]"
>
{undoError}
</p>
)}

{/* Generation status, always visible above the capsule:
    stage · elapsed, 停止/暂停 + 清掉, 疑似中断 after 90s in one
    stage with 重试 + 清掉 (generation-status.tsx). */}
{resumableRunId != null && !genBusy && (
<div className="mb-2 flex shrink-0 items-center gap-2">
<button
type="button"
aria-label="继续本轮生成"
onClick={() => resumeMut.mutate({ runId: resumableRunId })}
className="inline-flex min-h-9 items-center gap-1 rounded-full bg-[var(--accent)] px-3.5 text-xs font-medium text-[var(--on-accent)]"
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

<GenerationStatusBar
generation={generation}
queue={continuationQueue.runningTargetId != null}
/>

{/* The floating AI Chat Interface capsule: the new-conversation
    plus on the left, the growing textarea in the middle, the
    extras-panel function button (with its picks badge) and the
    round filled send button on the right; export lives in the top
    bar now. One line is a compact row; multi-line input switches
    to full-width text on top with the buttons docked along the
    bottom edge (composerTall, flex order only). No border,
    outline or focus ring in any state (2026-12-16) — the
    capsule reads by background difference and its soft shadow
    alone, and focusing or typing never draws a line. Send is never
    disabled for an empty draft — an empty input generates too.
    Tap-target audit (2026-12-16, the user's hypothesis that tapping
    the input might trip the expand button or an outer-card state):
    the capsule div has no click/pointer handler and its
    focus-within style is pinned identical to rest (theme.css); the
    label is a clipped sr-only sibling, not a wrapper; the three
    buttons are flex siblings with gaps, none overlapping the
    textarea (the picks badge stays inside its own button); focus
    toggles no panel state; the summary pill is a separate button
    above. Tapping the text area can only focus it. The buttons
    still stop their clicks from bubbling, and theme.css removes
    the SDK's :active button tint inside the capsule, so no press
    state anywhere in it can flash. */}
<div
className={`composer-capsule flex shrink-0 gap-1 rounded-[28px] border-none bg-[var(--surface)] p-1.5 shadow-[var(--shadow-composer)] outline-none ${
composerTall? "flex-wrap items-center": "items-end"
}`}
>
<button
type="button"
aria-label="新对话"
disabled={continuationQueue.runningTargetId != null}
onClick={(e) => { e.stopPropagation(); onNewConversation(); }}
className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--accent-soft)] hover:text-[var(--text)] disabled:opacity-50 ${
composerTall? "order-2": ""
}`}
>
<Plus className="h-5 w-5" strokeWidth={1.7} />
</button>
<div
className={
composerTall? "order-1 w-full min-w-0": "min-w-0 flex-1"
}
>
<label htmlFor={`composer-${thread}`} className="sr-only">
{thread === "main"? "主线剧情指令": "NTR扩展剧情指令"}
</label>
{/* No onFocus/onBlur at all: focus must not re-render, resize
    or scroll anything. A delayed scrollIntoView({block:"end"})
    350ms after focus used to scroll the webview a second time
    on top of the browser's own keyboard handling — the other
    half of the tap jump. The root height is constant and only
    this floating block lifts above the keyboard, by transform
    (viewport.ts). */}
<textarea
id={`composer-${thread}`}
{...FIELDS.startGeneration.content}
rows={1}
ref={composerRef}
value={draft}
onChange={(e) => {
setDraft(e.target.value);
}}
placeholder="剧情走向"
className="font-story block max-h-36 min-h-10 w-full resize-none overflow-y-auto border-none bg-transparent px-1.5 py-2 text-base leading-6 text-[var(--text)] shadow-none outline-none placeholder:text-[var(--dim)] focus:outline-none focus:ring-0 focus-visible:outline-none"
/>
{draftError && (
<p className="px-1.5 pt-0.5 pb-1 text-xs text-[var(--danger)]">
{draftError}
</p>
)}
</div>
<button
type="button"
aria-label="本段出场与分支点"
aria-expanded={extrasOpen}
onClick={(e) => {
e.stopPropagation();
if (!extrasOpen) {
setParticipantsOpen(true);
setQueueTargetId(null);
}
setExtrasOpen((v) =>!v);
}}
className={`relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full hover:bg-[var(--accent-soft)] hover:text-[var(--text)] ${
extrasOpen
? "bg-[var(--accent-soft)] text-[var(--accent-strong)]"
: "text-[var(--dim)]"
} ${
composerTall ? "order-3 ml-auto" : ""
}`}
>
{/* 功能类图标（滑杆/选项），展开时只高亮，不变叉号 */}
<SlidersHorizontal className="h-5 w-5" strokeWidth={1.7} />
{selectedNames.length > 0? (
<span
aria-hidden="true"
className={`absolute -top-0.5 -right-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[10px] leading-none font-medium ${
thread === "ntr"
? "bg-[var(--vermilion)] text-[var(--on-vermilion)]"
: "bg-[var(--accent)] text-[var(--on-accent)]"
}`}
>
{selectedNames.length}
</span>
): branchPoint.trim()? (
<span
aria-hidden="true"
className={`absolute top-1 right-1 h-2 w-2 rounded-full ${
thread === "ntr"
? "bg-[var(--vermilion)] text-[var(--on-vermilion)]"
: "bg-[var(--accent)]"
}`}
/>
): null}
</button>
<button
type="button"
aria-label="发送并生成"
onClick={(e) => { e.stopPropagation(); submit(); }}
disabled={genBusy}
className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full disabled:opacity-50 ${
thread === "ntr"
? "bg-[var(--vermilion)] text-[var(--on-vermilion)]"
: "bg-[var(--accent)] text-[var(--on-accent)]"
} ${
composerTall ? "order-4" : ""
}`}
>
{genBusy? (
<Loader2 className="h-5 w-5 shrink-0 animate-spin" />
): (
<ArrowUp className="h-5 w-5 shrink-0" strokeWidth={2} />
)}
</button>
</div>
</div>
</div>

{/* Legacy-undo confirm: the newest turn predates undo, so it has
    no per-continuation snapshot — only the whole turn can be
    withdrawn. Nothing is deleted until the user confirms here. */}
{undoConfirmOpen && (
<div
className="pt-safe fixed inset-0 z-40 flex items-center justify-center bg-black/40 px-6"
onClick={(e) => {
if (e.target === e.currentTarget &&!undoMut.isPending) {
setUndoConfirmOpen(false);
}
}}
>
<div
role="dialog"
aria-modal="true"
aria-label="撤回这篇生成"
className="w-full max-w-sm rounded-[var(--radius)] bg-[var(--surface)] p-4"
>
<p className="text-base font-medium text-[var(--text)]">
撤回这篇生成？
</p>
<div className="flex gap-2 pt-4">
<button
type="button"
aria-label="取消撤回"
disabled={undoMut.isPending}
onClick={() => setUndoConfirmOpen(false)}
className="min-h-11 flex-1 rounded-[var(--radius)] border border-[var(--border)] text-sm text-[var(--text)] disabled:opacity-50"
>
取消
</button>
<button
type="button"
aria-label="确认撤回整篇"
disabled={undoMut.isPending}
onClick={() => undoMut.mutate(true)}
className={`min-h-11 flex-1 rounded-[var(--radius)] text-sm font-medium disabled:opacity-50 ${
thread === "ntr"
? "bg-[var(--vermilion)] text-[var(--on-vermilion)]"
: "bg-[var(--accent)] text-[var(--on-accent)]"
}`}
>
{undoMut.isPending? "撤回中…": "确认撤回"}
</button>
</div>
</div>
</div>
)}
</div>
);
}