// Character-name extraction for one imported book: a fast rules pass over the stored full text proposes candidates, then a batched model check keeps only real characters (merging short forms and aliases, completing truncated ones). Names are retrieval keys only — no cards, no profiles.
// Split out of the former single-file actions.ts (mechanical move,
// no logic change). See MODULES.md at the artifact root for the map.

import { z, type Ctx } from "@hatch/space-sdk";
import { countOccurrences } from "./retrieval";
// ---------------------------------------------------------------------------
// Character-NAME extraction (names only — no cards, no profiles), in
// two steps. Step 1 is one fast rules pass over the stored text at
// import time (and a one-time backfill on open for older books):
// dialogue attribution （沈清辞说道）, vocatives inside dialogue
// (「清辞，你…」), name-before-title address （林晚舟师姐）, and a
// surname scan produce CANDIDATES ranked by occurrence count. Rules
// alone over-collect — the surname scan sweeps in ordinary words
// （缓缓/关系/高贵…) and truncated or short forms （李青 for 李青檀，
// 君怡 for 林君怡）. Step 2 is the model check: the candidates,
// each with a few of its actual contexts from the text, go to the
// model in parallel batches; it keeps only real characters
// (full names, fixed nicknames, surname-plus-title supporting
// cast), merges short forms and aliases into full names, and
// completes truncated ones from context.
// Those are the ONLY model calls in name handling — no learning pass,
// no character cards come back. If the check fails, the rules-only
// list stays in place and the UI offers a retry. The result is only
// a list of retrieval keys; generation still works purely from the
// original passages.
// ---------------------------------------------------------------------------

