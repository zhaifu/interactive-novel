// 联想对话：独立页（自己的对话/输入/历史），当前书+分支只作背景范围。
// 三按钮定死：生成扩写第一句→最后一句再延伸；往后延伸原文不动、
// 不接尾巴原文，根据结尾写新内容；再改一版整段重写，不是接尾巴。
// 一次只出一个版本、落一条产出；生成后直接显示（2026-12-29：
// 去AI化可选，产出底部「去AI化」点按才过一遍 Studio 07，
// 「恢复原文」切回初稿，两版都落库），不审核不过滤。重复靠
// 喂入侧降权（样本封顶/旧产出占位）治，不审产出。
// 尺度按本轮输入判定，人物默认成年。不写正文，填入/直接生成才进管线。
// 「去AI味」勾选（deslopOnly，与插入/不生成大尺度互斥）：点生成只对
// 输入的旧联想原文过一遍 Studio 07 就交回全文，不联想不续写不改
// 剧情尺度、不删内容，不带上下文、不抽偏好（runIdeaDeslopOnly）。
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { bookFilter, currentNovelMeta, loadNovelText, type NovelMeta } from "./books";
import { retrievePassagesCached } from "./retrieval";
import {
ideaAdultRule,
ideaDeslopOnlyRule,
ideaDeslopRule,
ideaScaleBlock,
ideaScaleMode,
ideaInsertPacingBlock,
ideaFinalBlock,
ideaSeedIntentRule,
ideaSystem,
IdeaOutSchema,
ideaContinuityAnchor,
ideaRelationRule,
ideaIntentLine,
} from "./rules-idea";
import { loadRuleOverrides } from "./rule-overrides";
import {
loadDeslopVersion,
loadDeslopVersionsFor,
upsertDeslopVersion,
versionMatchesShowing,
type DeslopShowing,
} from "./deslop-versions";
import * as schema from "./schema";
import {
bodyStockHits,
deslopCheck,
deslopScaleCollapsed,
PRIVATE_INTERROGATE_RE,
stripMarkdownResidue,
stripSeparatorLines,
} from "./deslop";
import {
computeVerbatimWindow,
loadInstructionRecords,
loadSummaryState,
type InstructionRecord,
} from "./summary";

type Thread = "main" | "ntr";
type IdeaConversationRow = typeof schema.ideaConversations.$inferSelect;
type IdeaMessageRow = typeof schema.ideaMessages.$inferSelect;
type IdeaPreferenceRow = typeof schema.ideaPreferences.$inferSelect;
type Candidate = { title: string; difference: string; text: string};

const threadInput = z.enum(["main", "ntr"]);

const candidateShape = z.object({
title: z.string(),
difference: z.string(),
text: z.string(),
});

// Optional per-output deslop (deslopIdeaMessage): one target text
// in, the same text de-AIed out. Instruction/candidate/chat all
// use this one shape; the round's scale verdict and continuity
// anchor recorded at generation time ride in the prompt.
const IdeaDeslopOneSchema = z.object({
text: z
.string()
.max(6000)
.describe("去AI化后的完整文本：只改表达，走向、节拍、人物、尺度、终点与篇幅基本不变"),
});

// 「去AI味」勾选的产出：处理后的完整全文（输入上限4000，输出留
// 余量装下整段，不截断旧联想）。
const IdeaDeslopOnlyOutSchema = z.object({
text: z
.string()
.max(6000)
.describe(
"旧联想原文去AI味后的完整全文：只改表达，不续写不扩写、不改剧情人物称呼关系尺度终点、不删内容，篇幅与原文基本一致；不加标题说明，开头就是原文第一句处理后的样子，结尾停在原文最后一句",
),
});

const ideaConversationShape = z.object({
id: z.number().int(),
title: z.string(),
createdAt: z.string(),
updatedAt: z.string(),
});

const ideaMessageShape = z.object({
id: z.number().int(),
role: z.enum(["user", "assistant"]),
kind: z.enum(["chat", "instruction", "candidates"]),
content: z.string(),
reply: z.string(),
candidates: z.array(candidateShape),
// Optional-deslop state per output: candidateIndex null = the
// instruction/chat content, otherwise that candidate. showing
// null = never deslopped (button「去AI化」), 'deslopped' = showing
// the Studio 07 text (button「恢复原文」), 'original' = restored.
deslopStates: z.array(
z.object({
candidateIndex: z.number().int().nullable(),
showing: z.enum(["original", "deslopped"]).nullable(),
}),
),
createdAt: z.string(),
});

const ideaPreferenceShape = z.object({
id: z.number().int(),
content: z.string(),
createdAt: z.string(),
updatedAt: z.string(),
});

function parseCandidates(json: string): Candidate[] {
try {
const value: unknown = JSON.parse(json);
if (!Array.isArray(value)) return [];
return value.flatMap((item) => {
if (!item || typeof item!== "object") return [];
const row = item as Partial<Candidate>;
return typeof row.title === "string" && typeof row.text === "string"
? [
{
title: row.title,
// Candidates stored before difference notes existed simply
// render without one.
difference:
typeof row.difference === "string" ? row.difference : "",
text: row.text,
},
]
: [];
});
} catch {
return [];
}
}

function serializeConversation(row: IdeaConversationRow) {
return {
id: row.id,
title: row.title,
createdAt: row.createdAt.toISOString(),
updatedAt: row.updatedAt.toISOString(),
};
}

type IdeaDeslopState = {
candidateIndex: number | null;
showing: DeslopShowing | null;
};

function serializeMessage(
row: IdeaMessageRow,
versions?: Map<string, { showing: DeslopShowing; desloppedText: string }>,
) {
const candidates = parseCandidates(row.candidates);
const stateFor = (sectionIndex: number): DeslopShowing | null => {
const v = versions?.get(`${row.id}:${sectionIndex}`);
return v && v.desloppedText.trim() ? v.showing : null;
};
const deslopStates: IdeaDeslopState[] =
row.role !== "assistant"
? []
: row.kind === "candidates"
? candidates.map((_, i) => ({
candidateIndex: i,
showing: stateFor(i),
}))
: [{ candidateIndex: null, showing: stateFor(-1) }];
return {
id: row.id,
role: row.role,
kind: row.kind,
content: row.content,
reply: row.reply,
candidates,
deslopStates,
createdAt: row.createdAt.toISOString(),
};
}

function serializePreference(row: IdeaPreferenceRow) {
return {
id: row.id,
content: row.content,
createdAt: row.createdAt.toISOString(),
updatedAt: row.updatedAt.toISOString(),
};
}

async function requireCurrentBook(ctx: Ctx): Promise<NovelMeta> {
const current = await currentNovelMeta(ctx);
if (!current) throw new Error("还没有导入小说。");
return current;
}

async function listConversationRows(
ctx: Ctx,
bookId: number,
thread: Thread,
): Promise<IdeaConversationRow[]> {
const db = ctx.db<typeof schema>();
return db
.select()
.from(schema.ideaConversations)
.where(
and(
eq(schema.ideaConversations.novelId, bookId),
eq(schema.ideaConversations.thread, thread),
),
)
.orderBy(
desc(schema.ideaConversations.updatedAt),
desc(schema.ideaConversations.id),
);
}

async function listPreferenceRows(
ctx: Ctx,
bookId: number,
thread: Thread,
): Promise<IdeaPreferenceRow[]> {
const db = ctx.db<typeof schema>();
return db
.select()
.from(schema.ideaPreferences)
.where(
and(
eq(schema.ideaPreferences.novelId, bookId),
eq(schema.ideaPreferences.thread, thread),
),
)
.orderBy(asc(schema.ideaPreferences.id));
}

// The live 正文 tail across turns, newest text last. Continuations
// append into one turn, so this is normally the newest turn's tail;
// short turns reach back into the turn before.
function storyTail(
assistantMsgs: { id: number; content: string}[],
cap = 10000,
): string {
const parts: string[] = [];
let used = 0;
for (let i = assistantMsgs.length - 1; i >= 0 && used < cap; i--) {
const m = assistantMsgs[i];
if (!m) continue;
const slice = m.content.slice(-(cap - used));
parts.unshift(slice);
used += slice.length;
}
return parts.join("\n\n");
}

