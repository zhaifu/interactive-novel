// Rolling thread summaries (the memory cache of a thread's early 正文) plus buildContext — the one place that assembles everything a generation sees: rules, retrieved original passages, user-added characters, per-name notes, the checked 阅读 reference, and this thread's own history (summary + verbatim window + gap carry).
// Split out of the former single-file actions.ts (mechanical move,
// no logic change). See MODULES.md at the artifact root for the map.

import { z, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import * as schema from "./schema";
import { bookFilter, currentNovelMeta, loadNovelText, novelMetaById, type NovelMeta } from "./books";
import { retrievePassagesCached } from "./retrieval";
import { sharedRules } from "./rules-main";
import { ntrRules } from "./rules-ntr";
import { loadRuleOverrides, ruleText, type RuleBlock } from "./rule-overrides";
import { bodyStockHits, privateInterrogateHits } from "./deslop";
// ---------------------------------------------------------------------------
// Rolling thread summary: the memory of a thread's early 正文.
// buildContext carries recent 正文 verbatim under a character
// budget; everything before that window lives in a stored summary
// (thread_summaries, one row per book + thread) so the whole
// conversation stays connected at any length. buildContext only
// READS the summary — folding is inference work and must never
// sit in front of the writer call (a long first backfill
// there starved the write step of its action deadline) — and it
// no longer sits inside finishGeneration either: the awaited
// folds there were dead wait on the user's critical path after
// the text was already written. Maintenance runs ONLY through
// the backfillSummaries action, which the client drives in the
// background when the space opens and again right after each
// finished generation, folding chunk by chunk (persisted per
// chunk) until coverage reaches the verbatim window start.
// Until a fold lands, buildContext carries the not-yet-folded
// slice verbatim (the gap carry), so no generation ever sees
// less memory than the summary would have given it. The summary
// is a CACHE of the folded text, never the memory itself — the
// live messages are the memory: a stored summary whose coverage
// no longer matches the live text (a folded message deleted or
// archived, an undo restoring an earlier snapshot of the
// boundary message) is invalidated by the validation below and
// rebuilt, and undoGeneration drops the cache row outright
// when it deletes a turn the cache had folded. Maintenance
// failure never breaks a generation.
// ---------------------------------------------------------------------------

const SummarySchema = z.object({
summary: z
.string()
.min(1)
.describe("压缩后的前文梗概"),
});

const SUMMARY_CHUNK = 8000;

export function parseCoveredIds(json: string): number[] {
try {
const v: unknown = JSON.parse(json);
return Array.isArray(v)
? v.filter((x): x is number => typeof x === "number")
: [];
} catch {
return [];
}
}

type AssistantTurn = { id: number; content: string; len?: number};

// A turn's true character length. buildContext fetches full content
// only for the suffix that can actually ride in the context (window
// + gap carry + slim tail); older turns arrive as length-only
// placeholders (content "") so a 40万字 thread no longer ships its
// whole 正文 through every pipeline step's context assembly. Every
// length decision goes through here; content slices are only ever
// taken from turns inside that fetched suffix.
function turnLen(m: AssistantTurn): number {
return m.len ?? m.content.length;
}

// One fold step: merges ONE bounded chunk of 正文 into the
// running summary. Kept to a single model call so
// maintainThreadSummary can persist after every chunk — a long
// first backfill (a long-running thread's whole early backlog)
// then survives interruptions: whatever was folded stays folded,
// and the next finished generation resumes exactly where this
// one stopped.
// Summary-fold prompt text, exported for the 内部指令 viewer/download
// (internal-instructions.ts) so it shows the exact strings sent.
const SUMMARY_FOLD_SYSTEM = "任务是维护一份连载剧情的前文梗概，只记事实。";
const SUMMARY_FOLD_RULE =
"把已有梗概与这段正文合并成一份新的前文梗概：按发生顺序记清谁和谁、人物现在的状态与关系、每个人表现出来的性格与说话方式（语气、称呼习惯、对不同人的态度差别，不要只记一个标签）、当前场景的地点与在场人物、关键事件的因果、已经挑明或埋下的未决事项与约定；保留原文的人名与称呼原样。尤其要保留正文结尾那一刻的当前状态：每个人在哪里、衣物穿到哪一层（严格区分只是选好／拿在手里和已经穿上）、正在进行或尚未完成的动作、已经决定但尚未执行的事、关键物品的位置与状态、脱下的衣物放在哪里、已成立的感知渠道（哪里装了摄像头或设备、谁能通过它看见听见什么、覆盖到哪里；没有渠道的人对当下场面一无所知）、谁知道什么谁还不知道。按事件发生的先后和因果记录，不能把计划、选中或打算记成已经完成，也不能把结果记到原因前面。只记剧情事实，不评价文笔，不加入正文里没有的内容。已经发生的大尺度事实不能洗成「亲密／暧昧／发生关系／不可描述」，也不能删掉它造成的未了身体状态（差一点就到、余波没退、还没处理完这类会影响下一步的；乳尖硬、腿软酸这类例行状态不要逐项记进梗概，记了后续每节都会重报）、关系变化、约定和后果；需要辨认具体发生了什么时，保留正文的直白词和动作名称，不打码、不换委婉代称。摘要只是事实记忆，不是后续尺度或用词的上限，也不是后续桥段的剧本：同一类桥段、控制仪式或状态宣告在正文里反复出现过的，只记它造成的结果、关系变化和未决事项，不要逐次罗列、不要压缩成一条固定规矩或默认流程——记成规矩，后续每段都会照着演。关系性质只记正文已经成立的事实：正文没写成恋人夫妻的，不要因为有亲密、占有或管束对白就把两人记成恋人、把吃醋查岗报备管束、旁人读私下沟通逐条追问记成两人的默认相处方式；这类桥段只记它造成的结果、谁因此知道了什么和未决事项。梗概要简明完整，控制在1800字以内。";

// Editable blocks for the summary-fold texts (2026-12-26,
// 内部指令页可编辑）: edited text is what the fold sends.
export const SUMMARY_BLOCKS: RuleBlock[] = [
{ id: "step:summary-system", section: "摘要折叠（后台）", title: "摘要折叠 system", body: SUMMARY_FOLD_SYSTEM },
{ id: "step:summary-rule", section: "摘要折叠（后台）", title: "摘要合并规则", body: SUMMARY_FOLD_RULE },
];
const summaryFoldSystem = (): string =>
ruleText("step:summary-system", SUMMARY_FOLD_SYSTEM);
const summaryFoldRule = (): string =>
ruleText("step:summary-rule", SUMMARY_FOLD_RULE);

async function foldSummaryChunk(
ctx: Ctx,
prevSummary: string,
chunk: string,
): Promise<string> {
await loadRuleOverrides(ctx);
const out = await ctx.inference.complete(
[
prevSummary
? `已有的前文梗概（必须完整保留其中的人物、状态、关系与未决事项，只能在此基础上续接合并，不得丢弃或改写已成立的事实）：\n${prevSummary}`
: "这是一段对话里最早生成的正文，现在要把它压缩成前文梗概，供之后的续写当作记忆使用。",
`要并入梗概的正文（按时间顺序紧接在已有梗概之后）：\n${chunk}`,
summaryFoldRule(),
].join("\n\n"),
{ system: summaryFoldSystem(), schema: SummarySchema, timeout_secs: 90},
);
return out.summary.trim();
}

type StreamPos = { id: number; offset: number};

// The verbatim window over a thread's 正文: newest → oldest under
// the character budget. keptEntry holds the context line for every
// (partly) kept turn; windowStart is the first verbatim character
// (message id + offset) — everything before it belongs to the
// rolling summary. Shared by buildContext (which renders the
// window) and maintainThreadSummary (which folds up to it).
export const HISTORY_BUDGET = 30000;

export function computeVerbatimWindow(assistantMsgs: AssistantTurn[]): {
keptEntry: Map<number, string>;
windowStart: StreamPos | null;
} {
let budget = HISTORY_BUDGET;
const keptEntry = new Map<number, string>();
let windowStart: StreamPos | null = null;
for (let i = assistantMsgs.length - 1; i >= 0; i--) {
const m = assistantMsgs[i];
if (!m) continue;
if (budget <= 0) break;
if (turnLen(m) <= budget) {
keptEntry.set(m.id, `正文：${m.content}`);
budget -= turnLen(m);
windowStart = { id: m.id, offset: 0};
} else if (budget > 600) {
// The boundary turn: only its tail still fits; its head (and
// everything older) goes to the summary.
const tailLen = budget - 20;
keptEntry.set(
m.id,
`正文：……（前文略）${m.content.slice(-tailLen)}`,
);
windowStart = { id: m.id, offset: turnLen(m) - tailLen};
budget = 0;
} else {
// The budget is nearly spent: this turn and everything older
// are early text for the summary. The window start already
// sits on the newest kept turn.
break;
}
}
return { keptEntry, windowStart};
}

type SummaryState = {
rowId: number | null;
// The stored summary text when its coverage validates against
// the current live text; "" otherwise.
summary: string;
// Where the valid coverage ends (null when nothing valid).
coveredPos: StreamPos | null;
};

// Loads the thread's stored summary and validates its coverage
// against the CURRENT live text: every folded message must still
// be live, and the boundary message's text at the covered offset
// must be untouched (an undo restoring an earlier snapshot
// changes it). Any mismatch — or a coverage end sitting AFTER the
// current window start (text was removed) — invalidates it.
export async function loadSummaryState(
ctx: Ctx,
opts: {
novelId: number | null;
includeOrphans: boolean;
thread: "main" | "ntr";
assistantMsgs: AssistantTurn[];
windowStart: StreamPos | null;
},
): Promise<SummaryState> {
const { assistantMsgs, windowStart} = opts;
if (windowStart == null || assistantMsgs.length === 0) {
return { rowId: null, summary: "", coveredPos: null};
}
const first = assistantMsgs[0];
if (!first) return { rowId: null, summary: "", coveredPos: null};
// No early text at all: the whole thread fits the verbatim window.
if (windowStart.id === first.id && windowStart.offset === 0) {
return { rowId: null, summary: "", coveredPos: null};
}
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.threadSummaries)
.where(
and(
eq(schema.threadSummaries.thread, opts.thread),
bookFilter(
schema.threadSummaries.novelId,
opts.novelId,
opts.includeOrphans,
),
),
)
.orderBy(desc(schema.threadSummaries.id))
.limit(1);
const stored = rows[0];
if (!stored) return { rowId: null, summary: "", coveredPos: null};
if (!stored.summary.trim() || stored.coveredMsgId == null) {
return { rowId: stored.id, summary: "", coveredPos: null};
}
const byId = new Map(assistantMsgs.map((m) => [m.id, m]));
const coveredIds = parseCoveredIds(stored.coveredIds);
const boundary = byId.get(stored.coveredMsgId);
// The boundary turn may be a length-only placeholder (buildContext
// fetches content only for the context suffix); its 30-char
// fingerprint slice is then read straight from storage so the
// validation stays exact instead of invalidating a good summary.
let fingerprint = "";
if (boundary && stored.coveredOffset > 0) {
if (boundary.content.length >= stored.coveredOffset) {
fingerprint = boundary.content.slice(
Math.max(0, stored.coveredOffset - 30),
stored.coveredOffset,
);
} else {
const start = Math.max(0, stored.coveredOffset - 30);
const rows = await db
.select({
slice: sql<string>`substr(${schema.messages.content}, ${start + 1}, ${stored.coveredOffset - start})`,
})
.from(schema.messages)
.where(eq(schema.messages.id, boundary.id))
.limit(1);
fingerprint = rows[0]?.slice ?? "";
}
}
const valid =
coveredIds.length > 0 &&
coveredIds.every((id) => byId.has(id)) &&
boundary!= null &&
stored.coveredOffset <= turnLen(boundary) &&
(stored.coveredOffset === 0 || fingerprint === stored.coveredFingerprint) &&
(stored.coveredMsgId < windowStart.id ||
(stored.coveredMsgId === windowStart.id &&
stored.coveredOffset <= windowStart.offset));
if (!valid) return { rowId: stored.id, summary: "", coveredPos: null};
return {
rowId: stored.id,
summary: stored.summary.trim(),
coveredPos: {
id: stored.coveredMsgId,
offset: stored.coveredOffset,
},
};
}