// Words that surface from the patterns but are never character names.
const NAME_STOPWORDS = new Set([
"自己","什么","怎么","为什么","因为","所以","但是","可是","如果","已经",
"还是","就是","不是","没有","知道","觉得","看着","听着","想着","一声",
"一眼","一下","一阵","一股","一片","一个","两个","时候","地方","东西",
"事情","样子","声音","眼睛","脸上","身上","心里","手里","口中","眼中",
"心中","面前","身后","身边","房间","门口","床上","地上","众人","大家",
"所有人","其他人","对方","彼此","双方","另一方","本人","此人","那人",
"这人","来人","路人","客人","主人","男人","女人","少年","少女","青年",
"老者","老人","孩子","小孩","姑娘","公子","小姐","夫人","老爷","少爷",
"丫鬟","侍女","护卫","弟子","长老","掌门","宗主","师父","师兄","师姐",
"师弟","师妹","前辈","晚辈","大人","陛下","殿下","王爷","皇子","公主",
"声音里","眼神","表情","语气","动作","身影","背影","脚步","呼吸","心跳",
"刚才","现在","今天","明天","昨天","晚上","早上","夜里","白天","当初",
"后来","之前","之后","以前","从前","如今","此时","那时","这时","突然",
"忽然","终于","竟然","居然","显然","明显","自然","当然","果然","原来",
"其实","或许","也许","大概","可能","应该","必须","需要","愿意","希望",
"开始","继续","准备","打算","决定","发现","听见","看见","闻到","感到",
// Frequent ordinary words the surname scan mistakes for names
// (surname char + common morpheme), plus adverb fragments the
// dialogue patterns catch （缓缓说道 / 微微一笑道）.
"毕竟","许多","许久","任何","任由","周围","尤其","关系","清晰","舒服",
"舒爽","左右","辛苦","多谢","张开","包裹","雪白","风情","高潮","高贵",
"黄文","阳具","万兽","娘亲","马车","王八","高高","缓缓","淡淡","冷冷",
"轻轻","深深","浅浅","静静","默默","慢慢","渐渐","狠狠","紧紧","悄悄",
"偷偷","微微一","左一右","娇喘吁吁","包围","包住",
"马上","高声","高兴","高大","高远","高空","高处","高山",
"张口","张嘴","张望","王道","王法","王朝","王国","王城","王宫",
"王府","王座","王位","许愿","许多人","任命","任务","任何人","任何事",
"周身","周遭","林中","林间","林下","林外","林里","林子","林木","林地",
"江上","江中","江边","江面","江水","江风","江南","江北","江东","江西",
"苏醒","陆续","陆地","陆上",
"白天","白夜","白日","白白","白光","白雾","白烟","白气","白影",
"黑衣人","黑影","黑雾","黑气","黑夜","黑光",
"安静","安稳","安全","安然","安慰","安抚","安顿","安睡","安息","安好",
"安宁","安详","安逸","安心","安身","安排","安插","安放","安营","安家",
"秦岭","秦川","秦地","秦国","秦朝","秦代","秦时","秦汉","秦皇",
"秦王","秦军","秦兵","秦人",
"谢意","谢礼","谢宴","谢幕","谢绝","谢客","谢恩","谢罪","谢过","谢了",
"言语","言辞","言行","言谈","言说","言下","言外","言罢","言毕",
"墨迹","墨水","墨色","墨黑","墨绿","墨蓝","墨香","墨宝","墨汁","墨痕",
// Common adverbs / conjunctions / generic person words the wider
// dialogue and nickname patterns surface （不过，… / 那个蒋 /
// 中年男人）. Specific people are never these words alone.
"不过","有些","那个","然后","一边","立刻","不知道","那么","故意","赶紧",
"既然","简直","回答","解释","教训","不错","有人","多少","回来","高手","有点",
"老子","清楚","不禁","忍不住","主动","简单","放心","直接","认真","无奈","朋友",
"美女","同学","流氓","一起","不好","难道","只要","年轻","不用","相信","第一",
"小子","那些","只好","开口","可以","一脸","这种","这个","这些","这里","那里",
"哪里","这么","站起身","拿出手机","点点头","摇摇头","摆摆手","眯起眼睛","皱起眉头",
"瞪大眼睛","撇撇嘴","自言自语","异口同声","面无表情","气急败坏","顿时","虽然","十分",
"明白","喜欢","真气","女子","男子","大笑","坏笑","冷笑","微笑","淫笑","浅笑",
"先生","女士","老师","学生","兄弟","姐妹","父母","妈妈","爸爸","哥哥","姐姐",
"弟弟","妹妹","叔叔","阿姨","爷爷","奶奶","老婆","老公","妻子","丈夫","儿子","女儿",
"小伙","小伙子","小姑娘","小女孩","年轻人","中年人","中年男人","中年女人","老年人",
"服务员","工作人员","女服务员","司机","秘书","助理","经理","老板","主任","局长",
"市长","队长","导演","警官","教授","校长","院长","律师","医生","大夫","帮主","门主",
"堂主","团长","董事长","副局长","副市长","副主任","执行制作","警察","士兵","军官",
"身子","日子","案子","面子","肚子","胆子","辈子","车子","椅子","裙子","裤子","鞋子",
"帽子","鼻子","脖子","脑子","房子","桌子","盘子","箱子","屋子","院子","轿子","珠子",
"竹子","叶子","果子","种子","石子","沙子","银子","金子","奶子","婊子","仙子","娘子",
"武学","包厢","舞会","证据","厉害","严肃","平静","当即","兴奋","疑惑","皱眉","大声",
"小声","低声","轻声","冷声","沉声","柔声","朗声","高声","齐声","惊声","娇声","媚声",
]);

// Particles, pronouns and conjunctions that never occur inside a
// name. This list is deliberately short: the old version also banned
// 问/如/又/心/眼/里/之/正/中/时/力/道/笑/望/闻/知/见/有/无/向/将/来/
// 回/手/人 and more, which silently erased real characters before
// the model ever saw them （东方问天 / 东方如梦 / 宫又雪 / 黑背心 /
// 苏万里）. Fragments those chars let through are the model check's
// job to remove.
const NAME_BAD_CHARS = new Set([
"的","了","着","得","地","是","就","在","也","都","还","便","才","却","已",
"被","把","让","给","从","对","跟","和","与","及","或","而","但","他","她",
"它","我","你","您","这","哪","谁","什","怎","因","所","没","啊","呢","吧",
"吗","呀","啦","嗯","哦","哈","嘛","们","乎","矣","焉","哉",
]);

