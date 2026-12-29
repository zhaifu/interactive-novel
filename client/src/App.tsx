import { useEffect, useRef, useState, type TouchEvent as ReactTouchEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
BookMarked,
Download,
History,
Library,
Lightbulb,
Loader2,
MessageCircle,
ScrollText,
Settings,
Users,
} from "lucide-react";
import {
SafeAreaTopScrim,
setFailureNoticeText,
} from "@hatch/space-sdk/client";
import { api } from "./api";
import { downloadTxt, errText } from "./download";
import {
BookshelfPanel,
CharactersPanel,
ImportPanel,
NovelProfile,
} from "./panels";
import { ReadingPanel, type ReadingRef } from "./reading";
import { useStableRootHeight } from "./viewport";
import { ChatView } from "./chat";
import { IdeaChatView } from "./idea-chat";
import {
bookSuffix,
LEGACY_SEGMENT_KEY,
readingRefKey,
segmentKey,
threadKey,
storageGet,
storageSet,
waitForGenerationIdle,
type IdeaHandoff,
type Thread,
} from "./chat-place";
import { HistoryPanel } from "./history";
import {
Sidebar,
SidebarCycleButton,
loadHandleEnabled,
loadTextLabelsEnabled,
nextSidebarState,
saveHandleEnabled,
saveTextLabelsEnabled,
type SidebarState,
} from "./sidebar";
import { SettingsPanel } from "./settings";
import { InternalInstructionsPanel } from "./internal-instructions";
import {
backDepth,
historySync,
nextBackAction,
type BackLayers,
} from "./back-stack";