// The outcome of one summary-maintenance pass: where the valid
// coverage ends, where the verbatim window starts, and how much
// early 正文 still sits between the two (the gap a generation
// would not see). caughtUp means the two positions coincide —
// summary + verbatim window together cover the whole
// conversation with no hole.
// The user's live instruction records for one book + branch, verbatim:
// live user turns plus the steering text of continuations still in
// effect. Archived turns and undone continuations are absent. These
// records are both causal background and the authority for the user's
// direct wording, granularity, beats, scale and endpoint habits; a
// rolling summary must never replace or soften them.
export type InstructionRecord = {
kind: "generate" | "continue";
text: string;
at: number;
seq: number;
};

export async function loadInstructionRecords(
ctx: Ctx,
opts: {
novelId: number | null;
includeOrphans: boolean;
thread: "main" | "ntr";
// Export-log semantics: keep every record, an undirected
// continuation recording as the bare word 续写. Generation
// context leaves this off — empty records carry no direction.
keepEmptyRecords?: boolean;
},
): Promise<InstructionRecord[]> {
const db = ctx.db<typeof schema>();
// Only user-turn content and assistant-turn IDS are needed here;
// selecting every message's content shipped the thread's whole
// 正文 (hundreds of thousands of chars) through this loader on
// every lengthen pass and scene-setup call.
const scope = and(
eq(schema.messages.thread, opts.thread),
bookFilter(schema.messages.novelId, opts.novelId, opts.includeOrphans),
isNull(schema.messages.archiveId),
);
const [userMessages, assistantIds, steps] = await Promise.all([
db
.select({
id: schema.messages.id,
content: schema.messages.content,
createdAt: schema.messages.createdAt,
})
.from(schema.messages)
.where(and(scope, eq(schema.messages.role, "user")))
.orderBy(asc(schema.messages.id)),
db
.select({ id: schema.messages.id })
.from(schema.messages)
.where(and(scope, eq(schema.messages.role, "assistant"))),
db
.select({
id: schema.undoSteps.id,
assistantMessageId: schema.undoSteps.assistantMessageId,
restoreText: schema.undoSteps.restoreText,
createdAt: schema.undoSteps.createdAt,
})
.from(schema.undoSteps)
.where(
and(
eq(schema.undoSteps.thread, opts.thread),
eq(schema.undoSteps.kind, "continue"),
bookFilter(schema.undoSteps.novelId, opts.novelId, opts.includeOrphans),
),
)
.orderBy(asc(schema.undoSteps.id)),
]);
const liveAssistantIds = new Set(assistantIds.map((m) => m.id));
const records: InstructionRecord[] = userMessages
.filter((m) => opts.keepEmptyRecords || m.content.trim())
.map((m) => ({
kind: "generate" as const,
text: m.content,
at: m.createdAt.getTime(),
seq: m.id,
}));
for (const step of steps) {
if (!liveAssistantIds.has(step.assistantMessageId)) continue;
if (!step.restoreText.trim() && !opts.keepEmptyRecords) continue;
records.push({
kind: "continue",
text: step.restoreText.trim() ? step.restoreText : "续写",
at: step.createdAt.getTime(),
seq: step.id,
});
}
return records.sort(
(a, b) =>
a.at - b.at ||
(a.kind === b.kind ? a.seq - b.seq : a.kind === "generate" ? -1 : 1),
);
}