const SURNAMES = [
"欧阳","上官","司马","诸葛","夏侯","皇甫","慕容","南宫","独孤","令狐",
"司徒","尉迟","长孙","宇文","轩辕","纳兰","赫连","公孙","西门","东方",
"王","李","张","刘","陈","杨","黄","赵","吴","周","徐","孙","胡","朱",
"高","林","何","郭","马","罗","梁","宋","郑","谢","韩","唐","冯","于",
"董","萧","程","曹","袁","邓","许","傅","沈","曾","彭","吕","苏","卢",
"蒋","蔡","贾","丁","魏","薛","叶","阎","余","潘","杜","戴","夏","钟",
"汪","田","任","姜","范","方","石","姚","谭","廖","邹","熊","金","陆",
"郝","孔","白","崔","康","毛","邱","秦","江","史","顾","侯","邵","孟",
"龙","万","段","钱","汤","尹","黎","易","常","武","莫","贺","赖","龚",
"文","庞","樊","兰","殷","施","陶","洪","翟","安","颜","倪","严","牛",
"温","芦","季","俞","章","鲁","葛","伍","申","尤","毕","聂","焦","向",
"柳","邢","路","岳","齐","梅","庄","辛","管","祝","左","涂","谷","祁",
"舒","耿","牟","卜","詹","关","苗","凌","费","纪","靳","盛","童","欧",
"甄","项","曲","成","游","阳","裴","席","卫","查","屈","鲍","覃","霍",
"翁","隋","植","甘","景","薄","单","包","司","柏","宁","柯","阮","桂",
"闵","楚","裴","燕","卫","柳","温","薛","白","宁","安","苏","秦","江",
"顾","沈","陆","萧","叶","林","夏","唐","宋","云","风","月","星","雪",
"霜","洛","沐","言","墨","寒","清","浅","锦","弦","笙",
// Surnames the first list missed — 宫 alone hid a whole family
// （宫又雪 / 宫梅宝 / 宫盛） in a real book.
"宫","花","蓝","仇","勾","敖","融","冷","阚","那","简","饶","毋","沙","养",
"鞠","须","丰","巢","蒯","荆","竺","权","逯","盖","益","桓","公","帅","缑",
"亢","琴","商","佘","佴","伯","赏","哈","谯","笪","佟",
];

export function isPlausibleName(name: string): boolean {
if (name.length < 2 || name.length > 6) return false;
if (!/^[一-鿿]+$/.test(name)) return false;
if (NAME_STOPWORDS.has(name)) return false;
// Doubled two-char words are adverbs/fragments （缓缓/高高/深深）, not names.
if (name.length === 2 && name[0] === name[1]) return false;
for (const ch of name) if (NAME_BAD_CHARS.has(ch)) return false;
// Demonstrative / quantifier edges are sentence fragments （那个蒋 /
// 牛庆一 / 小云一）, but a two-char name may still end in 一 （林一）.
if ("那有不一些个名种样".includes(name[0] ?? "")) return false;
if (
name.length >= 3 &&
"一不有那这些个名种样".includes(name[name.length - 1] ?? "")
) {
return false;
}
return true;
}

// Upper bound on candidates sent to the model check. The old cap of
// 140, ranked by raw frequency, crowded minor characters out behind
// high-frequency noise; the check now runs in parallel batches, so
// recall can come first.
export const NAME_CANDIDATE_CAP = 600;