setFailureNoticeText((error) => {
const text = errText(error);
// SDK-generated English defaults become a plain Chinese retry line; the
// artifact's own Chinese messages pass through untouched.
if (/^[A-Za-z0-9,.'":;()\-]+$/.test(text)) {
return "操作失败，请检查输入后重试。";
}
return text;
});

// Segments: 主线 / NTR / 联想 (an independent page with its own
// conversations and composer, see idea-chat.tsx; it only follows the
// branch selected on the story page as background scope and shows no
// branch switch) / 阅读 (reading shelf,
// see reading.tsx) / 角色管理 (characters only — the old 设定补充
// sub-page was removed; its entries became 阅读 books) / 历史记录.
type Segment = "main" | "ntr" | "idea" | "reading" | "manage" | "history";

const SEGMENT_KEYS: Segment[] = [
"main",
"ntr",
"idea",
"reading",
"manage",
"history",
];

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

export function App() {
const queryClient = useQueryClient();
const state = useQuery({
queryKey: ["state"],
queryFn: () => api.getState({}),
});
const novel = state.data?.novel?? null;
const novelId = novel?.id?? null;
const books = state.data?.books?? [];
const characters = state.data?.characters?? [];
const novelNames = state.data?.names?? [];
const pickerNames = novelNames.map((n) => n.name);

const [shelfOpen, setShelfOpen] = useState(false);
const [restartOpen, setRestartOpen] = useState(false);
const [instructionsOpen, setInstructionsOpen] = useState(false);
const [settingsOpen, setSettingsOpen] = useState(false);

// Silent summary backfill: when a book becomes current, drive
// backfillSummaries in the background until both threads'
// rolling summaries have caught up to the verbatim window
// start, so the whole conversation is connected memory again
// (recent 正文 verbatim, everything older in the summary).
// Each call folds only a bounded batch, so the loop repeats
// until the server reports allCaughtUp; it never blocks or
// changes the UI, and any failure just stops the loop — the
// next open (or the next finished generation) resumes it.
const backfillBookRef = useRef<number | null>(null);
useEffect(() => {
if (state.isPending || novelId == null) return;
if (backfillBookRef.current === novelId) return;
backfillBookRef.current = novelId;
let cancelled = false;
void (async () => {
for (let i = 0; i < 60 && !cancelled; i++) {
// Never compete with a live generation for the inference
// backend (see chat-place.ts): if the user starts generating
// while this loop is still converging, the folds wait.
await waitForGenerationIdle();
if (cancelled) break;
try {
const r = await api.backfillSummaries({});
if (r.allCaughtUp) break;
} catch {
break;
}
}
})();
return () => {
cancelled = true;
};
}, [novelId, state.isPending]);

// The app root's height is CONSTANT (see viewport.ts for the full
// whole-page-jump audit): pure CSS fits it inside the host's header
// and bottom bar exactly (.app-viewport in theme.css), then the
// measured height is frozen in px. The keyboard — whether the host
// overlays it or resizes the window — changes no layout height, so
// the top bar, segment capsule, sidebar handle and story never
// move; only the floating composer lifts, by transform.
const rootRef = useStableRootHeight();

// Off-canvas sidebar (see sidebar.tsx): hidden on every open, main
// content full width. The top-left PanelLeft button cycles only
// collapsed <-> hidden by default; the text-labelled expanded state
// stays available behind 设置's 文字标签 switch (default off,
// persisted), which restores expanded -> collapsed -> hidden. The
// edge-snapping handle also brings it back while 悬浮吸附 is on in
// 设置 (default on, persisted separately from its remembered spot).
// While it is open, swiping it left or tapping the main content
// closes it straight to hidden (gestures in sidebar.tsx).
const [sidebarState, setSidebarState] = useState<SidebarState>("hidden");
const [handleEnabled, setHandleEnabled] = useState(loadHandleEnabled);
const [textLabelsEnabled, setTextLabelsEnabled] = useState(
loadTextLabelsEnabled,
);
// 移动端返回（层级模型见 back-stack.ts）：顶级页面间切换是
// replace、不压历史层，切十几次也不叠层；只有下钻层（重新开始
// 确认框／覆盖层／侧栏）与「不在主页」各占一层。返回顺序固定：
// 关确认框 → 关覆盖层 → 收侧栏 → 回主页 → 再返回退出，最多三下。
// 侧栏里点「联想」切页后点右边空白只收栏、停留在联想页——收栏
// 只是少一层，绝不恢复出发地点跳回主页。
const closeSidebar = () => setSidebarState("hidden");
const cycleSidebar = () => {
setSidebarState(nextSidebarState(sidebarState, textLabelsEnabled));
};
const changeTextLabelsEnabled = (enabled: boolean) => {
setTextLabelsEnabled(enabled);
saveTextLabelsEnabled(enabled);
// Turning labels off while they are showing uses the ordinary
// expanded -> collapsed transition, so the rail glides to icons
// instead of snapping or staying in a state the cycle no longer has.
if (!enabled) {
setSidebarState((v) => (v === "expanded" ? "collapsed" : v));
}
};

// The segment is part of the reader's place — per book: restored
// when a book becomes current (on mount, and on every book switch)
// and saved on every switch, so neither a shell reload nor a book
// switch throws the reader back to 主线剧情 of the wrong book.
const [segment, setSegment] = useState<Segment>("main");
// The branch selected on the story page, per book. 联想 follows it
// silently as background scope when entered; changing it happens
// only back on the story page.
const [lastThread, setLastThread] = useState<Thread>("main");
const segBookRef = useRef<string | null>(null);
useEffect(() => {
if (state.isPending) return;
const bk = bookSuffix(novelId);
if (segBookRef.current === bk) return;
segBookRef.current = bk;
const saved =
storageGet(segmentKey(novelId))??
(novelId!= null? storageGet(LEGACY_SEGMENT_KEY): null);
// Places saved before the merge named the two panels directly:
// both land on the merged 角色管理 segment now.
const restored: Segment =
saved === "characters" || saved === "settings"
? "manage"
: SEGMENT_KEYS.some((k) => k === saved)
? (saved as Segment)
: "main";
setSegment(restored);
setLastThread(
restored === "main" || restored === "ntr"
? restored
: storageGet(threadKey(novelId)) === "ntr"
? "ntr"
: "main",
);
}, [novelId, state.isPending]);

// Lazy-mount segments: a segment mounts on its FIRST visit and
// stays mounted after (drafts/scroll/picks preserved exactly as
// before), but segments never opened this session cost nothing.
// Before this, opening the space mounted all six segments at once:
// both chat threads, 联想， 阅读 (both threads + segments + local
// books), 历史 and 角色 all fired their queries and rendered their
// full lists behind display:none — the whole library on every open
// just to show one conversation.
const [visited, setVisited] = useState<ReadonlySet<Segment>>(
() => new Set<Segment>(),
);
useEffect(() => {
setVisited((prev) =>
prev.has(segment) ? prev : new Set(prev).add(segment),
);
}, [segment]);
const mounted = (s: Segment) => segment === s || visited.has(s);

const changeSegment = (s: Segment) => {
// 顶级页面切换是 replace：不压返回层。顺手关掉覆盖层——
// 切到新页面时旧的下钻层不该还盖在上面。
setShelfOpen(false);
setInstructionsOpen(false);
setSettingsOpen(false);
setSegment(s);
storageSet(segmentKey(novelId), s);
if (s === "main" || s === "ntr") {
setLastThread(s);
storageSet(threadKey(novelId), s);
}
};

// 返回层数与浏览器历史条目同步：层数变多补压 pushState，变少
// （点空白收栏、点返回按钮关覆盖层、切回主页）用 history.back()
// 消费多余条目，那些 popstate 按计数忽略。系统返回消费一条
// 真条目，popstate 里退一层，层数与条目数自然对齐。pushState
// 不可用时不碰宿主历史，返回改为手动退层，效果一致。
const backLayers: BackLayers = {
dialog: restartOpen,
overlay: shelfOpen || instructionsOpen || settingsOpen,
sidebar: sidebarState !== "hidden",
awayFromHome: segment !== "main" && segment !== "ntr",
};
const depth = backDepth(backLayers);
const backLayersRef = useRef(backLayers);
backLayersRef.current = backLayers;
const lastThreadRef = useRef(lastThread);
lastThreadRef.current = lastThread;
const novelIdRef = useRef(novelId);
novelIdRef.current = novelId;
const historyEntriesRef = useRef(0);
const suppressPopRef = useRef(0);
const historyOkRef = useRef(true);
useEffect(() => {
if (!historyOkRef.current) return;
const { push, consume } = historySync(historyEntriesRef.current, depth);
for (let i = 0; i < push; i++) {
try {
window.history.pushState({ jxBack: historyEntriesRef.current + 1 }, "");
historyEntriesRef.current += 1;
} catch {
historyOkRef.current = false;
return;
}
}
if (consume > 0) {
suppressPopRef.current += consume;
historyEntriesRef.current -= consume;
for (let i = 0; i < consume; i++) window.history.back();
}
}, [depth]);

const applyBackAction = () => {
const action = nextBackAction(backLayersRef.current);
if (action === "close-dialog") setRestartOpen(false);
else if (action === "close-overlay") {
setShelfOpen(false);
setInstructionsOpen(false);
setSettingsOpen(false);
} else if (action === "close-sidebar") setSidebarState("hidden");
else if (action === "go-home") {
const home = lastThreadRef.current;
setSegment(home);
storageSet(segmentKey(novelIdRef.current), home);
}
return action;
};
// 左边缘右滑与系统返回同一逻辑：有真条目就走 history.back()
// 让 popstate 退层；没有（历史不可用或条目还没补上）就手动退。
const goBack = () => {
if (backDepth(backLayersRef.current) === 0) return;
if (historyOkRef.current && historyEntriesRef.current > 0) {
window.history.back();
} else {
applyBackAction();
}
};
useEffect(() => {
const onPop = () => {
if (suppressPopRef.current > 0) {
suppressPopRef.current -= 1;
return;
}
historyEntriesRef.current = Math.max(0, historyEntriesRef.current - 1);
// 主页且无下钻层时 nextBackAction 为 none：不拦截，
// 浏览器已经退过这一条，宿主据此退出空间。
applyBackAction();
};
window.addEventListener("popstate", onPop);
return () => window.removeEventListener("popstate", onPop);
// applyBackAction 只读 refs 与 setters
// eslint-disable-next-line react-hooks/exhaustive-deps
}, []);

// 左边缘右滑跟手：只在左边缘 20px 窄区起手、横向意图明确才接管，
// 整页跟手右移，滑过 72px 或快速右甩松手返回上一级，未过弹回。
// 正文滚动不抢：竖滑意图一明确就解除武装，后续移动一概不理；
// 侧栏开着时不起手（收栏靠点空白/栏上左滑，边缘手势不与之打架），
// 把手/侧栏/输入框上起手也不接管；多指落下立即解除。
const [dragX, setDragX] = useState(0);
const edgeDragRef = useRef<{ x: number; y: number; t: number; active: boolean } | null>(null);
const onEdgeTouchStart = (e: ReactTouchEvent) => {
edgeDragRef.current = null;
if (e.touches.length !== 1) return;
const touch = e.touches[0];
if (!touch || touch.clientX > 20) return;
const target = e.target instanceof Element ? e.target : null;
if (
target?.closest(
'[data-sidebar-keep], nav[aria-label="主导航"], input, textarea, select, [contenteditable]',
)
) {
return;
}
if (sidebarState !== "hidden") return;
if (depth === 0) return;
edgeDragRef.current = { x: touch.clientX, y: touch.clientY, t: Date.now(), active: false };
};
const onEdgeTouchMove = (e: ReactTouchEvent) => {
const drag = edgeDragRef.current;
const touch = e.touches[0];
if (!drag || !touch) return;
if (e.touches.length !== 1) {
edgeDragRef.current = null;
setDragX(0);
return;
}
const dx = touch.clientX - drag.x;
const dy = Math.abs(touch.clientY - drag.y);
if (!drag.active && dy > 12 && dy >= dx) {
// 竖直滚动意图明确：解除武装，正文照常滚。
edgeDragRef.current = null;
return;
}
if (!drag.active && dx > 12 && dx > dy * 1.5) drag.active = true;
if (drag.active) setDragX(Math.max(0, Math.min(dx, 160)));
};
const onEdgeTouchEnd = (e: ReactTouchEvent) => {
const drag = edgeDragRef.current;
edgeDragRef.current = null;
if (!drag?.active) return;
const touch = e.changedTouches[0];
const dx = touch ? touch.clientX - drag.x : dragX;
const fast = Date.now() - drag.t < 300 && dx > 36;
setDragX(0);
if (dx > 72 || fast) goBack();
};
const dragStyle =
dragX > 0
? { transform: `translateX(${dragX}px)`, transition: "none" as const }
: { transform: undefined, transition: "transform 280ms var(--ease-glide)" };
const openOverlay = (kind: "shelf" | "instructions" | "settings") => {
// 覆盖层互斥、同时只开一个，且打开时收起侧栏：下钻层永远
// 只有一层，返回先关它、再回主页、再退出。
setSidebarState("hidden");
setShelfOpen(kind === "shelf");
setInstructionsOpen(kind === "instructions");
setSettingsOpen(kind === "settings");
};
const closeOverlay = (kind: "shelf" | "instructions" | "settings") => {
if (kind === "shelf") setShelfOpen(false);
else if (kind === "instructions") setInstructionsOpen(false);
else setSettingsOpen(false);
};

// The 阅读 reference checked for generation (one book at a time,
// per imported novel): set from the reading shelf, shown above both
// conversation composers, and carried into every new generation
// until cleared. Persisted per book like the rest of the place.
const [readingRef, setReadingRefState] = useState<ReadingRef | null>(null);
const refBookRef = useRef<string | null>(null);
useEffect(() => {
if (state.isPending) return;
const bk = bookSuffix(novelId);
if (refBookRef.current === bk) return;
refBookRef.current = bk;
const raw = storageGet(readingRefKey(novelId));
let parsed: ReadingRef | null = null;
if (raw) {
try {
const v = JSON.parse(raw) as Partial<ReadingRef>;
if (
(v.kind === "generated" || v.kind === "local") &&
typeof v.id === "number"
) {
parsed = {
kind: v.kind,
id: v.id,
title: typeof v.title === "string"? v.title: "",
};
}
} catch {
parsed = null;
}
}
setReadingRefState(parsed);
}, [novelId, state.isPending]);

const setReadingRef = (r: ReadingRef | null) => {
setReadingRefState(r);
storageSet(readingRefKey(novelId), r? JSON.stringify(r): "");
};

// ---------------------------------------------------------------------------
// Restart conversation (composer-left「+」): archives ONLY the current
// book's current conversation thread — main when the user is in
// 主线， NTR when in NTR扩展. The old turns are NOT deleted: they
// move into 历史记录 as one group (archiveThread is scoped
// server-side to book + thread) and no longer enter the new
// conversation's generation context. From a non-conversation
// segment the button still shows and targets the last conversation
// segment used; confirming returns the user to that segment. The
// other thread, other books, names, settings and added characters
// are untouched.
// ---------------------------------------------------------------------------
// 联想 handoff: 填入输入 / 直接生成 on an instruction segment or a
// candidate switches back to that branch's conversation and hands
// the text to its ChatView, which fills the composer or runs the
// ordinary pipeline — no copy-paste carrying between pages.
const [ideaHandoff, setIdeaHandoff] = useState<IdeaHandoff | null>(null);
const ideaHandoffIdRef = useRef(0);
const handOffIdea = (kind: IdeaHandoff["kind"], text: string) => {
if (novelId == null) return;
ideaHandoffIdRef.current += 1;
setIdeaHandoff({
id: ideaHandoffIdRef.current,
bookId: novelId,
thread: lastThread,
kind,
text,
});
changeSegment(lastThread);
};
const [restartError, setRestartError] = useState("");
const [resetSignals, setResetSignals] = useState<Record<Thread, number>>({
main: 0,
ntr: 0,
});
const clearMut = useMutation({
mutationFn: async (thread: Thread) => api.archiveThread({ thread}),
onSuccess: (_data, thread) => {
setRestartOpen(false);
setRestartError("");
changeSegment(thread);
// The target ChatView sees the bumped signal and resets its
// composer draft / scroll / bottom bar (picks + branch point
// are kept there).
setResetSignals((prev) => ({ ...prev, [thread]: prev[thread] + 1}));
queryClient.invalidateQueries({
queryKey: ["messages", novelId, thread],
});
queryClient.invalidateQueries({ queryKey: ["history", novelId]});
queryClient.invalidateQueries({ queryKey: ["readingSegments", novelId]});
},
onError: (e) => setRestartError(errText(e)),
});

// ---------------------------------------------------------------------------
// Instruction-log export (top-bar download icon, the former top-bar
// 「+」spot — 2026-12-16 three-button rotation: new-conversation
// moved into the composer's left slot, the extras plus took the
// export slot beside send, export came up here). It exports the
// last conversation thread used (the visible one while in 主线/NTR)
// and, exactly as in the composer, only shows while that thread
// has turns. The messages query shares the ChatView cache key, so
// no extra fetch happens.
// ---------------------------------------------------------------------------
const exportMessagesQuery = useQuery({
queryKey: ["messages", novelId, lastThread],
queryFn: () => api.listMessages({ thread: lastThread }),
});
const canExport = (exportMessagesQuery.data?.messages.length?? 0) > 0;
const [exporting, setExporting] = useState(false);
const [exportError, setExportError] = useState("");
const exportThread = async () => {
if (exporting) return;
setExporting(true);
setExportError("");
try {
// 导出 records instructions only — the generations' instructions
// and the ideas continuations were steered with, numbered in the
// order given. A continuation that was undone has no record (the
// server drops it together with the undo step); the generated
// text itself is not part of this file — that is what 下载 is for.
const { records } = await api.listInstructionLog({ thread: lastThread });
const WIDTH = 15;
const blocks = records.map((r, i) => {
const head = `${String(i + 1).padStart(2, "0")}-${
r.kind === "generate"? "指令": "续写指令"
}`;
return `${head}${"—".repeat(Math.max(0, WIDTH - head.length))}\n${
r.text
}\n${"—".repeat(WIDTH)}`;
});
downloadTxt(
lastThread === "main"
? "主线剧情-指令记录.txt"
: "NTR扩展-指令记录.txt",
blocks.join("\n\n") || "（暂无指令记录）",
);
} catch (e) {
setExportError(errText(e));
} finally {
setExporting(false);
}
};

return (
<div
ref={rootRef}
className="app-viewport relative flex bg-[var(--bg)]"
onTouchStart={onEdgeTouchStart}
onTouchMove={onEdgeTouchMove}
onTouchEnd={onEdgeTouchEnd}
onTouchCancel={onEdgeTouchEnd}
>
<SafeAreaTopScrim backgroundColor="var(--bg)" />

<Sidebar
state={sidebarState}
onCycle={cycleSidebar}
onClose={closeSidebar}
handleEnabled={handleEnabled}
items={[
{
id: "chat",
label: "对话",
fullName: "对话",
icon: MessageCircle,
active: segment === "main" || segment === "ntr",
onClick: () => changeSegment(lastThread),
},
{
id: "idea",
label: "联想",
fullName: "联想",
icon: Lightbulb,
active: segment === "idea",
onClick: () => changeSegment("idea"),
},
{
id: "shelf",
label: "书架",
fullName: "书架",
icon: Library,
active: shelfOpen,
onClick: () => openOverlay("shelf"),
},
{
id: "reading",
label: "阅读",
fullName: "阅读",
icon: BookMarked,
active: segment === "reading",
onClick: () => changeSegment("reading"),
},
{
id: "manage",
label: "角色",
fullName: "角色管理",
icon: Users,
active: segment === "manage",
onClick: () => changeSegment("manage"),
},
{
id: "history",
label: "历史",
fullName: "历史记录",
icon: History,
active: segment === "history",
onClick: () => changeSegment("history"),
},
{
id: "instructions",
label: "指令",
fullName: "内部指令",
icon: ScrollText,
active: instructionsOpen,
onClick: () => openOverlay("instructions"),
},
]}
bottomItems={[
{
id: "settings",
label: "设置",
fullName: "设置",
icon: Settings,
active: settingsOpen,
onClick: () => openOverlay("settings"),
},
]}
/>

<div className="flex min-w-0 flex-1 flex-col" style={dragStyle}>

{/* Top strip: sidebar fold button, book title (bookshelf
    entry), 主线/NTR segmented capsule, export icon button. 联想 is
    an independent page, so neither the story branch switch nor the
    story export appears there. Names only, no hints. */}
<header className="pt-safe flex items-center gap-2 px-3 py-2">
<SidebarCycleButton state={sidebarState} onCycle={cycleSidebar} />
<button
type="button"
aria-label="打开书架"
onClick={() => openOverlay("shelf")}
className="flex min-h-9 min-w-0 flex-1 items-center gap-1.5 rounded-full px-1 text-left hover:bg-[var(--accent-soft)]"
>
<span className="font-story min-w-0 truncate text-sm text-[var(--text)]">
{state.isPending ? "…" : novel ? `《${novel.title}》` : "导入小说"}
</span>
{novel && !novel.hasFullText && (
<span className="shrink-0 rounded-full px-2 py-0.5 text-xs text-[var(--danger)]">
旧档案
</span>
)}
</button>
{segment !== "idea" && (
<div
role="group"
aria-label="主线与NTR切换"
className="flex shrink-0 items-center gap-0.5 rounded-full bg-[var(--sidebar)] p-1"
>
{(
[
["main", "主线"],
["ntr", "NTR"],
] as const
).map(([key, label]) => {
const active = segment === key;
return (
<button
key={key}
type="button"
aria-pressed={active}
onClick={() => changeSegment(key)}
className={`min-h-8 rounded-full px-4 text-sm whitespace-nowrap ${
active
? key === "ntr"
? "bg-[var(--surface)] font-medium text-[var(--vermilion)] shadow-[var(--shadow-soft)]"
: "bg-[var(--surface)] font-medium text-[var(--accent-strong)] shadow-[var(--shadow-soft)]"
: "text-[var(--dim)] hover:text-[var(--text)]"
}`}
>
{label}
</button>
);
})}
</div>
)}
{segment !== "idea" && canExport && (
<button
type="button"
aria-label="导出本段指令记录为 TXT 文件"
onClick={() => void exportThread()}
disabled={exporting}
className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--accent-soft)] hover:text-[var(--text)] disabled:opacity-50"
>
{exporting? (
<Loader2 className="h-5 w-5 shrink-0 animate-spin" strokeWidth={1.7} />
): (
<Download className="h-5 w-5 shrink-0" strokeWidth={1.7} />
)}
</button>
)}
</header>
{exportError && (
<p role="alert" className="px-3 pb-1 text-sm text-[var(--danger)]">
导出失败：{exportError}
</p>
)}

<main className="flex min-h-0 flex-1 flex-col overflow-hidden">
{state.isError? (
<p className="px-4 py-10 text-center text-sm text-[var(--danger)]">
数据加载失败，
<button
type="button"
className="underline"
onClick={() => state.refetch()}
>
点此重试
</button>
</p>
): (
<>
{/* A segment mounts on first visit and stays mounted after
    (inactive ones only hidden): unmounting on switch threw away
    local state (drafts, picks, scroll) and made coming back feel
    like a refresh — but mounting all six up front made every
    open pay for pages never opened. */}
<div
className={
segment === "main"? "flex min-h-0 flex-1 flex-col": "hidden"
}
>
{mounted("main") && (
<>
{!novel && !state.isPending && (
<div className="min-h-0 shrink overflow-y-auto">
<ImportPanel novel={null} />
</div>
)}
<ChatView
key={`main-${bookSuffix(novelId)}`}
thread="main"
bookId={novelId}
active={segment === "main"}
characters={characters}
pickerNames={pickerNames}
nameList={novelNames}
hasNovel={!!novel}
resetSignal={resetSignals.main}
readingRef={readingRef}
onClearRef={() => setReadingRef(null)}
onNewConversation={() => {
setLastThread("main");
setRestartError("");
setRestartOpen(true);
}}
ideaHandoff={ideaHandoff?.thread === "main" ? ideaHandoff : null}
onIdeaHandoffDone={(id) =>
setIdeaHandoff((prev) => (prev?.id === id ? null : prev))
}
/>
</>
)}
</div>
<div
className={
segment === "ntr"? "flex min-h-0 flex-1 flex-col": "hidden"
}
>
{mounted("ntr") && (
<ChatView
key={`ntr-${bookSuffix(novelId)}`}
thread="ntr"
bookId={novelId}
active={segment === "ntr"}
characters={characters}
pickerNames={pickerNames}
nameList={novelNames}
hasNovel={!!novel}
resetSignal={resetSignals.ntr}
readingRef={readingRef}
onClearRef={() => setReadingRef(null)}
onNewConversation={() => {
setLastThread("ntr");
setRestartError("");
setRestartOpen(true);
}}
ideaHandoff={ideaHandoff?.thread === "ntr" ? ideaHandoff : null}
onIdeaHandoffDone={(id) =>
setIdeaHandoff((prev) => (prev?.id === id ? null : prev))
}
/>
)}
</div>
<div
className={
segment === "idea" ? "flex min-h-0 flex-1 flex-col" : "hidden"
}
>
{mounted("idea") &&
(novel && novelId != null ? (
<IdeaChatView
key={`idea-${bookSuffix(novelId)}-${lastThread}`}
bookId={novelId}
bookTitle={novel.title}
thread={lastThread}
active={segment === "idea"}
onFill={(text) => handOffIdea("fill", text)}
onGenerate={(text) => handOffIdea("generate", text)}
/>
) : (
<p className="px-4 py-10 text-center text-sm text-[var(--dim)]">
导入小说
</p>
))}
</div>
<div
className={
segment === "reading"
? "pb-safe min-h-0 flex-1 overflow-y-auto"
: "hidden"
}
>
{mounted("reading") && (
<ReadingPanel
key={`reading-${bookSuffix(novelId)}`}
bookId={novelId}
selectedRef={readingRef}
onSelectRef={setReadingRef}
/>
)}
</div>
{/* 角色管理 segment: characters only. The old 设定补充 sub-page
    was removed (its entries became 阅读 books), so there are no
    sub-tabs and no duplicate setting surface left. */}
<div
className={
segment === "manage"? "pb-safe min-h-0 flex-1 overflow-y-auto": "hidden"
}
>
{mounted("manage") && (
<CharactersPanel
key={`characters-${bookSuffix(novelId)}`}
characters={characters}
names={novelNames}
namesFromExcerpt={state.data?.namesFromExcerpt?? false}
namesStatus={state.data?.namesStatus?? "verified"}
hasNovel={!!novel}
/>
)}
</div>
<div
className={
segment === "history"
? "pb-safe min-h-0 flex-1 overflow-y-auto"
: "hidden"
}
>
{mounted("history") && (
<HistoryPanel
key={`history-${bookSuffix(novelId)}`}
bookId={novelId}
/>
)}
</div>
</>
)}
</main>
</div>

{/* Restart-conversation confirm (composer-left「+」) */}
{restartOpen && (
<div
className="pt-safe fixed inset-0 z-40 flex items-center justify-center bg-black/40 px-6"
onClick={(e) => {
if (e.target === e.currentTarget &&!clearMut.isPending) {
setRestartOpen(false);
}
}}
>
<div
role="dialog"
aria-modal="true"
aria-label="重新开始对话"
className="w-full max-w-sm rounded-[var(--radius)] bg-[var(--surface)] p-4"
>
<p className="text-base font-medium text-[var(--text)]">
重新开始「{lastThread === "main"? "主线": "NTR"}」？
</p>
{restartError && (
<p role="alert" className="pt-2 text-sm text-[var(--danger)]">
{restartError}
</p>
)}
<div className="flex gap-2 pt-4">
<button
type="button"
aria-label="取消重新开始"
disabled={clearMut.isPending}
onClick={() => setRestartOpen(false)}
className="min-h-11 flex-1 rounded-[var(--radius)] border border-[var(--border)] text-sm text-[var(--text)] disabled:opacity-50"
>
取消
</button>
<button
type="button"
aria-label="确认重新开始对话"
disabled={clearMut.isPending}
onClick={() => clearMut.mutate(lastThread)}
className={`min-h-11 flex-1 rounded-[var(--radius)] text-sm font-medium disabled:opacity-50 ${
lastThread === "ntr"
? "bg-[var(--vermilion)] text-[var(--on-vermilion)]"
: "bg-[var(--accent)] text-[var(--on-accent)]"
}`}
>
{clearMut.isPending? "归档中…": "重新开始"}
</button>
</div>
</div>
</div>
)}

{/* 设置抽屉（悬浮吸附/文字标签开关 + 主题，settings.tsx） */}
<SettingsPanel
open={settingsOpen}
onClose={() => closeOverlay("settings")}
handleEnabled={handleEnabled}
onHandleEnabledChange={(enabled) => {
setHandleEnabled(enabled);
saveHandleEnabled(enabled);
}}
textLabelsEnabled={textLabelsEnabled}
onTextLabelsEnabledChange={changeTextLabelsEnabled}
/>

{/* 内部指令 overlay (sidebar「指令」): complete internal
    instructions, view + .txt download (internal-instructions.tsx) */}
{instructionsOpen && (
<div className="pt-safe fixed inset-0 z-30 overflow-y-auto bg-[var(--bg)]">
<InternalInstructionsPanel
bookId={novelId}
onClose={() => closeOverlay("instructions")}
/>
</div>
)}

{/* Bookshelf overlay */}
{shelfOpen && (
<div className="pt-safe fixed inset-0 z-30 overflow-y-auto bg-[var(--bg)]">
<BookshelfPanel
books={books}
onClose={() => closeOverlay("shelf")}
/>
{novel && (
<div className="pb-safe mx-auto w-full max-w-3xl pb-6">
<NovelProfile novel={novel} />
</div>
)}
</div>
)}

</div>
);
}