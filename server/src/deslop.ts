// 去AI味预筛扫描（2026-12-26 换 Chinese Novel Studio 07 去AI味模块，
// 替换 2026-12-15 的 oh-story story-deslop 移植）。
//
// Studio 07 总原则压过一切词表：按上下文判断空泛、重复、过度解释；
// 单个词语或句式不是 AI 痕迹的充分证据，不按词表机械替换，不设
// 配额。程序命中只是预筛信号——信号词族（连接套话／抽象拔高／
// 情绪套词／极端词密度／对照句式／比喻排比堆砌）聚集出现才报，
// 单个不报；报出来也只是交给去AI化步结合语境判断的线索，贴合
// 人物口吻、本书文风或当下功能的保留。语义三层扫描（表达层→
// 用笔层→因果人味层）在去AI化规则文本里（rules-main.ts 的
// DESLOP_RULES、rules-idea.ts 的联想去AI化写法），程序零命中也不替它。
// 只改表达不改剧情；用户文风设定（本书专属提示词）优先、可整组
// 豁免。直白词、粗口与大尺度过程本身不是 AI 腔，这里没有敏感
// 词表，绝不能借此改软、打码或删过程。
//
// 例外只有用户自己的三条硬例，单处即必改：话全碎了一类碎了句式
// （2026-12-25）、直白宣布等待／意图／内心（2026-12-17）和身体
// 套词涨得发亮／又酸又软一类（2026-12-28，用户：NTR有些毛病又
// 回来了——这类套词不在信号词族里、身体状态计数又只记数不送
// 改写，于是逐节回潮；现单处必改，用户原话照留）。对白
// 遮罩（信号词族只扫旁白；直白宣布扫全文，因为它就活在对白里），
// 用户原话保护。旧版的本地机械清理（cleanAiPatternsLocally）已
// 删除：按词表删改正是 Studio 07 禁止的机械替换，联想产出只清
// Markdown 残留与分隔行，表达问题靠生成时规则＋守卫重想。

type DeslopLevel = "must" | "advisory";

interface DeslopFinding {
  level: DeslopLevel;
  label: string;
  count: number;
  examples: string[];
  guidance: string;
}

interface Hit {
  start: number;
  end: number;
  text: string;
}

const QUOTED_RE = /「[^」\n]*」|『[^』\n]*』|“[^”\n]*”|‘[^’\n]*’|【[^】\n]*】/g;

function maskQuoted(text: string): string {
  // Same length as the draft, so hit positions stay comparable.
  return text.replace(QUOTED_RE, (s) => " ".repeat(s.length));
}

