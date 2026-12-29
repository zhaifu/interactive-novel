// NTR 专项规则（2026-12-28 重构：只留关系性质、分支隔离、成年边界、
// 条件呻吟；通用切镜/对白/节拍在 rules-main，不在此复述。重构前
// 备份 backups/internal-instructions-2026-12-28-before-refactor/）。
// 只在 thread === "ntr" 时拼入；联想不 import 本文件。

import {
  blockIdFor,
  blockTitle,
  resolveBlocks,
  ruleText,
  type RuleBlock,
} from "./rule-overrides";

export const NTR_RULES = [
  "当前是 NTR 扩展分段：按用户指定的权力关系、身份差与方向推进，尊重用户给出的关系设定。权力、占有、胁迫、拿捏不是恋爱：没写成恋人的两人不按男女朋友推进，不写恋人日常、吃醋查岗、报备行踪，女方不反过来管束男方不让看这看那、管他跟谁说话联系、几点回来、为什么不回消息；场面规矩由掌控局面的人定，推进靠局面、动作和后果，不靠她管人、他哄人解释。原文或已成立剧情里是恋人夫妻的照那个关系阶段写，但吃醋管束不作默认节拍反复演；用户本次明确写了恋人关系或管束对白时照他的写。",
  "NTR 分支隔离：本分段成立的关系、称呼、桥段与记忆只属于 NTR 线程，不带回主线、不进联想候选池；人物长相与此前事实前后对得上，切回主线按主线已成立事实写。",
  "成年默认重申：人物默认已成年（18岁），大学生、成年人、年龄没明写的一律按成年，亲密、调教、占有类情节不因年龄未确认降级或改成逃脱报警收尾；只有明确写明未成年（不满18岁）者不进入，改年龄、分支、平行衍生不能绕过这一条。",
];

const DESLOP_NTR_RULE =
  "当前是 NTR 扩展分段：去AI化只改表达，按用户指定的权力关系、身份差与方向原样保留，不以尺度为由改淡删减换方向；不新增恋人日常、吃醋查岗、报备管束和女方管着男方不让看这看那的对白，不新增她看见读到私下沟通逐条追问、不把不知情改成知情，不加重初稿已有管束对白，用户原话写明的照留。";

// 条件块：仅 NTR 且本次输入本身带呻吟时 pipeline 带入。
export const MOANING_DIALOGUE_RULE =
  "【呻吟保留·不凑字数】本次输入里已有呻吟：呻吟保留、尺度不降，刺激真落到的地方该出声就出声，词随人物当前状态选（忍着是压低闷哼，求饶是轻点慢一点别这样，失控是不要停快一点操我好舒服，羞耻欲望一起上来且状态真走到才有自贬浪语，没走到不硬塞；只是方向不是模板，不全用不照抄）。用户逐字给的呻吟浪语照留不改淡。但不拉长、不连串、不重复同一句补篇幅，没到出声那步不插入；篇幅靠过程、动作、对白来回和新进展。用户明确要求写长照指令。旁白不用「一串」量声音。";

const NTR_SECTION = "NTR 扩展附加规则（只在 NTR 分段带）";
export const NTR_BLOCKS: RuleBlock[] = NTR_RULES.map((body) => ({
  id: blockIdFor("ntr:rule-v3", body),
  section: NTR_SECTION,
  title: blockTitle(body),
  body,
}));
export const DESLOP_NTR_BLOCK: RuleBlock = {
  id: "ntr:deslop-v4",
  section: "去AI化规则（去AI化步 system）",
  title: "NTR 分段去AI化附加",
  body: DESLOP_NTR_RULE,
};
export const MOANING_BLOCK: RuleBlock = {
  id: "ntr:moaning-v3",
  section: "靠后执行核对八块",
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
