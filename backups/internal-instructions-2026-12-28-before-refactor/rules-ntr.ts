// NTR 专项续写规则（独立文件，2026-12-26 按整理版拆分）：只管 NTR
// 分段的权力关系/身份差方向、成年硬边界重申、去AI化的 NTR 附加句，
// 以及条件触发的呻吟保留不凑字数（仅 NTR 且本次输入本身带呻吟时由
// pipeline.ts 带入）。加载条件：thread === "ntr" 才拼进生成/去AI化上下文
// （summary.ts / pipeline.ts 按分段判断）；主线生成不带，联想
// （rules-idea.ts / idea-chat.ts）不 import 本文件、不带 NTR 专项规则，
// 不污染联想池。人物视觉锚点与时间线连续性继承主生成规则
// （rules-main.ts 的 SEQUENCE/KNOWLEDGE/人物描写等，由拼装处同时带入），
// 本文件不复制那一套；视角切换、冲突升级与分支记忆只在 NTR 分段自己的
// 线程/摘要里走（按 book+thread 隔离），不进主线与联想。

import {
  blockIdFor,
  blockTitle,
  resolveBlocks,
  ruleText,
  type RuleBlock,
} from "./rule-overrides";

export const NTR_RULES = [
"当前是 NTR 扩展分段：按用户指定的权力关系、身份差与方向推进亲密/占有类剧情，尊重用户给出的关系设定。",
"NTR 关系性质（2026-12-27，用户：续写生成多轮都有恋人感，老是管着对方不让看这看那的）：权力、占有、胁迫、拿捏不是恋爱——没写成恋人的两人不按男女朋友推进，不写恋人日常、吃醋查岗、报备行踪，女方不反过来管束男方不让看这看那、管他跟谁说话联系、几点回来、为什么不回消息；场面规矩由掌控局面的人定（见主生成规则权力逻辑），推进靠局面、动作和后果，不靠她管人、他哄人解释。原文或已成立剧情里是恋人夫妻的照那个关系阶段写，但吃醋管束不作默认节拍反复演；用户本次明确写了恋人关系或管束对白时照他的写。",
"NTR 专项边界：本分段的视角切换、冲突升级、占有关系与分支记忆只属于 NTR 线程——继承主线的人物视觉锚点与时间线连续性（同一个人长什么样、此前发生过什么前后对得上），但 NTR 里成立的关系、称呼与桥段不带回主线、也不进联想候选池；切回主线时按主线已成立的事实与关系阶段写。",
"再次强调上面的硬性边界：亲密、调教、占有类情节的参与者必须明确成年；未成年或年龄不明者绝不能进入，改年龄、分支、平行衍生都不能绕过；分支时点已明确成年的按成年阶段使用。",
];

const DESLOP_NTR_RULE =
"当前是 NTR 扩展分段：去AI化只改表达，按用户指定的权力关系、身份差与方向原样保留，不得以尺度为由把内容改淡、删减或换方向；关系性质照初稿保持——权力、占有、胁迫不改写成恋爱升温，不新增恋人日常、吃醋查岗、报备管束和女方管着男方不让看这看那的对白，不加重初稿已有的管束对白，用户本次原话写明的照留。";

// Conditional moaning execution block (2026-12-26, user: 呻吟保留
// 但是不能有事没事就插入凑字数，全项目不允许凑字数，默认6000字；
// 生成/续写/多轮/联想同一套）. This supersedes the 2026-12-25
// 连着写长 rule and its length guard (moaningDialogueIssues, deleted
// from pipeline.ts): moaning stays — input moaning and moaning the
// scene genuinely reaches are written at full scale, words by the
// character's current state, the user's verbatim wording kept — but
// nothing lengthens it into a chain, inserts it where no stimulus
// landed, or counts its length. Still CONDITIONAL: pipeline.ts only
// includes it when the run is NTR and the user's current input
// itself carries a moaning cue (hasMoaningCue); 主线/联想 carry the
// same standard in LENGTH_ALLOCATION_RULE / IDEA_LENGTH_ALLOCATION_RULE.
// Block id bumped to ntr:moaning-v2 so an imported override of the
// old 连着写长 text stops matching and the new default is sent.
export const MOANING_DIALOGUE_RULE =
"【呻吟保留·不凑字数·高优先级】本次是 NTR 生成／续写，且用户本次输入里已经有呻吟（呻吟、娇喘、叫出声，或「啊……」「嗯……」这类声音，或轻点、操我一类带喘息的索求）：呻吟保留，尺度不降——刺激真正落到的地方，人物该出声就正常出声，词根据人物当前状态选，状态走到哪一步词就到哪一步（忍着是压低的闷哼和忍耐的话，求饶是轻点、慢一点、别这样、受不了了，舒服到失控是不要停、快一点、用力、操我、好舒服，羞耻和欲望一起上来、且人物当下状态与指令确实走到那一步时，才有我是贱货、我是骚逼这类自贬浪语；没走到那一步不要硬塞）。上面只是词例方向，不是固定模板、不是清单，不要全用上、不要照抄成同一串；按人物性格、羞耻程度、关系和刺激强弱重新组织。用户本次输入里逐字给出的呻吟和浪语照留，不改淡、不删成一句呻吟声。但呻吟不凑字数：不主动拉长、不连成一长串、不重复同一句呻吟补篇幅，出声长短随当下刺激与人物状态自然写，短声、半句、被动作或对白打断都行；没到出声那一步不有事没事插入呻吟，无推进地空喊删掉。篇幅靠过程推进、动作与对白来回和新的小进展长，不靠呻吟。用户本次明确要求呻吟写长的，照指令写那一处。旁白形容声音不许用「一串」作量词——不写「嘴里溢出一串压不住的哼声」，写「嘴里溢出压不住的哼声」。";

// Editable blocks (2026-12-26, 内部指令页可编辑）: same mechanism
// as rules-main.ts — edited text is what NTR generation sends,
// no row in rule_overrides means the built-in default above.
const NTR_SECTION = "NTR 扩展附加规则（只在 NTR 分段带）";
export const NTR_BLOCKS: RuleBlock[] = NTR_RULES.map((body) => ({
  id: blockIdFor("ntr:rule", body),
  section: NTR_SECTION,
  title: blockTitle(body),
  body,
}));
export const DESLOP_NTR_BLOCK: RuleBlock = {
  id: "ntr:deslop",
  section: "去AI化规则（去AI化步 system）",
  title: "NTR 分段去AI化附加",
  body: DESLOP_NTR_RULE,
};
export const MOANING_BLOCK: RuleBlock = {
  id: "ntr:moaning-v2",
  section: "靠后执行核对十六块",
  title: "呻吟保留不凑字数（条件块）",
  body: MOANING_DIALOGUE_RULE,
};
export const NTR_RULE_BLOCKS: RuleBlock[] = [
  ...NTR_BLOCKS,
  DESLOP_NTR_BLOCK,
  MOANING_BLOCK,
];
export const ntrRules = (): string[] => resolveBlocks(NTR_BLOCKS);
export const deslopNtrRule = (): string =>
  ruleText(DESLOP_NTR_BLOCK.id, DESLOP_NTR_BLOCK.body);
export const moaningDialogueRule = (): string =>
  ruleText(MOANING_BLOCK.id, MOANING_BLOCK.body);