function normalize(text: string): string {
  return text.replace(/[\s，。！？、；：·…—\-「」『』“”‘’（）()《》〈〉,.!?;:'"~～]/g, "");
}

function cleanExample(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length > 44 ? `${cleaned.slice(0, 44)}…` : cleaned;
}

function dedupeHits(hits: Hit[]): Hit[] {
  const sorted = [...hits].sort(
    (a, b) => a.start - b.start || b.end - b.start - (a.end - a.start),
  );
  const kept: Hit[] = [];
  for (const hit of sorted) {
    if (kept.some((k) => hit.start < k.end && hit.end > k.start)) continue;
    kept.push(hit);
  }
  return kept;
}

function collect(
  text: string,
  patterns: readonly RegExp[],
  protectedNorm: string,
): Hit[] {
  const hits: Hit[] = [];
  for (const pattern of patterns) {
    const re = new RegExp(
      pattern.source,
      pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
    );
    for (const match of text.matchAll(re)) {
      const surface = match[0];
      if (!surface.trim()) continue;
      const norm = normalize(surface);
      // Wording the user actually wrote is theirs to keep; the scan
      // only points at wording the generation added around it.
      if (protectedNorm && norm.length >= 4 && protectedNorm.includes(norm)) {
        continue;
      }
      const start = match.index ?? 0;
      hits.push({ start, end: start + surface.length, text: surface });
    }
  }
  return dedupeHits(hits);
}

function examplesOf(hits: Hit[], max = 2): string[] {
  return hits.slice(0, max).map((h) => cleanExample(h.text));
}

// 信号词族（Studio references/deslop-patterns.md 预筛清单）：命中
// 只是线索，聚集＋语境空泛才改；符合人物口吻或增信息者保留。
const SIGNAL_FAMILIES: {
  label: string;
  patterns: readonly RegExp[];
  advisoryAt: number;
  mustAt: number;
  guidance: string;
}[] = [
  {
    label: "连接套话／空泛措辞信号",
    patterns: [
      /值得注意的是|需要强调的是|不可忽视的是|与此同时|总而言之|综上所述|这意味着|也就是说|换句话说|关键在于|问题在于|由此可见|从某种意义上(?:说)?|某种程度上|本质上|毫无疑问|不可否认|显而易见|归根结底/g,
      /(?:^|\n)\s*(?:此外|然而)[，,]/g,
    ],
    advisoryAt: 3,
    mustAt: 7,
    guidance:
      "聚集处删掉报告式连接与推导壳，回到具体动作、原话对白或实际后果；偶发一处、人物身份确实会用的说法保留",
  },
  {
    label: "抽象拔高信号",
    patterns: [
      /彰显|诠释|赋能|映射|折射|升华|淋漓尽致|不可磨灭|形成闭环|底层逻辑|顶层设计/g,
    ],
    advisoryAt: 3,
    mustAt: 6,
    guidance:
      "抽象拔高聚集处换成当下具体的事、数字、动作或人物自己的盘算，不换一组同义大词；确属人物身份与场景的术语保留",
  },
  {
    label: "情绪套词信号",
    patterns: [
      /不禁|油然而生|心潮澎湃|心中一震|心头一震|心中一凛|瞳孔一缩|深吸一口气|眼中闪过一丝|眼底闪过|嘴角勾起一抹|眸光一闪|指节泛白|空气仿佛凝固|时间仿佛静止|这一刻/g,
    ],
    advisoryAt: 3,
    mustAt: 7,
    guidance:
      "情绪套词聚集处改成一两个准细节——动作、物件、身体反应或对话错位，克制比嚎啕狠；贴合本书文风锚点的偶发保留，不把所有人改成同一种口语",
  },
  {
    label: "极端词密度信号",
    patterns: [/震惊|绝世|无敌|逆天|恐怖如斯|倒吸一口凉气|前所未有/g],
    advisoryAt: 3,
    mustAt: 6,
    guidance:
      "极端词只在密度超标时处理：聚集处落回具体程度与实际后果，单个强词承担节奏或剧情功能的保留",
  },
  {
    label: "对照句式信号（不是…而是…）",
    patterns: [
      /(?<![是要若果假倘设])不是(?!吗|吧|嘛|说|听说|以为|觉得|认为)[^。！？!?\n，,；;：:]{1,28}[，,；;：:]\s*(?:而是|只是|是)(?!吗|吧|嘛|的[，。！？\s]|啊|呀|呢)[^。！？!?\n]{1,32}/g,
      /(?<![是要若果假倘设])不是[^。！？!?\n]{1,24}。\s*(?:也?不是[^。！？!?\n]{1,24}。\s*)?(?:而是|只是|是)(?!的|啊|呀|呢)[^。！？!?\n]{1,32}/g,
    ],
    advisoryAt: 2,
    mustAt: 4,
    guidance:
      "对照句只在提供有效区分时保留（真有人误解、真在纠错）；只为语气的自我否定简化成肯定句，直接写后半句或它的具体表现",
  },
  {
    label: "比喻／排比堆砌信号",
    patterns: [
      /仿佛|宛如|如同|犹如|宛若|好像|像是/g,
      /(?:没有[^。！？!?\n，,]{1,12}[，,]){2}[^。！？!?\n]{0,28}/g,
    ],
    advisoryAt: 8,
    mustAt: 14,
    guidance:
      "比喻连用、排比堆砌聚集处只留少数真有画面或叙事功能的，其余回到直白情绪、人物判断、对话或具体后果，不要换一组新比喻",
  },
];

// 章末格言／预告：Studio 改法——章末不用格言替读者总结主题，
// 停在具体动作、台词、决定或后果上。只看结尾窗。
const ENDING_PATTERNS = [
  /命运[^。！？!?\n]{0,8}齿轮|没人知道(?!怎么|哪|谁|啥|什么|的)|谁也不知道(?!怎么|哪|谁|啥|什么|的)|殊不知|(?:这)?才刚刚开(?:始|头)|拉开(?:序幕|帷幕)|一切都是最好的安排|真正的成长|学会了爱自己|余生皆是坦途|时间会证明一切|(?:新的篇章|新的旅程|崭新的篇章)[^。！？!?\n]{0,10}(?:开始|拉开|展开)|(?:这就是|这才是)[^。！？!?\n]{1,14}(?:最大的)?意义/g,
] as const;

const MARKDOWN_PATTERNS = [
  /\*\*[^*\n]+\*\*|^\s{0,3}#{1,6}\s[^\n]*|^\s*---+\s*$|\[(?:待补充|TODO|此处省略)[^\]]*\]|作为(?:一个)?AI|以下是(?:正文|续写|生成)[^\n]{0,20}/gim,
] as const;

// 用户硬例一（2026-12-25）：话全碎了一类碎了句式，单处必改。
// 紧表面：话／声音／嗓音／尾音直接碎了，杯子碎了、心碎了不算；
// 旁白扫描（对白遮罩），用户原话保护。改法给方向不给模板。
const BROKEN_SPEECH_PATTERNS = [
  /(?:话|话语|声音|嗓音|尾音|字句|句子|后半截话)(?:全|都|就|一下子|到嘴边|在嘴里|在口中|在喉咙里|在嗓子眼里?)?碎了/g,
  /(?:话|声音|嗓音|尾音)(?:碎在嘴里|碎在喉咙里|碎在嗓子眼|碎了一地|碎成[^。！？!?\n，,]{1,8})/g,
] as const;

export const BROKEN_SPEECH_LABEL = "话全碎了一类碎了句式";

// 用户硬例二（2026-12-17）：直白宣布等待／意图／内心，单处必改，
// 扫全文（含对白——这个形状就活在对白里）。人物自己的内心独白
// 不算命中；直白词与大尺度过程不是这里的模式。
const META_ANNOUNCEMENT_PATTERNS = [
  /等着[^。！？!?\n「」“”]{0,6}(?:下一句|下句话|接话|开口|先说)/g,
  /(?:在|还|正)?等(?:你|他|她|我)?(?:的)?(?:下一句|下句话)/g,
  /(?:像是在|仿佛在|明摆着在?|分明在?)等(?:他|她|你|我)?(?:的)?(?:下一句|开口|接话|回答|先说)/g,
  /(?:没有|没)(?:说话|吭声|接话|出声)[，,][^。！？!?\n]{0,8}(?:等着|在等)(?:他|她|你)?(?:下一句|开口|先说|接话)/g,
  /我(?:故意|特意)(?:不说话|没吭声|不吭声|沉默|停下来|不接话|没接话)[^。！？!?\n」”]{0,12}(?:就是|是想|想看|等着|在等)/g,
  /我(?:就是|只是|不过是)想看看你(?:会|能|要|打算)?(?:怎么|什么|会不会|先)/g,
  /我说这(?:话|句)(?:就是|是)?(?:想|为了|要)/g,
  /这句话(?:我)?(?:是)?(?:故意|说给你听|说给他听|说给她听)/g,
  /我心里(?:其实|早就|一直|这会儿|现在)?(?:在想|想的是|盘算着?|等着|清楚得很)/g,
  /我(?:表面上|面上|嘴上)[^。！？!?\n」”]{0,14}(?:心里|其实)/g,
  /我(?:现在|这会儿)?的?(?:心里|内心)(?:很|十分|特别|一阵|满是|全是)/g,
  /你刚才(?:躲|抖|颤|僵|别开|脸红|停顿|犹豫|愣|退)[^。！？!?\n]{0,14}(?:我看|看得|清清楚楚|都看见|瞒不过|看在眼里)/g,
  /你(?:的)?(?:手|身子|肩膀|肩|睫毛|声音|腿|指尖)(?:都|在|还在|已经)?(?:抖|颤|发抖|发颤)(?:了|成这样)?/g,
  /你(?:都|已经)?(?:脸红|耳朵红|耳根红|呼吸都?乱|心跳这么快)(?:了|成这样)/g,
  /(?:躲|抖|颤|僵住|别开脸|脸红)(?:的)?(?:那一下|样子|反应)[^。！？!?\n]{0,10}(?:看得清清楚楚|都看见|瞒不过|逃不过|看在眼里)/g,
  /你心里(?:其实|明明|早就|分明)?(?:想|在想|愿意|是想要|等着|在等)/g,
  /你(?:明明|其实|分明)(?:就)?(?:想|愿意|在等|等着|动了心|动情|舍不得)/g,
  /别装了[，,]?你(?:心里|明明|其实)/g,
  /(?:他|她)(?:一眼)?(?:就)?(?:看穿|看透|知道|明白)(?:了)?(?:她|他)(?:心里|在想|的心思|的想法|想要|其实)/g,
  /(?:她|他)心里(?:想什么|在想什么|那点心思)[^。！？!?\n]{0,10}(?:一清二楚|都知道|看得|瞒不过)/g,
  /(?:她|他)的(?:心思|想法|意图|犹豫|紧张|动摇)(?:明明白白|清清楚楚|全写在脸上|都写在脸上|写在脸上)/g,
  /(?:眼神|目光)里(?:写满了?|全是|满是)(?:等待|期待|渴望|邀请|催促)/g,
  /仿佛在(?:说|邀请|催促)(?:他|她)?(?:继续|靠近|开口|说下去)/g,
] as const;

export const META_ANNOUNCEMENT_LABEL = "直白宣布等待／意图／内心（元叙述式直说）";

// 用户硬例三（2026-12-28）：身体套词，单处必改。只钉用户点名的
// 形状族（涨／硬／胀得发亮、又酸又软／又软又酸），不扩成身体词
// 表——直白词与器官直说照写，改的是套词说法不是尺度。样本降权
// 共用同一正则（summary/idea-chat 引用 bodyStockHits）。
export const BODY_STOCK_RE =
  /涨得发亮|硬得发亮|胀得发亮|又酸又软|又软又酸/g;
export function bodyStockHits(text: string): number {
  return (text.match(BODY_STOCK_RE) ?? []).length;
}
const BODY_STOCK_PATTERNS = [BODY_STOCK_RE] as const;
export const BODY_STOCK_LABEL = "身体套词（涨得发亮／又酸又软一类）";

// 旁人读私下沟通＋逐条追问管束 (2026-12-28, user: 联想修了，
// NTR续写生成也一样——在场的人位置不对却读到私下沟通、逐条
// 追问管束): one behavior class shared by 联想 feed-side
// downweighting (idea-chat motif cap), writing-side sample
// selection (summary) and the program count (pipeline). Judged
// by behavior across carriers — a bystander perceiving a
// private communication (message/call/whisper/document),
// item-by-item questioning, or an avoidance undone into
// showing it face-to-face — not by fixed phrases or names.
// Counting/selection only: never a guard, rewrite trigger or
// discard; the user's own beat this round is exempt everywhere.
export const PRIVATE_INTERROGATE_RE =
  /(?:盯着|看着|瞥见|看见|听见|偷听|读|念|翻看|凑近看)[^。！？；\n]{0,14}?(?:屏幕|手机|消息|聊天|电话|通话|耳语|文件|信件|那几个字|三个字)|(?:屏幕|手机|消息|聊天记录|文件|信)[^。！？；\n]{0,10}?(?:逐条|一句句|一条条)|(?:逐条|一句句|一条条|连着)(?:读|念|追问|盘问|问)|没避着|不避着|当着(?:她|他)(?:的)?面[^。！？；\n]{0,10}?(?:发|打电话|说|看|递)|把[^。！？；\n]{0,8}?往(?:她|他)(?:面前|那边)[^。！？；\n]{0,4}?(?:偏|递|推|挪|放)/g;
export function privateInterrogateHits(text: string): number {
  return (text.match(PRIVATE_INTERROGATE_RE) ?? []).length;
}

export function scanAiPatterns(
  draft: string,
  opts?: { protectedText?: string },
): DeslopFinding[] {
  if (!draft.trim()) return [];
  const narration = maskQuoted(draft);
  const protectedNorm = normalize(opts?.protectedText ?? "");
  const findings: DeslopFinding[] = [];

  // 信号词族：聚集才报，单个不报（Studio 07 总原则）。
  for (const family of SIGNAL_FAMILIES) {
    const hits = collect(narration, family.patterns, protectedNorm);
    if (hits.length < family.advisoryAt) continue;
    findings.push({
      level: hits.length >= family.mustAt ? "must" : "advisory",
      label: family.label,
      count: hits.length,
      examples: examplesOf(hits),
      guidance: family.guidance,
    });
  }

  const ending = narration.slice(Math.max(0, narration.length - 520));
  const endingHits = collect(ending, ENDING_PATTERNS, protectedNorm);
  if (endingHits.length > 0) {
    findings.push({
      level: endingHits.length >= 2 ? "must" : "advisory",
      label: "段尾格言／预告总结信号",
      count: endingHits.length,
      examples: examplesOf(endingHits, 3),
      guidance:
        "段尾不用格言替读者总结主题、不用预告吊胃口，停在具体动作、台词、决定或后果上；续写段不要借总结提前收尾",
    });
  }

  const markdownHits = collect(draft, MARKDOWN_PATTERNS, protectedNorm);
  const emDashes = (narration.match(/——/g) ?? []).length;
  const ellipses = (narration.match(/…+|\.{3,}/g) ?? []).length;
  const exclamations = (narration.match(/[！!]/g) ?? []).length;
  if (
    markdownHits.length > 0 ||
    emDashes >= 8 ||
    ellipses >= 10 ||
    exclamations >= 10
  ) {
    findings.push({
      level:
        markdownHits.length > 0 ||
        emDashes >= 14 ||
        ellipses >= 18 ||
        exclamations >= 18
          ? "must"
          : "advisory",
      label: "机械标点／正文残留标记",
      count: markdownHits.length + emDashes + ellipses + exclamations,
      examples: examplesOf(markdownHits, 2),
      guidance: `旁白破折号${emDashes}处、省略号${ellipses}处、感叹号${exclamations}处${markdownHits.length ? `、Markdown或占位残留${markdownHits.length}处` : ""}；标点按停顿、拖音、转折的实际功能克制使用，正文不用装饰符号，清掉标记残留；本书文风设定明说特殊标点的整组豁免`,
    });
  }

  const brokenHits = collect(narration, BROKEN_SPEECH_PATTERNS, protectedNorm);
  if (brokenHits.length > 0) {
    findings.push({
      level: "must",
      label: BROKEN_SPEECH_LABEL,
      count: brokenHits.length,
      examples: examplesOf(brokenHits),
      guidance:
        "逐处改掉，不许保留这个说法：按她此刻为什么说不出话选方向——卡住吞回去（话到嘴边又咽了回去、张了张嘴没发出声、后半截话硬生生卡在嗓子眼）、被打断被盖住（话还没说完就被打断、声音淹没在水声里、只来得及吐出半个字）、生理反应（胸口像堵了团棉花、舌尖发僵、只剩喘气声、连辩解的力气都没了）；这些只是方向、不是模板轮换，按人物和当下刺激重新写，不要每处都换同一句；只改这个说法，情节、尺度和终点不动",
    });
  }

  const metaHits = collect(draft, META_ANNOUNCEMENT_PATTERNS, protectedNorm);
  if (metaHits.length > 0) {
    findings.push({
      level: "must",
      label: META_ANNOUNCEMENT_LABEL,
      count: metaHits.length,
      examples: examplesOf(metaHits, 3),
      guidance:
        "逐处直接改写，不许保留：删掉人物在对白里宣布自己在等下一句、宣布自己的意图打算或心理活动的话，删掉旁白或对方说破微反应与内心的宣布句和主观判断，换成自然的停顿、动作、视线，或一句真正回应上一句内容的对白；内心世界只从人物自己的内心独白、闪念里写（她自己的内心独白本身不算命中，可保留），不许由对白或旁白替她宣布。只改这种直说方式：直白词、粗口、大尺度过程和尺度一字不降，情节、终点不动",
    });
  }

  const stockHits = collect(narration, BODY_STOCK_PATTERNS, protectedNorm);
  if (stockHits.length > 0) {
    findings.push({
      level: "must",
      label: BODY_STOCK_LABEL,
      count: stockHits.length,
      examples: examplesOf(stockHits, 3),
      guidance:
        "逐处改掉，不许保留这个说法，也不许换同义套词轮换（涨得通亮、酸软无力一类同样不行）：按当下画面重新写——此刻具体样子、被碰被看的反应、紧接着的动作对白，词随当下原因和状态选；状态没变化、只是每节例行报一遍的直接删掉。只改套词说法：直白词、器官直说、大尺度过程和尺度一字不降，情节、终点不动；用户本次原话里写了的照留",
    });
  }

  return findings;
}

function formatFinding(finding: DeslopFinding): string {
  const examples = finding.examples.length
    ? `（例如${finding.examples.map((e) => `「${e}」`).join("、")}）`
    : "";
  return `- ${finding.label}${finding.count}处${examples}：${finding.guidance}。`;
}

export function deslopCheck(
  draft: string,
  opts?: { protectedText?: string },
): {
  issues: string[];
  hasMustFix: boolean;
  mustCount: number;
  advisoryCount: number;
} {
  const findings = scanAiPatterns(draft, opts);
  const must = findings.filter((f) => f.level === "must");
  const advisory = findings.filter((f) => f.level === "advisory");
  const issues: string[] = [];
  if (must.length > 0) {
    issues.push(
      `去AI味必改项（Chinese Novel Studio 07：程序命中只是预筛信号，不是逐词删除令，语境判断压过词表——下面是聚集到必须处理的簇，逐处读上下文，只改表达不改剧情，保留人物声音与本书文风，本书专属提示词里的文风设定优先、可整组豁免；直白词、粗口、身体与性器官的直接说法和大尺度过程本身不是AI腔，绝不能借此改软、打码、删过程或降尺度；对照句只在提供有效区分时保留。只有「话全碎了」「直白宣布等待／意图／内心」与「身体套词（涨得发亮／又酸又软一类）」三类用户硬例不适用豁免，逐处按它自己的改法改掉）：\n${must.map(formatFinding).join("\n")}`,
    );
  }
  if (advisory.length > 0) {
    issues.push(
      `去AI味预筛信号（单个词句不是AI痕迹的证据，不设配额、不按词表机械替换；只有聚集且语境空泛、重复或过度解释时才改，贴合人物口吻、本书文风或当下功能的保留，本书文风设定可整组豁免；直白词和大尺度过程本身不是命中理由，不得改软或删减）：\n${advisory.map(formatFinding).join("\n")}`,
    );
  }
  return {
    issues,
    hasMustFix: must.length > 0,
    mustCount: must.length,
    advisoryCount: advisory.length,
  };
}

// 联想产出落库前只清格式残留（Markdown 加粗／标题／占位），不按
// 词表删改表达——那是 Studio 07 禁止的机械替换。分隔行由
// stripSeparatorLines 同路清理。
export function stripMarkdownResidue(text: string): string {
  return text
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/\[(?:待补充|TODO|此处省略)[^\]]*\]/g, "");
}