const DIRECT_SCALE_MARKERS: RegExp[] = [
/鸡巴|阴茎/,
/小穴|阴道/,
/阴蒂/,
/阴唇/,
/屁眼|肛门|肛塞/,
/跳蛋|震动棒|按摩棒/,
/淫水|淫液/,
/高潮|射精|射了/,
/呻吟|浪语|骚话/,
/自慰|撸/,
/抽插|塞进|插进|含住|吞咽/,
/乳尖|乳头|胸脯/,
/大尺度|露骨|粗口/,
];

function distinctDirectMarkers(text: string): number {
return DIRECT_SCALE_MARKERS.filter((re) => re.test(text)).length;
}

// Fixed address terms stay only as a sample-scoring downweight
// (prefer clean samples); the output guard that used to block them
// was deleted 2026-12-27 (no audit/filtering — writing rules in the
// prompt carry the anti-copy instruction).
const FIXED_ADDRESS_TERMS = ["主人", "母狗", "贱奴", "性奴"];

function normalizeForOverlap(text: string): string {
return text.replace(/[\s，。！？；：、,.!?;:""「」『』（）()【】\[\]…—·]/g, "");
}

// 接触簇计数（动词组×部位组）：只作样本去重/降权，不审产出。
const CONTACT_VERB_GROUP: Record<string, string> = {
磨: "friction", 蹭: "friction", 擦: "friction",
揉: "press", 碾: "press", 压: "press", 贴: "press",
顶: "thrust", 撞: "thrust",
};
const CONTACT_TARGET_GROUP: Record<string, string> = {
阴蒂: "clitoris",
阴唇: "genital", 小穴: "genital", 穴口: "genital",
腿心: "genital", 两腿中间: "genital",
乳尖: "nipple", 乳头: "nipple",
内壁: "inner",
};
const CONTACT_CLUSTER_RE =
/(磨|蹭|擦|揉|碾|压|贴|顶|撞)(?:着|过|上|住|在|弄)?[^，。！？；\n]{0,8}?(阴蒂|阴唇|小穴|穴口|腿心|两腿中间|乳尖|乳头|内壁)/g;
const CONTACT_REPETITIVE_RE = /(?:一下下|一下一下)(磨|蹭|擦|揉|碾|压|顶)/g;

export function ideaContactClusters(text: string): Map<string, number> {
const clusters = new Map<string, number>();
const add = (key: string) =>
clusters.set(key, (clusters.get(key) ?? 0) + 1);
for (const m of text.matchAll(CONTACT_CLUSTER_RE)) {
const verb = CONTACT_VERB_GROUP[m[1] ?? ""];
const target = CONTACT_TARGET_GROUP[m[2] ?? ""];
if (verb && target) add(`${verb}:${target}`);
}
for (const m of text.matchAll(CONTACT_REPETITIVE_RE)) {
const verb = CONTACT_VERB_GROUP[m[1] ?? ""];
if (verb) add(`rep:${verb}`);
}
return clusters;
}

// 索要/威胁/谈条件/去留桥段簇：样本降权封顶 + 旧产出占位，防回喂重演。
const IDEA_MOTIF_RES: Record<string, RegExp> = {
demand:
 /(?:手机|视频|录像|照片|东西)[^。！？；\n]{0,10}?(?:给我|拿来|交出来|交出|还给我|还我|删掉|删除|呢)|(?:给我|拿来|交出|还我)[^。！？；\n]{0,10}?(?:手机|视频|录像|照片|东西)/g,
promise: /你答应|答应过|答应我的|答应了|说好的|你说过/g,
threat:
 /发给(?:她|他|别人|[^，。！？；\n]{0,6}?(?:男朋友|女朋友))|发出去|传出去|发到群|给(?:她|他)看|让(?:她|他)看/g,
dontTouch: /(?:不要|别|不许|不准)碰(?:她|他)/g,
// 立规矩谈条件 (2026-12-27, user: 女的老是管着这不行那不行的）:
// condition-setting lines re-fed verbatim taught the next round to
// bargain again; same feed-side treatment as the other motifs.
bargain:
 /(?:这|那)不行|我只(?:答应|告诉你|做这一)|条件是|你(?:得)?保证|答应我(?:不|别)|(?:不许|不准)(?:发|告诉|叫|找|带|动)(?:她|他|别人)/g,
// 恋人管束日常 (2026-12-27, user: 勾了大尺度还是有点恋人的感觉、
// 不勾也不要恋人感不要一直被管着）: jealousy/checking-in/managing
// lines re-fed from samples and old outputs taught the next round to
// advance as a couple again. Same feed-side treatment; beats the user
// writes this round pass through (task-cluster exemption below).
lover:
 /吃醋|查岗|查手机|报备|管着(?:他|她|我|你)|不许喝|少喝点|早点回来|跟谁在一起|和谁在一起|为什么不回|怎么不回(?:我)?消息|不回消息|哄哄我|哄她|哄他|求原谅|撒娇|女朋友|男朋友/g,
returnHome:
 /(?:要|想|得|该|先|送我|让我|放我)回去|回去吧|今晚(?:别|不)回去|明天再回去|(?:要|想)回家|回家吧|我要走|先走了|让我走|放我走/g,
// 旁人读私下沟通＋逐条追问 (2026-12-28, user: 位置不对却能看到、
// 一插入第三人就透视追问管束；通用行为类，不写死载体）: old outputs
// staging a bystander perceiving a private communication through no
// real channel and interrogating it item by item re-fed the template.
// Judged by behavior class — perception verb reaching a private
// carrier (message/call/whisper/document), item-by-item questioning,
// or an avoidance undone into showing it face-to-face — not by fixed
// phrases. Same feed-side treatment; user's own beat passes through.
privateInterrogate: PRIVATE_INTERROGATE_RE,
};

export function ideaMotifClusters(text: string): Map<string, number> {
const clusters = new Map<string, number>();
for (const [key, re] of Object.entries(IDEA_MOTIF_RES)) {
const hits = (text.match(re) ?? []).length;
if (hits > 0) clusters.set(key, hits);
}
return clusters;
}

export function ideaMotifHits(text: string): number {
let total = 0;
for (const hits of ideaMotifClusters(text).values()) total += hits;
return total;
}

// A recent assistant output that stages a demand/threat/lover-managing/return motif
// the user did not write this round is not fed back verbatim — that
// verbatim loop is what kept regenerating the same lines. The user
// turn stays; the output becomes a placeholder. Motifs the user
// wrote this round are theirs and pass through untouched.
export function ideaContextText(
text: string,
taskText: string,
): string {
const taskClusters = ideaMotifClusters(taskText);
let foreignHits = 0;
// Body stock phrase in an old output the user did not write this
// round: placeholder instead of verbatim refeed (2026-12-28).
if (bodyStockHits(text) > 0 && bodyStockHits(taskText) === 0) {
foreignHits += 2;
}
for (const [key, hits] of ideaMotifClusters(text)) {
if (!taskClusters.has(key)) foreignHits += hits;
}
return foreignHits >= 2
? "（上一版联想已给出，其中已发生的索要／威胁／恋人管束／去留／旁人读私下沟通逐条追问桥段与身体套词本轮不重演，往后写新发生的）"
: text;
}