// Lover-managing motif (2026-12-27, user: NTR 生成/续写/多轮都有
// 恋人感，老是管着对方不让看这看那的；主线同类）: jealousy /
// checking-in / managing lines in past instruction records re-fed
// verbatim in the late sample taught the next round to advance as
// a couple again. Sample-side treatment mirrors 联想's feed-side
// cap (idea-chat.ts, separate file, not imported): records staging
// the motif are capped at one in the sample unless the user's
// current instruction itself stages it. A single 女朋友/男朋友
// mention is an established-relation fact, not the motif — the
// cap needs two hits.
const LOVER_MANAGING_RE =
/吃醋|查岗|查手机|报备|管着(?:他|她|我|你)|不许喝|少喝点|早点回来|跟谁在一起|和谁在一起|为什么不回|怎么不回(?:我)?消息|不回消息|哄哄我|哄她|哄他|求原谅|撒娇|女朋友|男朋友|(?:不许|不准|别|不要)看(?:她|他|别人|手机|照片|视频|这|那)|不让看|管(?:他|她)(?:看|跟谁|和谁|去哪)/g;
export function loverManagingHits(text: string): number {
return (text.match(LOVER_MANAGING_RE) ?? []).length;
}

// Verbatim samples under a prompt budget. The newest record, the
// opening record and the other recent records go first; remaining
// room takes the most representative detailed records (long, concrete
// instructions with dialogue / brackets / explicit process and scale
// directions), then renders everything chronologically. No record is
// summarized, cleaned, masked or rewritten here.
export function sampleInstructionRecords(
records: InstructionRecord[],
budget = 22000,
currentText = "",
): string {
if (records.length === 0) return "";
const picked = new Set<number>();
let used = 0;
let motifPicked = 0;
const motifExempt = loverManagingHits(currentText) > 0;
// Body stock phrases （涨得发亮／又酸又软， 2026-12-28): records
// carrying them are downweighted and capped at one in the sample,
// same feed-side treatment as lover-managing records — verbatim
// samples taught the phrase back every segment. The user's own
// current instruction carrying it exempts the cap (their wording).
let stockPicked = 0;
const stockExempt = bodyStockHits(currentText) > 0;
// Bystander-reads-private-communication + item-by-item managing
// interrogation (2026-12-28, user: NTR续写生成也一样): records
// staging that behavior class re-fed it as the default beat.
// Same feed-side treatment as 联想 (shared behavior-class count
// in deslop.ts, cross-carrier): downweighted in specificity and
// capped at one when it clusters (>=2 hits); the user's current
// instruction staging it exempts the cap.
let privatePicked = 0;
const privateExempt = privateInterrogateHits(currentText) > 0;
const cost = (index: number) => (records[index]?.text.length ?? 0) + 36;
const add = (index: number) => {
if (index < 0 || index >= records.length || picked.has(index)) return;
if (used + cost(index) > budget) return;
const isMotif =
!motifExempt && loverManagingHits(records[index]?.text ?? "") >= 2;
if (isMotif && motifPicked >= 1) return;
const isStock =
!stockExempt && bodyStockHits(records[index]?.text ?? "") > 0;
if (isStock && stockPicked >= 1) return;
const isPrivate =
!privateExempt &&
privateInterrogateHits(records[index]?.text ?? "") >= 2;
if (isPrivate && privatePicked >= 1) return;
picked.add(index);
used += cost(index);
if (isMotif) motifPicked++;
if (isStock) stockPicked++;
if (isPrivate) privatePicked++;
};
add(records.length - 1);
add(0);
for (let i = records.length - 2; i >= Math.max(0, records.length - 4); i--) {
add(i);
}
const specificity = (text: string) =>
Math.min(text.length, 2400) +
(text.match(/[「“『"]/g)?.length ?? 0) * 90 +
(text.match(/[（(【\[]/g)?.length ?? 0) * 70 +
(text.match(/\n/g)?.length ?? 0) * 35 +
(text.match(/大尺度|直白|粗口|浪语|身体|性器官|过程|对白|内心|细写|不要跳|不许|必须|停在/g)
?.length ?? 0) *
120 -
bodyStockHits(text) * 500 -
Math.min(privateInterrogateHits(text), 6) * 500;
const representative = records
.map((record, index) => ({ index, score: specificity(record.text) }))
.sort((a, b) => b.score - a.score || b.index - a.index);
for (const { index } of representative) add(index);
if (picked.size === 0) picked.add(records.length - 1);
return [...picked]
.sort((a, b) => a - b)
.map((index) => {
const record = records[index];
return record
? `【指令记录 ${index + 1}/${records.length} · ${record.kind === "generate" ? "指令" : "续写指令"} · 原文】\n${record.text}`
: "";
})
.filter(Boolean)
.join("\n\n");
}

type SummaryStatus = {
caughtUp: boolean;
coveredMsgId: number | null;
coveredOffset: number;
windowMsgId: number | null;
windowOffset: number;
uncoveredChars: number;
// The most recent fold failure this pass ("" when none), so a
// stuck backfill says WHY it is stuck instead of just stopping.
lastError: string;
};

// Folds the thread's newly-early 正文 into its rolling summary
// and persists it, chunk by chunk. Called ONLY by the
// backfillSummaries action — never on the writer/polish path and
// no longer inside finishGeneration (the awaited folds there
// were dead wait after the text was already stored). The client
// drives it silently when the space opens and right after each
// finished generation, so a long thread's early backlog
// converges in the background while the user reads. Bounded per
// call (a few chunks, a soft time cap); every chunk is persisted
// the moment it lands, so an interruption loses nothing. Never
// throws.
export async function maintainThreadSummary(
ctx: Ctx,
opts: {
novelId: number | null;
includeOrphans: boolean;
thread: "main" | "ntr";
},
limits?: { maxChunks?: number; deadlineMs?: number},
): Promise<SummaryStatus> {
const status = (over: Partial<SummaryStatus>): SummaryStatus => ({
caughtUp: false,
coveredMsgId: null,
coveredOffset: 0,
windowMsgId: null,
windowOffset: 0,
uncoveredChars: 0,
lastError: "",
...over,
});
// Progress mirrors, updated as chunks land, so a failure
// mid-pass still reports the coverage that was actually
// persisted instead of pretending nothing happened.
let reportCovered: StreamPos | null = null;
let reportWindow: StreamPos | null = null;
let reportRemaining = 0;
let lastFoldError = "";
try {
const db = ctx.db<typeof schema>();
const assistantMsgs = await db
.select({ id: schema.messages.id, content: schema.messages.content })
.from(schema.messages)
.where(
and(
eq(schema.messages.thread, opts.thread),
eq(schema.messages.role, "assistant"),
bookFilter(
schema.messages.novelId,
opts.novelId,
opts.includeOrphans,
),
isNull(schema.messages.archiveId),
),
)
.orderBy(asc(schema.messages.id));
if (assistantMsgs.length === 0) return status({ caughtUp: true});
const { windowStart} = computeVerbatimWindow(assistantMsgs);
if (windowStart == null) return status({ caughtUp: true});
const firstMsg = assistantMsgs[0];
if (!firstMsg) return status({ caughtUp: true});
// Nothing has fallen out of the verbatim window yet: no summary
// is needed and none is written.
if (windowStart.id === firstMsg.id && windowStart.offset === 0) {
return status({
caughtUp: true,
windowMsgId: windowStart.id,
windowOffset: windowStart.offset,
});
}
reportWindow = windowStart;
const state = await loadSummaryState(ctx, {
...opts,
assistantMsgs,
windowStart,
});
// A stored row whose coverage did not validate is rebuilt from
// the stream start; its stale text never enters a summary.
let summary = state.summary;
let coveredPos: StreamPos | null = state.coveredPos;
reportCovered = coveredPos;
if (
coveredPos!= null &&
coveredPos.id === windowStart.id &&
coveredPos.offset === windowStart.offset
) {
// Already covered exactly up to the window.
return status({
caughtUp: true,
coveredMsgId: coveredPos.id,
coveredOffset: coveredPos.offset,
windowMsgId: windowStart.id,
windowOffset: windowStart.offset,
});
}
const byId = new Map(assistantMsgs.map((m) => [m.id, m]));
// Fold units: the 正文 between the coverage end and the
// window start, as (text, end position) pieces of at most
// SUMMARY_CHUNK chars, in reading order.
type Unit = { text: string; endId: number; endOffset: number};
const units: Unit[] = [];
for (const t of assistantMsgs) {
const segStart =
coveredPos == null
? 0
: t.id < coveredPos.id
? t.content.length
: t.id === coveredPos.id
? coveredPos.offset
: 0;
const segEnd =
t.id < windowStart.id
? t.content.length
: t.id === windowStart.id
? windowStart.offset
: 0;
for (let at = segStart; at < segEnd; at += SUMMARY_CHUNK) {
const end = Math.min(segEnd, at + SUMMARY_CHUNK);
units.push({
text: t.content.slice(at, end),
endId: t.id,
endOffset: end,
});
}
}
// Coverage bookkeeping for an arbitrary stream position:
// turns before it are folded whole; the boundary turn is
// folded up to the offset.
const coverageFor = (p: StreamPos) => {
const ids: number[] = [];
for (const t of assistantMsgs) {
if (t.id === p.id) {
if (p.offset > 0) ids.push(t.id);
break;
}
ids.push(t.id);
}
const msg = byId.get(p.id);
return {
coveredIds: JSON.stringify(ids),
coveredMsgId: p.id,
coveredOffset: p.offset,
coveredFingerprint:
p.offset > 0 && msg
? msg.content.slice(Math.max(0, p.offset - 30), p.offset)
: "",
};
};
let rowId = state.rowId;
const persist = async (p: StreamPos) => {
const values = {
novelId: opts.novelId,
thread: opts.thread,
summary,
...coverageFor(p),
updatedAt: new Date(),
};
if (rowId!= null) {
await db
.update(schema.threadSummaries)
.set(values)
.where(eq(schema.threadSummaries.id, rowId));
} else {
const inserted = await db
.insert(schema.threadSummaries)
.values(values)
.returning({ id: schema.threadSummaries.id});
rowId = inserted[0]?.id?? null;
}
};
const maxChunks = limits?.maxChunks?? 4;
const deadlineMs = limits?.deadlineMs?? 45000;
// Chars of the fold region still ahead of a stream position.
// Units tile the region contiguously and never span messages,
// so a unit's start is its end minus its length. Computed from
// the position (not a fold counter) because the split fallback
// advances twice over one unit.
const remainingAfter = (p: StreamPos | null): number => {
let rem = 0;
for (const u of units) {
if (p == null) {
rem += u.text.length;
continue;
}
const uStart = u.endOffset - u.text.length;
if (
u.endId < p.id ||
(u.endId === p.id && u.endOffset <= p.offset)
) {
continue;
}
rem +=
u.endId === p.id && uStart < p.offset
? u.endOffset - p.offset
: u.text.length;
}
return rem;
};
reportRemaining = remainingAfter(coveredPos);
const foldStart = Date.now();
let folded = 0;
// One retry per piece: a transient inference failure must
// neither lose the pass's progress report nor skip the piece
// (folding is sequential — a skipped piece would leave a
// permanent hole under the summary).
let deadlineHit = false;
const tryFold = async (text: string): Promise<string | null> => {
for (let attempt = 0; attempt < 2; attempt++) {
try {
return await foldSummaryChunk(ctx, summary, text);
} catch (e) {
lastFoldError = (
e instanceof Error? e.message: String(e)
).slice(0, 200);
// The action's own deadline is near: inference will refuse
// to start any further call in this pass, so retrying or
// splitting only wastes the caller's time — stop the pass.
if (lastFoldError.includes("deadline")) {
deadlineHit = true;
return null;
}
}
}
return null;
};
const advance = async (p: StreamPos) => {
coveredPos = p;
folded++;
await persist(p);
reportCovered = p;
reportRemaining = remainingAfter(p);
};
for (const u of units) {
if (folded >= maxChunks || Date.now() - foldStart > deadlineMs) break;
const whole = await tryFold(u.text);
if (whole!= null) {
summary = whole;
await advance({ id: u.endId, offset: u.endOffset});
continue;
}
if (deadlineHit) break;
// A chunk that fails whole twice is folded in halves
// instead of blocking the whole backlog behind it: the
// first half persists on its own, and the next pass
// resumes from there (its units re-chunk from the new
// coverage end, so the second half is retried fresh).
const half = Math.floor(u.text.length / 2);
if (half < 1000) break;
const startOffset = u.endOffset - u.text.length;
const firstHalf = await tryFold(u.text.slice(0, half));
if (firstHalf == null) break;
summary = firstHalf;
await advance({ id: u.endId, offset: startOffset + half});
if (folded >= maxChunks || Date.now() - foldStart > deadlineMs) break;
const secondHalf = await tryFold(u.text.slice(half));
if (secondHalf == null) break;
summary = secondHalf;
await advance({ id: u.endId, offset: u.endOffset});
}
if (folded === 0 && units.length === 0) {
// Nothing but emptiness between coverage and the window:
// just advance the coverage marker.
await persist(windowStart);
coveredPos = { id: windowStart.id, offset: windowStart.offset};
reportCovered = coveredPos;
reportRemaining = 0;
}
return status({
caughtUp: reportRemaining === 0,
coveredMsgId: coveredPos?.id?? null,
coveredOffset: coveredPos?.offset?? 0,
windowMsgId: windowStart.id,
windowOffset: windowStart.offset,
uncoveredChars: reportRemaining,
lastError: lastFoldError,
});
} catch {
// Maintenance is best-effort: whatever chunks already landed
// stay persisted, the next pass resumes where they stopped,
// and the generation that triggered this call is unaffected.
// The report mirrors say how far the persisted coverage got.
return status({
caughtUp:
reportRemaining === 0 &&
reportCovered!= null &&
reportWindow!= null &&
reportCovered.id === reportWindow.id &&
reportCovered.offset === reportWindow.offset,
coveredMsgId: reportCovered?.id?? null,
coveredOffset: reportCovered?.offset?? 0,
windowMsgId: reportWindow?.id?? null,
windowOffset: reportWindow?.offset?? 0,
uncoveredChars: reportRemaining,
lastError: lastFoldError,
});
}
}

export async function buildContext(
ctx: Ctx,
thread: "main" | "ntr",
opts: {
instruction: string;
participantNames: string[];
branchPoint: string;
queryText?: string;
// The 阅读 reference checked for this run (title + content), resolved
// at startGeneration and stored on the run. It enters the context as
// the basis the new text must build on. Empty = nothing checked.
refText?: string;
// The book this generation belongs to (a run's book, fixed when the
// run started). Omitted/null = the current book.
novelId?: number | null;
// Continuation write only: the caller presents the continued
// message's ending separately as the join point (chars), and when
// that message is the thread's newest 正文 its verbatim-window
// entry ends with those exact same characters — the ending was
// being sent twice in one prompt. Trimming that many chars off
// the END of that entry removes the duplicate; the chars still
// ride once, in the join block. Nothing else in the window
// changes. (A reading-book continuation's text is not in this
// history at all, and an older target's entry does not end the
// window — in both cases nothing is trimmed.)
trimHistoryTail?: { messageId: number; chars: number};
// The run's on-stage cast: their per-name setting notes ride along
// even when the user did not pick them or name them in the typed
// instruction (an undirected continuation's cast comes from the
// scene tail — filtering notes to picked/instruction-named only
// silently dropped exactly those people's notes, 2026-12-23).
castNames?: string[];
},
): Promise<{
system: string;
history: string;
instructionSamples: string;
novelRow: NovelMeta | undefined;
}> {
await loadRuleOverrides(ctx);
const db = ctx.db<typeof schema>();
const current = await currentNovelMeta(ctx);
const novelRow =
opts.novelId != null
? await novelMetaById(ctx, opts.novelId)
: current;
const bookId = novelRow?.id?? null;
const includeOrphans =
novelRow!= null && current!= null && novelRow.id === current.id;
// Scoped + slim + parallel loads. This assembly runs up to three
// times per generation (write / lengthen / polish); it used to read
// EVERY book's characters and names, both message roles with their
// review column, and every undo step WITH its prevContent snapshot
// (a whole-turn copy per continuation) — megabytes of dead payload
// per step, sequentially. Only the columns actually rendered are
// selected now, book scoping happens in SQL, and the independent
// queries run together. The assembled context is byte-identical.
const msgCols = {
id: schema.messages.id,
content: schema.messages.content,
createdAt: schema.messages.createdAt,
};
// The thread's live conversation, fetched WITHOUT a count cap.
// User turns (the opening instruction and every later direction)
// are the thread's memory backbone: however long the thread grows,
// every one of them is indexed in the history and sampled verbatim
// (8000 chars, late in the prompt) — the full text rides ONCE, in
// that sample, not again in the history (2026-12-26 dedupe: the
// double-carry read as the same assignment twice and the writer
// re-performed old directions). Generated 正文 is fetched whole too:
// the budget walk below decides what rides verbatim, and whatever
// falls out of that window is covered by the rolling summary
// (maintainThreadSummary) instead of being dropped. Archived turns
// （历史记录里的旧对话） never enter the context of a restarted
// conversation.
const liveScope = and(
eq(schema.messages.thread, thread),
bookFilter(schema.messages.novelId, bookId, includeOrphans),
isNull(schema.messages.archiveId),
);
const [charRows, userMsgs, assistantMeta, rawSteps, nameRows] =
await Promise.all([
db
.select({
novelId: schema.characters.novelId,
name: schema.characters.name,
role: schema.characters.role,
relations: schema.characters.relations,
description: schema.characters.description,
})
.from(schema.characters)
.where(
and(
eq(schema.characters.origin, "added"),
eq(schema.characters.enabled, 1),
bookFilter(schema.characters.novelId, bookId, includeOrphans),
),
)
.orderBy(asc(schema.characters.id)),
db
.select(msgCols)
.from(schema.messages)
.where(and(liveScope, eq(schema.messages.role, "user")))
.orderBy(asc(schema.messages.id)),
db
.select({
id: schema.messages.id,
createdAt: schema.messages.createdAt,
len: sql<number>`length(${schema.messages.content})`,
})
.from(schema.messages)
.where(and(liveScope, eq(schema.messages.role, "assistant")))
.orderBy(asc(schema.messages.id)),
db
.select({
id: schema.undoSteps.id,
assistantMessageId: schema.undoSteps.assistantMessageId,
restoreText: schema.undoSteps.restoreText,
createdAt: schema.undoSteps.createdAt,
})
.from(schema.undoSteps)
.where(
and(
eq(schema.undoSteps.thread, thread),
eq(schema.undoSteps.kind, "continue"),
bookFilter(schema.undoSteps.novelId, bookId, includeOrphans),
),
)
.orderBy(asc(schema.undoSteps.id)),
db
.select({
novelId: schema.novelNames.novelId,
name: schema.novelNames.name,
note: schema.novelNames.note,
})
.from(schema.novelNames)
.where(
and(
ne(schema.novelNames.note, ""),
bookFilter(schema.novelNames.novelId, bookId, includeOrphans),
),
)
.orderBy(asc(schema.novelNames.id)),
]);
// 正文 content only for the suffix that can ride in the context:
// the verbatim window (30k) plus the gap carry before it (24k),
// with margin. Older turns stay length-only placeholders — every
// length decision uses turnLen, and slices are only taken inside
// the fetched suffix, so the assembled context is byte-identical
// while a long thread stops shipping its whole 正文 per step.
const assistantMsgs: (AssistantTurn & { createdAt: Date })[] =
assistantMeta.map((m) => ({ ...m, content: "" }));
if (assistantMsgs.length > 0) {


let suffix = 0;
const needIds: number[] = [];
for (let i = assistantMeta.length - 1; i >= 0; i--) {
const m = assistantMeta[i];
if (!m) continue;
needIds.push(m.id);
suffix += m.len;
if (suffix >= HISTORY_BUDGET + 24000 + 8000) break;
}
const rows = await db
.select({ id: schema.messages.id, content: schema.messages.content })
.from(schema.messages)
.where(inArray(schema.messages.id, needIds));
const byId = new Map(rows.map((r) => [r.id, r.content]));
for (const m of assistantMsgs) {
const content = byId.get(m.id);
if (content != null) m.content = content;
}
}
// Continuation directions never became messages — they live on
// the continuations' undo steps (restoreText; empty = an
// undirected 续写， nothing to remember). They are part of the
// thread's 历次走向： indexed in the history, verbatim in the late
// sample, alongside the user turns; a step whose target draft is
// no longer live (deleted / archived / undone) no longer counts.
const liveAssistantIds = new Set(assistantMsgs.map((m) => m.id));
const continueSteps = rawSteps.filter(
(s) =>
s.restoreText.trim() &&
liveAssistantIds.has(s.assistantMessageId),
);

const instructionRecords: InstructionRecord[] = [
...userMsgs
.filter((m) => m.content.trim())
.map((m) => ({
kind: "generate" as const,
text: m.content,
at: m.createdAt.getTime(),
seq: m.id,
})),
...continueSteps.map((step) => ({
kind: "continue" as const,
text: step.restoreText,
at: step.createdAt.getTime(),
seq: step.id,
})),
].sort(
(a, b) =>
a.at - b.at ||
(a.kind === b.kind ? a.seq - b.seq : a.kind === "generate" ? -1 : 1),
);
// A late-prompt verbatim sample set for the writer — the ONE
// place past instructions ride in full (the history below carries
// only their index). Recent + representative originals near the
// assignment keep a huge history or a concise summary from burying
// the user's scale.
const instructionSamples = sampleInstructionRecords(
instructionRecords,
8000,
opts.instruction,
);

// Only user-added characters exist now, and only as simple notes the
// user wrote themselves — and only THIS book's notes. Original
// characters are never carded — the retrieved passages below are
// their only (and authoritative) source.
const addedChars = charRows;

const charBlock = addedChars
.map((c) => {
const bits = [
c.name,
c.role? `身份：${c.role}`: "",
c.relations? `关系：${c.relations}`: "",
c.description? `备注：${c.description}`: "",
].filter(Boolean);
return bits.join("；");
})
.join("\n");
const refBlock = (opts.refText?? "").trim();

// Per-name setting notes (long-press a name chip to write one):
// only THIS book's names, and only the ones in play — picked for
// this run, or named in the instruction itself. A note is an
// initial tendency only: its personality labels never fix how the
// character reacts (the openness / independence principles outrank
// it there), and it never overrides the original's facts, address
// forms, or relation stage.
const nameNoteBlock = nameRows
.filter(
(r) =>
r.note.trim() &&
(opts.participantNames.includes(r.name) ||
(opts.castNames ?? []).includes(r.name) ||
opts.instruction.includes(r.name)),
)
.map((r) => `${r.name}：${r.note.trim()}`)
.join("\n");

const fullText =
novelRow && novelRow.hasFullText
? (await loadNovelText(ctx, novelRow.id)).fullText
: "";
const retrieval = fullText
? retrievePassagesCached(
novelRow as NovelMeta,
fullText,
opts.participantNames,
opts.branchPoint,
opts.queryText ?? opts.instruction,
)
: { passagesText: "", anchorFound: false };

const base = [...sharedRules()];
if (thread === "ntr") {
base.push(...ntrRules());
}
// This book's own prompt: rules the user wrote for THIS novel alone
// (words to avoid, norms for this book). It rides along with the
// book — generation for another book never sees it. It outranks the
// shared style rules but never the hard boundary above.
const bookPrompt = (novelRow?.bookPrompt?? "").trim();
if (novelRow && bookPrompt) {
const t = novelRow.title;
const titled =
t.startsWith("《") && t.endsWith("》")? t: `《${t}》`;
base.push(
`本书专属提示词（用户为${titled}单独写的规范，只对这本书生效，写作与去AI化都必须遵守；与上面的硬性边界冲突时，以硬性边界为准）：\n${bookPrompt}`,
);
}

const profile = novelRow
? [
`小说：《${novelRow.title}》（全文 ${novelRow.totalChars} 字，已保存全文）`,
retrieval.passagesText
? `原文片段（与本段人物、分支点最相关的原文，是事实、文风、称呼与关系状态的依据：只定事实与称呼，不定人物的反应方式）：\n${retrieval.passagesText}`
: fullText
? `原文开头片段（仅供保持语言与细节一致）：\n${fullText.slice(0, 2500)}`
: "（当前档案未保存全文，没有原文片段可作参照；请提示用户重新导入全文——现在导入很快。）",
opts.branchPoint
? retrieval.anchorFound
? `分支点（用户指定）：${opts.branchPoint}——已在原文中定位到对应位置，锚点附近的原文片段已包含在上方。`
: `分支点（用户指定）：${opts.branchPoint}——未能在原文中直接定位到对应文字，按指令语义把握锚点，锚点前保持原剧情。`
: "",
charBlock? `用户添加的角色（备注里填了容貌体态性格身份对对方观感的照备注写，模板没填的项忽略、不要逐项念成标签清单；性格标签只是初始倾向）：\n${charBlock}`: "",
nameNoteBlock
? `用户给人物写的设定备注（备注里填了的容貌、体态、身份、对对方的观感是设定事实照它写，模板没填的项忽略、不要逐项念成标签清单；没填的容貌按原文片段和前文、原著也没有才按身份性格补且前后一致；备注里的性格标签只是初始倾向，不定人物的反应方式，与人物性格开放原则、人物独立自主原则冲突时以那两条为准；与原文已成立的事实、称呼、关系阶段冲突时以原文为准）：\n${nameNoteBlock}`
: "",
refBlock
? `用户在「阅读」里勾选的参考内容（本次生成以它为剧情依据：里面已经成立的人物状态、关系与走向要接住，不要矛盾，也不要把里面已经写过的内容重演一遍）：\n${refBlock}`
: "",
]
.filter(Boolean)
.join("\n")
: [
"用户尚未导入小说。依据用户已登记的角色进行创作；没有依据的设定不要编造，向用户确认。",
charBlock? `用户添加的角色（备注里填了容貌体态性格身份对对方观感的照备注写，模板没填的项忽略、不要逐项念成标签清单；性格标签只是初始倾向）：\n${charBlock}`: "",
nameNoteBlock
? `用户给人物写的设定备注（备注里填了的容貌、体态、身份、对对方的观感照它写，模板没填的项忽略、不要逐项念；性格标签只是初始倾向，不定人物的反应方式，与人物性格开放原则、人物独立自主原则冲突时以那两条为准）：\n${nameNoteBlock}`
: "",
refBlock
? `用户在「阅读」里勾选的参考内容（本次生成以它为剧情依据：里面已经成立的人物状态、关系与走向要接住，不要矛盾，也不要把里面已经写过的内容重演一遍）：\n${refBlock}`
: "",
]
.filter(Boolean)
.join("\n");

// Memory: the WHOLE conversation stays in view, the way it did
// when threads were short enough to fit whole — at every length:
// - User turns and continuation directions are ALWAYS indexed in
//   the history (no count cap) and sampled verbatim late in the
//   prompt (instructionSamples, 8000 chars) — one full-text copy,
//   not two. They are the thread's memory backbone.
// - Recent 正文 rides verbatim under a generous character budget
//   (newest → oldest); the boundary turn that no longer fully
//   fits contributes its tail (the ending is what a continuation
//   joins onto).
// - Everything older than that verbatim window — whole early
//   turns plus the boundary turn's head (continuations merge into
//   one ever-growing message, so the overflow is usually the head
//   of the newest 篇 itself) — lives in the thread's rolling
//   summary, which rides at the head of the history. Early 正文
//   is never silently dropped: it is either here verbatim or in
//   the summary — and while a summary backfill is still catching
//   up, whatever sits in neither yet is carried verbatim too
//   (see gapEntry below), so the context never has a silent
//   hole in the middle. The summary is only READ here;
//   backfillSummaries maintains it (see maintainThreadSummary),
//   driven by the client in the background on open and after
//   each finished generation, until coverage reaches the
//   window start.
const { keptEntry, windowStart} = computeVerbatimWindow(assistantMsgs);
const summaryState = await loadSummaryState(ctx, {
novelId: bookId,
includeOrphans,
thread,
assistantMsgs,
windowStart,
});
const summaryText = summaryState.summary;
// The gap: early 正文 that is in neither the (valid) summary
// nor the verbatim window — possible while a summary backfill
// is still catching up on a long thread (each pass folds only
// a bounded number of chunks). It is carried verbatim here so
// a generation never faces a silent hole mid-conversation:
// bounded, and trimmed from the FRONT, because the part
// nearest the window is what continuity needs most; the
// backfill folds the rest into the summary in the meantime.
// Once coverage reaches the window start the gap is empty
// and this adds nothing.
const GAP_CARRY_CAP = 24000;
const gapEntry = new Map<number, string>();
if (windowStart) {
const coveredPos = summaryState.coveredPos;
type GapSlice = { id: number; text: string};
const slices: GapSlice[] = [];
for (const m of assistantMsgs) {
const start =
coveredPos == null
? 0
: m.id < coveredPos.id
? turnLen(m)
: m.id === coveredPos.id
? coveredPos.offset
: 0;
const end =
m.id < windowStart.id
? turnLen(m)
: m.id === windowStart.id
? windowStart.offset
: 0;
if (end > start) {
slices.push({ id: m.id, text: m.content.slice(start, end)});
}
}
let gapTotal = slices.reduce((n, s) => n + s.text.length, 0);
let gapTrimmed = false;
while (gapTotal > GAP_CARRY_CAP && slices.length > 1) {
const head = slices[0];
if (!head) break;
gapTotal -= head.text.length;
slices.shift();
gapTrimmed = true;
}
const head = slices[0];
if (head && gapTotal > GAP_CARRY_CAP) {
head.text = head.text.slice(-(GAP_CARRY_CAP - 20));
gapTrimmed = true;
}
slices.forEach((s, i) => {
gapEntry.set(
s.id,
i === 0 && gapTrimmed
? `正文：……（前文略）${s.text}`
: `正文：${s.text}`,
);
});
}
const effectiveKept = keptEntry;
// Continuation write: drop the duplicated ending off the target
// message's kept entry (see trimHistoryTail above). The entry
// text is `正文：…content…`, so its last N characters ARE the
// content's last N characters — exactly the block the caller
// re-presents as the join point. Only when the target is the
// newest 正文 (its entry is the one ending the window); guarded
// so a short entry is never mangled.
const trimTail = opts.trimHistoryTail;
if (trimTail && trimTail.chars > 0) {
const lastMsg = assistantMsgs[assistantMsgs.length - 1];
const entry =
lastMsg && lastMsg.id === trimTail.messageId
? effectiveKept.get(lastMsg.id)
: undefined;
if (lastMsg && entry && entry.length > trimTail.chars + 40) {
effectiveKept.set(
lastMsg.id,
entry.slice(0, entry.length - trimTail.chars),
);
}
}
// Chronological assembly: summary first (it covers everything
// before the verbatim window), then instruction INDEX entries and
// kept 正文 in the order they happened. Past instructions ride as
// numbered index lines only — their full text is in the late
// sample (instructionSamples), once. Carrying them in full here
// AND in the sample sent every direction twice, and the writer
// re-performed old ones (2026-12-26). The index keeps the causal
// order visible (this instruction, then this 正文） without
// restating the assignment. The current instruction is NOT
// appended here either: each step carries it once, last, as the
// highest-priority block.
const recordIndex = new Map<string, number>();
instructionRecords.forEach((r, i) => {
recordIndex.set(`${r.kind}:${r.seq}`, i + 1);
});
type HistEvent = { at: number; order: number; text: string};
const events: HistEvent[] = [];
for (const m of userMsgs) {
const n = recordIndex.get(`generate:${m.id}`);
if (n == null) continue;
events.push({
at: m.createdAt.getTime(),
order: 0,
text: `用户（先前指令第${n}条索引：已经落实在它后面的正文里，是前情，不要重复执行，不要把其中尚未在正文里出现的情节提前写出来、也不要重演；原文见靠后指令记录样本）`,
});
}
for (const s of continueSteps) {
const n = recordIndex.get(`continue:${s.id}`);
if (n == null) continue;
events.push({
at: s.createdAt.getTime(),
order: 1,
text: `用户（先前续写走向第${n}条索引：同样已经写进正文，是前情，不要重复执行；原文见靠后指令记录样本）`,
});
}
for (const m of assistantMsgs) {
const gap = gapEntry.get(m.id);
if (gap) {
events.push({ at: m.createdAt.getTime(), order: 2, text: gap});
}
const entry = effectiveKept.get(m.id);
if (entry) {
events.push({ at: m.createdAt.getTime(), order: 2, text: entry});
}
}
events.sort((a, b) => a.at - b.at || a.order - b.order);
const parts = events.map((e) => e.text);
const summaryBlock = summaryText
? `【前文梗概（本段较早的正文已压缩为梗概：里面的人物状态、关系与已发生的剧情都已成立，续写要接得上，不要重演梗概里写过的内容；梗概只是事实记忆，不是尺度、用词或过程详略的上限，也不是关系性质的剧本——梗概里的吃醋查岗管束、旁人读私下沟通逐条追问是已发生的旧桥段，本轮没写不照着演，没写成恋人不按男女朋友推进）】\n${summaryText}`
: "";
const instructionAuthority =
instructionRecords.length > 0
? "【历次指令的读法】下面先前的指令与续写走向只留编号索引，原文只在靠后的指令记录样本里带一份：情节上是已实现的前情，不要重复执行；写法上仍是当前分支直白用词、粒度、节拍、尺度和终点收法的最高样本。滚动摘要、原著或短输入都不能把样本原文降级成委婉概括。先前正文与样本里的恋人日常、吃醋查岗、管束对白、旁人读私下沟通逐条追问同理是已发生的旧桥段不是写法模板：本轮没写不重演、不当默认相处方式，关系性质与知情渠道按本次指令与原文（见靠后感知与关系锚定块）。"
: "";
return {
system: `${base.join("\n")}\n\n${profile}`,
history: [summaryBlock, instructionAuthority, ...parts]
.filter(Boolean)
.join("\n\n"),
instructionSamples,
novelRow,
};
}