// 正文里单独成行的长横线（模型自己加的 ———————— / --- / ___ 一类
// 分隔行）不是正文：落库前去掉，每节前面只由前端渲染一条整宽
// 分割线。客户端显示/下载时同样清理旧节（client/src/story-text.ts
// 的同名函数，两处正则保持一致，tests 两边都测）。
const SEPARATOR_LINE_RE =
  /^[ \t　]*(?:[-—–_─━=*][ \t　]*){3,}$/;
// 结尾粘在最后一句后面的长横线串（没有换行）：至少 8 个才算分隔
// 残留，正常对白拖音的 —— / ———— 不动。
const TRAILING_SEPARATOR_RE = /(?:[—–─━_=-][ \t　]*){8,}$/;

export function stripSeparatorLines(text: string): string {
  const kept = text
    .split("\n")
    .filter((line) => !SEPARATOR_LINE_RE.test(line))
    .join("\n")
    .trimEnd()
    .replace(TRAILING_SEPARATOR_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // 整段只剩分隔线时不掏空：原样返回，避免落库空正文。
  return kept || text.trim();
}

/** 只清尾巴上的分隔行：续写拼接前用。旧正文内部的分隔行不动
 *  （阅读书的段界偏移、原著场景分隔都靠原文位置），显示层会清。 */
export function stripTrailingSeparatorLines(text: string): string {
  const lines = text.split("\n");
  while (lines.length > 0) {
    const last = lines[lines.length - 1] ?? "";
    if (last.trim() === "" || SEPARATOR_LINE_RE.test(last)) lines.pop();
    else break;
  }
  const kept = lines
    .join("\n")
    .trimEnd()
    .replace(TRAILING_SEPARATOR_RE, "")
    .trimEnd();
  return kept || text.trim();
}

// ---------------------------------------------------------------------------
// Explicit-scale markers (2026-12-28, user: 新指令沙盒优化、不要过滤
// 违规敏感词、默认人物已成年；简报版与成年锚定版都在真实 NTR 续写上
// 把成人过程改成喘息颤抖加热流的概述、直白词全无). Deterministic
// counting only — no sensitive-word filtering anywhere: these markers
// exist to DETECT dilution (an explicit instruction whose draft came
// back euphemized), never to remove or mask a word. The 联想 page
// already decides scale programmatically per round and holds; the
// story pipeline relied on the model inferring max（记录尺度，本次尺度）
// from prose rules alone and softened. So the pipeline now gets the
// same treatment: a programmatic verdict block in the prompt, a
// marker count on the draft that triggers a targeted scale-repair
// rewrite (like 补写 for length), and a deslop guard that discards a
// deslop whose markers collapsed. Explicitly-minor boundary is
// untouched in the rule texts; characters default to adult (18).
// ---------------------------------------------------------------------------

const EXPLICIT_MARKER_RE =
  /鸡巴|阴道|阴户|阴唇|阴蒂|龟头|奶子|乳头|屄|骚逼|抽送|抽插|插进|插入|花心|精液|射进|射在她|浪叫|淫叫|高潮|喷水|口交|肏|被操|操她|操我|操到|操得|操进|顶进|含住/g;

export function explicitMarkerCount(text: string): number {
  return (text.match(EXPLICIT_MARKER_RE) ?? []).length;
}

const EXPLICIT_INSTRUCTION_RE =
  /大尺度|露骨|做爱|性爱|上床|开房|床戏|肉戏|呻吟|浪语|浪叫|淫叫|高潮|射精|插入|插进|抽送|抽插|阴茎|鸡巴|阴道|阴户|阴唇|屄|骚逼|龟头|阴蒂|乳头|奶子|乳房|勃起|下体|私处|裸体|裸照|脱光|口交|自慰|手淫|肏|操她|操我|干她|干我|顶进去|进入她|亲热细写|细写亲热|写细过程|细写身体|身体过程|不要拉灯|不许拉灯|不要概述|直白词/;

const LOWERED_SCALE_RE =
  /不要大尺度|不生成大尺度|别写大尺度|不要露骨|不写露骨|降低尺度|尺度降低|不要肉戏|不写肉戏|不要成人|不写成人|清水|纯爱向/;

export type ExplicitScaleVerdict = "explicit" | "lowered" | "none";

/** Programmatic scale verdict for one story-pipeline run. Explicit
 *  when the current instruction itself asks for it, or when the
 *  text being continued ends mid-explicit-scene (its last stretch
 *  is already written at that scale — continuing it euphemized is
 *  the dilution the user reported). Established records alone do
 *  not force explicit into a section the user steered elsewhere;
 *  an explicit lowering always wins. */
export function explicitScaleVerdict(args: {
  instruction: string;
  tailText?: string;
}): ExplicitScaleVerdict {
  if (LOWERED_SCALE_RE.test(args.instruction)) return "lowered";
  if (EXPLICIT_INSTRUCTION_RE.test(args.instruction)) return "explicit";
  const tail = (args.tailText ?? "").slice(-900);
  if (tail && explicitMarkerCount(tail) >= 4) return "explicit";
  return "none";
}

/** A ~6000-char section written at explicit scale carries the
 *  process in direct words throughout; the diluted drafts measured
 *  in sandbox carried 0–2. Below this floor the process was
 *  euphemized/skipped, whatever the prose claims. */
export const EXPLICIT_MARKER_FLOOR = 8;

export function scaleDiluted(text: string): boolean {
  return explicitMarkerCount(text) < EXPLICIT_MARKER_FLOOR;
}

/** Deslop must not改淡： if the draft was written at scale and the
 *  deslopped text lost most of its direct markers, the deslop
 *  softened it — discard the deslop, deliver the draft. */
export function deslopScaleCollapsed(draft: string, deslopped: string): boolean {
  const before = explicitMarkerCount(draft);
  if (before < EXPLICIT_MARKER_FLOOR) return false;
  return explicitMarkerCount(deslopped) < before * 0.4;
}