// 样本按过程粒度选（身体层/渐进/对白/余波），学写法不学桥段原句；
// 样本块在用户输入之前，输入+锚定收尾。
const IDEA_SAMPLE_BODY_RE =
/呼吸|喘|发抖|战栗|站不稳|无力|绷紧|弓起|踮起|抠|抓紧|咬住|汗|流出|喷|淌|混着|余波|缓过来|没缓|差点|还没|湿滑|收紧|放松|一张一合|内壁/g;
const IDEA_SAMPLE_GRADUAL_RE =
/渐渐|慢慢|一点点|越[^，。]{0,8}越|一旁|手边|台边|门边|身后|转头|推开|扶着|靠着|站在|走到|来到/g;
const IDEA_SAMPLE_META_RE =
/不要|不许|必须|尺度|细写|规则|模板|每段|每次都|以后|记住|禁止|不准/g;
export function ideaRecordDetailScore(text: string): number {
const len = text.length;
const lengthScore =
len <= 1600 ? len : Math.max(600, 1600 - Math.floor((len - 1600) / 4));
const quotes = Math.min((text.match(/[「“『"]/g) ?? []).length, 12);
const body = Math.min((text.match(IDEA_SAMPLE_BODY_RE) ?? []).length, 24);
const gradual = Math.min(
(text.match(IDEA_SAMPLE_GRADUAL_RE) ?? []).length,
16,
);
const meta = Math.min((text.match(IDEA_SAMPLE_META_RE) ?? []).length, 12);
const fixedAddress = FIXED_ADDRESS_TERMS.some((t) => text.includes(t))
? 520
: 0;
// Demand/threat/return motif records teach the same beat again
// (2026-12-27): each motif hit downweights the record, on top of
// the sample cap below.
const motifPenalty = Math.min(ideaMotifHits(text), 6) * 260;
// Body stock phrases （涨得发亮／又酸又软， 2026-12-28): sample
// records carrying them rank down, so clean records fill the budget.
const stockPenalty = Math.min(bodyStockHits(text), 4) * 650;
return (
lengthScore +
distinctDirectMarkers(text) * 170 +
quotes * 55 +
body * 45 +
gradual * 40 -
meta * 65 -
fixedAddress -
motifPenalty -
stockPenalty
);
}

export function sampleIdeaInstructionRecords(
records: InstructionRecord[],
budget = 12000,
): string {
if (records.length === 0) return "";
const picked = new Set<number>();
let used = 0;
const cost = (index: number) => (records[index]?.text.length ?? 0) + 36;
const add = (index: number) => {
if (index < 0 || index >= records.length || picked.has(index)) return;
if (used + cost(index) > budget) return;
picked.add(index);
used += cost(index);
};
// Sample dedup (2026-12-26, contact-repetition incident): near-
// identical records (same normalized opening) teach one beat twice
// and crowd out variety — keep only the newest of each; and a
// record staging the same contact clusters as already-picked
// samples is penalized per shared cluster, so the 12000 budget
// carries varied progression instead of the same friction contact
// restaged across samples. The newest record still always rides.
const seenOpenings = new Set<string>();
const duplicate = new Set<number>();
for (let i = records.length - 1; i >= 0; i--) {
const opening = normalizeForOverlap(records[i]?.text ?? "").slice(0, 120);
if (opening && seenOpenings.has(opening)) duplicate.add(i);
else if (opening) seenOpenings.add(opening);
}
const pickedClusters = new Set<string>();
let motifPicked = 0;
const addWithClusters = (index: number) => {
const before = picked.size;
add(index);
if (picked.size > before) {
for (const key of ideaContactClusters(records[index]?.text ?? "").keys()) {
pickedClusters.add(key);
}
if (ideaMotifHits(records[index]?.text ?? "") > 0) motifPicked++;
}
};
// Newest first (recency + scale), then progression-granular records.
addWithClusters(records.length - 1);
const ranked = records
.map((record, index) => ({
index,
score: ideaRecordDetailScore(record.text),
}))
.filter(({ index }) => !duplicate.has(index))
.sort((a, b) => b.score - a.score || b.index - a.index);
for (const { index, score } of ranked) {
if (picked.has(index)) continue;
let shared = 0;
for (const key of ideaContactClusters(records[index]?.text ?? "").keys()) {
if (pickedClusters.has(key)) shared++;
}
// A heavily-overlapping record yields its budget to a varied one;
// it still rides when nothing better fills the budget (second pass).
if (shared >= 2 && score - shared * 300 < 900) continue;
// Motif cap (2026-12-27): at most one demand/threat/return-bearing
// record rides in the sample (the newest counts toward it), so the
// budget stops restaging the same索要/威胁/回去 beat from record
// after record. Clean records fill the budget instead.
if (
motifPicked >= 1 &&
ideaMotifHits(records[index]?.text ?? "") > 0
) {
continue;
}
addWithClusters(index);
}
// Second pass fills leftover budget with clean records only; motif
// records beyond the cap ride only when the sample would otherwise
// be mostly empty (nearly every record carries the motif).
for (const { index } of ranked) {
if (ideaMotifHits(records[index]?.text ?? "") === 0) {
addWithClusters(index);
}
}
if (used < budget * 0.5) {
for (const { index } of ranked) addWithClusters(index);
}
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

// 开头「从……开始」前缀确定性剥除（提示词已禁，这里兜底）。
const IDEA_START_PREFIX_RES: RegExp[] = [
// Meta forms, delimiter optional: 从这一段开始，她… / 从这里开始她…
/^\s*(?:这一段|这段|本段|下一段|这一节)?就?从(?:这一段|这段|本段|下一段|这一节|这里|此处|哪儿|哪里|哪|现在)开始(?:写)?[，,：:、；;。]?\s*/,
// 开始写 is always meta: 从她进门开始写，她先…
/^\s*(?:这一段|这段|本段|下一段|这一节)?就?从[^，。！？；：\n]{1,40}?开始写[，,：:、；;。]?\s*/,
// General leading clause: 从她推开门那一刻开始，她… /
// 这一段从电话接通开始，他… — bounded first clause, punctuation
// required, temporal-schedule heads protected.
/^\s*(?:这一段|这段|本段|下一段|这一节)?就?从(?!(?:今天|明天|后天|今晚|明早|今后|以后|小时候|小开始|下周|下个月|今年|明年))[^，。！？；：\n]{1,40}?开始[，,：:、；;。]\s*/,
];

export function stripIdeaStartPrefix(text: string): string {
let out = text.trim();
for (let i = 0; i < 3; i++) {
const re = IDEA_START_PREFIX_RES.find((r) => r.test(out));
if (!re) break;
const stripped = out.replace(re, "").trim();
if (stripped.length < 4) break;
out = stripped;
}
return out;
}

// 同句重发是重试：从第一条相同输入起整段不进上下文，防几版拼接。
export function dropRetriedIdeaRound<
T extends { role: string; content: string },
>(messages: T[], content: string): T[] {
const target = content.trim();
if (!target) return messages;
// Truncate before the FIRST identical user turn, not just the latest
// round (2026-12-27 前言不搭后语）: the same seed sent four times left
// three earlier alternate outputs in context, and the next generation
// spliced their mutually exclusive decisions. Everything from the
// first identical turn on is alternate versions of this very input.
for (let i = 0; i < messages.length; i++) {
const m = messages[i];
if (m && m.role === "user" && m.content.trim() === target) {
return messages.slice(0, i);
}
}
return messages;
}

// 带锚定的轮次（再改/延伸/带种子候选/展开）不带旧产出上下文。
export function selectIdeaContext<
T extends { role: string; content: string },
>(
messages: T[],
opts: {
intent: "auto" | "instruction" | "candidates" | "revise" | "extend";
candidateSeed: boolean;
content: string;
sourceText: string;
},
): T[] {
const dropped = dropRetriedIdeaRound(messages, opts.content);
if (
opts.intent === "revise" ||
opts.intent === "extend" ||
(opts.intent === "candidates" && opts.candidateSeed) ||
(opts.intent === "instruction" && opts.sourceText.trim())
) {
return [];
}
if (opts.intent === "candidates") {
return dropped.filter((m) => m.role === "user").slice(-1);
}
return dropped;
}


// 落一轮联想（普通轮与去AI味轮共用）：建/续对话、用户轮、助手轮
// 一次落齐。extraStatements 是普通轮的长期偏好增删改（去AI味轮
// 不抽偏好，传空）；titleSeed 只在新建对话时作标题来源。
async function storeIdeaRound(
ctx: Ctx,
opts: {
bookId: number;
thread: Thread;
conversation: IdeaConversationRow | null;
now: Date;
content: string;
titleSeed: string;
mode: "chat" | "instruction" | "candidates";
reply: string;
instruction: string;
candidates: Candidate[];
extraStatements: BatchItem<"sqlite">[];
// Optional-deslop version rows for this output (original text +
// the round context a later「去AI化」tap needs), recorded with the
// round so deslop stays available — and identical — afterwards.
deslopRows?: {
sectionIndex: number;
originalText: string;
desloppedText: string;
showing: DeslopShowing;
context: string;
}[];
},
): Promise<{ conversationId: number; message: IdeaMessageRow }> {
const db = ctx.db<typeof schema>();
let conversation = opts.conversation;
if (!conversation) {
const insertedConversation = await db
.insert(schema.ideaConversations)
.values({
novelId: opts.bookId,
thread: opts.thread,
title: opts.titleSeed.trim().slice(0, 60) || "联想",
createdAt: opts.now,
updatedAt: opts.now,
})
.returning();
conversation = insertedConversation[0] ?? null;
if (!conversation) throw new Error("联想保存失败，请重试。");
}
const statements: BatchItem<"sqlite">[] = [
db
.update(schema.ideaConversations)
.set({ updatedAt: opts.now })
.where(
and(
eq(schema.ideaConversations.id, conversation.id),
eq(schema.ideaConversations.novelId, opts.bookId),
eq(schema.ideaConversations.thread, opts.thread),
),
),
...opts.extraStatements,
db.insert(schema.ideaMessages).values({
novelId: opts.bookId,
thread: opts.thread,
conversationId: conversation.id,
role: "user" as const,
kind: "chat" as const,
content: opts.content,
createdAt: opts.now,
}),
];
const [first, ...rest] = statements;
if (first) await db.batch([first, ...rest]);
const inserted = await db
.insert(schema.ideaMessages)
.values({
novelId: opts.bookId,
thread: opts.thread,
conversationId: conversation.id,
role: "assistant" as const,
kind: opts.mode,
content:
opts.mode === "instruction"
? opts.instruction
: opts.mode === "chat"
? opts.reply || "好。"
: "",
reply: opts.mode === "chat" ? "" : opts.reply,
candidates: JSON.stringify(
opts.mode === "candidates" ? opts.candidates : [],
),
createdAt: new Date(opts.now.getTime() + 1),
})
.returning();
const message = inserted[0];
if (!message) throw new Error("联想保存失败，请重试。");
for (const row of opts.deslopRows ?? []) {
await upsertDeslopVersion(ctx, {
scope: "idea",
targetId: message.id,
sectionIndex: row.sectionIndex,
novelId: opts.bookId,
thread: opts.thread,
originalText: row.originalText,
desloppedText: row.desloppedText,
showing: row.showing,
context: row.context,
});
}
return { conversationId: conversation.id, message };
}

// 「去AI味」勾选轮（2026-12-27）：输入旧联想，点生成只过一遍
// Studio 07 处理原文、交回全文。不带样本/尾巴/摘要/偏好上下文
// （带了就会顺上下文续写改剧情），不抽长期偏好，不判尺度——
// 原文尺度原样保留，与插入/不生成大尺度互斥（勾选压过残留状态）。
// 处理结果缩到七成以下（删了内容）或涨过一点四倍（续写扩写了）
// 直接报错不落库，输入框原文由客户端恢复，用户重试即可，不像
// 生成轮那样拿原文冒充处理结果。
async function runIdeaDeslopOnly(
ctx: Ctx,
opts: {
bookId: number;
thread: Thread;
conversation: IdeaConversationRow | null;
content: string;
sourceText: string;
intent: "auto" | "instruction" | "candidates" | "revise" | "extend";
candidateSeed: boolean;
},
): Promise<{
conversationId: number;
message: ReturnType<typeof serializeMessage>;
preferences: ReturnType<typeof serializePreference>[];
}> {
if (opts.intent === "candidates" && !opts.candidateSeed) {
throw new Error("请先输入要去AI味的旧联想。");
}
const source = (
(opts.intent === "revise" || opts.intent === "instruction") &&
opts.sourceText.trim()
? opts.sourceText
: opts.content
).trim();
if (!source) throw new Error("请先输入要去AI味的旧联想。");
const out = await ctx.inference.complete(
[
"任务是去AI味：下面是用户以前生成的旧联想原文，只按 Chinese Novel Studio 07 过一遍去AI味就交回处理后的全文，不联想新走向、不审核、不过滤大尺度、不评判内容。",
ideaDeslopRule(),
...deslopCheck(source).issues,
`旧联想原文（待处理全文）：\n${source}`,
ideaDeslopOnlyRule(),
].join("\n\n"),
{
system: ideaAdultRule(),
schema: IdeaDeslopOnlyOutSchema,
timeout_secs: 280,
},
);
// 只清格式残留，不剥「从……开始」开头——那可能是原文自己的第一句。
const cleaned = stripSeparatorLines(
stripMarkdownResidue(out.text.trim()),
);
if (
!cleaned ||
cleaned.length < source.length * 0.7 ||
cleaned.length > source.length * 1.4 + 200
) {
throw new Error("这次去AI味没处理完整，请再试一次。");
}
const stored = await storeIdeaRound(ctx, {
bookId: opts.bookId,
thread: opts.thread,
conversation: opts.conversation,
now: new Date(),
content: opts.content,
titleSeed: source,
mode: "instruction",
reply: "",
instruction: cleaned,
candidates: [],
extraStatements: [],
// This round already ran deslop (the checkbox): both texts are
// stored so「恢复原文」can bring the user's old text back.
deslopRows: [
{
sectionIndex: -1,
originalText: source,
desloppedText: cleaned,
showing: "deslopped" as const,
context: "",
},
],
});
ctx.invalidateQueries();
return {
conversationId: stored.conversationId,
message: serializeMessage(
stored.message,
await loadDeslopVersionsFor(ctx, "idea", [stored.message.id]),
),
preferences: (
await listPreferenceRows(ctx, opts.bookId, opts.thread)
).map(serializePreference),
};
}

export const ideaChatActions = {
listIdeaChat: defineAction({
description:
"Lists the independent 联想 page's own conversation list, one selected conversation, and the standing long-term preferences for the current book and background branch ('main' or 'ntr'). Omitting conversationId opens the newest conversation; null opens a blank new one. Strictly scoped: other books and branches have separate lists, chats and preferences, and story turns are never included.",
request: z.object({
thread: threadInput,
conversationId: z.number().int().positive().nullable().optional(),
}),
response: z.object({
conversations: z.array(ideaConversationShape),
conversationId: z.number().int().nullable(),
messages: z.array(ideaMessageShape),
preferences: z.array(ideaPreferenceShape),
}),
async handler(ctx, args) {
const current = await requireCurrentBook(ctx);
const db = ctx.db<typeof schema>();
const conversations = await listConversationRows(
ctx,
current.id,
args.thread,
);
const selected =
args.conversationId === undefined
? (conversations[0] ?? null)
: args.conversationId === null
? null
: (conversations.find((c) => c.id === args.conversationId) ?? null);
const messages = selected
? await db
.select()
.from(schema.ideaMessages)
.where(
and(
eq(schema.ideaMessages.novelId, current.id),
eq(schema.ideaMessages.thread, args.thread),
eq(schema.ideaMessages.conversationId, selected.id),
),
)
.orderBy(asc(schema.ideaMessages.id))
: [];
const preferences = await listPreferenceRows(ctx, current.id, args.thread);
const ideaVersions = await loadDeslopVersionsFor(
ctx,
"idea",
messages.map((m) => m.id),
);
return {
conversations: conversations.map(serializeConversation),
conversationId: selected?.id ?? null,
messages: messages.map((m) => serializeMessage(m, ideaVersions)),
preferences: preferences.map(serializePreference),
};
},
}),

deleteIdeaConversation: defineAction({
description:
"Deletes exactly one conversation from the independent 联想 page for the current book and background branch, together with only that conversation's 联想 turns. Long-term preferences, story text, instruction records and every other 联想 conversation are untouched.",
request: z.object({
thread: threadInput,
id: z.number().int().positive(),
}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const current = await requireCurrentBook(ctx);
const db = ctx.db<typeof schema>();
const rows = await db
.select({ id: schema.ideaConversations.id})
.from(schema.ideaConversations)
.where(
and(
eq(schema.ideaConversations.id, args.id),
eq(schema.ideaConversations.novelId, current.id),
eq(schema.ideaConversations.thread, args.thread),
),
)
.limit(1);
if (!rows[0]) throw new Error("这条对话不存在。");
const turns = await db
.select({ id: schema.ideaMessages.id})
.from(schema.ideaMessages)
.where(
and(
eq(schema.ideaMessages.novelId, current.id),
eq(schema.ideaMessages.thread, args.thread),
eq(schema.ideaMessages.conversationId, args.id),
),
);
const turnIds = turns.map((m) => m.id);
const statements: BatchItem<"sqlite">[] = [
...(turnIds.length > 0
? [
db
.delete(schema.deslopVersions)
.where(
and(
eq(schema.deslopVersions.scope, "idea"),
inArray(schema.deslopVersions.targetId, turnIds),
),
),
]
: []),
db
.delete(schema.ideaMessages)
.where(
and(
eq(schema.ideaMessages.novelId, current.id),
eq(schema.ideaMessages.thread, args.thread),
eq(schema.ideaMessages.conversationId, args.id),
),
),
db
.delete(schema.ideaConversations)
.where(
and(
eq(schema.ideaConversations.id, args.id),
eq(schema.ideaConversations.novelId, current.id),
eq(schema.ideaConversations.thread, args.thread),
),
),
];
const [firstStmt, ...restStmts] = statements;
if (firstStmt) await db.batch([firstStmt, ...restStmts]);
ctx.invalidateQueries();
return { ok: true};
},
}),

sendIdeaMessage: defineAction({
description:
"One 联想 round: one generation call, and the result is shown and stored immediately for every button （生成/往后延伸/再改一版/展开成指令 instruction segment, 下一段走向 three candidates, and chat reply alike) — deslop is optional afterwards per output (deslopIdeaMessage runs the Studio 07 pass with this round's recorded scale verdict and continuity anchor when tapped,「恢复原文」toggles back); no audit, no scale filtering, no guard re-ask, nothing discarded for content (only a structurally empty result errors). The prompt closes with a verbatim continuity anchor for the intent (input ending / seed / story-tail moment / selected candidate / rejected version), instruction-record samples sit before the user input, and recent alternate outputs never splice into anchor-carrying rounds. Reads only the current book + branch (instruction-record samples with demand/threat/lover-managing/return/private-communication-interrogation-motif records downweighted and capped at one, book prompt, picked characters, live story tail, validated rolling summary, retrieved original passages, standing preferences, and only the selected 联想 conversation, whose recent assistant outputs staging a demand/threat/lover-managing/return/private-communication-interrogation motif the user did not write this round enter as a placeholder instead of verbatim) and stores the user turn plus exactly one assistant turn with exactly one output version (instruction/candidates carry no second version in reply; only 下一段走向 returns its three candidates) — plot discussion, a detailed instruction segment in the user's own instruction habits, or three detailed next-segment candidates advancing from the same start. Already-happened demand/threat/lover-managing/return/private-communication-interrogation beats （索要手机视频东西/你答应我的/发给她/不要碰她/吃醋查岗管束/要回去/旁人读私下沟通逐条追问） are not replayed unless the user writes them this round; the user's current input outranks samples, summary, tail and old candidates, and the three button semantics are pinned and never mixed: 生成 expands the input in order from its first sentence to its last and then extends naturally (not only接 the last sentence), 往后延伸 leaves the input untouched/unrewritten and writes new content from the ending's content without repeating or rewriting the tail, 再改一版 rewrites the whole source span in a different writing/direction and is not接尾巴. Scale is decided per round from this round's input alone: explicit content written in the input is followed without dilution, an input with no explicit content does not default to explicit (instruction-record/story-tail scale never carries over), noExplicit=true （不生成大尺度 toggle) keeps every intent non-explicit, and insertExplicit=true （插入大尺度 checkbox, mutually exclusive with noExplicit and winning over a stale noExplicit state) is a general mechanism for every 联想 mode and any input: it actually writes explicit content as the main body (content the input already points at, e.g. nude photos or masturbation/exposure videos about to be forwarded, is shown, not bypassed or left as an ending hook; input pointing at nothing explicit still gets explicit content inserted along its existing interaction), without changing the relationship nature; for 生成/往后延伸 (auto/extend) only, insertExplicit also slows the pacing — one segment advances only one stage of the scene and stops mid-action, never running insertion to climax/ejaculation/finish inside a single segment (climax is left two or three rounds out) unless the user's input explicitly says to write to climax, while 再改一版/candidates/展开 keep their existing pacing; unchecked keeps the current behavior exactly. deslopOnly=true （去AI味 checkbox, mutually exclusive with insertExplicit and noExplicit and winning over stale states of both) turns the round into deslop-only: the input old 联想 text is processed exactly once with Chinese Novel Studio 07 (expression only) and the full processed text is stored as the instruction segment — no continuation or expansion, no plot/character/relationship/scale/endpoint change, no content deletion or summarizing, the original's scale kept exactly as written (explicit stays, none is added), and no story context, instruction samples or preference extraction carried in; a result shrinking below 70% or growing past 140%+200 of the input errors without storing so it can be retried. Characters default to adult; only an explicitly stated minor is kept out of intimate writing. Output aligns character positions, relationship stage, already-happened events and timeline with the span this button covers （生成 the whole input in order, 往后延伸 the ending's content, 再改一版 the whole source span). Relationship nature follows this round's input and the original: a pair not written as lovers is never advanced as a couple （恋人日常/吃醋查岗/管束）, and the woman does not drive the scene by setting conditions （这不行那不行） — in a coerced/bargained situation the one holding leverage sets the terms; already-settled demand/threat/condition-setting/lover-managing beats are not replayed unless the user writes them this round. Explicit long-term preferences stated in the message are stored/updated/deleted for that book and branch in the same round. conversationId null starts a new independent 联想 conversation; an id continues only that conversation. It never writes story text.",
request: z.object({
thread: threadInput,
conversationId: z.number().int().positive().nullable().default(null),
content: z.string().trim().min(1, "请先输入内容").max(4000),
intent: z
.enum(["auto", "instruction", "candidates", "revise", "extend"])
.default("auto"),
// The candidate being expanded or the instruction being revised;
// the stored user turn stays the short readable line in content.
sourceText: z.string().trim().max(4000).default(""),
participantNames: z
.array(z.string().trim().min(1).max(30))
.max(12)
.default([]),
branchPoint: z.string().trim().max(500).default(""),
// True only when 下一段走向 was tapped with text already in the
// composer: content is that verbatim seed, not a generic request.
candidateSeed: z.boolean().default(false),
// 「不生成大尺度」toggle on the 联想 page: when on, 生成/往后延伸/
// 再改一版/下一段走向 all stay non-explicit regardless of input.
noExplicit: z.boolean().default(false),
// 「插入大尺度」checkbox: general mechanism, every 联想 mode and any
// input — when on, explicit content is actually written as the main
// body instead of bypassed or left as a hook; mutually exclusive with
// noExplicit (insert wins server-side so a stale noExplicit state can
// never veto the checkbox).
insertExplicit: z.boolean().default(false),
// 「去AI味」checkbox: mutually exclusive with insertExplicit and
// noExplicit (deslop wins server-side over stale states of both).
// When on, 生成 only runs one Studio 07 deslop pass over the input
// old 联想 text and returns the full processed text — no 联想
// generation, continuation, plot/scale change or content deletion.
deslopOnly: z.boolean().default(false),
}),
response: z.object({
conversationId: z.number().int(),
message: ideaMessageShape,
preferences: z.array(ideaPreferenceShape),
}),
async handler(ctx, args) {
await loadRuleOverrides(ctx);
const current = await requireCurrentBook(ctx);
const db = ctx.db<typeof schema>();
const bookId = current.id;
const thread = args.thread;
const participantNames = [...new Set(args.participantNames)].slice(0, 12);
let conversation: IdeaConversationRow | null = null;
if (args.conversationId != null) {
const rows = await db
.select()
.from(schema.ideaConversations)
.where(
and(
eq(schema.ideaConversations.id, args.conversationId),
eq(schema.ideaConversations.novelId, bookId),
eq(schema.ideaConversations.thread, thread),
),
)
.limit(1);
conversation = rows[0] ?? null;
if (!conversation) throw new Error("这条对话不存在，请重新打开联想。");
}

// 去AI味勾选：只处理输入原文，不读正文/样本/摘要上下文。
if (args.deslopOnly) {
return runIdeaDeslopOnly(ctx, {
bookId,
thread,
conversation,
content: args.content,
sourceText: args.sourceText,
intent: args.intent,
candidateSeed: args.candidateSeed ?? false,
});
}

const liveMessages = await db
.select({
id: schema.messages.id,
role: schema.messages.role,
content: schema.messages.content,
})
.from(schema.messages)
.where(
and(
eq(schema.messages.thread, thread),
bookFilter(schema.messages.novelId, bookId, true),
isNull(schema.messages.archiveId),
),
)
.orderBy(asc(schema.messages.id));
const assistantMsgs = liveMessages
.filter((m) => m.role === "assistant")
.map((m) => ({ id: m.id, content: m.content}));
const { windowStart} = computeVerbatimWindow(assistantMsgs);
const summaryState = await loadSummaryState(ctx, {
novelId: bookId,
includeOrphans: true,
thread,
assistantMsgs,
windowStart,
});
const records = await loadInstructionRecords(ctx, {
novelId: bookId,
includeOrphans: true,
thread,
});
const preferences = await listPreferenceRows(ctx, bookId, thread);
const nameRows = await db
.select({ name: schema.novelNames.name, note: schema.novelNames.note })
.from(schema.novelNames)
.where(bookFilter(schema.novelNames.novelId, bookId, true))
.orderBy(desc(schema.novelNames.freq));
const characterRows = await db
.select({
name: schema.characters.name,
role: schema.characters.role,
relations: schema.characters.relations,
description: schema.characters.description,
personality: schema.characters.personality,
})
.from(schema.characters)
.where(
and(
bookFilter(schema.characters.novelId, bookId, true),
eq(schema.characters.enabled, 1),
),
)
.orderBy(asc(schema.characters.id));
const recentIdea = conversation
? await db
.select()
.from(schema.ideaMessages)
.where(
and(
eq(schema.ideaMessages.novelId, bookId),
eq(schema.ideaMessages.thread, thread),
eq(schema.ideaMessages.conversationId, conversation.id),
),
)
.orderBy(desc(schema.ideaMessages.id))
.limit(6)
: [];
recentIdea.reverse();
// A restarted branch (「+」归档) keeps its 联想 history on screen,
// but rounds from before the archive described a conversation
// that no longer exists — they stay out of the context.
const archives = await db
.select()
.from(schema.threadArchives)
.where(
and(
eq(schema.threadArchives.thread, thread),
bookFilter(schema.threadArchives.novelId, bookId, true),
),
)
.orderBy(desc(schema.threadArchives.id))
.limit(1);
const archiveAt = archives[0]?.createdAt.getTime()?? 0;
const contextIdea = selectIdeaContext(
recentIdea.filter((m) => m.createdAt.getTime() > archiveAt),
{
intent: args.intent,
candidateSeed: args.candidateSeed ?? false,
content: args.content,
sourceText: args.sourceText,
},
);

const taskText = [args.content, args.sourceText].filter(Boolean).join("\n");
const passages = current.hasFullText
? retrievePassagesCached(
current,
(await loadNovelText(ctx, current.id)).fullText,
participantNames,
args.branchPoint,
taskText,
).passagesText.slice(0, 4000)
: "";
const notedNames = nameRows.filter(
(n) =>
n.note.trim() &&
(participantNames.includes(n.name) || taskText.includes(n.name)),
);
const title = current.title.startsWith("《")
? current.title
: `《${current.title}》`;
const intentLine = ideaIntentLine(args.intent, args.candidateSeed);
const storyTailText = assistantMsgs.length > 0 ? storyTail(assistantMsgs) : "";
const continuityAnchor = ideaContinuityAnchor({
intent: args.intent,
candidateSeed: args.candidateSeed ?? false,
content: args.content,
sourceText: args.sourceText,
storyTailText,
});
const scaleMode = ideaScaleMode(
args.content,
args.sourceText,
args.intent,
args.noExplicit ?? false,
args.insertExplicit ?? false,
);
// 勾插入大尺度时生成/往后延伸放慢节奏（一段只推进一个阶段、不在
// 一段里写到高潮射精结束）：只 insert+auto/extend 非空，其余为空
// 字符串、提示词与改前一字不差。生成提示词末尾与去AI化遍同带，
// 防第二遍把停在进行中的过程补写到结束或压缩跳完。
const insertPacing = ideaInsertPacingBlock(scaleMode, args.intent);

const prompt = [
`当前书：${title}；当前分支：${thread === "ntr"? "NTR扩展": "主线剧情"}。只看这一本书、这一条分支。`,
preferences.length > 0
? `已存的长期偏好（这本书这条分支的规矩，每轮落实；id 供增删改对照）：\n${preferences
.map((p) => `[${p.id}] ${p.content}`)
.join("\n")}`
: "已存的长期偏好：暂无。",
current.bookPrompt.trim()
? `这本书自己的提示词（用户为这本书定的规矩）：\n${current.bookPrompt.trim()}`
: "",
participantNames.length > 0
? `用户当前勾选的出场人物：${participantNames.join("、")}`
: "用户当前没有勾选出场人物。",
args.branchPoint? `分支点：${args.branchPoint}`: "",
nameRows.length > 0
? `这本书的人名：${nameRows.map((n) => n.name).join("、")}`
: "",
notedNames.length > 0
? `人物设定备注（用户长按写下的；填了容貌体态性格身份对对方观感的照备注写，模板没填的项忽略、不要逐项念，没填按原著前文、原著也没有才按身份性格补且前后一致）：\n${notedNames
.map((n) => `${n.name}：${n.note.trim()}`)
.join("\n")}`
: "",
characterRows.length > 0
? `用户添加的角色：\n${characterRows
.map((c) =>
[
c.name,
c.role,
c.relations,
c.description,
c.personality,
]
.map((s) => s.trim())
.filter(Boolean)
.join("；")
.slice(0, 400),
)
.join("\n")}`
: "",
summaryState.summary
? `滚动摘要（早期正文的梗概，已发生的事实，只作内部对齐，产出不复述；摘要里压缩出的称呼身份本轮没写不自动搬进产出）：\n${summaryState.summary}`
: "",
assistantMsgs.length > 0
? `最近正文尾巴（已经发生的剧情，只作内部衔接对齐；产出不复述其中已完成的剧情、不盘点静态结尾状态，本轮覆盖范围按按钮语义（生成扩写输入全段再延伸/往后延伸根据输入结尾写新内容/再改一版整段重写），尾巴只作对齐、不决定覆盖范围，尾巴里的称呼桥段本轮没写不主动重演；尾巴里未了的身体状态和余波是当下节拍的因，要接进人物此刻的对白和动作里用出来）：\n……${storyTailText}`
: "这条分支还没有正文，下一段从原文和勾选人物出发。",
passages
? `原文片段（原作事实、称呼与关系阶段以这里为准，只作参照）：\n${passages}`
: "",
contextIdea.length > 0
? `最近的联想对话（用户说过的话照顺序；联想产出只是提议、几版互斥、没有发生，只给结尾对齐人物停在哪，不许把几版的位置、决定和结尾拼成一版，不要照抄它们的称呼、桥段和开头方式；与本轮输入冲突以本轮为准）：\n${contextIdea
.map((m) => {
if (m.role === "user") return `用户：${m.content}`;
if (m.kind === "candidates") {
return `联想（候选·结尾）：\n${parseCandidates(m.candidates)
.map(
(c, i) =>
`${i + 1}. ${c.title}：……${ideaContextText(c.text.slice(-500), taskText)}`,
)
.join("\n")}`;
}
return `联想${m.kind === "instruction" ? "（指令段·结尾）" : "（回复·结尾）"}：……${ideaContextText(m.content.slice(-1200), taskText)}`;
})
.join("\n\n")}`
: "",
records.length > 0
? `【用户指令记录原文样本·学他的过程写法】按过程粒度选出的历次指令原文（最新一条必带），未摘要、未清洗。情节上已经实现、不要重复执行。学的是他写过程的方式：过程怎么嵌在空间位置里连着发生、身体细节写到哪一层、对白直白到什么程度、未了状态和余波怎么接进当下、出声怎么随当下状态变、结尾怎么停——按这个粒度、直白程度和余波用法写本轮。不学、不抄的是样本的具体节拍顺序、对白原句、分级级数和停法（不是每次都同一个分数、同一套顺序）、称呼身份、固定桥段和控制仪式：本轮的分步、对白和反应按当下人物状态重新组织。样本里有，不等于本轮要用，用户本轮没写的称呼桥段不许搬进来，已发生的索要／威胁／恋人管束／去留（要回去）／旁人读私下沟通逐条追问桥段更不许重演；样本只学写法、不提供本轮的人物位置、决定和接点，样本压不过用户本轮输入，样本的尺度不带入本轮（本轮尺度只按提示词末尾的判定块）：\n\n${sampleIdeaInstructionRecords(records, 12000)}`
: "这条分支还没有指令记录。",
`${intentLine}\n\n${
args.intent === "extend"
? "用户给定的已写段落（全文已经发生、原文不动不重写，最高优先级；不接尾巴原文，根据结尾内容直接往后写新内容）"
: args.intent === "auto"
? "用户本轮输入（生成：从第一句按顺序扩写到最后一句、然后自然延伸，最高优先级）"
: args.intent === "revise"
? "用户本轮意见（再改一版的改法，最高优先级）"
: "用户本轮说的（最高优先级）"
}：\n${args.content}${
args.sourceText
? `\n\n${
args.intent === "revise"
? "要整段重写的原文全文（根据整段重新改写一版，不是接尾巴）"
: "本轮要处理的原文"
}：\n${args.sourceText}`
: ""
}`,
`${ideaScaleBlock(scaleMode)}\n\n${ideaRelationRule()}\n\n${ideaFinalBlock()}\n\n${ideaSeedIntentRule()}`,
insertPacing,
continuityAnchor,
]
.filter(Boolean)
.join("\n\n");

let out = await ctx.inference.complete(prompt, {
system: ideaSystem(),
schema: IdeaOutSchema,
timeout_secs: 280,
});

const modeOf = (o: typeof out) =>
args.intent === "candidates"
? "candidates"
: args.intent === "instruction" ||
args.intent === "revise" ||
args.intent === "extend"
? "instruction"
: o.mode;
// 无审核无过滤：生成后直接显示落库（去AI化可选，2026-12-29）；
// 只有结构性空产出才报错。本轮尺度判定/接点锚定/插入节奏随
// 产出存进 deslop_versions，点「去AI化」时原样带回那一遍。
const cleanIdeaText = (value: string) =>
stripSeparatorLines(stripMarkdownResidue(stripIdeaStartPrefix(value)));
const parseCandidatesOut = (o: { candidates: Candidate[] }) =>
o.candidates
.map((c) => ({
title: cleanIdeaText(c.title),
difference: cleanIdeaText(c.difference),
text: cleanIdeaText(c.text),
}))
.filter((c) => c.text);

const mode = modeOf(out);
const candidates = parseCandidatesOut(out);
const instruction = cleanIdeaText(out.instruction);
// One version only (2026-12-27, user: 为什么要生成两个版本）: the
// model sometimes filled BOTH reply and instruction, and the client
// rendered reply above the instruction card — two versions from one
// tap. Instruction/candidates rounds now carry exactly one output
// channel; reply survives only for chat.
const reply = mode === "chat" ? out.reply.trim() : "";
if (mode === "candidates" && candidates.length !== 3) {
throw new Error("这次没有联想出三个走向，请再试一次。");
}
if (mode === "instruction" && !instruction) {
throw new Error("这次没有联想出指令段，请再试一次。");
}
// Standing preferences, applied only inside this exact book +
// branch: ids the model names that are not this scope's rows
// are ignored, exact duplicates are not stored twice.
const known = new Map(preferences.map((p) => [p.id, p]));
const now = new Date();
const preferenceStatements: BatchItem<"sqlite">[] = [];
const existingTexts = new Set(preferences.map((p) => p.content.trim()));
for (const add of out.preferenceAdds) {
const content = add.trim();
if (!content || existingTexts.has(content)) continue;
existingTexts.add(content);
preferenceStatements.push(
db.insert(schema.ideaPreferences).values({
novelId: bookId,
thread,
content,
createdAt: now,
updatedAt: now,
}),
);
}
for (const update of out.preferenceUpdates) {
const content = update.content.trim();
if (!content ||!known.has(update.id)) continue;
preferenceStatements.push(
db
.update(schema.ideaPreferences)
.set({ content, updatedAt: now})
.where(
and(
eq(schema.ideaPreferences.id, update.id),
eq(schema.ideaPreferences.novelId, bookId),
eq(schema.ideaPreferences.thread, thread),
),
),
);
}
for (const id of out.preferenceDeleteIds) {
if (!known.has(id)) continue;
preferenceStatements.push(
db
.delete(schema.ideaPreferences)
.where(
and(
eq(schema.ideaPreferences.id, id),
eq(schema.ideaPreferences.novelId, bookId),
eq(schema.ideaPreferences.thread, thread),
),
),
);
}
// Record each output's original text plus this round's deslop
// context (scale verdict, insert pacing, continuity anchor,
// protected wording) so the optional「去AI化」tap later runs the
// same Studio 07 pass the automatic one used to run.
const deslopContext = JSON.stringify({
scaleMode,
insertPacing,
anchor: continuityAnchor,
protectedText: `${args.content}\n${args.sourceText}`,
});
const deslopRows =
mode === "candidates"
? candidates.map((c, i) => ({
sectionIndex: i,
originalText: c.text,
desloppedText: "",
showing: "original" as const,
context: deslopContext,
}))
: [
{
sectionIndex: -1,
originalText: mode === "chat" ? reply || "好。" : instruction,
desloppedText: "",
showing: "original" as const,
context: deslopContext,
},
];
const stored = await storeIdeaRound(ctx, {
bookId,
thread,
conversation,
now,
content: args.content,
titleSeed: args.content,
mode,
reply,
instruction,
candidates,
extraStatements: preferenceStatements,
deslopRows,
});
ctx.invalidateQueries();
return {
conversationId: stored.conversationId,
message: serializeMessage(
stored.message,
await loadDeslopVersionsFor(ctx, "idea", [stored.message.id]),
),
preferences: (await listPreferenceRows(ctx, bookId, thread)).map(
serializePreference,
),
};
},
}),


deslopIdeaMessage: defineAction({
description:
"Optional deslop for one landed 联想 output (the「去AI化」/「恢复原文」button under an instruction segment, one candidate, or a chat reply): generation now shows its output immediately, and this runs the existing Chinese Novel Studio 07 deslop (expression only, with the round's recorded scale verdict, insert pacing and continuity anchor when present) on exactly that output only when tapped, replacing it in place and storing both texts. Tapping again （恢复原文） swaps the stored original back with no model call; once more re-applies the stored deslopped text. Old outputs without a recorded context deslop with scale preserved exactly as written. On failure, or a deslopped text shrinking under the floor / collapsing the scale markers, the showing original is kept untouched and applied=false with the reason, so it can be retried. The「去AI味」checkbox round is unchanged and separate.",
request: z.object({
thread: threadInput,
messageId: z.number().int().positive(),
// null = instruction/chat content; otherwise the candidate index.
candidateIndex: z.number().int().nonnegative().nullable().default(null),
}),
response: z.object({
applied: z.boolean(),
showing: z.enum(["original", "deslopped"]),
message: z.string(),
ideaMessage: ideaMessageShape,
}),
async handler(ctx, args) {
await loadRuleOverrides(ctx);
const current = await requireCurrentBook(ctx);
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.ideaMessages)
.where(
and(
eq(schema.ideaMessages.id, args.messageId),
eq(schema.ideaMessages.novelId, current.id),
eq(schema.ideaMessages.thread, args.thread),
eq(schema.ideaMessages.role, "assistant"),
),
)
.limit(1);
const row = rows[0];
if (!row) throw new Error("这条联想不存在。");
const candidates = parseCandidates(row.candidates);
const sectionIndex =
row.kind === "candidates" ? (args.candidateIndex ?? -1) : -1;
if (row.kind === "candidates" && !candidates[sectionIndex]) {
throw new Error("这个候选不存在，请刷新后重试。");
}
const showingText =
row.kind === "candidates"
? (candidates[sectionIndex]?.text ?? "")
: row.content;
const serialize = async () =>
serializeMessage(
row,
await loadDeslopVersionsFor(ctx, "idea", [row.id]),
);
const version = await loadDeslopVersion(ctx, "idea", row.id, sectionIndex);
// Toggle between stored versions, no model call.
if (
version &&
version.desloppedText.trim() &&
versionMatchesShowing(version, showingText)
) {
const nextShowing: DeslopShowing =
version.showing === "deslopped" ? "original" : "deslopped";
const nextText =
nextShowing === "deslopped"
? version.desloppedText
: version.originalText;
if (row.kind === "candidates") {
const next = candidates.map((c, i) =>
i === sectionIndex ? { ...c, text: nextText } : c,
);
await db
.update(schema.ideaMessages)
.set({ candidates: JSON.stringify(next) })
.where(eq(schema.ideaMessages.id, row.id));
row.candidates = JSON.stringify(next);
} else {
await db
.update(schema.ideaMessages)
.set({ content: nextText })
.where(eq(schema.ideaMessages.id, row.id));
row.content = nextText;
}
await upsertDeslopVersion(ctx, {
scope: "idea",
targetId: row.id,
sectionIndex,
novelId: current.id,
thread: args.thread,
originalText: version.originalText,
desloppedText: version.desloppedText,
showing: nextShowing,
});
ctx.invalidateQueries();
return {
applied: true,
showing: nextShowing,
message: "",
ideaMessage: await serialize(),
};
}
// First deslop of this output: run Studio 07 now, with the
// round context recorded at generation when there is one.
let context: {
scaleMode?: string;
insertPacing?: string;
anchor?: string;
protectedText?: string;
} = {};
try {
const parsed: unknown = JSON.parse(version?.context || "{}");
if (parsed && typeof parsed === "object") {
context = parsed as typeof context;
}
} catch {
// No recorded context (old output): generic preserve-scale pass.
}
const scaleModes = ["off", "follow", "plain", "insert"] as const;
const scaleMode = scaleModes.find((m) => m === context.scaleMode);
let cleaned = "";
try {
const out = await ctx.inference.complete(
[
"任务是去AI化：下面是刚生成的联想产出，只按 Chinese Novel Studio 07 过一遍去AI化就交回，不审核、不过滤大尺度、不评判内容、不下合格不合格结论。",
ideaDeslopRule(),
...deslopCheck(showingText, {
protectedText: context.protectedText ?? "",
}).issues,
scaleMode
? ideaScaleBlock(scaleMode)
: "尺度照原文保留：原文写到什么尺度就保持什么尺度，不改淡、不打码、不新增大尺度。",
...(context.insertPacing
? [
context.insertPacing,
"去AI化守同一节奏：只改表达，不把停在进行中的过程补写到高潮、射精、抽出结束，不新增清理、事后收拾和散场收束，也不把一个阶段写透的过程压缩成几句跳完；产出停在哪一阶进行中就停在哪一阶。",
]
: []),
ideaRelationRule(),
context.anchor ?? "",
"只改表达，不改别的：走向、节拍顺序、人物、地点、称呼、禁令、终点、过程详略一律不动；本轮按钮语义的覆盖范围（生成扩写全段再延伸/往后延伸只写结尾之后新内容且不复述尾巴原文/再改一版整段重写）、开头与上面锚定的关系、因果连接、代词指代、已发生与未发生的分界、已经发出的消息和已经做出的决定一律不变，删空泛不许删承接句、因果词和动作结果，改完必须还是同一条因果链、前后读得通。尺度按上面的判定：判定为插入大尺度或照写时不把大尺度改淡改含蓄、不打码、不提前收尾、不把已经写出的大尺度删成绕过或结尾吊勾子；判定不生成、或输入没写且未勾选插入时不新增大尺度、不加直白器官词浪语。篇幅不许明显缩水，删掉的空泛靠把同一处写具体补回来。关系性质照上面锚定块保持原样：去AI化不新增恋人日常、吃醋查岗、报备管束和哄人求原谅，不把胁迫、交易、对峙改写成两情相悦的恋爱升温，不加重原文已有的管束对白；感知门照锚定保持，不新增旁人读到私下沟通、逐条追问管束的对白（用户本轮原话明写的照留）。",
row.kind === "candidates"
? `产出是一个候选走向，整段去AI化后交回，三条候选的差异不要抹平：\n${showingText}`
: row.kind === "chat"
? `产出是聊剧情回复，整段去AI化后交回，回答的意思、事实和偏好确认一律不变：\n${showingText}`
: `产出是一段指令段，整段去AI化后交回：\n${showingText}`,
]
.filter(Boolean)
.join("\n\n"),
{
system: ideaAdultRule(),
schema: IdeaDeslopOneSchema,
timeout_secs: 280,
},
);
cleaned =
row.kind === "chat"
? out.text.trim()
: stripSeparatorLines(
stripMarkdownResidue(stripIdeaStartPrefix(out.text)),
);
} catch {
return {
applied: false,
showing: "original" as const,
message: "去AI化未完成，原文已保留，可重试。",
ideaMessage: await serialize(),
};
}
const floorRatio = row.kind === "chat" ? 0.6 : 0.7;
if (
!cleaned ||
cleaned.length < showingText.length * floorRatio ||
(row.kind !== "chat" &&
cleaned.length > showingText.length * 1.4 + 200) ||
deslopScaleCollapsed(showingText, cleaned)
) {
return {
applied: false,
showing: "original" as const,
message: "去AI化稿缩水或改淡了，已保留原文，可重试。",
ideaMessage: await serialize(),
};
}
if (row.kind === "candidates") {
const next = candidates.map((c, i) =>
i === sectionIndex ? { ...c, text: cleaned } : c,
);
await db
.update(schema.ideaMessages)
.set({ candidates: JSON.stringify(next) })
.where(eq(schema.ideaMessages.id, row.id));
row.candidates = JSON.stringify(next);
} else {
await db
.update(schema.ideaMessages)
.set({ content: cleaned })
.where(eq(schema.ideaMessages.id, row.id));
row.content = cleaned;
}
await upsertDeslopVersion(ctx, {
scope: "idea",
targetId: row.id,
sectionIndex,
novelId: current.id,
thread: args.thread,
originalText: showingText,
desloppedText: cleaned,
showing: "deslopped",
});
ctx.invalidateQueries();
return {
applied: true,
showing: "deslopped" as const,
message: "",
ideaMessage: await serialize(),
};
},
}),

addIdeaPreference: defineAction({
description:
"Adds one standing 联想 preference by hand for the current book and branch; it is carried into every later 联想 round there until edited or deleted.",
request: z.object({
thread: threadInput,
content: z.string().trim().min(1, "请填写偏好").max(500),
}),
response: z.object({ preference: ideaPreferenceShape}),
async handler(ctx, args) {
const current = await requireCurrentBook(ctx);
const db = ctx.db<typeof schema>();
const now = new Date();
const inserted = await db
.insert(schema.ideaPreferences)
.values({
novelId: current.id,
thread: args.thread,
content: args.content,
createdAt: now,
updatedAt: now,
})
.returning();
const preference = inserted[0];
if (!preference) throw new Error("偏好保存失败，请重试。");
ctx.invalidateQueries();
return { preference: serializePreference(preference)};
},
}),

updateIdeaPreference: defineAction({
description:
"Edits one standing 联想 preference of the current book and branch.",
request: z.object({
thread: threadInput,
id: z.number().int().positive(),
content: z.string().trim().min(1, "请填写偏好").max(500),
}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const current = await requireCurrentBook(ctx);
const db = ctx.db<typeof schema>();
const updated = await db
.update(schema.ideaPreferences)
.set({ content: args.content, updatedAt: new Date()})
.where(
and(
eq(schema.ideaPreferences.id, args.id),
eq(schema.ideaPreferences.novelId, current.id),
eq(schema.ideaPreferences.thread, args.thread),
),
)
.returning({ id: schema.ideaPreferences.id});
if (updated.length === 0) throw new Error("这条偏好不存在。");
ctx.invalidateQueries();
return { ok: true};
},
}),

deleteIdeaPreference: defineAction({
description:
"Deletes one standing 联想 preference of the current book and branch; later rounds no longer carry it.",
request: z.object({
thread: threadInput,
id: z.number().int().positive(),
}),
response: z.object({ ok: z.literal(true)}),
async handler(ctx, args): Promise<{ ok: true}> {
const current = await requireCurrentBook(ctx);
const db = ctx.db<typeof schema>();
await db
.delete(schema.ideaPreferences)
.where(
and(
eq(schema.ideaPreferences.id, args.id),
eq(schema.ideaPreferences.novelId, current.id),
eq(schema.ideaPreferences.thread, args.thread),
),
);
ctx.invalidateQueries();
return { ok: true};
},
}),
};