// Adverbs / manner phrases that sit between a speaker and the speech
// verb （李飞洋突然道 / 潘小云一脸认真地说道）. Naming them in the
// pattern keeps them out of the captured name instead of producing
// fragments like 飞洋突然.
const SPEECH_ADVERBS =
"突然|立刻|连忙|赶紧|淡淡|故意|继续|主动|缓缓|狠狠|认真|平静|无奈|不禁|终于|随即|当即|只好|直接|兴奋|疑惑|恭敬|冷冷|咬牙|皱眉|点头|摇头|微笑|苦笑|冷笑|大声|小声|低声|轻声|沉声|笑着|惊讶|诧异|警告|解释|提醒|回答|开口|接着|补充|反问|追问|严肃|客气|愤怒|生气|高兴|开心|难过|伤心|害怕|紧张|慌张|焦急|急忙|匆忙|从容|镇定|冷静|沉着|果断|坚定|犹豫|迟疑|试探|小心|谨慎|大胆|爽快|干脆|利落|迅速|飞快|慢慢|渐渐|轻轻|重重|深深|浅浅|静静|默默|悄悄|偷偷|紧紧|死死|牢牢|稳稳|恶狠狠|笑嘻嘻|笑眯眯|忍不住|不由得|情不自禁|下意识|一边|一脸[一-鿿]{2}|有些[一-鿿]{2}|撇撇嘴|摇摇头|点点头|摆摆手|眯起眼睛|皱起眉头|瞪大眼睛|咬着牙|皱着眉|点着头|摇着头";

// How often a candidate sits in a person-like spot: followed by a
// speech/action verb or punctuation, or preceded by punctuation or
// a preposition that takes a person as its object. Ordinary words
// swept in by the surname scan rarely do either.
function personContextHits(text: string, name: string): number {
let hits = 0;
let total = 0;
let i = text.indexOf(name);
while (i >= 0 && total < 80) {
total++;
const next = text[i + name.length] ?? "";
const prev = i > 0 ? (text[i - 1] ?? "") : "";
if (
"说笑道问答喊叫叹看走站坐点头摇皱瞪冲转伸抬举挥拍打踢抓推拉抱的，。；：！？".includes(
next,
) ||
"「“『，,。；：、！？\n 对冲向跟和把被让叫给为与".includes(prev)
) {
hits++;
}
i = text.indexOf(name, i + name.length);
}
return hits;
}

export function extractNameCandidates(
text: string,
): { name: string; freq: number}[] {
if (!text) return [];
// Strong signals come from dialogue attribution / vocatives /
// titles / explicit introductions; the surname and nickname scans
// alone are weak (they also match ordinary words like 高潮）, so
// their candidates must also sit in person-like contexts. Recall
// comes first here — the model check is what removes noise, and a
// character the rules never propose can never be recovered by it.
// That was the old failure: a blanket bad-char list （问/如/又/心/
// 里…), a surname list without 宫/花/蓝…, ancient-only titles, no
// nickname patterns, a weak-scan frequency bar of 32 on a 450k-char
// book, and a 140-candidate cap together kept 东方问天 / 宫梅宝 /
// 二妹 / 花斑 / 阿云 / 王队 / 小卡 and more out of the list entirely.
const strong = new Map<string, number>();
const weak = new Map<string, number>();
const bumpInto =
(map: Map<string, number>) =>
(name: string, w: number) => {
if (!isPlausibleName(name)) return;
map.set(name, (map.get(name) ?? 0) + w);
};
const bump = bumpInto(strong);
const bumpWeak = bumpInto(weak);
const scan = (re: RegExp, w: number) => {
for (const m of text.matchAll(re)) {
if (m[1]) bump(m[1], w);
}
};
// 对话归属：名字 + （副词）+ 说道/笑道/问道/道/说…，引号在前
// （络腮胡问道。）和在后（李飞洋道：“…”）两种写法都算。
scan(
new RegExp(
`([一-鿿]{2,4}?)(?:${SPEECH_ADVERBS})*(?:说道|笑道|问道|答道|喊道|叫道|叹道|怒道|提醒道|回答道|开口道|低声道|沉声道|轻声道|冷笑道|苦笑道|微笑道|道|说|问|答|喊|叫)(?=[：:「“『"，,。])`,
"g",
),
3,
);
// 对话内的称呼：引号开头「名字，你…」— also how nicknames with
// no surname and no speech verb （袋鼠 / 络腮胡） surface.
scan(/[「“『"]([一-鿿]{2,4}?)[，,！？]/g, 2);
// 名字 + 古代/亲属称谓：X师姐 / X师父 / X公子 / X姑娘…
scan(
/([一-鿿]{2,4}?)(?:师兄|师姐|师弟|师妹|师父|师叔|师伯|师祖|前辈|晚辈|哥哥|姐姐|弟弟|妹妹|公子|姑娘|小姐|夫人|少爷|大人|陛下|殿下|王爷|皇子|公主|长老|掌门|宗主)/g,
2,
);
// 明说名字：名叫X / 外号叫X / 全名叫X / 她叫X / 人称X…
scan(
/(?:名叫|叫做|外号叫|全名叫|她叫|他叫|名为|名字叫|人称|绰号|外号是|外号|叫作|唤作)([一-鿿]{2,6}?)(?=[，。；：、！？\s”」])/g,
6,
);
// 姓氏 + 职务/称谓，整个称呼作候选：罗市长 / 王队长 / 杨主任 /
// 孙队长 / 胡教官 — modern books carry whole supporting casts
// under forms like these, often with no full name anywhere.
const singles = SURNAMES.filter((s) => s.length === 1).join("");
const compounds = SURNAMES.filter((s) => s.length === 2).join("|");
scan(
new RegExp(
`((?:${compounds}|[${singles}])(?:董事长|副局长|副市长|副主任|副帮主|主任|局长|市长|队长|老师|导演|老板|警官|教授|校长|院长|经理|秘书|助理|律师|医生|大夫|帮主|门主|堂主|先生|小姐|夫人|太太|叔叔|阿姨|爷爷|奶奶|哥哥|姐姐|弟弟|妹妹|师父|师兄|师姐|长老|掌门|宗主|公子|姑娘|少爷|大人|王爷|公主|皇子|团长|连长|营长|处长|科长|厅长|部长|省长|县长|会长|社长|馆长|厂长|行长|所长|站长|班长|组长|老先生|老太太|教官|总|少|队|导|局|哥|姐|弟|妹|叔|姨|爷|奶))`,
"g",
),
2,
);
// 排行称呼：二妹 / 三弟 / 四姐…
scan(/([一二三四五六七八九][妹弟姐哥娘爷叔姨])/g, 2);
// 外国人名译名：亚莉克希亚 / 阿尔弗雷德 — longer than any Chinese
// name, so the length-capped patterns above never propose them.
scan(
/([阿亚莉克希尔弗雷德斯塔尼科维奇夫基娅娜莎拉玛丽安贝尔卡洛胡佩罗路易费南多冈萨德里格马丁内加西桑切戈麦迪莫诺穆奥瓦梅隆索古铁纳托明巴克斯利莱特加斯特蒂比林伊莱努涅加托蒂略萨格普列门鲁]{4,7})/g,
3,
);
// 外号/固定称呼的弱扫描：阿云 / 小卡 / 老潘 / 大壮、浩子、
// 黑背心 / 粉眼镜 / 黄毛这类以特征叫人的人物。
for (const m of text.matchAll(/([阿小老大][一-鿿]{1,2})/g)) {
const n = m[1] ?? "";
bumpWeak(n.slice(0, 2), 1);
if (n.length === 3) bumpWeak(n, 1);
}
for (const m of text.matchAll(/([一-鿿]子)/g)) {
if (m[1]) bumpWeak(m[1], 1);
}
for (const m of text.matchAll(/([黑粉红黄绿蓝紫白灰金][一-鿿]{2})/g)) {
if (m[1]) bumpWeak(m[1], 1);
}
// 姓氏扫描：常见姓氏 + 1~2 字，两种长度都记信号，后面按出现频次定型。
const surnameRe = new RegExp(`(${SURNAMES.join("|")})([一-鿿]{1,2})`, "g");
for (const m of text.matchAll(surnameRe)) {
const surname = m[1] ?? "";
const rest = m[2] ?? "";
if (rest.length >= 1) bumpWeak(surname + rest.slice(0, 1), 1);
if (rest.length >= 2) bumpWeak(surname + rest, 1);
}
// Thresholds stay low on purpose: a supporting character in a long
// book may appear only a handful of times （苏万里 6 次 / 黄锐 10
// 次）, and the model check — not a frequency bar — decides who is
// a person.
const strongMinFreq = text.length < 80000 ? 2 : 3;
const weakMinFreq = text.length < 80000 ? 3 : 6;
const counted = new Map<string, number>();
for (const [name, w] of strong) {
if (w < 3) continue;
const freq = countOccurrences(text, name);
if (freq >= strongMinFreq) counted.set(name, freq);
}
for (const [name, w] of weak) {
if (counted.has(name) || w < 4) continue;
const freq = countOccurrences(text, name);
if (freq < weakMinFreq) continue;
if (personContextHits(text, name) >= 2) counted.set(name, freq);
}
const list = [...counted.entries()].map(([name, freq]) => ({ name, freq}));
// Substring pruning before the check, affix-aware so it can never
// eat a real name the way a plain frequency rule would （东方问天
// must survive 东方）: a short form that mostly occurs inside a
// longer candidate merges into it （李飞 → 李飞洋， 又雪 → 宫又雪）;
// a longer form is dropped only when it is a known candidate plus
// a speech/title suffix or a preposition prefix （李飞洋说 /
// 东方小姐 / 向李飞洋）, or one extra char on a very frequent
// candidate at a tenth of its frequency （牛庆心 / 萧飞嘿）.
const suffixes = [
"说道","说","道","问","答","笑","看","走","站","坐","点","摇","皱",
"瞪","冲","转","小姐","同学","先生","姑娘","公子","夫人","少爷",
"大人","校花","女侠","大美女","美女","学弟","学长","一伙","等人",
"她们","他们",
];
const prefixes = [
"向","对","冲","跟","和","把","被","让","叫","给","为","与","看",
"听","见","找","等","陪","送","接","带","扶","拉","推","抱","亲",
"打","骂","劝","求","帮","替","开","准","到","着","了","的",
];
const drop = new Set<string>();
for (const a of list) {
for (const b of list) {
if (a.name.length >= b.name.length || !b.name.includes(a.name)) continue;
if (a.freq <= b.freq * 1.2) {
drop.add(a.name);
} else if (
b.name.startsWith(a.name) &&
suffixes.includes(b.name.slice(a.name.length))
) {
drop.add(b.name);
} else if (
b.name.endsWith(a.name) &&
prefixes.includes(b.name.slice(0, b.name.length - a.name.length))
) {
drop.add(b.name);
} else if (
b.name.length === a.name.length + 1 &&
a.freq >= 100 &&
b.freq <= a.freq * 0.1
) {
drop.add(b.name);
}
}
}
return list
.filter((c) => !drop.has(c.name))
.sort((a, b) => b.freq - a.freq || b.name.length - a.name.length)
.slice(0, NAME_CANDIDATE_CAP);
}

// Form dedupe over a counted candidate list: 君怡 vs 林君怡 — a short
// form that mostly occurs as part of the full name merges into the
// full name; a short form the text also uses independently a lot
// stays as its own entry. standalone(name) = occurrences not covered
// by a longer candidate. The cap is generous for a model-verified
// list (a long book's real cast runs well past the old 60); the
// rules-only fallback passes a smaller one.
export function dedupeNameForms(
counted: { name: string; freq: number}[],
cap = 200,
): { name: string; freq: number}[] {
const standaloneOf = (c: { name: string; freq: number}): number => {
let covered = 0;
for (const o of counted) {
if (o.name.length > c.name.length && o.name.includes(c.name)) {
covered += o.freq;
}
}
return Math.max(0, c.freq - covered);
};
const kept: { name: string; freq: number}[] = [];
for (const c of counted) {
let dominated = false;
for (let i = 0; i < kept.length; i++) {
const k = kept[i];
if (!k) continue;
const related =
k.name.startsWith(c.name) ||
c.name.startsWith(k.name) ||
k.name.endsWith(c.name) ||
c.name.endsWith(k.name);
if (!related) continue;
if (c.name.length < k.name.length) {
// c is the short form of an already-kept longer name.
if (standaloneOf(c) < k.freq * 0.4) dominated = true;
} else if (c.name.length > k.name.length) {
// c is the full form; the kept short form merges into it when
// the short form is rarely used on its own.
if (standaloneOf(k) < c.freq * 0.4) {
kept.splice(i, 1);
i--;
} else if (k.freq >= c.freq * 0.6) {
dominated = true;
}
} else if (k.freq >= c.freq * 0.6) {
dominated = true;
}
if (dominated) break;
}
if (!dominated) kept.push(c);
if (kept.length >= cap) break;
}
return kept;
}

// Rules-only extraction (the fallback when the model check cannot
// run): candidates + form dedupe, no reading of the text.
export function extractNames(text: string): { name: string; freq: number}[] {
return dedupeNameForms(extractNameCandidates(text), 60);
}

// A few real contexts of one candidate in the text, so the model
// check judges from the original writing instead of guessing.
function nameContexts(text: string, name: string, max = 3): string[] {
const out: string[] = [];
let i = text.indexOf(name);
let guard = 0;
while (i >= 0 && out.length < max && guard < 60) {
guard++;
const start = Math.max(0, i - 24);
const end = Math.min(text.length, i + name.length + 24);
const snip = text.slice(start, end).replace(/\s+/g, " ").trim();
if (snip && !out.includes(snip)) out.push(snip);
i = text.indexOf(name, i + name.length);
}
return out;
}

const NameCheckSchema = z.object({
results: z.array(
z.object({
candidate: z.string(),
verdict: z.enum(["name", "not_name", "corrected"]),
canonical: z.string().default(""),
}),
),
});

// Step 2 of name extraction: the model reads the candidates' real
// contexts in the original text and decides which are actual
// characters. Candidates now run to several hundred on a long book
// (recall first — see extractNameCandidates), so the check runs in
// parallel batches; every batch also carries the full candidate
// roster, so an alias in one batch can still be merged into the
// full name sitting in another. Any batch failing fails the whole
// check: callers then keep the existing list untouched rather than
// storing a partial one. Returns the verified list, or null when
// the check could not run / returned nothing usable.
export async function verifyNamesWithModel(
ctx: Ctx,
text: string,
candidates: { name: string; freq: number}[],
): Promise<{ name: string; freq: number}[] | null> {
if (candidates.length === 0) return [];
const roster = candidates.map((c) => c.name).join("、");
const batches: { name: string; freq: number}[][] = [];
for (let i = 0; i < candidates.length; i += 90) {
batches.push(candidates.slice(i, i + 90));
}
const system = [
"任务是核对人物名单：逐个判断给出的候选词是不是这部小说里真实具体的人物，只输出结构化判断结果。",
"名单要全：主角、配角、只出场几场的次要人物都要留，不要因为戏份少、出场少就删掉。判断只依据给出的原文上下文和候选总名单，不要凭空猜测。",
"verdict 的取值：",
"- name：候选确实是这部小说里一个真实具体的人物。包括：完整姓名；固定外号、绰号；原文一直这样叫的固定称呼（阿云、二妹、老潘、黑背心、粉眼镜这类指具体某个人的）；姓氏加职务或称谓、原文没给全名或一直这样称呼的具体人物（王队、罗市长、杨主任、孙队长这类）；外国人名译名。上下文里它被当作具体某个人来称呼、对话、行动，就是 name。",
"- corrected：候选是某个人物的简称、省称、被截断的形式、外号或职务称呼，而上下文或候选总名单能确认它就是名单里的另一位人物，canonical 填那个人的完整姓名（没有全名时填名单里保留的那个形式）。简称合并到全名（如候选「君怡」而原文人物是「林君怡」→ canonical 填「林君怡」）；截断补全（如候选「李青」而上下文显示全名是「李青檀」→ canonical 填「李青檀」）；职务称呼、外号在上下文里能对上全名时并入全名（如某局长在上下文里就是名单里的某个人）。canonical 必须确实在原文中出现、且就是同一个人；拿不准是不是同一个人时不要用 corrected——是具体人物就用 name 留下。",
"- not_name：不是具体人物。一律包括：普通词语、副词、形容词、动词、动作、物品、地名、组织帮派公司名；只有姓氏；不指固定某个人的泛称（如娘亲、师父、师姐、公子、姑娘、主任、伯母、大哥、老大、帅哥、中年男人、服务员这类谁都能套的称呼）；动物；句子碎片、动词短语残片。",
"拿不准是具体人物还是泛称时看上下文：它被当作具体某个人对话、行动、反复出现，就留；只是临时描述一类人，就删。",
"每个候选都要给出一条结果，candidate 原样照抄候选词本身，不要增删候选。",
].join("\n");
const checkBatch = async (
batch: { name: string; freq: number}[],
): Promise<z.infer<typeof NameCheckSchema> | null> => {
const blocks = batch.map((c, idx) => {
const ctxs = nameContexts(text, c.name);
const lines = ctxs.map((s) => `   - …${s}…`).join("\n");
return `${idx + 1}. 候选「${c.name}」（全文出现约 ${c.freq} 次）\n${lines}`;
});
try {
const out = await ctx.inference.complete(
`这部小说的候选总名单（供判断别名、职务称呼是不是名单里已有的某个人）：${roster}\n\n下面是本批要逐个判断的候选，每个候选附了它在原文中的几处上下文：\n\n${blocks.join("\n")}`,
{ system, schema: NameCheckSchema, timeout_secs: 240},
);
// A batch that silently skipped a large share of its candidates
// is a failed check, not a shorter cast.
return out.results.length >= batch.length * 0.8 ? out : null;
} catch {
return null;
}
};
const outs = await Promise.all(batches.map(checkBatch));
if (outs.some((o) => o === null)) return null;
const known = new Set(candidates.map((c) => c.name));
const final = new Map<string, number>();
for (const out of outs) {
if (!out) continue;
for (const r of out.results) {
if (!known.has(r.candidate) || r.verdict === "not_name") continue;
const target =
r.verdict === "corrected" && r.canonical.trim()
? r.canonical.trim()
: r.candidate;
if (!/^[一-鿿]{2,6}$/.test(target)) continue;
if (NAME_STOPWORDS.has(target)) continue;
const freq = countOccurrences(text, target);
if (freq < 1) continue;
final.set(target, freq);
}
}
if (final.size === 0) return null;
const counted = [...final.entries()]
.map(([name, freq]) => ({ name, freq}))
.sort((a, b) => b.freq - a.freq || b.name.length - a.name.length);
return dedupeNameForms(counted);
}

export function parseDismissed(json: string): string[] {
try {
const v: unknown = JSON.parse(json);
return Array.isArray(v)
? v.filter((x): x is string => typeof x === "string")
: [];
} catch {
return [];
}
}
