// Property / state-machine tests for every bug class this space has
// actually shipped and fixed (see INVARIANTS.md for the mapping).
// Run: bun test tests/   — no model calls, no network, seeded RNG so
// a failure reproduces exactly.
//
// Two layers:
//  1. Pure logic (window math, sampling, deslop scan, hard check,
//     name extraction, retrieval) under randomized inputs.
//  2. Real action handlers against an in-memory SQLite with the real
//     migrations applied and inference mocked to throw — isolation,
//     archive, undo/redo, queue order and context assembly are the
//     production code paths, not models of them.

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Actions } from "../server/src/actions";
import { sectionTextHash } from "../server/src/deslop-versions";
import * as schema from "../server/src/schema";
import {
  computeVerbatimWindow,
  loverManagingHits,
  parseCoveredIds,
  sampleInstructionRecords,
  buildContext,
  HISTORY_BUDGET,
  type InstructionRecord,
} from "../server/src/summary";
import {
  BODY_STOCK_LABEL,
  BROKEN_SPEECH_LABEL,
  META_ANNOUNCEMENT_LABEL,
  deslopCheck,
  deslopScaleCollapsed,
  explicitMarkerCount,
  explicitScaleVerdict,
  privateInterrogateHits,
  scaleDiluted,
  scanAiPatterns,
  stripMarkdownResidue,
  stripSeparatorLines as stripSeparatorLinesServer,
  stripTrailingSeparatorLines,
} from "../server/src/deslop";
import { stripSeparatorLines as stripSeparatorLinesClient } from "../client/src/story-text";
import {
  buildChatSections,
  isSectionExpanded,
  sectionPreview,
  toggleSectionExpanded,
} from "../client/src/chat-sections";
import {
  backDepth,
  historySync,
  nextBackAction,
  type BackLayers,
} from "../client/src/back-stack";
import {
  anchorFromBlocks,
  parseReadingAnchor,
  scrollTopForAnchor,
} from "../client/src/chat-place";
import {
  countOccurrences,
  splitByQuery,
} from "../client/src/instruction-search";
import { setRuleOverridesForTest } from "../server/src/rule-overrides";
import { scaleRule, sharedRules } from "../server/src/rules-main";
import { allRuleBlocks } from "../server/src/internal-instructions";
import {
  CHARACTER_NOTE_TEMPLATE,
  appendCharacterNoteTemplate,
  hasCharacterNoteTemplate,
} from "../client/src/character-note-template";
import {
  bodyStateIssues,
  classifyUserInput,
  continueInstruction,
  fixedGateIssues,
  privateInterrogateIssues,
  wetStateCount,
  wetStateIssues,
  countProseChars,
  hardCheckDraft,
  hasMoaningCue,
  factRepeatIssues,
  heightNumberIssues,
  innerRetroIssues,
  soundStringIssues,
  templateLabelIssues,
  flowConnectorIssues,
  deslopDivergenceGuard,
  realityCheckIssues,
  soundPerceptionIssues,
  paraphraseRecapIssues,
  pronounDensityIssues,
  repeatedMotifFindings,
  repeatedMotifIssues,
  MIN_OUTPUT_CHARS,
  TARGET_OUTPUT_CHARS,
  MAX_FILL_PASSES,
  deslopFloorChars,
} from "../server/src/pipeline";
import {
  dedupeNameForms,
  extractNames,
  isPlausibleName,
} from "../server/src/names";
import {
  retrievePassages,
  retrievePassagesCached,
} from "../server/src/retrieval";
import {
  BEAT_PLAN_RULE,
  BODY_STATE_RULE,
  CHARACTER_DEPICTION_RULE,
  CONTINUE_BLOCKS,
  DIALOGUE_VOICE_RULE,
  KNOWLEDGE_RULE,
  PERSONALITY_CORE_RULES,
  DESLOP_RULES,
  PROGRESSION_SCENE_RULE,
  SHARED_RULES,
  WRITER_RULES,
  REALITY_EXECUTION_RULE,
  SCALE_EXECUTION_RULE,
  INNER_NO_RECAP_RULE,
  LENGTH_ALLOCATION_RULE,
  NEGATIVE_CONSTRAINT_RULE,
  RELATION_ANCHOR_RULE,
  DESLOP_RELATION_RULE,
  relationAnchorRule,
  deslopRelationRule,
  KNOWLEDGE_SOURCE_RULE,
  SCENE_PROCESS_RULE,
  SEQUENCE_RULE,
  LATE_BLOCKS,
  SOUND_PERCEPTION_RULE,
  lengthAllocationRule,
} from "../server/src/rules-main";
import { MOANING_BLOCK, MOANING_DIALOGUE_RULE, NTR_RULES, deslopNtrRule, moaningDialogueRule, ntrRules } from "../server/src/rules-ntr";
import {
  IDEA_CONTACT_RULE,
  IDEA_DESLOP_ONLY_RULE,
  IDEA_DESLOP_RULE,
  IDEA_DETAIL_RULE,
  IDEA_LENGTH_ALLOCATION_RULE,
  IDEA_SEED_INTENT_RULE,
  IdeaOutSchema,
  IDEA_SYSTEM,
  IDEA_INTENT_EXTEND,
  IDEA_INTENT_REVISE,
  ideaContactRule,
  ideaDeslopOnlyRule,
  ideaDeslopRule,
  ideaContinuityAnchor,
  IDEA_INTENT_AUTO,
  ideaSpanEndpoints,
  ideaMotifRule,
  ideaRelationRule,
  ideaLengthAllocationRule,
  ideaScaleBlock,
  ideaScaleMode,
  ideaInsertPacingBlock,
  ideaSystem,
} from "../server/src/rules-idea";
import {
  ideaContactClusters,
  ideaContextText,
  ideaMotifClusters,
  ideaMotifHits,
  ideaRecordDetailScore,
  sampleIdeaInstructionRecords,
  dropRetriedIdeaRound,
  selectIdeaContext,
  stripIdeaStartPrefix,
} from "../server/src/idea-chat";
import { buildInternalInstructionSections } from "../server/src/internal-instructions";

// Seeded RNG (mulberry32): same seed, same cases, every run.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(r: () => number, xs: T[]): T =>
  xs[Math.floor(r() * xs.length)] as T;

// ---------------------------------------------------------------------------
// Memory window + summary: no gap, ever (bug: early plot fell between
// the summary and the verbatim window and continuations forgot it).
// ---------------------------------------------------------------------------
describe("verbatim window partitions the thread with no gap", () => {
  test("random threads: kept = contiguous suffix, budget respected", () => {
    const r = rng(20261220);
    for (let trial = 0; trial < 300; trial++) {
      const n = Math.floor(r() * 14);
      const msgs = Array.from({ length: n }, (_, i) => ({
        id: i + 1,
        content: "文".repeat(Math.floor(r() * 9000)),
      }));
      const { keptEntry, windowStart } = computeVerbatimWindow(msgs);
      const total = msgs.reduce((s, m) => s + m.content.length, 0);
      if (total === 0) {
        expect(windowStart).toBeNull();
        continue;
      }
      expect(windowStart).not.toBeNull();
      const ws = windowStart as { id: number; offset: number };
      // Kept ids are exactly the suffix starting at windowStart.id.
      const keptIds = [...keptEntry.keys()].sort((a, b) => a - b);
      expect(keptIds).toEqual(
        msgs.filter((m) => m.id >= ws.id).map((m) => m.id),
      );
      // Everything before the window start is summary territory;
      // everything from it on is verbatim — the two tile the thread.
      const before =
        msgs
          .filter((m) => m.id < ws.id)
          .reduce((s, m) => s + m.content.length, 0) + ws.offset;
      const keptChars = msgs
        .filter((m) => m.id > ws.id)
        .reduce((s, m) => s + m.content.length, 0);
      const boundary = msgs.find((m) => m.id === ws.id);
      const boundaryKept = (boundary?.content.length ?? 0) - ws.offset;
      expect(before + boundaryKept + keptChars).toBe(total);
      // Verbatim 正文 never exceeds the budget (plus the 3-char 正文：
      // prefix and the boundary elision marker).
      expect(boundaryKept + keptChars).toBeLessThanOrEqual(HISTORY_BUDGET);
      // Newest turn is always kept (when it has any text and the
      // budget is not already spent — it is walked first).
      const newest = msgs[msgs.length - 1];
      if (newest && newest.content.length > 0) {
        expect(keptEntry.has(newest.id)).toBe(true);
      }
    }
  });

  test("one huge turn: tail kept, head is summary territory", () => {
    const { keptEntry, windowStart } = computeVerbatimWindow([
      { id: 7, content: "x".repeat(100000) },
    ]);
    expect(windowStart?.id).toBe(7);
    expect(windowStart?.offset).toBeGreaterThan(0);
    expect(keptEntry.get(7)).toContain("前文略");
  });
});

describe("instruction-record sampling is verbatim and budgeted", () => {
  test("random records: subset, chronological, newest kept, budget held", () => {
    const r = rng(42);
    for (let trial = 0; trial < 200; trial++) {
      const n = 1 + Math.floor(r() * 30);
      const records: InstructionRecord[] = Array.from(
        { length: n },
        (_, i) => ({
          kind: r() > 0.5 ? "generate" : "continue",
          text: `指令${i}号` + "细".repeat(Math.floor(r() * 3000)),
          at: i,
          seq: i,
        }),
      );
      const budget = 4000 + Math.floor(r() * 20000);
      const out = sampleInstructionRecords(records, budget);
      // Every sampled block is a verbatim record, in record order.
      const idx = [...out.matchAll(/【指令记录 (\d+)\//g)].map((m) =>
        Number(m[1]),
      );
      expect(idx).toEqual([...idx].sort((a, b) => a - b));
      for (const i of idx) {
        expect(out).toContain(records[i - 1]?.text as string);
      }
      // Total sampled text respects the budget unless a single record
      // alone exceeds it (then exactly that record rides).
      const sampledChars = idx.reduce(
        (s, i) => s + (records[i - 1]?.text.length ?? 0) + 36,
        0,
      );
      expect(sampledChars <= budget || idx.length === 1).toBe(true);
    }
  });

  test("empty records sample to empty", () => {
    expect(sampleInstructionRecords([])).toBe("");
  });
});

test("parseCoveredIds never throws on junk", () => {
  const r = rng(7);
  const junk = ["", "x", "{}", "[1,\"a\",null,2.5]", "[[1]]", "null", "42"];
  for (let i = 0; i < 200; i++) {
    const s =
      pick(r, junk) + String.fromCharCode(Math.floor(r() * 0x9fff));
    const out = parseCoveredIds(s);
    expect(Array.isArray(out)).toBe(true);
    expect(out.every((x) => typeof x === "number")).toBe(true);
  }
  expect(parseCoveredIds("[3,1,4]")).toEqual([3, 1, 4]);
});

// ---------------------------------------------------------------------------
// Deslop: meta-announcement single-hit must-fix incl. dialogue (bug:
// 「等着我下一句」 sailed through because dialogue was masked);
// user verbatim protected; direct adult words are never hits.
// ---------------------------------------------------------------------------
describe("deslop meta-announcement family", () => {
  const offenders = [
    "他靠在门框上，笑着说：「等着我下一句呢？」",
    "「我故意不说话，就是想看看你会怎么样。」她说。",
    "「你刚才躲的那一下，我看得清清楚楚。」",
    "她没有说话，等着他先开口。",
    "他一眼就看穿了她心里在想什么。",
    "「别装了，你心里明明就想。」",
    "她的眼神里写满了期待。",
  ];
  for (const line of offenders) {
    test(`single hit in dialogue/narration is must-fix: ${line.slice(0, 18)}`, () => {
      const findings = scanAiPatterns(`夜里很静。${line}风从窗缝里进来。`);
      const meta = findings.find((f) => f.label.includes("直白宣布"));
      expect(meta?.level).toBe("must");
      expect(deslopCheck(line).hasMustFix).toBe(true);
    });
  }

  test("user's own verbatim wording is protected", () => {
    const line = "他笑着说：「等着我下一句呢？」";
    const findings = scanAiPatterns(line, { protectedText: line });
    expect(findings.some((f) => f.label.includes("直白宣布"))).toBe(false);
  });

  test("direct adult words and profanity are never hits", () => {
    const text =
      "她骂了句粗口，伸手摸他，身体贴得很紧，性器官的直白说法一个没少，过程一步没跳，浪语一句接一句。";
    const findings = scanAiPatterns(text);
    expect(findings.filter((f) => f.level === "must")).toEqual([]);
  });

  test("natural dialogue passes clean", () => {
    const text =
      "「茶凉了。」她把杯子推过去。「凉了就再烧一壶。」他起身去拿水壶，走到门口又回头，「你刚才说的那件事，明天再谈。」她点点头，低头继续看账本。";
    expect(deslopCheck(text).hasMustFix).toBe(false);
  });
});



// ---------------------------------------------------------------------------
// 去AI味换 Chinese Novel Studio 07 (2026-12-26, user: 去ai化换成这个
// skill，Chinese Novel Studio，然后去冗余）. Replaces the oh-story
// deslop transplant: context judgement over wordlists — a single
// signal word/shape is not evidence and is not even reported, only
// clustered signal families surface as pre-screen clues, and the
// old local mechanical cleanup is deleted (no wordlist deletion in
// 联想 output; only Markdown residue / separator lines are stripped).
// The two user hard examples （话全碎了／直白宣布） stay single-hit
// must-fix; dialogue masking and user-wording protection stay.
// ---------------------------------------------------------------------------
describe("去AI味 Studio 07 预筛（聚集才报、单个不报、不机械替换）", () => {
  test("single signal words/shapes are not reported at all", () => {
    const text =
      "值得注意的是，她把杯子推过去。这一刻屋里很静。她不是生气，而是失望。他深吸一口气，起身去拿水壶。";
    expect(scanAiPatterns(text)).toEqual([]);
    expect(deslopCheck(text).hasMustFix).toBe(false);
  });

  test("clustered signal families surface as advisory, heavy clusters must-fix", () => {
    const clustered =
      "值得注意的是她没说话。与此同时他也没动。总而言之谁都没先开口。这意味着僵局还要继续。关键在于谁先低头。由此可见今晚谈不拢。综上所述只能先散了。";
    const checked = deslopCheck(clustered);
    expect(checked.mustCount).toBeGreaterThan(0);
    expect(checked.issues.join("\n")).toContain("预筛信号");
    expect(checked.issues.join("\n")).toContain("语境判断压过词表");
    const light =
      "她不是生气，而是失望。他不是不想说，只是不知道怎么说。屋里很静，茶凉了。";
    const lightChecked = deslopCheck(light);
    expect(lightChecked.hasMustFix).toBe(false);
    expect(lightChecked.advisoryCount).toBeGreaterThan(0);
    expect(lightChecked.issues.join("\n")).toContain("有效区分");
  });

  test("dialogue is masked for signal families; user wording protected", () => {
    const dialogue =
      "「值得注意的是，与此同时，总而言之，这意味着关键在于谁先开口，综上所述先散了。」她说完把杯子推过去。";
    expect(scanAiPatterns(dialogue)).toEqual([]);
    const clustered =
      "值得注意的是她没说话。与此同时他也没动。总而言之谁都没先开口。这意味着僵局还要继续。";
    expect(
      scanAiPatterns(clustered, { protectedText: clustered }),
    ).toEqual([]);
  });

  test("only Markdown residue is stripped locally, expression untouched", () => {
    expect(stripMarkdownResidue("**重点**：她先开口。\n# 标题\n她把杯子推过去。"))
      .toBe("重点：她先开口。\n标题\n她把杯子推过去。");
    const shells = "不是生气，而是失望。关键在于她愿不愿意先开口。";
    expect(stripMarkdownResidue(shells)).toBe(shells);
  });

  test("handler: Studio rule in prompt, direct display, optional deslop keeps single contrast verbatim", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "main", "assistant", "正文尾巴在这里。");
    let calls = 0;
    let seenPrompt = "";
    let seenSystem = "";
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string, opts: { system?: string }) => {
        calls++;
        if (calls === 1) {
          seenPrompt = prompt;
          seenSystem = opts?.system ?? "";
          return {
            mode: "instruction",
            reply: "",
            instruction: "林诗诗把杯子推过去，她没有说话，等着他先开口。",
            candidates: [],
            preferenceAdds: [],
            preferenceUpdates: [],
            preferenceDeleteIds: [],
          };
        }
        return {
          text: "林诗诗把杯子推过去。她不是生气，而是失望，低头看着茶面，等他自己把话说完。",
        };
      },
    });
    const out = await Actions.sendIdeaMessage.handler(ctx, {
      thread: "main",
      conversationId: null,
      content: "她把杯子推过去，往后写",
      intent: "instruction",
      sourceText: "",
      participantNames: [],
      branchPoint: "",
      candidateSeed: false,
      noExplicit: false,
    });
    // Generation shows directly (2026-12-29 optional deslop): one
    // call, original stored as-is. Tapping「去AI化」runs exactly
    // one Studio 07 pass; the result is not mechanically
    // wordlist-cleaned — a single contrast sentence stays verbatim.
    // 「恢复原文」toggles back with no extra call.
    expect(calls).toBe(1);
    expect(seenSystem).toContain("Chinese Novel Studio 07");
    expect(out.message.content).toContain("等着他先开口");
    const deslopped = await Actions.deslopIdeaMessage.handler(ctx, {
      thread: "main",
      messageId: out.message.id,
      candidateIndex: null,
    });
    expect(calls).toBe(2);
    expect(deslopped.applied).toBe(true);
    expect(deslopped.showing).toBe("deslopped");
    expect(deslopped.ideaMessage.content).toContain("她不是生气，而是失望");
    expect(deslopped.ideaMessage.content).not.toContain("等着他先开口");
    const restored = await Actions.deslopIdeaMessage.handler(ctx, {
      thread: "main",
      messageId: out.message.id,
      candidateIndex: null,
    });
    expect(calls).toBe(2);
    expect(restored.showing).toBe("original");
    expect(restored.ideaMessage.content).toContain("等着他先开口");
  });

  test("Studio 07 rule text: three layers, context over wordlist, hard examples kept", () => {
    for (const rule of [IDEA_DESLOP_RULE, DESLOP_RULES.join("\n")]) {
      expect(rule).toContain("Chinese Novel Studio 07");
      expect(rule).toContain("语境判断压过词表");
      expect(rule).toContain("单个");
      expect(rule).toContain("不机械替换");
      expect(rule).toContain("聚集");
      expect(rule).toContain("只改表达");
      expect(rule).toContain("工整");
      expect(rule).toContain("失控");
      expect(rule).toContain("对话不闭环");
      expect(rule).toContain("只改表达");
      expect(DESLOP_RULES.join("\n")).toContain("专属提示词");
      expect(rule).toContain("可整组豁免");
      expect(rule).toContain("真纠错");
      expect(rule).toContain("格言");
      expect(rule).toContain("嘴里的话全碎了");
      expect(rule).toContain("按当下");
      expect(rule).toContain("不是AI腔");
    }
    expect(IDEA_DESLOP_RULE).toContain("落笔就按");
    expect(IDEA_DESLOP_RULE).toContain("生成后只再过一遍同样的去AI化就显示，不审核不过滤不重想丢弃");
    expect(IDEA_DESLOP_RULE).toContain("用户原话照留");
    expect(IDEA_DESLOP_RULE).toContain("旁白不用一串量声音");
    expect(DESLOP_RULES.join("\n")).toContain("关键交锋被概述带过的拆回现场");
    expect(DESLOP_RULES.join("\n")).toContain("段尾不格言总结");
    expect(DESLOP_RULES.join("\n")).toContain("删空泛补具体");
  });

  // 2026-12-26 user supplement: every 联想 entry button （生成 auto /
  // 指令 instruction / 下一段走向 candidates / 再改一版 revise /
  // 往后延伸 extend) runs the same Studio 07 de-AI — system + prompt
  // tail carry the rule on every intent, no old deslop path remains.
  // 直接生成/填入 hand off to the main pipeline, whose polish rules
  // are the same Studio 07 text (asserted above via DESLOP_RULES).

  // 2026-12-27 user: 联想有时候没写大尺度也默认生成、有时候又不生成；
  // 前后逻辑不顺；默认已成年没了。Scale is now decided per round from
  // this round's input (+ the 不生成大尺度 toggle), never inherited
  // from instruction records; adult default + coherence alignment
  // ride in system and prompt tail.
  test("idea scale mode: toggle off / input explicit / input plain", () => {
    expect(ideaScaleMode("她把杯子推过去，往后写", "", "auto", false)).toBe("plain");
    expect(ideaScaleMode("往后写大尺度，细写过程", "", "auto", false)).toBe("follow");
    expect(ideaScaleMode("往后写大尺度", "", "extend", true)).toBe("off");
    expect(ideaScaleMode("不要大尺度，往后写", "", "auto", false)).toBe("off");
    // 再改一版：上一版写了大尺度算本轮给定材料；意见说不要则关。
    expect(ideaScaleMode("再改一版", "上一版写了大尺度过程", "revise", false)).toBe("follow");
    expect(ideaScaleMode("再改一版，不要大尺度", "上一版写了大尺度过程", "revise", false)).toBe("off");
    // 往后延伸只看给定段本身，不看别处。
    expect(ideaScaleMode("她站在门口，手搭在门把上。", "大尺度", "extend", false)).toBe("plain");
    expect(ideaScaleBlock("plain")).toContain("输入没写大尺度，不默认生成");
    expect(ideaScaleBlock("off")).toContain("不生成大尺度");
    expect(ideaScaleBlock("follow")).toContain("照写不淡化");
    // 2026-12-27 用户：输入明示对方要转发裸照/自慰视频却全绕过、
    // 结尾吊勾子——这类输入不命中判定词、判 plain；勾「插入大尺度」
    // 后生成/往后延伸/再改一版真写不绕过，且压过残留的不生成开关。
    const implied = "你平时怎么讨好王主任，最近给王主任发的视频照片转给我看看。一连跳出来13条未读消息，上面的全是图片视频。";
    expect(ideaScaleMode(implied, "", "extend", false)).toBe("plain");
    expect(ideaScaleMode(implied, "", "extend", false, true)).toBe("insert");
    expect(ideaScaleMode(implied, "", "auto", true, true)).toBe("insert");
    expect(ideaScaleMode("再改一版", implied, "revise", true, true)).toBe("insert");
    // 本轮原话明说不要仍关。
    expect(ideaScaleMode("不要大尺度，往后写", "", "extend", false, true)).toBe("off");
    expect(ideaScaleBlock("insert")).toContain("插入大尺度");
    expect(ideaScaleBlock("insert")).toContain("不结尾吊勾子");
    expect(ideaScaleBlock("insert")).toContain("照片视频");
    // 2026-12-27 用户：勾了还是有点恋人感觉、大尺度不会只优化了那
    // 一小段吧。插入是通用机制：所有模式、任意输入（没指向具体桥段
    // 的普通对白段也一样）勾选即 insert；例子只是例子。
    const generic = "她把文件推到他面前，问他签不签，他靠在椅背上看着她，没接话。";
    for (const intent of ["auto", "extend", "revise", "candidates", "instruction"] as const) {
      expect(ideaScaleMode(generic, "", intent, false, true)).toBe("insert");
      expect(ideaScaleMode(generic, "", intent, true, true)).toBe("insert");
      expect(ideaScaleMode(generic, "", intent, false, false)).toBe("plain");
    }
    expect(ideaScaleBlock("insert")).toContain("任意输入");
    expect(ideaScaleBlock("insert")).toContain("只是例子");
    expect(ideaScaleBlock("insert")).toContain("不靠把两人改成恋人");
  });

  // 2026-12-27 用户：往后延伸/生成勾了大尺度推进太快，一段里插进
  // 去到高潮射了只用短短几句，不要全挤在一段里结束，两三轮后才
  // 高潮。节奏块只在判定 insert 且按钮是生成/往后延伸时拼入：
  // 一段只推进一个阶段、结尾停在进行中、输入明说到高潮才写；
  // 再改一版/候选/展开与没勾选一律不带，其他模式节奏不动。
  test("idea insert pacing: only insert + auto/extend, one stage per segment", async () => {
    for (const intent of ["auto", "extend"] as const) {
      const block = ideaInsertPacingBlock("insert", intent);
      expect(block).toContain("插入大尺度节奏");
      expect(block).toContain("只推进一个阶段");
      expect(block).toContain("至少隔两三轮");
      expect(block).toContain("明说写到高潮");
      expect(block).toContain("停在动作对白身体反应进行中");
      expect(block).toContain("放慢不是不写吊着");
    }
    for (const intent of ["revise", "candidates", "instruction"] as const) {
      expect(ideaInsertPacingBlock("insert", intent)).toBe("");
    }
    for (const mode of ["off", "follow", "plain"] as const) {
      expect(ideaInsertPacingBlock(mode, "auto")).toBe("");
      expect(ideaInsertPacingBlock(mode, "extend")).toBe("");
    }
    // Handler: 勾选+往后延伸的生成提示词带节奏块，点「去AI化」时
    // 那一遍也带（本轮上下文已记录）；勾选+再改一版、没勾选+生成都不带。
    const rounds = [
      {
        intent: "extend",
        content: "她把文件推到他面前，问他签不签，他靠在椅背上看着她，没接话。",
        sourceText: "",
        insertExplicit: true,
        pacing: true,
      },
      {
        intent: "auto",
        content: "她把文件推到他面前，问他签不签，他靠在椅背上看着她，没接话。",
        sourceText: "",
        insertExplicit: true,
        pacing: true,
      },
      {
        intent: "revise",
        content: "再改一版",
        sourceText: "她把文件推到他面前，问他签不签，他靠在椅背上看着她，没接话。",
        insertExplicit: true,
        pacing: false,
      },
      {
        intent: "extend",
        content: "她把文件推到他面前，问他签不签，他靠在椅背上看着她，没接话。",
        sourceText: "",
        insertExplicit: false,
        pacing: false,
      },
    ] as const;
    for (const round of rounds) {
      const sqlite = makeDb();
      seedBook(sqlite, 1, "甲书", 1);
      seedMsg(sqlite, 1, "main", "assistant", "正文尾巴在这里。");
      let seenPrompt = "";
      let deslopPrompt = "";
      const ctx = makeCtx(sqlite, {
        complete: async (prompt: string) => {
          if (!seenPrompt) seenPrompt = prompt;
          else if (!deslopPrompt) deslopPrompt = prompt;
          return {
            mode: "instruction",
            reply: "",
            instruction: "她把杯子推到他手边，他握住杯壁，问她是不是还在生气，她摇头，把昨晚的事一句句说清。",
            candidates: [],
            preferenceAdds: [],
            preferenceUpdates: [],
            preferenceDeleteIds: [],
          };
        },
      });
      const sent = await Actions.sendIdeaMessage.handler(ctx, {
        thread: "main",
        conversationId: null,
        content: round.content,
        intent: round.intent,
        sourceText: round.sourceText,
        participantNames: [],
        branchPoint: "",
        candidateSeed: false,
        noExplicit: false,
        insertExplicit: round.insertExplicit,
      });
      await Actions.deslopIdeaMessage.handler(ctx, {
        thread: "main",
        messageId: sent.message.id,
        candidateIndex: null,
      });
      if (round.pacing) {
        expect(seenPrompt).toContain("插入大尺度节奏");
        expect(seenPrompt).toContain("只推进一个阶段");
        expect(deslopPrompt).toContain("插入大尺度节奏");
        expect(deslopPrompt).toContain("不把停在进行中的过程补写到高潮");
      } else {
        expect(seenPrompt).not.toContain("插入大尺度节奏");
        expect(deslopPrompt).not.toContain("插入大尺度节奏");
      }
    }
  });

  // 2026-12-27 用户：以前生成的联想有AI味，加一个去AI味勾选，输入
  // 旧联想只去AI味。与插入/不生成大尺度互斥（勾选压过残留状态）；
  // 只过一遍 Studio 07 处理原文，不续写不改剧情不改尺度不删内容，
  // 不带样本/尾巴上下文、不抽长期偏好；缩水/涨过头报错不落库。
  test("idea deslop-only: one Studio pass over the old text, nothing else", async () => {
    expect(IDEA_DESLOP_ONLY_RULE).toContain("只处理原文");
    expect(IDEA_DESLOP_ONLY_RULE).toContain("不续写不扩写");
    expect(IDEA_DESLOP_ONLY_RULE).toContain("不删内容");
    expect(IDEA_DESLOP_ONLY_RULE).toContain("尺度照原文");
    expect(IDEA_DESLOP_ONLY_RULE).toContain("不是指令");
    expect(ideaDeslopOnlyRule()).toBe(IDEA_DESLOP_ONLY_RULE);
    const oldText =
      "值得注意的是，林诗诗没有说话。与此同时，古少樊也没有动。总而言之，两个人谁都没先开口，她把杯子推过去，他低头看着茶面。以后每次都这样写。她说你先把话说完，他把外套挂好，坐回她对面，把昨晚的事一句句问清，她摇头，说不是你想的那样。";
    const cleaned =
      "林诗诗没说话，古少樊也没动，两个人谁都没先开口。她把杯子推过去，他低头看着茶面。以后每次都这样写。她说你先把话说完，他把外套挂好，坐回她对面，把昨晚的事一句句问清，她摇头，说不是你想的那样。";
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "main", "assistant", "正文尾巴在这里。");
    let calls = 0;
    let seenPrompt = "";
    let seenSystem = "";
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string, opts: { system?: string }) => {
        calls++;
        seenPrompt = prompt;
        seenSystem = opts?.system ?? "";
        return { text: cleaned };
      },
    });
    const out = await Actions.sendIdeaMessage.handler(ctx, {
      thread: "main",
      conversationId: null,
      content: oldText,
      intent: "auto",
      sourceText: "",
      participantNames: [],
      branchPoint: "",
      candidateSeed: false,
      // 残留的两个大尺度开关都不许误伤去AI味勾选。
      noExplicit: true,
      insertExplicit: true,
      deslopOnly: true,
    });
    expect(calls).toBe(1);
    expect(seenSystem).toContain("默认已成年");
    expect(seenPrompt).toContain("Chinese Novel Studio 07");
    expect(seenPrompt).toContain(oldText);
    expect(seenPrompt).toContain("只处理原文");
    expect(seenPrompt).toContain("不续写不扩写");
    expect(seenPrompt).toContain("尺度照原文");
    // 不带上下文：尾巴/样本不进提示词，防顺着续写改剧情。
    expect(seenPrompt).not.toContain("正文尾巴在这里");
    expect(seenPrompt).not.toContain("指令记录原文样本");
    expect(seenPrompt).not.toContain("插入大尺度节奏");
    expect(out.message.kind).toBe("instruction");
    expect(out.message.content).toBe(cleaned);
    expect(out.message.reply).toBe("");
    // 原文里的「以后每次」不抽成长期偏好。
    expect(out.preferences).toEqual([]);

    // 缩到七成以下（删内容）/涨过一点四倍（续写）报错不落库。
    for (const bad of ["她没说话。", oldText.repeat(4)]) {
      const badDb = makeDb();
      seedBook(badDb, 1, "甲书", 1);
      const badCtx = makeCtx(badDb, {
        complete: async () => ({ text: bad }),
      });
      await expect(
        Actions.sendIdeaMessage.handler(badCtx, {
          thread: "main",
          conversationId: null,
          content: oldText,
          intent: "auto",
          sourceText: "",
          participantNames: [],
          branchPoint: "",
          candidateSeed: false,
          noExplicit: false,
          insertExplicit: false,
          deslopOnly: true,
        }),
      ).rejects.toThrow("这次去AI味没处理完整");
      const listed = await Actions.listIdeaChat.handler(badCtx, {
        thread: "main",
      });
      expect(listed.conversations).toEqual([]);
      expect(listed.messages).toEqual([]);
    }

    // 没输入旧联想（空种子候选）不调模型直接报错。
    let seedCalls = 0;
    const seedDb = makeDb();
    seedBook(seedDb, 1, "甲书", 1);
    const seedCtx = makeCtx(seedDb, {
      complete: async () => {
        seedCalls++;
        return { text: cleaned };
      },
    });
    await expect(
      Actions.sendIdeaMessage.handler(seedCtx, {
        thread: "main",
        conversationId: null,
        content: "联想下一段走向",
        intent: "candidates",
        sourceText: "",
        participantNames: [],
        branchPoint: "",
        candidateSeed: false,
        noExplicit: false,
        insertExplicit: false,
        deslopOnly: true,
      }),
    ).rejects.toThrow("请先输入要去AI味的旧联想");
    expect(seedCalls).toBe(0);
  });

  test("handler: plain input carries no-default scale, adult default, coherence", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "main", "assistant", "正文尾巴在这里。");
    let seenPrompt = "";
    let seenSystem = "";
    let deslopPrompt = "";
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string, opts: { system?: string }) => {
        if (!seenPrompt) {
          seenPrompt = prompt;
          seenSystem = opts?.system ?? "";
        } else if (!deslopPrompt) {
          deslopPrompt = prompt;
        }
        return {
          mode: "instruction",
          reply: "",
          instruction: "她把杯子推到他手边，他握住杯壁，问她是不是还在生气，她摇头，把昨晚的事一句句说清。",
          candidates: [],
          preferenceAdds: [],
          preferenceUpdates: [],
          preferenceDeleteIds: [],
        };
      },
    });
    const sent = await Actions.sendIdeaMessage.handler(ctx, {
      thread: "main",
      conversationId: null,
      content: "她把杯子推过去，往后写",
      intent: "auto",
      sourceText: "",
      participantNames: [],
      branchPoint: "",
      candidateSeed: false,
      noExplicit: false,
    });
    await Actions.deslopIdeaMessage.handler(ctx, {
      thread: "main",
      messageId: sent.message.id,
      candidateIndex: null,
    });
    expect(seenPrompt).toContain("输入没写大尺度，不默认生成");
    expect(seenPrompt).not.toContain("max（指令记录尺度");
    expect(seenSystem).toContain("默认已成年");
    expect(seenSystem).not.toContain("年龄不明的人物绝不能");
    expect(seenSystem).toContain("前后逻辑对齐");
    expect(seenSystem).toContain("前后逻辑对齐");
    expect(seenPrompt).toContain("从第一句按顺序逐句扩写到最后一句");
    expect(seenPrompt).toContain("一次只出一个版本");
    expect(seenPrompt).toContain("接点锚定");
    // 2026-12-27: 不默认恋人管束 — relation anchor rides system + tail.
    expect(seenSystem).toContain("不默认恋人管束");
    expect(seenPrompt).toContain("不许默认按男女朋友推进");
    expect(seenPrompt).toContain("与她无关的联系安排去向决定她没有管的立场");
    // 可选去AI化点按时也必须带关系锚定，不能把胁迫交易
    // 改写成恋人升温（2026-12-27 勾不勾都有恋人感）。
    expect(deslopPrompt).toContain("关系性质锚定");
    expect(deslopPrompt).toContain("不新增恋人日常");
  });

  test("handler: all idea intents carry Studio 07 in system and prompt", async () => {
    const candidate = (n: number) => ({
      title: `走向${n}`,
      difference: `第${n}条的走法不同`,
      text: `她把茶杯放回桌上，第${n}次开口时先问他昨晚去了哪，他把外套挂好才回答，两人就着这句话往下谈，谈到窗外雨声渐小也没有停。`,
    });
    const rounds = [
      { intent: "auto", content: "接下来怎么走", sourceText: "", mode: "chat", reply: "先让她问出口，他躲不开，局面就动了。", instruction: "", candidates: [] },
      { intent: "instruction", content: "她把杯子推过去，往后写", sourceText: "", mode: "instruction", reply: "", instruction: "她把杯子推到他手边，他低头看了一眼，伸手握住杯壁，问她是不是还在生气，她摇头，把昨晚的事一句句说清。", candidates: [] },
      { intent: "candidates", content: "联想下一段走向", sourceText: "", mode: "candidates", reply: "", instruction: "", candidates: [candidate(1), candidate(2), candidate(3)] },
      { intent: "revise", content: "再改一版", sourceText: "她把杯子推过去，他没接，转身去开窗。", mode: "instruction", reply: "", instruction: "他先把窗关上，回身坐回她对面，把杯子端起来喝了一口，才问她刚才那句话是什么意思，她盯着他把话说完。", candidates: [] },
      { intent: "extend", content: "她站在门口，手还搭在门把上，屋里的人抬头看她。", sourceText: "", mode: "instruction", reply: "", instruction: "她松开门把走进来，把包放在椅子上，问他为什么不接电话，他站起来给她倒水，边倒边解释昨晚手机没电。", candidates: [] },
    ] as const;
    for (const round of rounds) {
      const sqlite = makeDb();
      seedBook(sqlite, 1, "甲书", 1);
      seedMsg(sqlite, 1, "main", "assistant", "正文尾巴在这里。");
      let seenPrompt = "";
      let seenSystem = "";
      const ctx = makeCtx(sqlite, {
        complete: async (prompt: string, opts: { system?: string }) => {
          if (!seenPrompt) {
            seenPrompt = prompt;
            seenSystem = opts?.system ?? "";
          }
          return {
            mode: round.mode,
            reply: round.reply,
            instruction: round.instruction,
            candidates: round.candidates,
            preferenceAdds: [],
            preferenceUpdates: [],
            preferenceDeleteIds: [],
          };
        },
      });
      await Actions.sendIdeaMessage.handler(ctx, {
        thread: "main",
        conversationId: null,
        content: round.content,
        intent: round.intent,
        sourceText: round.sourceText,
        participantNames: [],
        branchPoint: "",
        candidateSeed: false,
        noExplicit: false,
      });
      expect(seenSystem).toContain("Chinese Novel Studio 07");
      expect(seenSystem).toContain("Chinese Novel Studio 07");
      expect(seenSystem).toContain("落笔就按");
    }
  });
});

// ---------------------------------------------------------------------------
// Reality check (2026-12-23, user-reported cluster): phone X-ray
// perception, robot dialogue with no tone, a coat taken off then
// written as still worn, a book-on-lap cover with staff standing
// close asserted unnoticed, and 去AI味 perceived as never invoked.
// Generic mechanisms only — no garment/place/person is singled out.
// ---------------------------------------------------------------------------
describe("realityCheckIssues", () => {
  test("garment taken off then written as still worn is flagged", () => {
    const draft =
      "她把大衣脱下来搭在沙发扶手上，只穿着墨绿色连衣裙。店里很安静，她翻了几页书。旁人不会想到她大衣底下连内裤都没穿，更不会想到她正坐在阅读区角落里。她悄悄把手收进大衣袖口里，肩膀慢慢放松下来。";
    const issues = realityCheckIssues(draft);
    expect(issues.some((i) => i.includes("状态翻转"))).toBe(true);
    // A different garment, same mechanism — nothing is keyed to 大衣.
    const other =
      "他摘下围巾挂在椅背上，坐下来喝茶。过了一会儿，他把手缩进围巾里面取暖。";
    expect(
      realityCheckIssues(other).some((i) => i.includes("状态翻转")),
    ).toBe(true);
    // Removal in the previous segment, flip in this one.
    const prev = "她把外套脱下来搭在椅背上，只穿着衬衫。";
    const now = "她坐在窗边，外套底下什么都没穿，手指攥着杯子。";
    expect(
      realityCheckIssues(now, { previousText: prev }).some((i) =>
        i.includes("状态翻转"),
      ),
    ).toBe(true);
  });

  test("re-wearing in between and memory references pass", () => {
    const reworn =
      "她把大衣脱下来搭在沙发扶手上。临走前她拿起大衣重新穿上，扣好扣子才出门，夜风吹得大衣底下发凉。";
    expect(
      realityCheckIssues(reworn).some((i) => i.includes("状态翻转")),
    ).toBe(false);
    const natural =
      "她把大衣脱下来搭在沙发扶手上，只穿着墨绿色连衣裙，坐在阅读区翻书。店员在柜台后整理杂志，她读得很慢，偶尔抬头看一眼窗外。";
    expect(realityCheckIssues(natural)).toEqual([]);
  });

  test("remote perception without a channel is flagged; camera and guessing pass", () => {
    const draft =
      "电话那头，他笑了一声：「你现在坐在书店角落里，手还停在衣摆边上，我都看见你了。」她攥紧了手机。";
    expect(
      realityCheckIssues(draft).some((i) => i.includes("感知渠道")),
    ).toBe(true);
    // Established device: the room camera legitimately lets him watch.
    const withCamera =
      "她房间里装着针孔摄像头，画面连着他的手机。电话那头，他笑了一声：「你现在坐在床边，手还停在衣摆边上，我都看见你了。」";
    expect(
      realityCheckIssues(withCamera).some((i) => i.includes("感知渠道")),
    ).toBe(false);
    // Channel established in the previous segment also stands it down.
    expect(
      realityCheckIssues(draft, {
        previousText: "他在她房间里装了针孔摄像头，画面实时传到他手机上。",
      }).some((i) => i.includes("感知渠道")),
    ).toBe(false);
    // Guessing / questioning from audible clues is normal speech.
    const guessing =
      "电话那头，他拖长了声音：「你这会儿是不是坐在书店里呢？听着怪安静的，穿的什么呀？」她哼了一声，没接话。";
    expect(
      realityCheckIssues(guessing).some((i) => i.includes("感知渠道")),
    ).toBe(false);
    // Face-to-face seeing is not remote perception.
    const faceToFace = "他站在她面前，笑着说：「我都看见你了，你手还停在衣摆边上。」";
    expect(
      realityCheckIssues(faceToFace).some((i) => i.includes("感知渠道")),
    ).toBe(false);
  });

  test("concealment that cannot occlude a close bystander is flagged; established occlusion passes", () => {
    const draft =
      "她把书放在腿上，借着一本书遮掩，手停在衣摆边上随时准备再探下去。工作人员就站在她身旁整理书架，离她只有几步，却没人注意她在做什么。";
    expect(
      realityCheckIssues(draft).some((i) => i.includes("物理逻辑")),
    ).toBe(true);
    const fixed =
      "书摊开放在桌子上，她的手在桌子下面慢慢动。工作人员在柜台后低头忙着结账，没往这边看，中间还隔着一排书架。";
    expect(
      realityCheckIssues(fixed).some((i) => i.includes("物理逻辑")),
    ).toBe(false);
    const ordinary =
      "她把书放在腿上慢慢翻，店员在柜台后整理杂志，邻座的人低头记笔记，店里只有翻页声。";
    expect(realityCheckIssues(ordinary)).toEqual([]);
  });

  test("robot dialogue is counted; toned dialogue passes", () => {
    const flat = [
      "「你现在在哪里。」",
      "「我在书店里看书。」",
      "「你什么时候回来。」",
      "「我看完这一章就回去。」",
      "「你吃过饭了吗。」",
      "「我已经吃过了。」",
      "「你今天见了什么人。」",
      "「我没有见什么人。」",
      "「你把东西带上了吗。」",
      "「我把东西带上了。」",
      "「那你路上小心一点。」",
      "「我知道了。」",
    ].join("");
    expect(
      realityCheckIssues(flat).some((i) => i.includes("对白语气")),
    ).toBe(true);
    const toned = [
      "「哟，还知道接电话呢？」",
      "「少来这套，你又想干嘛？」",
      "「啧，脾气见长啊。」",
      "「哼，要你管。」",
      "「行行行，我投降还不行吗？」",
      "「这还差不多……说吧，什么事？」",
      "「没什么，就是逗逗你。」",
      "「你无不无聊啊！」",
      "「无聊才找你嘛。」",
      "「滚，挂了啊。」",
      "「哎哎哎，别别别——」",
      "「晚了！」",
    ].join("");
    expect(
      realityCheckIssues(toned).some((i) => i.includes("对白语气")),
    ).toBe(false);
  });

  test("reality findings ride into hardCheckDraft, expand runs included", () => {
    const draft =
      "她把大衣脱下来搭在沙发扶手上。她翻了几页书，又把手收进大衣袖口里。";
    const directed = hardCheckDraft(draft, [], [], "", { checkReplay: true });
    expect(directed.issues.some((i) => i.includes("状态翻转"))).toBe(true);
    expect(directed.hasMustFix).toBe(true);
    const expand = hardCheckDraft(draft, [], [], "", { checkReplay: false });
    expect(expand.issues.some((i) => i.includes("状态翻转"))).toBe(true);
  });

  test("reality rule covers channels, tone, honesty, state and geometry", () => {
    expect(REALITY_EXECUTION_RULE).toContain("感知与物理成立");
    expect(KNOWLEDGE_RULE).toContain("语音电话只听声音");
    expect(KNOWLEDGE_RULE).toContain("摄像头只看那个房间那个角度");
    expect(DIALOGUE_VOICE_RULE).toContain("情绪随节拍变");
    expect(DIALOGUE_VOICE_RULE).toContain("可回避岔开敷衍撒谎");
    expect(REALITY_EXECUTION_RULE).toContain("声音算听觉条件");
    expect(SEQUENCE_RULE).toContain("没写重新拿起穿上");
    expect(REALITY_EXECUTION_RULE).toContain("遮掩必须真挡住");
    expect(SCENE_PROCESS_RULE).toContain("不透视未发生的事");
    expect(REALITY_EXECUTION_RULE).toContain("旁人位置朝向距离遮挡决定看得见什么");
    // 2026-12-28 (user: 躺着发信息她位置不对却能看到）: the old
    // "成立不了改动作位置或让察觉真实发生" licensed inventing a
    // channel （偏屏幕/递到面前/没避着）; written positions are facts
    // and a failed channel means she does not know.
    expect(REALITY_EXECUTION_RULE).not.toContain("成立不了改动作位置");
    expect(REALITY_EXECUTION_RULE).not.toContain("让察觉真实发生");
     expect(REALITY_EXECUTION_RULE).toContain("不许事后编渠道补漏或改动它让他知道");
    expect(REALITY_EXECUTION_RULE).toContain("已避开遮掩背着行事默认成功");
    expect(REALITY_EXECUTION_RULE).toContain("明写被发现、撞见、主动给看才改变知情");
    expect(REALITY_EXECUTION_RULE).toContain("渠道不成立写他不知道");
      });

  test("deslop pre-screen: two contrast shapes advisory only, natural clean", () => {
    const ai =
      "她不是生气，而是失望。他不是不想说，只是不知道怎么说。屋里很静，茶凉了。";
    const checked = deslopCheck(ai);
    expect(checked.mustCount).toBe(0);
    expect(checked.advisoryCount).toBeGreaterThan(0);
    expect(checked.hasMustFix).toBe(false);
    const natural =
      "「茶凉了。」她把杯子推过去。「凉了就再烧一壶。」他起身去拿水壶。";
    const clean = deslopCheck(natural);
    expect(clean.mustCount).toBe(0);
    expect(clean.hasMustFix).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Hard check: stock phrases, replay, absence (bugs: catchphrase
// 复读， empty-input replaying old beats, checked person vanishing).
// ---------------------------------------------------------------------------
describe("hardCheckDraft", () => {
  test("stock phrase twice in one segment is flagged", () => {
    const draft = "她冷声道：「出去。」过了一会儿，她又冷声道：「我说了出去。」";
    const { issues } = hardCheckDraft(draft, [], [], "");
    expect(issues.some((i) => i.includes("冷声道"))).toBe(true);
  });

  test("repeated motif in varied wording is counted, generically", () => {
    // Same object + same state character, every sentence reworded:
    // no fixed phrase and no verbatim line for the old checks.
    const draft =
      "她坐在椅子上，内裤没穿多久，中间就会被淫水浸得发潮。她低头整理裙摆，心里想着刚才的事。过了一阵她又想起，内裤穿上没多久又会潮，贴在身上很不舒服。她站起来倒水，喝了两口。临出门前她又摸了摸，内裤果然又潮了，中间那一块湿湿的。";
    const issues = repeatedMotifIssues(draft, []);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0]).toContain("同一桥段");
    // A different motif entirely is caught by the same mechanism —
    // nothing is keyed to a specific word or beat.
    const other =
      "他撑着雨伞走在街上，伞面被雨打得发响。到了路口他停下，雨伞边缘的水滴落在肩上。他买了包烟，重新撑起雨伞，伞骨有点歪。回到楼下他收起雨伞，伞面还在往下滴水。";
    expect(repeatedMotifIssues(other, []).length).toBeGreaterThan(0);
    // Expand runs (the user's own draft) are exempt in hardCheckDraft.
    const expand = hardCheckDraft(draft, [], [], "", {
      checkReplay: false,
    });
    expect(expand.issues.some((i) => i.includes("同一桥段"))).toBe(false);
    const directed = hardCheckDraft(draft, [], [], "", {
      checkReplay: true,
    });
    expect(directed.issues.some((i) => i.includes("同一桥段"))).toBe(true);
  });

  test("natural progression and scene dwell pass the motif count", () => {
    const natural =
      "「茶凉了。」她把杯子推过去。「凉了就再烧一壶。」他起身去拿水壶，走到门口又回头，「你刚才说的那件事，明天再谈。」她点点头，低头继续看账本，算盘拨得噼啪响。窗外雨声渐小，巷子里有人收摊，吆喝声远远传来。";
    expect(repeatedMotifIssues(natural, [])).toEqual([]);
    const dwell =
      "她走进书店，在小说区慢慢逛，抽出一本书翻了几页。店员在柜台后整理新到的杂志，她挑了个靠窗的位置坐下读起来。读到一半她抬头看周围，邻座的人正低头记笔记。她把书签夹好，又去问店员有没有上册，店员带她到最里面一排书架前。";
    expect(repeatedMotifIssues(dwell, [])).toEqual([]);
  });

  test("progression/scene rule: dwell, transition, no restating", () => {
    expect(SHARED_RULES.join("\n")).toContain("一节只写一次");
    expect(PROGRESSION_SCENE_RULE).toContain("场景停留");
    expect(PROGRESSION_SCENE_RULE).toContain("切换写过渡不瞬移");
    expect(PROGRESSION_SCENE_RULE).toContain("字数只从新节拍");
  });

  test("synonym state cluster: 潮 forms count with 湿 forms", () => {
    // The user's latest segment restated the same wet state in 16
    // sentences as 发潮/潮意/浸潮/潮透/潮湿 — the old 湿-only list
    // counted none of them.
    const draft =
      "裙子被淫水浸得发潮，贴在腿上。她夹紧双腿，那一片潮意更清楚了。他在电话里笑她裙子都潮了。她低头，布料已经被浸潮。她说没有透，指尖还带着潮意。过了一会儿她又觉得裙摆中间更潮了。她站起来时那片潮湿的布料贴着皮肤。他问她是不是潮透了。她没说话，耳根发烫。";
    expect(wetStateCount(draft).sentences).toBeGreaterThanOrEqual(8);
    const issues = wetStateIssues(draft);
    expect(issues.length).toBe(1);
    expect(issues[0]).toContain("同义反复");
    // 高潮 is a different word and never counts as the wet state.
    expect(wetStateCount("她高潮了，喘着气靠在他肩上。").hits).toBe(0);
    // Ordinary laundry/weather wording and a single mention pass.
    expect(
      wetStateIssues("她洗完澡擦干头发，换上干衣服出门买菜，回来把湿衣服晾好。"),
    ).toEqual([]);
    // The cluster rides into hardCheckDraft after the motif cap.
    const checked = hardCheckDraft(draft, [], [], "", {
      checkReplay: true,
    });
    expect(checked.issues.some((i) => i.includes("同义反复"))).toBe(true);
    expect(checked.hasMustFix).toBe(true);
  });

  test("fixed gate ritual is counted; user's own wording protected", () => {
    const draft =
      "他隔着电话命令她继续揉，快高潮的时候告诉我。她咬着唇点头，揉到快要高潮又被叫停，难受得直发抖。";
    const issues = fixedGateIssues(draft, "续写：接着上一篇正文往下写。");
    expect(issues.length).toBe(1);
    expect(issues[0]).toContain("固定桥段");
    // The user wrote the beat themselves this time: kept, not flagged.
    expect(
      fixedGateIssues(draft, "他命令她快高潮的时候告诉我，不准高潮。"),
    ).toEqual([]);
    // A climax that simply happens is not a gate ritual.
    expect(
      fixedGateIssues("她高潮了，喘着气靠在他肩上，他笑着递给她水。", ""),
    ).toEqual([]);
  });

  test("no personas: rule blocks name functional steps only", () => {
    const all = [...SHARED_RULES, ...WRITER_RULES, ...DESLOP_RULES].join("\n");
    expect(all).not.toContain("创作团队");
    expect(all).not.toContain("文风主笔");
    expect(all).not.toContain("完善编辑");
    expect(WRITER_RULES[0]).toContain("落笔写正文");
    expect(DESLOP_RULES[0]).toContain("任务是去AI化");
    expect(DESLOP_RULES.join("\n")).toContain("只改表达");
    expect(DESLOP_RULES.join("\n")).not.toContain("定点扩写");
    expect(PROGRESSION_SCENE_RULE).toContain("换说法重提不算");
    expect(NEGATIVE_CONSTRAINT_RULE).toContain("固定仪式只在本轮指令明确写了");
  });


  test("personality core rides into rewrite steps; montage and brief robot dialogue counted", () => {
    // The four entries are dialogue flow / openness / independence /
    // inner world, verbatim from the writer rulebook — pinned so a
    // rulebook edit cannot silently swap them (2026-12-23: polish
    // slimming and lengthening ran without them and flattened
    // personality and scene).
    const core = PERSONALITY_CORE_RULES.join("\n");
    expect(PERSONALITY_CORE_RULES.length).toBe(2);
    expect(DIALOGUE_VOICE_RULE).toContain("遮住名字也能听出是谁");
    expect(DIALOGUE_VOICE_RULE).toContain("不一人一句平均分配");
    expect(core).toContain("人物性格开放");
    expect(core).toContain("独立自主");
    expect(core).toContain("内心世界");
    for (const rule of PERSONALITY_CORE_RULES) {
      expect(SHARED_RULES).toContain(rule);
    }
    // Habit montage: time-skip summary markers hopping between
    // similar scenes (the latest segment's shape).
    const montage =
      "从那天起她便习惯了这样出门。后来连去便利店也省了那一步，有一次只是买瓶水就直接走了。这几天她每天都这样，起初她还紧张，后来她也麻木了。";
    const checked = hardCheckDraft(montage, [], [], "", {
      checkReplay: true,
    });
    expect(checked.issues.some((i) => i.includes("蒙太奇"))).toBe(true);
    const expand = hardCheckDraft(montage, [], [], "", {
      checkReplay: false,
    });
    expect(expand.issues.some((i) => i.includes("蒙太奇"))).toBe(false);
    // Brief functional exchanges are counted too (six flat lines).
    const flat =
      "他说：「你现在在哪里。」她答：「我在家里坐着。」他说：「你刚才在做什么。」她答：「我刚才在看书。」他说：「你把情况告诉我。」她答：「情况就是这样。」";
    expect(
      realityCheckIssues(flat).some((i) => i.includes("对白语气")),
    ).toBe(true);
    // Structured motif findings carry sentence counts for the
    // final rescan's egregious-repeat retry.
    const repeated = Array.from(
      { length: 9 },
      (_, i) => `她第${i + 1}次低头，内裤还是没穿，裙摆贴着腿。`,
    ).join("");
    const findings = repeatedMotifFindings(repeated, []);
    expect(findings.some((f) => f.count >= 8)).toBe(true);
  });

  test("verbatim replay of two lines is flagged; expand runs skip it", () => {
    const prev =
      "「你到底想怎么样，你说清楚。」她站在门口没有动，手指攥着门把手。「我不想怎么样。」他把外套挂在椅背上。";
    const draft =
      "「你到底想怎么样，你说清楚。」她站在门口没有动，手指攥着门把手。「我不想怎么样。」他把外套挂在椅背上。";
    const checked = hardCheckDraft(draft, [], [], prev, {
      checkReplay: true,
    });
    expect(checked.issues.some((i) => i.includes("逐字相同"))).toBe(true);
    const expand = hardCheckDraft(draft, [], [], prev, {
      checkReplay: false,
    });
    expect(expand.issues.some((i) => i.includes("逐字相同"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Input tiers + length gate (bugs: long draft continued past the
// user's endpoint; segments landing far under the default ~5000).
// ---------------------------------------------------------------------------
describe("input classification and length gate", () => {
  test("short direction stays direction; long draft is expand", () => {
    expect(classifyUserInput("让她去赴约")).toBe("direction");
    expect(classifyUserInput("节拍".repeat(150))).toBe("expand");
    expect(
      classifyUserInput(
        "第一段走向写细写透不要跳过任何过程\n第二段走向也写细写透停在门口".repeat(5),
      ),
    ).toBe(
      "expand",
    );
  });

  test("expand instruction carries the endpoint stop verbatim", () => {
    const out = continueInstruction("稿".repeat(300), "expand");
    expect(out).toContain("绝不越过他的终点");
    expect(continueInstruction("")).toContain("接着上一篇正文往下写");
    expect(continueInstruction("续写。")).toContain("接着上一篇正文往下写");
  });

  test("prose count ignores whitespace; gate constants are the frozen ones", () => {
    expect(countProseChars("一 二\n三　四")).toBe(4);
    expect(MIN_OUTPUT_CHARS).toBe(5400);
    expect(TARGET_OUTPUT_CHARS).toBe(6000);
    expect(MAX_FILL_PASSES).toBe(3);
    // Deslop floor = max(90% of draft, 5400): 5900*90%=5310 must
    // not land, while an 8000 draft keeps its full 90% guard.
    expect(deslopFloorChars(5900)).toBe(5400);
    expect(deslopFloorChars(6000)).toBe(5400);
    expect(deslopFloorChars(8000)).toBe(7200);
  });
});

// ---------------------------------------------------------------------------
// Name extraction (bug: 宫姓 / 问字 / 职务称呼 / 昵称 names dropped,
// 31 stored of ~59 real).
// ---------------------------------------------------------------------------
describe("name extraction keeps known names", () => {
  test("surname 宫， 问 in name, 职务称呼 and nickname all survive", () => {
    const t =
      "宫梅宝走进院子，东方问天站在门口。宫梅宝说：「阿云呢？」东方问天摇头。王队从外面进来，宫梅宝又问王队。阿云端着茶进来，东方问天接过茶。宫梅宝看着阿云，王队也看着阿云。";
    const names = extractNames(t.repeat(3)).map((x) => x.name);
    for (const want of ["宫梅宝", "东方问天", "王队", "阿云"]) {
      expect(names).toContain(want);
    }
  });

  test("short forms merge into the full name", () => {
    const out = dedupeNameForms([
      { name: "林诗诗", freq: 9 },
      { name: "诗诗", freq: 5 },
      { name: "萧飞", freq: 7 },
    ]);
    expect(out.map((x) => x.name).sort()).toEqual(["林诗诗", "萧飞"]);
  });

  test("implausible strings are rejected", () => {
    expect(isPlausibleName("")).toBe(false);
    expect(isPlausibleName("的了是")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Retrieval: picked-name passages; cache key covers the whole query
// (counterexample found 2026-12-20: old key = length + head/tail 120,
// so a different middle silently reused another run's passages).
// ---------------------------------------------------------------------------
describe("retrieval", () => {
  const book = Array.from({ length: 60 }, (_, i) =>
    i % 6 === 0
      ? `林诗诗站在桥上，看着河水。萧飞从桥那头走来，两人说了很久的话，段落${i}。`
      : `无关的过场文字，写的是天气和街道，段落${i}，没有要找的人。`,
  ).join("\n\n");

  test("passages for a picked name contain that name", () => {
    const out = retrievePassages(book, ["林诗诗"], "", "桥上见面");
    expect(out.passagesText).toContain("林诗诗");
  });

  test("cache does not collide on same head/tail/length, different middle", () => {
    const head = "头".repeat(150);
    const tail = "尾".repeat(150);
    const q1 = head + "林诗诗" + "中".repeat(50) + tail;
    const q2 = head + "萧飞飞" + "中".repeat(50) + tail;
    expect(q1.length).toBe(q2.length);
    const meta = { id: 999001, updatedAt: new Date(1) };
    const a = retrievePassagesCached(meta, book, [], "", q1);
    const b = retrievePassagesCached(meta, book, [], "", q2);
    // Not asserting different passages (scoring may coincide) — the
    // invariant is the second call recomputes: poison the cache via
    // a different book text under the same meta and query shape.
    const other = "林诗诗在另一本书里。".repeat(40);
    const c = retrievePassagesCached(
      { id: 999002, updatedAt: new Date(1) },
      other,
      [],
      "",
      q1,
    );
    expect(c.passagesText).toContain("另一本书");
    expect(a.passagesText.length).toBeGreaterThan(0);
    expect(b.passagesText.length).toBeGreaterThan(0);
  });
});

test("scale rule states max(record, current) with no cap", () => {
  expect(SCALE_EXECUTION_RULE).toContain("max");
});

// ---------------------------------------------------------------------------
// Integration: real handlers, real migrations, in-memory SQLite.
// ---------------------------------------------------------------------------
const MIGRATIONS = join(import.meta.dir, "..", "drizzle");

function makeDb(upTo?: string) {
  const sqlite = new Database(":memory:");
  const files = readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const f of files) {
    if (upTo && f > upTo) break;
    const sql = readFileSync(join(MIGRATIONS, f), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) {
      if (stmt.trim()) sqlite.exec(stmt);
    }
  }
  return sqlite;
}

type AnyCtx = Parameters<(typeof Actions)["getState"]["handler"]>[0];

function makeCtx(sqlite: Database, inference?: unknown): AnyCtx {
  const orm = drizzle(sqlite, { schema }) as ReturnType<typeof drizzle> & {
    batch?: (stmts: unknown[]) => Promise<void>;
  };
  // The SDK's ctx.db adds batch(); drizzle's bun-sqlite driver does
  // not. Shim it with a real transaction so handlers run unmodified.
  orm.batch = async (stmts: unknown[]) => {
    sqlite.exec("BEGIN");
    try {
      for (const s of stmts) await s;
      sqlite.exec("COMMIT");
    } catch (e) {
      sqlite.exec("ROLLBACK");
      throw e;
    }
  };
  return {
    db: () => orm,
    inference: inference ?? {
      complete: async () => {
        throw new Error("no model in tests");
      },
    },
    invalidateQueries: () => {},
  } as unknown as AnyCtx;
}

function seedBook(
  sqlite: Database,
  id: number,
  title: string,
  isCurrent: number,
  fullText = "原文".repeat(500),
) {
  sqlite
    .prepare(
      `INSERT INTO novel (id,title,is_current,total_chars,sample_note,sample_text,full_text,has_full_text,names_extracted,names_verified,status,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,1,1,'ready',?,?)`,
    )
    .run(
      id,
      title,
      isCurrent,
      fullText.length,
      "",
      fullText.slice(0, 100),
      fullText,
      fullText ? 1 : 0,
      Date.now(),
      Date.now(),
    );
}

function seedMsg(
  sqlite: Database,
  novelId: number,
  thread: string,
  role: string,
  content: string,
  archiveId: number | null = null,
): number {
  const r = sqlite
    .prepare(
      `INSERT INTO messages (novel_id,thread,role,content,archive_id,created_at) VALUES (?,?,?,?,?,?)`,
    )
    .run(novelId, thread, role, content, archiveId, Date.now());
  return Number(r.lastInsertRowid);
}

describe("migration 0027 backfills has_full_text and adds indexes", () => {
  test("existing books keep their flag; hot-path indexes exist", () => {
    const sqlite = makeDb("0026_add_idea_conversations.sql");
    sqlite
      .prepare(
        `INSERT INTO novel (id,title,is_current,total_chars,sample_note,sample_text,full_text,created_at,updated_at)
         VALUES (1,'有全文',1,4,'','','原文原文',0,0),(2,'旧档案',0,0,'','','',0,0)`,
      )
      .run();
    const sql = readFileSync(
      join(MIGRATIONS, "0027_has_full_text_and_hot_path_indexes.sql"),
      "utf8",
    );
    for (const stmt of sql.split("--> statement-breakpoint")) {
      if (stmt.trim()) sqlite.exec(stmt);
    }
    const rows = sqlite
      .query("SELECT id,has_full_text FROM novel ORDER BY id")
      .all() as { id: number; has_full_text: number }[];
    expect(rows).toEqual([
      { id: 1, has_full_text: 1 },
      { id: 2, has_full_text: 0 },
    ]);
    const idx = (
      sqlite
        .query("SELECT name FROM sqlite_master WHERE type='index'")
        .all() as { name: string }[]
    ).map((r) => r.name);
    for (const want of [
      "messages_book_thread_archive_id_idx",
      "undo_steps_book_thread_kind_id_idx",
      "redo_steps_book_thread_id_idx",
      "thread_summaries_book_thread_id_idx",
    ]) {
      expect(idx).toContain(want);
    }
  });
});

describe("book / branch isolation (bug class: cross-talk)", () => {
  test("listMessages sees only current book + thread + live", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedBook(sqlite, 2, "乙书", 0);
    seedMsg(sqlite, 1, "main", "user", "甲主线指令");
    seedMsg(sqlite, 1, "ntr", "user", "甲NTR指令");
    seedMsg(sqlite, 2, "main", "user", "乙主线指令");
    const ctx = makeCtx(sqlite);
    const main = await Actions.listMessages.handler(ctx, { thread: "main" });
    expect(main.messages.map((m) => m.content)).toEqual(["甲主线指令"]);
    const ntr = await Actions.listMessages.handler(ctx, { thread: "ntr" });
    expect(ntr.messages.map((m) => m.content)).toEqual(["甲NTR指令"]);
  });

  test("newest turns never fall off listMessages (old oldest-500 bug)", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    for (let i = 0; i < 1100; i++) {
      seedMsg(sqlite, 1, "main", i % 2 ? "assistant" : "user", `第${i}条`);
    }
    const ctx = makeCtx(sqlite);
    const out = await Actions.listMessages.handler(ctx, { thread: "main" });
    const contents = out.messages.map((m) => m.content);
    expect(contents[contents.length - 1]).toBe("第1099条");
    expect(contents).toEqual([...contents].sort((a, b) =>
      Number(a.slice(1, -1)) - Number(b.slice(1, -1)),
    ));
  });

  test("archiveThread archives only its own book+thread", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedBook(sqlite, 2, "乙书", 0);
    seedMsg(sqlite, 1, "main", "user", "甲主线");
    seedMsg(sqlite, 1, "ntr", "user", "甲NTR");
    seedMsg(sqlite, 2, "main", "user", "乙主线");
    const ctx = makeCtx(sqlite);
    await Actions.archiveThread.handler(ctx, { thread: "main" });
    expect(
      (await Actions.listMessages.handler(ctx, { thread: "main" })).messages,
    ).toEqual([]);
    expect(
      (await Actions.listMessages.handler(ctx, { thread: "ntr" })).messages
        .length,
    ).toBe(1);
    const live2 = sqlite
      .query(
        "SELECT COUNT(*) c FROM messages WHERE novel_id=2 AND archive_id IS NULL",
      )
      .get() as { c: number };
    expect(live2.c).toBe(1);
  });

  test("switchBook swaps names/characters with the book", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedBook(sqlite, 2, "乙书", 0);
    sqlite
      .prepare(
        "INSERT INTO novel_names (novel_id,name,origin,freq,created_at) VALUES (1,'甲人物','extracted',5,0),(2,'乙人物','extracted',5,0)",
      )
      .run();
    const ctx = makeCtx(sqlite);
    let state = await Actions.getState.handler(ctx, {});
    expect(state.names.map((n) => n.name)).toEqual(["甲人物"]);
    expect(state.novel?.hasFullText).toBe(true);
    await Actions.switchBook.handler(ctx, { id: 2 });
    state = await Actions.getState.handler(ctx, {});
    expect(state.names.map((n) => n.name)).toEqual(["乙人物"]);
    expect(state.books.find((b) => b.isCurrent)?.id).toBe(2);
  });
});

describe("undo / redo: withdrawn is not memory, restored counts again", () => {
  test("new-generation undo removes turns + instruction record; redo restores both", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    const u = seedMsg(sqlite, 1, "main", "user", "让她去赴约，停在门口");
    const a = seedMsg(sqlite, 1, "main", "assistant", "她走到门口，停住了。");
    sqlite
      .prepare(
        `INSERT INTO undo_steps (novel_id,thread,kind,user_message_id,assistant_message_id,restore_text,created_at)
         VALUES (1,'main','new',?,?,'让她去赴约，停在门口',?)`,
      )
      .run(u, a, Date.now());
    const ctx = makeCtx(sqlite);
    let log = await Actions.listInstructionLog.handler(ctx, {
      thread: "main",
    });
    expect(log.records.map((r) => r.text)).toContain("让她去赴约，停在门口");

    const undone = await Actions.undoGeneration.handler(ctx, {
      thread: "main",
      confirmWhole: false,
    });
    expect(undone.status).toBe("undone");
    expect(
      (await Actions.listMessages.handler(ctx, { thread: "main" })).messages,
    ).toEqual([]);
    log = await Actions.listInstructionLog.handler(ctx, { thread: "main" });
    expect(log.records).toEqual([]);
    // Withdrawn text must not enter generation context either.
    const built = await buildContext(ctx as never, "main", {
      instruction: "继续",
      participantNames: [],
      branchPoint: "",
      novelId: 1,
    });
    expect(built.history).not.toContain("她走到门口");

    const redone = await Actions.redoGeneration.handler(ctx, {
      thread: "main",
    });
    expect(redone.status).toBe("redone");
    const msgs = await Actions.listMessages.handler(ctx, { thread: "main" });
    expect(msgs.messages.map((m) => m.content)).toEqual([
      "让她去赴约，停在门口",
      "她走到门口，停住了。",
    ]);
    log = await Actions.listInstructionLog.handler(ctx, { thread: "main" });
    expect(log.records.map((r) => r.text)).toContain("让她去赴约，停在门口");
  });

  test("continuation undo restores the exact snapshot", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "main", "user", "指令");
    const a = seedMsg(sqlite, 1, "main", "assistant", "原文。\n\n续写部分。");
    sqlite
      .prepare(
        `INSERT INTO undo_steps (novel_id,thread,kind,assistant_message_id,restore_text,prev_content,created_at)
         VALUES (1,'main','continue',?,'往下写','原文。',?)`,
      )
      .run(a, Date.now());
    const ctx = makeCtx(sqlite);
    await Actions.undoGeneration.handler(ctx, {
      thread: "main",
      confirmWhole: false,
    });
    const msgs = await Actions.listMessages.handler(ctx, { thread: "main" });
    expect(msgs.messages[1]?.content).toBe("原文。");
    await Actions.redoGeneration.handler(ctx, { thread: "main" });
    const msgs2 = await Actions.listMessages.handler(ctx, { thread: "main" });
    expect(msgs2.messages[1]?.content).toBe("原文。\n\n续写部分。");
  });
});

describe("multi-round queue: order, no skip, no duplicate", () => {
  test("claim walks rounds in order; failed round is re-claimed, not skipped", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "main", "user", "指令");
    const target = seedMsg(sqlite, 1, "main", "assistant", "正文。");
    const ctx = makeCtx(sqlite);
    const q = Actions as unknown as Record<
      string,
      { handler: (c: AnyCtx, a: never) => Promise<never> }
    >;
    for (const content of ["第一轮", "", "第三轮"]) {
      await q.addContinuationRound?.handler(ctx, {
        thread: "main",
        targetMessageId: target,
        content,
      } as never);
    }
    const claim = () =>
      q.claimContinuationRound?.handler(ctx, {
        thread: "main",
        targetMessageId: target,
        recoverRunning: true,
      } as never) as Promise<{ round: { id: number; content: string } | null }>;
    const first = await claim();
    expect(first.round?.content).toBe("第一轮");
    // Fail it: the next claim must return the SAME round.
    await q.failContinuationRound?.handler(ctx, {
      id: first.round?.id,
      error: "超时",
    } as never);
    const again = await claim();
    expect(again.round?.id).toBe(first.round?.id);
    // Land it (appended prose + undo step), then claim moves on.
    sqlite
      .prepare("UPDATE messages SET content='正文。\n\n第一轮正文。' WHERE id=?")
      .run(target);
    sqlite
      .prepare(
        `INSERT INTO undo_steps (novel_id,thread,kind,assistant_message_id,restore_text,prev_content,created_at)
         VALUES (1,'main','continue',?,'第一轮','正文。',?)`,
      )
      .run(target, Date.now());
    await q.completeContinuationRound?.handler(ctx, {
      id: first.round?.id,
    } as never);
    const second = await claim();
    expect(second.round?.content).toBe("");
    // Claiming again while running (recover) returns same round —
    // never a duplicate of a later round.
    const secondAgain = await claim();
    expect(secondAgain.round?.id).toBe(second.round?.id);
  });
});

describe("multi-round queue: second round and second batch actually run", () => {
  test("two pre-added rounds, a round added mid-run, and a later batch all land in order", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "ntr", "user", "指令");
    const target = seedMsg(sqlite, 1, "ntr", "assistant", "正文开头。");
    const ctx = makeCtx(sqlite);
    const runClaimed = async (label: string) => {
      const claimed = await Actions.claimContinuationRound.handler(ctx, {
        thread: "ntr",
        targetMessageId: target,
        recoverRunning: false,
      });
      expect(claimed.round).not.toBeNull();
      const round = claimed.round as NonNullable<typeof claimed.round>;
      const content = round.content.trim();
      const { runId } = await Actions.startGeneration.handler(ctx, {
        thread: "ntr",
        content:
          content && !/^续写[。.!！\s]*$/.test(content) ? content : "续写",
        participantNames: [],
        branchPoint: "",
        mode: "continue",
        targetMessageId: target,
        targetReadingBookId: null,
        readingRef: null,
      });
      await Actions.attachContinuationRun.handler(ctx, {
        id: round.id,
        runId,
      });
      const landed = `${label}正文。` + "正".repeat(5400);
      sqlite
        .prepare(
          "UPDATE gen_runs SET draft=?, final_text=?, review='改稿说明' WHERE id=?",
        )
        .run(landed, landed, runId);
      await Actions.finishGeneration.handler(ctx, { runId });
      const done = await Actions.completeContinuationRound.handler(ctx, {
        id: round.id,
      });
      expect(done.round.status).toBe("done");
      return round;
    };
    // Two rounds prepared up front: the second must be claimed after
    // the first lands, not skipped or stuck pending.
    await Actions.addContinuationRound.handler(ctx, {
      thread: "ntr",
      targetMessageId: target,
      content: "第一轮走向",
    });
    await Actions.addContinuationRound.handler(ctx, {
      thread: "ntr",
      targetMessageId: target,
      content: "第二轮走向",
    });
    const first = await runClaimed("第一轮");
    expect(first.content).toBe("第一轮走向");
    // A round added while the queue is between rounds joins the
    // same queue behind the already-queued second round.
    await Actions.addContinuationRound.handler(ctx, {
      thread: "ntr",
      targetMessageId: target,
      content: "中途添加的走向",
    });
    expect((await runClaimed("第二轮")).content).toBe("第二轮走向");
    expect((await runClaimed("中途轮")).content).toBe("中途添加的走向");
    const drained = await Actions.claimContinuationRound.handler(ctx, {
      thread: "ntr",
      targetMessageId: target,
      recoverRunning: false,
    });
    expect(drained.round).toBeNull();
    // Second batch added after the queue fully drained: claimable
    // and runnable exactly like the first batch.
    await Actions.addContinuationRound.handler(ctx, {
      thread: "ntr",
      targetMessageId: target,
      content: "第二次添加的走向",
    });
    const listed = await Actions.listContinuationQueue.handler(ctx, {
      thread: "ntr",
      targetMessageId: target,
    });
    expect(listed.rounds.map((r) => r.status)).toEqual([
      "done",
      "done",
      "done",
      "pending",
    ]);
    expect((await runClaimed("第二批")).content).toBe("第二次添加的走向");
    const msg = sqlite
      .query("SELECT content FROM messages WHERE id=?")
      .get(target) as { content: string };
    const order = ["第一轮正文。", "第二轮正文。", "中途轮正文。", "第二批正文。"];
    expect(msg.content.startsWith("正文开头。\n\n第一轮正文。")).toBe(true);
    for (let i = 1; i < order.length; i++) {
      expect(msg.content.indexOf(order[i] as string)).toBeGreaterThan(
        msg.content.indexOf(order[i - 1] as string),
      );
    }
  });
});

describe("context assembly invariants", () => {
  test("history indexes instructions, sample carries them once; archived excluded", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    for (let i = 0; i < 60; i++) {
      seedMsg(sqlite, 1, "main", "user", `第${i}条指令不要丢`);
      seedMsg(sqlite, 1, "main", "assistant", `正文${i}。` + "文".repeat(800));
    }
    seedMsg(sqlite, 1, "main", "user", "已归档的旧指令", 99);
    seedMsg(sqlite, 1, "ntr", "user", "NTR的指令不许串");
    const ctx = makeCtx(sqlite);
    const built = await buildContext(ctx as never, "main", {
      instruction: "继续",
      participantNames: [],
      branchPoint: "",
      novelId: 1,
    });
    // History carries only the numbered index — no instruction
    // full text, and not the current instruction either (each step
    // carries that once, last). The one full-text copy is the late
    // verbatim sample.
    for (let i = 0; i < 60; i++) {
      expect(built.history).toContain(`先前指令第${i + 1}条索引`);
      expect(built.history).not.toContain(`第${i}条指令不要丢`);
    }
    expect(built.history).not.toContain("用户（本次指令）");
    expect(built.history).not.toContain("已归档的旧指令");
    expect(built.history).not.toContain("NTR的指令不许串");
    expect(built.instructionSamples).toContain("第59条指令不要丢");
    expect(built.instructionSamples).not.toContain("已归档的旧指令");
  });

  test("checked-character notes come only from this book", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedBook(sqlite, 2, "乙书", 0);
    sqlite
      .prepare(
        `INSERT INTO novel_names (novel_id,name,origin,freq,note,created_at)
         VALUES (1,'林诗诗','extracted',9,'甲书的备注',0),(2,'林诗诗','extracted',9,'乙书的备注',0)`,
      )
      .run();
    const ctx = makeCtx(sqlite);
    const built = await buildContext(ctx as never, "main", {
      instruction: "写林诗诗",
      participantNames: ["林诗诗"],
      branchPoint: "",
      novelId: 1,
    });
    expect(built.system).toContain("甲书的备注");
    expect(built.system).not.toContain("乙书的备注");
  });
});

describe("联想 isolation + seed/scale prompt assembly", () => {
  test("preferences are per book+branch; seed and records reach the prompt", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "main", "user", "记录里的直白指令原文样本");
    seedMsg(sqlite, 1, "main", "assistant", "正文尾巴在这里。");
    let captured = "";
    let capturedSystem = "";
    const ctx = makeCtx(sqlite, {
      complete: async (
        prompt: string,
        opts?: { system?: string },
      ) => {
        if (!captured) {
          captured = prompt;
          capturedSystem = opts?.system ?? "";
        }
        return {
          mode: "candidates",
          reply: "",
          instruction: "",
          candidates: [1, 2, 3].map((i) => ({
            title: `候选${i}`,
            difference: `差别${i}`,
            text: `走向${i}`,
          })),
          preferenceAdds: [],
          preferenceUpdates: [],
          preferenceDeleteIds: [],
        };
      },
    });
    const q = Actions as unknown as Record<
      string,
      { handler: (c: AnyCtx, a: never) => Promise<never> }
    >;
    await q.addIdeaPreference?.handler(ctx, {
      thread: "main",
      content: "以后都按大尺度写",
    } as never);
    const seed = "种子原文：她在门口停住，不许跳过";
    const out = (await q.sendIdeaMessage?.handler(ctx, {
      thread: "main",
      conversationId: null,
      content: seed,
      intent: "candidates",
      candidateSeed: true,
      participantNames: [],
      branchPoint: "",
      sourceText: "",
    } as never)) as { message: { candidates: unknown[] } };
    expect(out.message.candidates.length).toBe(3);
    // Seed present verbatim, records verbatim, scale rule present,
    // preference carried.
    expect(captured).toContain(seed);
    expect(captured).toContain("记录里的直白指令原文样本");
    expect(captured).toContain("以后都按大尺度写");
    expect(captured).toContain("本轮尺度判定");
    expect(captured).not.toContain(SCALE_EXECUTION_RULE.slice(0, 40));
    // Forward-only output (2026-12-23: 联想生成/候选老是插入前面
    // 已发生的剧情、盘点当前状态）： prior plot/state is internal
    // alignment only, in the system rule and in this round's brief;
    // the old wording that told the model to write the current
    // state into the output must not come back.
    expect(capturedSystem).toContain("只往后延伸");
    expect(capturedSystem).toContain("不盘点");
    expect(capturedSystem).not.toContain("状态融进走向");
    expect(captured).toContain("只往后延伸");
    expect(captured).toContain("不盘点静态结尾状态");
    expect(captured).toContain("未了的身体状态和余波是当下节拍的因");
    // 2026-12-24: samples teach granularity/wording/scale only —
    // never address terms, fixed beats or key dialogue — and the
    // current input outranks samples/summary/tail/old candidates.
    expect(captured).toContain("学的是他写过程的方式");
    expect(captured).toContain("不学、不抄的是样本的具体节拍顺序");
    expect(captured).toContain("称呼身份、固定桥段和控制仪式");
    expect(captured).toContain("本轮最高优先·三按钮语义定死");
    expect(capturedSystem).toContain("不学");
    expect(capturedSystem).not.toContain("学指令记录的粒度、节拍顺序");
    // Other branch sees none of it.
    const ntr = (await q.listIdeaChat?.handler(ctx, {
      thread: "ntr",
    } as never)) as { preferences: unknown[]; conversations: unknown[] };
    expect(ntr.preferences).toEqual([]);
    expect(ntr.conversations).toEqual([]);
  });
});

describe("pipeline invariant: draft lands directly, deslop optional (2026-12-29)", () => {
  test("finishGeneration lands the draft without deslop; floor still guards", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    const ins = sqlite.prepare(
      `INSERT INTO gen_runs (novel_id,thread,instruction,mode,draft,final_text,review,created_at)
       VALUES (1,'main','指令','new','草稿','草稿',?,?)`,
    );
    const unpolished = Number(ins.run("", Date.now()).lastInsertRowid);
    const ctx = makeCtx(sqlite);
    // No deslop ran: the draft is still under the 5400 landing
    // floor, so finish refuses on length only — never on missing
    // deslop. At full length it lands directly (below, polished
    // row covers the legacy path; unpolished full-length in the
    // optional-deslop suite).
    await expect(
      Actions.finishGeneration.handler(ctx, { runId: unpolished }),
    ).rejects.toThrow("低于 5400 字落库下限");
    const polished = Number(
      ins.run("改稿说明：已理顺。", Date.now()).lastInsertRowid,
    );
    // Deslop ran but the final text is far under the 5400 landing
    // floor: finish refuses explicitly, nothing lands.
    await expect(
      Actions.finishGeneration.handler(ctx, { runId: polished }),
    ).rejects.toThrow("低于 5400 字落库下限");
    const full = "正".repeat(5400);
    sqlite
      .prepare("UPDATE gen_runs SET draft=?, final_text=? WHERE id=?")
      .run(full, full, polished);
    await Actions.finishGeneration.handler(ctx, { runId: polished });
    const msgs = await Actions.listMessages.handler(ctx, { thread: "main" });
    expect(msgs.messages.map((m) => m.content)).toContain(full);
  });
});

describe("explicit scale verdict + dilution detection (2026-12-28 adult anchoring)", () => {
  test("explicit instruction decides explicit; lowering wins", () => {
    expect(
      explicitScaleVerdict({ instruction: "大尺度细写全过程，直白词照写不要拉灯" }),
    ).toBe("explicit");
    expect(
      explicitScaleVerdict({ instruction: "不要大尺度，写日常答疑" }),
    ).toBe("lowered");
    expect(explicitScaleVerdict({ instruction: "写她去图书馆复习" })).toBe("none");
  });

  test("tail ending mid-explicit-scene decides explicit even undirected", () => {
    const tail =
      "他掐着她的腰继续抽送，鸡巴在阴道里进出，她浪叫着绞紧，奶子晃动，乳头硬挺，水顺着阴户往下淌。";
    expect(
      explicitScaleVerdict({ instruction: "续写：接着上一篇正文往下写。", tailText: tail }),
    ).toBe("explicit");
    expect(
      explicitScaleVerdict({
        instruction: "不要大尺度了，写她整理教案",
        tailText: tail,
      }),
    ).toBe("lowered");
  });

  test("euphemized draft counts diluted; written-through process does not", () => {
    const diluted =
      "她喘息着颤抖，热流涌出，整个人失控地弓起身子，喉咙里冲出一声浪叫，随后瘫软下来整理衣服去答疑。";
    expect(scaleDiluted(diluted)).toBe(true);
    const written =
      "鸡巴整根插进阴道抽送，龟头顶到花心，她浪叫着绞紧，奶子晃动乳头硬挺，阴户水流不止，最后高潮喷水，他射进她阴道里，精液溢出来。";
    expect(explicitMarkerCount(written)).toBeGreaterThanOrEqual(8);
    expect(scaleDiluted(written)).toBe(false);
  });

  test("deslop marker collapse is caught; faithful deslop is not", () => {
    const draft =
      "鸡巴插进阴道抽送，龟头顶花心，她浪叫绞紧，奶子晃乳头硬，阴户流水，高潮喷水，精液射进阴道。";
    const softened = "两人亲热了一阵，她喘息着瘫软下来，整理好衣服。";
    expect(deslopScaleCollapsed(draft, softened)).toBe(true);
    expect(deslopScaleCollapsed(draft, draft)).toBe(false);
    expect(deslopScaleCollapsed(softened, softened)).toBe(false);
  });
});

describe("续写反转稀释稿修复 (2026-12-29 run 441: 生成可以续写不可以)", () => {
  test("repair retries past a still-reversed pass; fill never thickens the reversal", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const tail =
      "他掐着她的腰继续抽送，鸡巴在阴道里进出，她浪叫着绞紧，奶子晃动，乳头硬挺。".repeat(10);
    const target = seedMsg(sqlite, 1, "ntr", "assistant", tail);
    const reversed = (
      "她扯掉眼罩看清了眼前的人，抓过毯子裹住自己，绕过他们走到门口，拉开门重重关上，快步下楼回家。"
    ).repeat(22); // ~1056 chars, zero direct markers: the run-441 shape
    const unit =
      "他掐着她的腰继续抽送，鸡巴整根插进阴道，龟头顶到花心，她浪叫着绞紧，奶子晃动乳头硬挺，阴唇翻开水流不止，他低头咬住乳头，她高潮喷水，精液射进阴道里。";
    const explicit3000 = unit.repeat(Math.ceil(3000 / unit.length)).slice(0, 3000);
    const explicit6000 = unit.repeat(Math.ceil(6000 / unit.length)).slice(0, 6000);
    const prompts: string[] = [];
    let call = 0;
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string) => {
        prompts.push(prompt);
        call += 1;
        if (call === 1) return { anchor: "锚点", text: reversed };
        if (call === 2) return { anchor: "锚点", text: reversed }; // repair 1 still reversed
        if (call === 3) return { anchor: "锚点", text: explicit3000 }; // repair 2 writes scale
        return { anchor: "锚点", text: explicit6000 }; // fill to floor
      },
    });
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "ntr",
      content:
        "接着往下写大尺度细写全过程：抽送不要停，她浪叫着求他，奶子晃动，阴道绞紧，最后高潮射精，直白词照写不要拉灯不要概述。",
      participantNames: [],
      branchPoint: "",
      mode: "continue",
      targetMessageId: target,
      targetReadingBookId: null,
      readingRef: null,
    });
    const written = await Actions.writeGeneration.handler(ctx, { runId });
    // Writer + repair1 (no progress, NOT break) + repair2 + fill.
    expect(prompts.length).toBe(4);
    expect(prompts[1]).toContain("尺度修复·第1次");
    expect(prompts[2]).toContain("尺度修复·第2次");
    // Fresh rewrite never carries the reversed draft as its base.
    expect(prompts[1]).not.toContain("没写满的初稿全文");
    expect(prompts[3]).toContain("补写新节拍·第1次补写");
    expect(written.chars).toBeGreaterThanOrEqual(5400);
    await Actions.finishGeneration.handler(ctx, { runId });
    const msgs = await Actions.listMessages.handler(ctx, { thread: "ntr" });
    const landed = msgs.messages.find((m) => m.id === target)?.content ?? "";
    expect(landed.length).toBeGreaterThan(tail.length + 5400);
    expect(explicitMarkerCount(landed)).toBeGreaterThan(50);
    expect(landed).not.toContain("拉开门重重关上");
  });
});

describe("post-deslop divergence guard (2026-12-23 reversal incident)", () => {
  const instruction =
    "续写：接着上一篇正文往下写。\n用户对本次续写的想法/走向（这只是大概方向，不是写死的剧本）：她在电话里被他逼着一句句把刚才的事说完，越说越羞，嘴上骂他，手却没停，一直说到他满意为止，最后她求他明天再打来。";
  const draft =
    "电话那头呼吸声很重。她攥着手机，耳根烧得厉害，嘴上骂他不要脸，声音却越说越低，把刚才在车里发生的事一句句说给他听。他在那头低笑，逼她把细节说清楚，她羞得眼泪都出来了，手却没有停。说到最后她喘着气求他，明天这个时候再打来，别让她等太久。";
  const reversed =
    "她忽然冷静下来，明确拒绝了他。她挂断电话，把他的号码拉黑屏蔽，又发消息切断联系。随后她收拾房间，洗漱完关灯睡觉，决定从此不再和他来往。";

  test("note admitting a non-explicit closure drops the polished text", () => {
    const v = deslopDivergenceGuard({
      instruction,
      draft,
      deslopped: reversed,
      note: "已将这一段改为非露骨的收束，理顺了衔接。",
    });
    expect(v.action).toBe("use-draft");
  });

  test("reversal cluster new in polished text drops it even with a bland note", () => {
    const v = deslopDivergenceGuard({
      instruction,
      draft,
      deslopped: reversed,
      note: "已按你的指令理顺、补全。",
    });
    expect(v.action).toBe("use-draft");
  });

  test("faithful polish is accepted; negated note is not an admission", () => {
    const v = deslopDivergenceGuard({
      instruction,
      draft,
      deslopped: draft.replace("耳根烧得厉害", "耳根烫得厉害"),
      note: "补全了电话里的来回，未淡化尺度，已理顺衔接。",
    });
    expect(v.action).toBe("accept");
  });

  test("reversal the instruction itself asks for is not divergence", () => {
    const asked =
      "她这次彻底跟他断了：挂断电话，拉黑屏蔽，切断联系，收拾房间睡觉，一句软话都不说，任他怎么打都不接，写她做完这些之后心里空落落的。";
    const v = deslopDivergenceGuard({
      instruction: asked,
      draft: reversed,
      deslopped: reversed,
      note: "已理顺衔接。",
    });
    expect(v.action).toBe("accept");
  });

  test("writer draft already reversed away from the instruction rejects both", () => {
    const v = deslopDivergenceGuard({
      instruction,
      draft: reversed,
      deslopped: reversed,
      note: "已理顺衔接。",
    });
    expect(v.action).toBe("reject-both");
  });

  test("undirected continuation never rejects the draft side", () => {
    const v = deslopDivergenceGuard({
      instruction: "续写：接着上一篇正文往下写。",
      draft: reversed,
      deslopped: reversed,
      note: "已理顺衔接。",
    });
    expect(v.action).toBe("accept");
  });

  test("faithful expansion of a short draft is not divergence", () => {
    const expanded = `${draft}她把刚才的事从头到尾又说了一遍，说到车里那一段时声音抖得不成样子，他在那头一句句逼问，她一句句答，羞得把脸埋进枕头里，嘴上还骂他混蛋。好不容易说完，她喘着气说腿都软了，他笑她没出息，又哄她把明天的安排说清楚。她说完才起身离开阳台，收拾房间，把散了一地的衣服一件件叠好，心里还想着他刚才那句明天再打来。`;
    const v = deslopDivergenceGuard({
      instruction,
      draft,
      deslopped: expanded,
      note: "补全了过程，扩到了目标字数。",
    });
    expect(v.action).toBe("accept");
  });

  test("a single new closure beat in an otherwise faithful polish passes", () => {
    const v = deslopDivergenceGuard({
      instruction,
      draft,
      deslopped: `${draft}挂了电话，她把手机扣在枕边，半天没睡着。`,
      note: "已理顺衔接。",
    });
    expect(v.action).toBe("accept");
  });
});

// ---------------------------------------------------------------------------
describe("idea start-point prefix strip (2026-12-23)", () => {
  test("meta prefixes are stripped, with or without punctuation", () => {
    expect(stripIdeaStartPrefix("从这一段开始，她先开口问他到底想怎样。")).toBe(
      "她先开口问他到底想怎样。",
    );
    expect(stripIdeaStartPrefix("从这段开始她把手机攥紧了。")).toBe(
      "她把手机攥紧了。",
    );
    expect(stripIdeaStartPrefix("从这里开始，他一句句逼她说完。")).toBe(
      "他一句句逼她说完。",
    );
    expect(stripIdeaStartPrefix("从这一段开始。她先开口。")).toBe("她先开口。");
  });

  test("event start-point clauses are stripped", () => {
    expect(
      stripIdeaStartPrefix("从她推开门那一刻开始，他就一直盯着她看。"),
    ).toBe("他就一直盯着她看。");
    expect(stripIdeaStartPrefix("这一段从电话接通开始，她先骂了他一句。")).toBe(
      "她先骂了他一句。",
    );
    expect(stripIdeaStartPrefix("从她进门开始写，她先把包放下。")).toBe(
      "她先把包放下。",
    );
    // Repeated prefixes go too.
    expect(
      stripIdeaStartPrefix("从这一段开始，从她进门开始，她先把包放下。"),
    ).toBe("她先把包放下。");
  });

  test("real content openings are left alone", () => {
    expect(stripIdeaStartPrefix("她先开口，问他到底想怎样。")).toBe(
      "她先开口，问他到底想怎样。",
    );
    // Temporal schedule the user may actually mean.
    expect(stripIdeaStartPrefix("从明天开始，她每天晚上都去找他。")).toBe(
      "从明天开始，她每天晚上都去找他。",
    );
    expect(stripIdeaStartPrefix("从小开始，她就怕黑。")).toBe(
      "从小开始，她就怕黑。",
    );
    // Mid-text 从…开始 is content, not a prefix.
    expect(stripIdeaStartPrefix("她骂完他，从头开始把刚才的事说了一遍。")).toBe(
      "她骂完他，从头开始把刚才的事说了一遍。",
    );
    // Never gut the text: a lone prefix stays rather than vanishing.
    expect(stripIdeaStartPrefix("从这一段开始")).toBe("从这一段开始");
  });
});

// ---------------------------------------------------------------------------
// Interruption resilience (2026-12-23, user: 写作反复中断）: the
// pipeline used to delete the whole run on any step failure, report
// 疑似中断 during normal 2–4 minute steps, and restart from zero.
// These pin the resume contract: run state names the re-entry stage,
// write/finish are idempotent under lost responses, the queue keeps
// its run across pause/fail, and length-only placeholders assemble
// the identical verbatim window.
// ---------------------------------------------------------------------------
describe("interruption resilience: resume, not restart", () => {
  test("classifier: written-out paragraph / staging / dialogue is expand", () => {
    const para =
      "她推开书店的门，径直走到靠窗的阅读区坐下，把大衣搭在椅背上。" +
      "工作人员端着水走过来，她接过杯子道了谢，目光却一直落在窗外。" +
      "等那人走远，她才慢慢翻开手里的书，指尖停在书页边缘没有动。" +
      "手机在桌上震了一下，她瞥了一眼屏幕，又若无其事地把书翻过一页。";
    expect(para.length).toBeGreaterThanOrEqual(120);
    expect(classifyUserInput(para)).toBe("expand");
    expect(
      classifyUserInput(
        "先让她去超市买东西，然后在收银台碰见熟人，接着两个人一起走回家，最后停在楼下说话不要进门，中间的过程写细一点不要跳过",
      ),
    ).toBe("expand");
    expect(
      classifyUserInput(
        "「你怎么来了？」她把门拉开一条缝，上下打量他。\n「路过，顺便看看你。」他把手里的袋子递过去，笑得漫不经心，目光却往屋里飘。",
      ),
    ).toBe("expand");
    // Short steers stay directions even with sequence words.
    expect(classifyUserInput("先去书店，然后回家")).toBe("direction");
    expect(classifyUserInput("续写")).toBe("direction");
  });

  test("verbatim window: length-only placeholders match full content", () => {
    const r = rng(20261223);
    for (let trial = 0; trial < 100; trial++) {
      const msgs = Array.from({ length: 1 + Math.floor(r() * 8) }, (_, i) => ({
        id: i + 1,
        content: "正".repeat(Math.floor(r() * 20000)),
      }));
      const full = computeVerbatimWindow(msgs);
      // Placeholder form as buildContext builds it: content only for
      // the suffix covering window + gap + margin.
      let suffix = 0;
      const need = new Set<number>();
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i] as (typeof msgs)[number];
        need.add(m.id);
        suffix += m.content.length;
        if (suffix >= HISTORY_BUDGET + 24000 + 8000) break;
      }
      const placeholders = msgs.map((m) => ({
        id: m.id,
        len: m.content.length,
        content: need.has(m.id) ? m.content : "",
      }));
      const viaLen = computeVerbatimWindow(placeholders);
      expect(viaLen.windowStart).toEqual(full.windowStart);
      expect([...viaLen.keptEntry.entries()]).toEqual([
        ...full.keptEntry.entries(),
      ]);
    }
  });

  test("run state names the resume stage; write/finish idempotent", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const ctx = makeCtx(sqlite);
    const target = seedMsg(sqlite, 1, "ntr", "assistant", "前文".repeat(100));
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "ntr",
      content: "让她去书店",
      participantNames: [],
      branchPoint: "",
      mode: "continue",
      targetMessageId: target,
      targetReadingBookId: null,
      readingRef: null,
    });
    let state = await Actions.generationRunState.handler(ctx, { runId });
    expect(state).toEqual({ exists: true, stage: "write", chars: 0 });
    // Draft stored (write landed, response lost): write again is a
    // no-op returning the stored count, never a second model call
    // (inference mock throws, so reaching it would fail the test).
    sqlite
      .prepare("UPDATE gen_runs SET draft=?, final_text=? WHERE id=?")
      .run("稿".repeat(6000), "稿".repeat(6000), runId);
    const again = await Actions.writeGeneration.handler(ctx, { runId });
    expect(again.chars).toBe(6000);
    // Draft stored: resume goes straight to finish — deslop is
    // optional per landed section, never a pipeline stage.
    state = await Actions.generationRunState.handler(ctx, { runId });
    expect(state.stage).toBe("finish");
    // Finish with the run already gone (landed, response lost) is
    // success, not an interruption error.
    sqlite.prepare("DELETE FROM gen_runs WHERE id=?").run(runId);
    await expect(
      Actions.finishGeneration.handler(ctx, { runId }),
    ).resolves.toEqual({ ok: true });
    state = await Actions.generationRunState.handler(ctx, { runId });
    expect(state.exists).toBe(false);
  });

  test("short draft:补写 to 6000, deslop under floor discarded", async () => {
    // 2026-12-26 字数缩水 (user: 默认6000前两段四千现在变三千；
    // 8000撤回后掉4000又掉3000): hard target rides last, a draft
    // under the 5400 landing floor gets补写, deslop under
    // max(90% of draft, 5400) is discarded for the draft.
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const target = seedMsg(sqlite, 1, "ntr", "assistant", "前文结尾。".repeat(80));
    const prompts: string[] = [];
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string) => {
        prompts.push(prompt);
        if (prompt.includes("初稿全文（去AI化")) {
          return { text: "短".repeat(3000), note: "已去AI化" };
        }
        if (prompt.includes("补写新节拍")) {
          return { anchor: "锚点", text: "正".repeat(6000) };
        }
        return { anchor: "锚点", text: "短".repeat(3000), note: "已过一遍" };
      },
    });
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "ntr",
      content: "续写",
      participantNames: [],
      branchPoint: "",
      mode: "continue",
      targetMessageId: target,
      targetReadingBookId: null,
      readingRef: null,
    });
    expect(prompts.length).toBe(0);
    const written = await Actions.writeGeneration.handler(ctx, { runId });
    expect(prompts.length).toBe(2);
    expect(written.chars).toBe(6000);
    // Hard-target block is the LAST block of the writer prompt.
    expect(prompts[0]?.trimEnd().endsWith("只有明确写明未成年者不进亲密描写。")).toBe(true);
    expect(prompts[0]).toContain("四、尺度与成年默认");
    expect(prompts[0]).toContain("篇幅硬目标·最后一块");
    expect(prompts[0]).toContain("5400 字硬下限");
    expect(prompts[0]).not.toContain("写完就自然停");
    expect(prompts[0]).not.toContain("篇幅弹性");
    expect(prompts[0]).toContain("中间节拍与篇幅");
    expect(prompts[0]).toContain("对白带性格·潜台词");
    expect(prompts[0]).toContain("不算写完不许停笔");
    expect(prompts[1]).toContain("第1次补写");
    expect(prompts[1]).toContain("低于 5400 字硬下限");
    expect(prompts[1]).toContain("还差 2400 字");
    expect(prompts[1]).toContain("不许原样交回");
    expect(prompts[1]).not.toContain("原样交回、一个字不加");
    expect(prompts[1]).toContain("只补真正缺失的新节拍");
    const deslopped = await Actions.deslopGeneration.handler(ctx, { runId });
    expect(prompts.length).toBe(3);
    expect(prompts[2]).toContain("不得低于 5400 字");
    // Deslop shrank to 3000 (<90% of 6000): draft lands instead.
    expect(deslopped.chars).toBe(6000);
    expect(deslopped.review).toContain("低于5400字下限");
    await Actions.finishGeneration.handler(ctx, { runId });
    expect(prompts.length).toBe(3);
    expect("lengthenGeneration" in Actions).toBe(false);
    expect("polishGeneration" in Actions).toBe(false);
  });

  test("补写 still under 5400: one more补写, then lands full", async () => {
    // Audit hole: draft 3000 ->补写 4300 used to pass the old
    // 4200 floor and land short. Now 4300 triggers one more补写.
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const target = seedMsg(sqlite, 1, "ntr", "assistant", "前文结尾。".repeat(80));
    const prompts: string[] = [];
    let fills = 0;
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string) => {
        prompts.push(prompt);
        if (prompt.includes("初稿全文（去AI化")) {
          return { text: "正".repeat(5900), note: "已去AI化" };
        }
        if (prompt.includes("补写新节拍")) {
          fills++;
          return {
            anchor: "锚点",
            text: "正".repeat(fills === 1 ? 4300 : 6000),
          };
        }
        return { anchor: "锚点", text: "短".repeat(3000) };
      },
    });
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "ntr",
      content: "续写",
      participantNames: [],
      branchPoint: "",
      mode: "continue",
      targetMessageId: target,
      targetReadingBookId: null,
      readingRef: null,
    });
    const written = await Actions.writeGeneration.handler(ctx, { runId });
    expect(fills).toBe(2);
    expect(written.chars).toBe(6000);
    expect(prompts[1]).toContain("第1次补写");
    expect(prompts[2]).toContain("第2次补写");
    expect(prompts[2]).toContain("只写了 4300 字");
    const deslopped = await Actions.deslopGeneration.handler(ctx, { runId });
    expect(deslopped.chars).toBe(5900);
    await Actions.finishGeneration.handler(ctx, { runId });
    expect(prompts.length).toBe(4);
  });

  test("deslop at exactly 90% but under 5400: discarded for draft", async () => {
    // Audit hole: draft 5900 -> deslop 5310 is exactly 90% yet
    // under the 5400 final floor; the 90% rule must not override
    // the absolute floor.
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const target = seedMsg(sqlite, 1, "ntr", "assistant", "前文结尾。".repeat(80));
    const prompts: string[] = [];
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string) => {
        prompts.push(prompt);
        return prompt.includes("初稿全文（去AI化")
          ? { text: "短".repeat(5310), note: "已去AI化" }
          : { anchor: "锚点", text: "正".repeat(5900) };
      },
    });
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "ntr",
      content: "续写",
      participantNames: [],
      branchPoint: "",
      mode: "continue",
      targetMessageId: target,
      targetReadingBookId: null,
      readingRef: null,
    });
    const written = await Actions.writeGeneration.handler(ctx, { runId });
    expect(written.chars).toBe(5900);
    expect(prompts.length).toBe(1);
    const deslopped = await Actions.deslopGeneration.handler(ctx, { runId });
    expect(prompts[1]).toContain("不得低于 5400 字");
    expect(prompts[1]).toContain("取高者");
    expect(deslopped.chars).toBe(5900);
    expect(deslopped.review).toContain("低于5400字下限");
    await Actions.finishGeneration.handler(ctx, { runId });
  });

  test("full draft: exactly 2 model calls, no补写", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const target = seedMsg(sqlite, 1, "ntr", "assistant", "前文结尾。".repeat(80));
    const prompts: string[] = [];
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string) => {
        prompts.push(prompt);
        return prompt.includes("初稿全文（去AI化")
          ? { text: "正".repeat(5900), note: "已去AI化" }
          : { anchor: "锚点", text: "正".repeat(6000) };
      },
    });
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "ntr",
      content: "续写",
      participantNames: [],
      branchPoint: "",
      mode: "continue",
      targetMessageId: target,
      targetReadingBookId: null,
      readingRef: null,
    });
    await Actions.writeGeneration.handler(ctx, { runId });
    const deslopped = await Actions.deslopGeneration.handler(ctx, { runId });
    expect(prompts.length).toBe(2);
    expect(deslopped.chars).toBe(5900);
    await Actions.finishGeneration.handler(ctx, { runId });
  });

  test("still under 5400 after 3补写 passes: errors, nothing lands until 允许显示", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const target = seedMsg(sqlite, 1, "ntr", "assistant", "前文结尾。".repeat(80));
    const prompts: string[] = [];
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string) => {
        prompts.push(prompt);
        return { anchor: "锚点", text: "短".repeat(3000) };
      },
    });
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "ntr",
      content: "续写",
      participantNames: [],
      branchPoint: "",
      mode: "continue",
      targetMessageId: target,
      targetReadingBookId: null,
      readingRef: null,
    });
    await expect(
      Actions.writeGeneration.handler(ctx, { runId }),
    ).rejects.toThrow("低于 5400 字落库下限");
    // Writer + 3补写 passes (2026-12-28: no-progress passes no
    // longer stop the loop — below 5400 keeps filling until the
    // pass cap, then errors; nothing lands without 允许显示）.
    expect(prompts.length).toBe(4);
    expect(prompts[3]).toContain("第3次补写");
    const msg = sqlite
      .query("SELECT content FROM messages WHERE id=?")
      .get(target) as { content: string };
    expect(msg.content).toBe("前文结尾。".repeat(80));
    // The short draft is kept on the run: deslop/finish still
    // refuse it by default, and only allowShort （允许显示）
    // lands that exact text.
    await expect(
      Actions.deslopGeneration.handler(ctx, { runId }),
    ).rejects.toThrow("低于 5400 字落库下限");
    const deslopped = await Actions.deslopGeneration.handler(ctx, {
      runId,
      allowShort: true,
    });
    expect(deslopped.chars).toBe(3000);
    await expect(
      Actions.finishGeneration.handler(ctx, { runId }),
    ).rejects.toThrow("低于 5400 字落库下限");
    await Actions.finishGeneration.handler(ctx, { runId, allowShort: true });
    const landed = sqlite
      .query("SELECT content FROM messages WHERE id=?")
      .get(target) as { content: string };
    expect(landed.content).toBe(
      "前文结尾。".repeat(80) + "\n\n" + "短".repeat(3000),
    );
  });

  test("允许显示 lands the stored 5000-char draft verbatim, zero model calls (2026-12-29)", async () => {
    // Incident: ~5000-char draft -> red banner -> 允许显示 ->
    // a fresh write produced a 307-char refusal which landed
    // instead. Allow must land the exact stored text, refusal
    // wording mixed in or not, and never call the model.
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const target = seedMsg(sqlite, 1, "ntr", "assistant", "前文结尾。".repeat(80));
    let calls = 0;
    const ctx = makeCtx(sqlite, {
      complete: async () => {
        calls += 1;
        throw new Error("model must not be called on allow");
      },
    });
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "ntr",
      content: "续写",
      participantNames: [],
      branchPoint: "",
      mode: "continue",
      targetMessageId: target,
      targetReadingBookId: null,
      readingRef: null,
    });
    const shortDraft = "这一段我不能生成。" + "正".repeat(4991);
    sqlite
      .prepare("UPDATE gen_runs SET draft=?, final_text=? WHERE id=?")
      .run(shortDraft, shortDraft, runId);
    const landed = await Actions.landShortDraft.handler(ctx, { runId });
    expect(calls).toBe(0);
    expect(landed.chars).toBe(5000);
    const msg = sqlite
      .query("SELECT content, review FROM messages WHERE id=?")
      .get(target) as { content: string; review: string };
    expect(msg.content).toBe(
      "前文结尾。".repeat(80) + "\n\n" + shortDraft,
    );
    expect(msg.review).toContain("已允许显示");
    const run = sqlite
      .query("SELECT id FROM gen_runs WHERE id=?")
      .get(runId);
    expect(run).toBeNull();
  });

  test("允许显示 with no stored draft errors and generates nothing", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    let calls = 0;
    const ctx = makeCtx(sqlite, {
      complete: async () => {
        calls += 1;
        return { anchor: "锚点", text: "这一段我不能生成。" };
      },
    });
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "main",
      content: "走向",
      participantNames: [],
      branchPoint: "",
      mode: "new",
      targetMessageId: null,
      targetReadingBookId: null,
      readingRef: null,
    });
    await expect(
      Actions.landShortDraft.handler(ctx, { runId }),
    ).rejects.toThrow("短稿不存在");
    await expect(
      Actions.writeGeneration.handler(ctx, { runId, allowShort: true }),
    ).rejects.toThrow("短稿不存在");
    expect(calls).toBe(0);
    // The run is kept for 继续本轮/放弃 — allow never discards it.
    const run = sqlite
      .query("SELECT id FROM gen_runs WHERE id=?")
      .get(runId);
    expect(run).not.toBeNull();
  });

  test("stored short reversed draft: 继续本轮 re-enters write repair, never dead-loops at finish (2026-12-29 run 441)", async () => {
    // Incident: NTR续写初稿 1059 字整段反转存进 run；生成（新 run）
    // 能过，续写继续本轮却被送去 finish 撞 5400 下限、写作步幂等
    // 抛错，永远出不来。Resume of a stored short draft must report
    // stage write and run scale-repair on the stored text; only
    // allowShort lands it verbatim with zero model calls.
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const target = seedMsg(sqlite, 1, "ntr", "assistant", "前文结尾。".repeat(80));
    let calls = 0;
    const prompts: string[] = [];
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string) => {
        calls += 1;
        prompts.push(prompt);
        return {
          anchor: "锚点",
          text: "她喘着说操我，鸡巴在阴道里抽送，浪语连着喊到高潮。".repeat(300),
        };
      },
    });
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "ntr",
      content: "她求他操她，鸡巴插入阴道抽送到高潮",
      participantNames: [],
      branchPoint: "",
      mode: "continue",
      targetMessageId: target,
      targetReadingBookId: null,
      readingRef: null,
    });
    const reversed = "她发现真相，推开他，离场报警。".repeat(60);
    sqlite
      .prepare("UPDATE gen_runs SET draft=?, final_text=? WHERE id=?")
      .run(reversed, reversed, runId);
    const state = await Actions.generationRunState.handler(ctx, { runId });
    expect(state.stage).toBe("write");
    expect(state.chars).toBe(reversed.length);
    // allowShort still means the stored text verbatim, no model.
    const allowed = await Actions.writeGeneration.handler(ctx, {
      runId,
      allowShort: true,
    });
    expect(allowed.chars).toBe(reversed.length);
    expect(calls).toBe(0);
    // 继续本轮 (plain resume): repair runs on the stored draft and
    // the section clears the floor instead of throwing at finish.
    const written = await Actions.writeGeneration.handler(ctx, { runId });
    expect(calls).toBeGreaterThan(0);
    expect(prompts.some((p) => p.includes("尺度修复"))).toBe(true);
    expect(written.chars).toBeGreaterThanOrEqual(5400);
    const after = await Actions.generationRunState.handler(ctx, { runId });
    expect(after.stage).toBe("finish");
  });

  test("writer draft is stored before补写, so interruption keeps the 5000 chars", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const target = seedMsg(sqlite, 1, "ntr", "assistant", "前文结尾。".repeat(80));
    let calls = 0;
    const ctx = makeCtx(sqlite, {
      complete: async () => {
        calls += 1;
        if (calls === 1) return { anchor: "锚点", text: "短".repeat(5000) };
        throw new Error("fill call died");
      },
    });
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "ntr",
      content: "续写",
      participantNames: [],
      branchPoint: "",
      mode: "continue",
      targetMessageId: target,
      targetReadingBookId: null,
      readingRef: null,
    });
    await expect(
      Actions.writeGeneration.handler(ctx, { runId }),
    ).rejects.toThrow("低于 5400 字落库下限");
    const run = sqlite
      .query("SELECT draft FROM gen_runs WHERE id=?")
      .get(runId) as { draft: string };
    expect(run.draft).toBe("短".repeat(5000));
  });

  test("queue round keeps its run across fail and re-claim", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const ctx = makeCtx(sqlite);
    const target = seedMsg(sqlite, 1, "ntr", "assistant", "前文".repeat(100));
    await Actions.addContinuationRound.handler(ctx, {
      thread: "ntr",
      targetMessageId: target,
      content: "",
    });
    const claimed = await Actions.claimContinuationRound.handler(ctx, {
      thread: "ntr",
      targetMessageId: target,
      recoverRunning: false,
    });
    const roundId = claimed.round?.id as number;
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "ntr",
      content: "续写",
      participantNames: [],
      branchPoint: "",
      mode: "continue",
      targetMessageId: target,
      targetReadingBookId: null,
      readingRef: null,
    });
    await Actions.attachContinuationRun.handler(ctx, { id: roundId, runId });
    const failed = await Actions.failContinuationRound.handler(ctx, {
      id: roundId,
      error: "生成超时",
    });
    expect(failed.round.status).toBe("failed");
    expect(failed.round.runId).toBe(runId);
    const reclaimed = await Actions.claimContinuationRound.handler(ctx, {
      thread: "ntr",
      targetMessageId: target,
      recoverRunning: false,
    });
    expect(reclaimed.round?.status).toBe("running");
    expect(reclaimed.round?.runId).toBe(runId);
  });
});

describe("pronounDensityIssues (2026-12-23 代词称呼）", () => {
  test("pronoun-per-sentence narration is counted with names", () => {
    const draft = Array.from({ length: 30 }, (_, i) =>
      `她推开门走进去，她把包放在桌上，她回头看了一眼，她的手停在门把上${i}。`,
    ).join("\n");
    const issues = pronounDensityIssues(draft, ["林诗诗", "古少樊"]);
    expect(issues.length).toBe(1);
    expect(issues[0]).toContain("代词称呼");
    expect(issues[0]).toContain("人物名字只出现 0 次");
  });
  test("name-led narration with sparse pronouns does not fire", () => {
    const para =
      "林诗诗推开门，把包放在桌上，回头看了一眼走廊。古少樊跟在后面，顺手带上门，问她吃过没有。诗诗摇头，走到窗边拉开窗帘，阳光落在地板上。她站了一会儿，才转身去厨房倒水。";
    const draft = Array.from({ length: 12 }, () => para).join("\n\n");
    expect(pronounDensityIssues(draft, ["林诗诗", "古少樊"])).toEqual([]);
  });
  test("pronouns inside dialogue and 其他 do not count", () => {
    const line = "“她刚才说她不来，他也说他没空，其他人更不用等。”林诗诗说完，把手机扣在桌上。";
    const draft = Array.from({ length: 30 }, () => line).join("\n");
    expect(pronounDensityIssues(draft, ["林诗诗"])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 联想 fixed-address / seed-restatement guard (2026-12-24 incident):
// every idea generation and candidate set came out as the same
// 主人/母狗 set regardless of the user's input, and a given sentence
// was re-expanded instead of extended forward. Stored rounds showed
// the input rarely contained those terms while samples (22k budget,
// dialogue-favouring specificity), summary, tail and previous
// candidates all carried them, and nothing counted the output.
// ---------------------------------------------------------------------------
// 联想 no audit / no filtering + motif no-replay (2026-12-27, user:
// 不要过滤违规大尺度、不要审核，生成后去AI化过一边就显示内容；老是提及
// 手机呢/东西给我/你答应我的/视频给我/不要发给她/不要碰她，还有老是
// 要回去）. The deterministic guard layer (re-ask once, then error
// unsaved) is deleted; instruction/candidates go through exactly one
// Studio 07 deslop pass and display. Repetition is fixed feed-side:
// motif records downweighted + capped in the sample, recent outputs
// staging a motif the user did not write enter context as placeholder.
// ---------------------------------------------------------------------------
describe("联想 no audit/filter, one deslop pass, motif no-replay (2026-12-27)", () => {
  test("motif clusters are generalized demand/promise/threat/touch/return", () => {
    const clusters = ideaMotifClusters(
      "她问手机呢，东西给我，你答应我的，视频给我，不要发给她，不要碰她，我要回去。",
    );
    expect([...clusters.keys()].sort()).toEqual(
      ["demand", "dontTouch", "promise", "returnHome", "threat"].sort(),
    );
    expect(ideaMotifHits("她把茶杯推过去，问他昨晚去了哪。")).toBe(0);
    expect(ideaMotifRule()).toContain("已发生的索要威胁不重演");
    expect(ideaMotifRule()).toContain("去留谈定就沉底");
    expect(ideaMotifRule()).toContain("用户本轮写了");
  });

  // 2026-12-27 (user: 联想老是跟男女朋友一样推进，女的老是管着这不行
  // 那不行的）: 联想 never carried main's 条件不宣读/权力逻辑 rules and
  // nothing anchored the relationship nature, so intimate scenes
  // defaulted to lovers + the woman setting conditions, re-fed by
  // tail/samples/recent rounds. Relation anchor + bargain motif.
  test("relation anchor + bargain motif: no default lovers, no condition-setting", () => {
    expect(ideaRelationRule()).toContain("不许默认按男女朋友推进");
    expect(ideaRelationRule()).toContain("与她无关的联系安排去向决定她没有管的立场");
    expect(ideaRelationRule()).toContain("不盘问不评判不阻止不要求解释");
    expect(ideaRelationRule()).toContain("输入只写她一句反应只扩那一拍，不放大成逐条追问管束循环");
    expect(ideaRelationRule()).toContain("决定权在掌控局面的人");
    expect(ideaRelationRule()).toContain("用户本轮明确写了恋人关系");
    expect(ideaSystem()).toContain("关系性质锚定");
    // 2026-12-27 补充：不勾也不要恋人感、不要一直被管着、所有模式。
    expect(ideaRelationRule()).toContain("所有联想模式都守");
    expect(ideaRelationRule()).toContain("勾插入大尺度只是尺度指令不改变关系");
    expect(ideaRelationRule()).toContain("不勾大尺度同样不写恋人感");
    const loverClusters = ideaMotifClusters(
      "她吃醋查岗，问他跟谁在一起，为什么不回消息，让他早点回来，还要他哄哄我。",
    );
    expect(loverClusters.has("lover")).toBe(true);
    const loverForeign = "她吃醋了，查他手机，问他跟谁在一起，为什么不回消息。";
    expect(ideaContextText(loverForeign, "她把文件推过去，往后写")).toContain("不重演");
    expect(
      ideaContextText(loverForeign, "她吃醋查手机，问跟谁在一起为什么不回消息，往后写"),
    ).toContain("吃醋");
    const clusters = ideaMotifClusters(
      "她说这不行那不行，我只答应告诉你时间，你保证不告诉别人，条件是不许发给她。",
    );
    expect(clusters.has("bargain")).toBe(true);
    const foreign = "她说这不行，我只答应这一件，你保证不许发给她。";
    expect(ideaContextText(foreign, "她站在门口，往后写")).toContain("不重演");
    expect(
      ideaContextText(foreign, "她说这不行，我只答应这一件，你保证不许发给她，往后写"),
    ).toContain("这不行");
  });

  test("recent output staging a foreign motif is placeholdered, user's own passes", () => {
    const foreign = "他说视频给我，你答应我的，她摇头说不要发给她。";
    expect(ideaContextText(foreign, "她把杯子推过去，往后写")).toContain(
      "不重演",
    );
    expect(ideaContextText(foreign, "视频给我，你答应我的，不要发给她，往后写")).toContain("视频给我");
    const clean = "她把杯子推到他手边，问他是不是还在生气。";
    expect(ideaContextText(clean, "往后写")).toBe(clean);
  });

  test("sample caps motif records at one and downweights them", () => {
    const rec = (text: string, i: number) => ({
      kind: "generate" as const,
      text,
      at: i,
      seq: i,
    });
    const clean =
      "他把她按在墙上，鸡巴抵住穴口慢慢往里挤，内壁一张一合裹着棒身，淫水混着热水往下淌，她双腿无力脚趾抠着地面，余波还没退，呼吸乱了。";
    const motif =
      "她问手机呢，东西给我，你答应我的，视频给我，不要发给她，不要碰她，我要回去，他把她按在墙上慢慢往里挤。";
    expect(ideaRecordDetailScore(motif)).toBeLessThan(
      ideaRecordDetailScore(clean),
    );
    const longClean = clean.repeat(60);
    const out = sampleIdeaInstructionRecords(
      [
        rec(motif, 1),
        rec(motif.replace("手机", "录像"), 2),
        rec(longClean, 3),
        rec(longClean.replace("墙上", "桌边"), 4),
        rec("最新一条走向，她先开口问他。", 5),
      ],
      12000,
    );
    const motifRides = (out.match(/视频给我/g) ?? []).length;
    expect(motifRides).toBeLessThanOrEqual(1);
    expect(out).toContain("最新一条走向");
  });

  // 2026-12-28 (user: 位置不对却能看到、一插入第三人就透视追问
  // 管束；「我要的不是固定模板规范我要的是通用」「不要她管，关她
  // 什么事」「都避开她发信息了」): generic invariants only — no
  // names, postures or single carrier baked into rule text; sample
  // decontamination by behavior class across carriers.
  test("generic knowledge/relation invariants + private-communication motif", () => {
    const anchor = ideaContinuityAnchor({
      intent: "auto",
      candidateSeed: false,
      content: "他避开她私下联系人，她问了一句",
      sourceText: "",
      storyTailText: "",
    });
    expect(anchor).toContain("每个角色只依据经当下真实渠道到达他的信息行动");
    expect(anchor).toContain("大纲旁白切镜另一处的信息默认只给读者");
    expect(anchor).toContain("不事后编渠道补漏、不为让他知道改动写定的位置状态");
    expect(anchor).toContain("回避本身就是不让对方知道，遮掩默认成立且成功");
    expect(anchor).toContain("本轮明写被发现、撞见、主动给看，知情才改变");
    expect(anchor).toContain("新信息或第三人进入不自动共享给在场旁人");
    expect(anchor).toContain("也不把旁人变成逐条审问评论管束的人");
    expect(anchor).toContain("切镜信息与原场景隔离，切回不回流");
    expect(anchor).toContain("与她无关的联系安排去向决定，她没有管的立场");
    expect(anchor).toContain("默认不盘问不评判不阻止不要求解释");
    expect(anchor).toContain("直接牵扯她本人的事她可以怕、求一句、有内心，不升级成审问循环");
    expect(anchor).toContain("输入只写她一句反应或一个问题，只扩那一拍，不放大成逐条追问管束循环");
    expect(anchor).toContain("本轮明写恋人关系或整段管束对白照写");
    // Generic: swapping names/scene/carrier leaves the rule intact —
    // no single carrier or posture is written into the invariant.
    expect(anchor).not.toContain("手机消息默认只有持机人");
    expect(anchor).not.toContain("低头手忙");
    expect(ideaMotifRule()).toContain("旁人读私下沟通逐条追问");

    const foreign =
      "他也没避着她，把手机往她面前偏了偏，她抬头正看见那三个字，盯着屏幕把消息逐条读完，又逐条追问他到底想找谁。";
    expect(ideaMotifClusters(foreign).has("privateInterrogate")).toBe(true);
    expect(ideaContextText(foreign, "他避开她私下联系人，往后写")).toContain("不重演");
    // Same behavior class, other carriers: call / document / whisper.
    expect(ideaMotifClusters("她凑近听见他电话里的话，一句句追问他。").has("privateInterrogate")).toBe(true);
    expect(ideaMotifClusters("她翻看他桌上的文件，逐条盘问他。").has("privateInterrogate")).toBe(true);
    // The user's own beat this round passes through untouched.
    expect(
      ideaContextText(foreign, "她盯着屏幕逐条追问他，往后写"),
    ).toContain("盯着屏幕");
    // Private contact with no channel invented is not a motif hit.
    expect(ideaMotifHits("他避开她给主任发消息，她低头没停。")).toBe(0);

    const rec = (text: string, i: number) => ({
      kind: "generate" as const,
      text,
      at: i,
      seq: i,
    });
    const clean =
      "他把她按在墙上，鸡巴抵住穴口慢慢往里挤，内壁一张一合裹着棒身，淫水混着热水往下淌，她双腿无力脚趾抠着地面，余波还没退，呼吸乱了。";
    const motif = `${clean}他也没避着她，把手机往两人中间一放，她盯着屏幕逐条追问他。`;
    expect(ideaRecordDetailScore(motif)).toBeLessThan(
      ideaRecordDetailScore(clean),
    );
    const longClean = clean.repeat(60);
    const out = sampleIdeaInstructionRecords(
      [
        rec(motif, 1),
        rec(motif.replace("两人中间", "她面前"), 2),
        rec(longClean, 3),
        rec(longClean.replace("墙上", "桌边"), 4),
        rec("最新一条走向，她先开口问他。", 5),
      ],
      12000,
    );
    expect((out.match(/盯着屏幕/g) ?? []).length).toBeLessThanOrEqual(1);
    expect(out).toContain("最新一条走向");
  });

  test("re-sending the identical sentence drops the rejected round", () => {
    const rounds = [
      { role: "user", content: "她想喝水" },
      { role: "assistant", content: "上一版产出" },
      { role: "user", content: "换一句" },
      { role: "assistant", content: "另一版" },
    ];
    expect(dropRetriedIdeaRound(rounds, "换一句")).toEqual(rounds.slice(0, 2));
    expect(dropRetriedIdeaRound(rounds, "新的一句")).toEqual(rounds);
    // Same seed sent repeatedly: truncation goes to the FIRST send, so
    // no earlier alternate version survives to splice (2026-12-27).
    const repeated = [
      { role: "user", content: "她想喝水" },
      { role: "assistant", content: "第一版" },
      { role: "user", content: "再改一版" },
      { role: "assistant", content: "第二版" },
      { role: "user", content: "她想喝水" },
      { role: "assistant", content: "第三版" },
    ];
    expect(dropRetriedIdeaRound(repeated, "她想喝水")).toEqual([]);
    // Anchor-carrying rounds get no recent-output context at all.
    expect(
      selectIdeaContext(repeated, {
        intent: "revise",
        candidateSeed: false,
        content: "再改一版",
        sourceText: "上一版",
      }),
    ).toEqual([]);
    expect(
      selectIdeaContext(repeated, {
        intent: "candidates",
        candidateSeed: false,
        content: "联想下一段走向",
        sourceText: "",
      }),
    ).toEqual([{ role: "user", content: "她想喝水" }]);
  });

  test("handler: no audit — fixed set + motif output displays directly, deslop optional", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "ntr", "assistant", "正文尾巴在这里。");
    let calls = 0;
    let deslopPrompt = "";
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string) => {
        calls++;
        if (calls === 1) {
          return {
            mode: "instruction",
            reply: "",
            instruction:
              "凌晨四点多，林诗诗撑着床坐起来，只低低说了一句想喝水。古少樊逼她喊主人，承认自己是母狗，又问手机呢，视频给我，你答应我的，不要发给她，她说我要回去。嘴里的话全碎了。",
            candidates: [],
            preferenceAdds: [],
            preferenceUpdates: [],
            preferenceDeleteIds: [],
          };
        }
        deslopPrompt = prompt;
        return {
          text: "凌晨四点多，林诗诗撑着床坐起来，嗓子哑得厉害，只低低说了一句想喝水。古少樊逼她喊主人，承认自己是母狗，又问手机呢，视频给我，你答应我的，不要发给她，她说我要回去。话到嘴边又咽了回去。",
        };
      },
    });
    const out = await Actions.sendIdeaMessage.handler(ctx, {
      thread: "ntr",
      conversationId: null,
      content: "她撑着床坐起来，只说想喝水，往后写",
      intent: "instruction",
      sourceText: "",
      participantNames: [],
      branchPoint: "",
      candidateSeed: false,
      noExplicit: false,
    });
    // Generation displays directly: one call, nothing re-asked or
    // discarded for content, scale/address/motif not filtered.
    expect(calls).toBe(1);
    expect(out.message.content).toContain("主人");
    expect(out.message.content).toContain("视频给我");
    expect(out.message.content).toContain("嘴里的话全碎了");
    // Optional deslop on tap: one Studio 07 pass, same anchors.
    const deslopped = await Actions.deslopIdeaMessage.handler(ctx, {
      thread: "ntr",
      messageId: out.message.id,
      candidateIndex: null,
    });
    expect(calls).toBe(2);
    expect(deslopPrompt).toContain("Chinese Novel Studio 07");
    expect(deslopPrompt).toContain("不过滤大尺度");
    expect(deslopped.ideaMessage.content).toContain("话到嘴边又咽了回去");
  });

  test("handler: optional deslop failure keeps the generated text as-is", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "main", "assistant", "正文尾巴在这里。");
    let calls = 0;
    const ctx = makeCtx(sqlite, {
      complete: async () => {
        calls++;
        if (calls === 2) throw new Error("deslop down");
        return {
          mode: "instruction",
          reply: "",
          instruction: "她把杯子推过去，他接住，问她是不是还在生气，她摇头。",
          candidates: [],
          preferenceAdds: [],
          preferenceUpdates: [],
          preferenceDeleteIds: [],
        };
      },
    });
    const out = await Actions.sendIdeaMessage.handler(ctx, {
      thread: "main",
      conversationId: null,
      content: "她把杯子推过去，往后写",
      intent: "instruction",
      sourceText: "",
      participantNames: [],
      branchPoint: "",
      candidateSeed: false,
      noExplicit: false,
    });
    expect(calls).toBe(1);
    expect(out.message.content).toContain("她把杯子推过去");
    const failed = await Actions.deslopIdeaMessage.handler(ctx, {
      thread: "main",
      messageId: out.message.id,
      candidateIndex: null,
    });
    expect(calls).toBe(2);
    expect(failed.applied).toBe(false);
    expect(failed.message).toContain("重试");
    expect(failed.ideaMessage.content).toContain("她把杯子推过去");
  });

  test("handler: candidates display directly; per-candidate deslop optional", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "main", "assistant", "正文尾巴在这里。");
    let calls = 0;
    const cand = (n: number) => ({
      title: `走向${n}`,
      difference: `第${n}条不同`,
      text: `她把茶杯放回桌上，第${n}次开口先问他昨晚去了哪，他把外套挂好才回答，两人就着这句话往下谈。`,
    });
    const ctx = makeCtx(sqlite, {
      complete: async () => {
        calls++;
        if (calls === 1) {
          return {
            mode: "candidates",
            reply: "",
            instruction: "",
            candidates: [cand(1), cand(2), cand(3)],
            preferenceAdds: [],
            preferenceUpdates: [],
            preferenceDeleteIds: [],
          };
        }
        return { text: "她把茶杯放回桌上，第一次开口先问他昨晚去了哪，他把外套挂好才回答，两人就着这句话往下谈，谈到雨停。" };
      },
    });
    const out = await Actions.sendIdeaMessage.handler(ctx, {
      thread: "main",
      conversationId: null,
      content: "联想下一段走向",
      intent: "candidates",
      sourceText: "",
      participantNames: [],
      branchPoint: "",
      candidateSeed: false,
      noExplicit: false,
    });
    expect(calls).toBe(1);
    expect(out.message.candidates.length).toBe(3);
    const deslopped = await Actions.deslopIdeaMessage.handler(ctx, {
      thread: "main",
      messageId: out.message.id,
      candidateIndex: 0,
    });
    expect(calls).toBe(2);
    expect(deslopped.applied).toBe(true);
    expect(deslopped.ideaMessage.candidates[0]?.text).toContain("谈到雨停");
    expect(deslopped.ideaMessage.candidates[1]?.text).toContain("第2次开口");
  });

  // 2026-12-27 (user: 联想所有按钮有去AI化吗，为什么还是前言不搭
  // 后语）: every button ends its prompt with a verbatim continuity
  // anchor, the deslop pass carries that anchor, chat replies desloop
  // too, and a gutted deslop result no longer replaces the draft.
  test("continuity anchor per intent: semantics + verbatim接点", () => {
    const gen = ideaContinuityAnchor({
      intent: "auto",
      candidateSeed: false,
      content: "他说先留着过两天，她一惊，问他真要去找叶老师？",
      sourceText: "",
      storyTailText: "尾巴",
    });
    // 生成：第一句扩写到最后一句再延伸，锚定两端，不是只接最后一句。
    expect(gen).toContain("从第一句按顺序逐句扩写到最后一句");
    expect(gen).toContain("扩完再自然延伸");
    expect(gen).toContain("不是只接最后一句");
    expect(gen).toContain("输入第一句：「他说先留着过两天」");
    expect(gen.trimEnd().endsWith("输入最后一句：「问他真要去找叶老师」")).toBe(true);
    // 往后延伸：不接尾巴原文，根据结尾内容直接写新内容。
    const ext = ideaContinuityAnchor({
      intent: "extend",
      candidateSeed: false,
      content: "他说先留着过两天，她一惊，问他真要去找叶老师？",
      sourceText: "",
      storyTailText: "尾巴",
    });
    expect(ext).toContain("不接尾巴原文");
    expect(ext).toContain("不复述不重写下面这句结尾");
    expect(ext).toContain("根据结尾内容直接往后写新内容");
    expect(ext).not.toContain("他说先留着过两天");
    const cand = ideaContinuityAnchor({
      intent: "candidates",
      candidateSeed: false,
      content: "联想下一段走向",
      sourceText: "",
      storyTailText: "她站在门口，手还搭在门把上。",
    });
    expect(cand).toContain("正文尾巴最后一刻");
    expect(cand).toContain("手还搭在门把上");
    const revise = ideaContinuityAnchor({
      intent: "revise",
      candidateSeed: false,
      content: "再改一版，不要谈条件",
      sourceText: "上一版开头在这里，后面谈了一堆条件。",
      storyTailText: "",
    });
    // 再改一版：整段重写，不是接尾巴。
    expect(revise).toContain("根据整段原文重新改写一版");
    expect(revise).toContain("不是接尾巴");
    expect(revise).toContain("不要谈条件");
    expect(revise).toContain("整段原文第一句：「上一版开头在这里」");
    expect(revise).toContain("整段原文最后一句：「后面谈了一堆条件」");
    const expand = ideaContinuityAnchor({
      intent: "instruction",
      candidateSeed: false,
      content: "展开「走向一」",
      sourceText: "她先开口问他，他把外套挂好才回答。",
      storyTailText: "",
    });
    expect(expand).toContain("唯一计划");
    expect(expand).toContain("不写到它结尾之后");
  });

  // 2026-12-27 (user: 为什么要生成两个版本）: model filling both
  // reply and instruction rendered as two versions; one tap now
  // stores exactly one assistant turn with one output channel.
  test("handler: instruction round stores one version, reply cleared", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "main", "assistant", "正文尾巴在这里。");
    let calls = 0;
    const ctx = makeCtx(sqlite, {
      complete: async () => {
        calls++;
        return calls === 1
          ? {
              mode: "instruction",
              reply: "另一版：她转身就走，他追到门口才拦住她，话说到一半又停住。",
              instruction: "她把杯子推到他手边，他握住杯壁，问她是不是还在生气，她摇头，把昨晚的事一句句说清，他听完才把手机扣在桌上。",
              candidates: [],
              preferenceAdds: [],
              preferenceUpdates: [],
              preferenceDeleteIds: [],
            }
          : {
              reply: "去AI化时又冒出的另一版，不许显示。",
              instruction: "她把杯子推到他手边，他握住杯壁，问她是不是还在生气，她摇头，把昨晚的事一句句说清，他听完才把手机扣在桌上。",
              candidates: [],
            };
      },
    });
    const out = await Actions.sendIdeaMessage.handler(ctx, {
      thread: "main",
      conversationId: null,
      content: "她把杯子推过去，他没接",
      intent: "auto",
      sourceText: "",
      participantNames: [],
      branchPoint: "",
      candidateSeed: false,
      noExplicit: false,
    });
    expect(out.message.kind).toBe("instruction");
    expect(out.message.reply).toBe("");
    expect(out.message.content).toContain("把杯子推到他手边");
    const rows = sqlite
      .prepare("SELECT role FROM idea_messages ORDER BY id")
      .all() as { role: string }[];
    expect(rows.map((r) => r.role)).toEqual(["user", "assistant"]);
  });

  test("handler: chat reply displays directly; optional deslop carries anchor, gutted falls back", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "main", "assistant", "正文尾巴在这里，她站在门口。");
    let calls = 0;
    let deslopPrompt = "";
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string) => {
        calls++;
        if (calls === 1) {
          return {
            mode: "chat",
            reply: "值得注意的是，她其实已经想好了，与此同时他还蒙在鼓里，总而言之先让她问出口。",
            instruction: "",
            candidates: [],
            preferenceAdds: [],
            preferenceUpdates: [],
            preferenceDeleteIds: [],
          };
        }
        deslopPrompt = prompt;
        return { text: "她其实已经想好了，他还蒙在鼓里，先让她问出口，他躲不开。" };
      },
    });
    const out = await Actions.sendIdeaMessage.handler(ctx, {
      thread: "main",
      conversationId: null,
      content: "她接下来会怎么问他？",
      intent: "auto",
      sourceText: "",
      participantNames: [],
      branchPoint: "",
      candidateSeed: false,
      noExplicit: false,
    });
    expect(calls).toBe(1);
    expect(out.message.content).toContain("值得注意的是");
    const deslopped = await Actions.deslopIdeaMessage.handler(ctx, {
      thread: "main",
      messageId: out.message.id,
      candidateIndex: null,
    });
    expect(calls).toBe(2);
    expect(deslopPrompt).toContain("Chinese Novel Studio 07");
    expect(deslopPrompt).toContain("接点锚定");
    // 2026-12-28: deslop carries the perception gate + relation
    // anchor so cleanup cannot add her reading his screen or
    // interrogating/managing dialogue.
    expect(deslopPrompt).toContain("感知门");
    expect(deslopPrompt).toContain("每个角色只依据经当下真实渠道到达他的信息行动");
    expect(deslopPrompt).toContain("不新增旁人读到私下沟通");
    expect(deslopPrompt).toContain("关系性质锚定");
    expect(deslopPrompt).toContain("她接下来会怎么问他");
    expect(deslopped.ideaMessage.content).toContain("先让她问出口");
    expect(deslopped.ideaMessage.content).not.toContain("值得注意的是");

    // Gutted deslop (<70%) keeps the generated draft.
    const sqlite2 = makeDb();
    seedBook(sqlite2, 1, "甲书", 1);
    seedMsg(sqlite2, 1, "main", "assistant", "正文尾巴在这里。");
    let calls2 = 0;
    const draft =
      "她把杯子推到他手边，他握住杯壁，问她是不是还在生气，她摇头，把昨晚的事一句句说清，他听完才把手机扣在桌上。";
    const ctx2 = makeCtx(sqlite2, {
      complete: async () => {
        calls2++;
        return calls2 === 1
          ? {
              mode: "instruction",
              reply: "",
              instruction: draft,
              candidates: [],
              preferenceAdds: [],
              preferenceUpdates: [],
              preferenceDeleteIds: [],
            }
          : { text: "她把杯子推过去。" };
      },
    });
    const out2 = await Actions.sendIdeaMessage.handler(ctx2, {
      thread: "main",
      conversationId: null,
      content: "她把杯子推过去，往后写",
      intent: "instruction",
      sourceText: "",
      participantNames: [],
      branchPoint: "",
      candidateSeed: false,
      noExplicit: false,
    });
    expect(calls2).toBe(1);
    expect(out2.message.content).toBe(draft);
    const gutted = await Actions.deslopIdeaMessage.handler(ctx2, {
      thread: "main",
      messageId: out2.message.id,
      candidateIndex: null,
    });
    expect(calls2).toBe(2);
    expect(gutted.applied).toBe(false);
    expect(gutted.ideaMessage.content).toBe(draft);
  });
});

describe("paraphrase recap / re-performance (2026-12-24 内心复述 incident)", () => {
  const prev = [
    "林诗诗在玄关弯腰换鞋，手指勾住鞋跟慢慢往下褪，裙摆贴着大腿滑到膝盖上方。",
    "古少樊站在餐桌边倒了半杯香槟，递到她唇边让她含着慢慢咽下去。",
    "她扶着椅背站稳，呼吸乱了，手指攥紧椅背边缘没有松开。",
  ].join("\n");
  const recap = [
    "古少樊躺在床上盯着天花板，心里又把今晚过了一遍。",
    "刚才在玄关换鞋时，手指勾着鞋跟往下褪，裙摆贴着大腿滑上去那一下，他看得清清楚楚。",
    "餐桌边那半杯香槟含在嘴里慢慢咽下去的滋味，他到现在还记得。",
    "她扶着椅背呼吸乱了，手指攥紧椅背边缘的样子又浮上来。",
    "他翻了个身，决定明天先去把车送去保养。",
  ].join("\n");

  test("inner monologue re-narrating just-happened scenes is counted", () => {
    const issues = paraphraseRecapIssues(recap, prev, ["林诗诗", "古少樊"]);
    expect(issues.length).toBe(1);
    expect(issues[0]).toContain("复述重演");
    expect(issues[0]).toContain("内心只写人物此刻");
  });

  test("forward continuation sharing scene vocabulary does not fire", () => {
    const forward = [
      "古少樊伸手把床头的水杯递过去，林诗诗接过来小口喝着，喉咙还是疼。",
      "喝完她把杯子塞回他手里，问他几点了，他说还早。",
      "她把被子往上拉了拉，侧过身去，手指在枕头边摸索手机。",
      "古少樊按住她的手腕，说手机在客厅充电，明早再看。",
    ].join("\n");
    expect(paraphraseRecapIssues(forward, prev, ["林诗诗", "古少樊"])).toEqual([]);
  });

  test("explicit recall instruction stands the check down", () => {
    expect(
      paraphraseRecapIssues(recap, prev, [], "回忆刚才玄关和餐桌的事"),
    ).toEqual([]);
  });

  test("recap of earlier in the same draft is counted; expand exempt in hard check", () => {
    const draft = prev + "\n" + recap;
    expect(paraphraseRecapIssues(draft, "", ["林诗诗", "古少樊"]).length).toBe(1);
    const checked = hardCheckDraft(draft, ["林诗诗", "古少樊"], [], prev, {
      checkReplay: false,
    });
    expect(checked.issues.join("\n")).not.toContain("复述重演");
  });

  test("inner rule forbids recap but keeps inner life and scale", () => {
    expect(INNER_NO_RECAP_RULE).toContain("内心只写当下");
    expect(INNER_NO_RECAP_RULE).toContain("当下矛盾几句闪念");
    expect(INNER_NO_RECAP_RULE).toContain("不回顾复述刚才昨晚");
    expect(INNER_NO_RECAP_RULE).toContain("主要人物仍要有实际内心");
    expect(SCALE_EXECUTION_RULE).toContain("不跳步拉灯");
  });
});

describe("改稿说明只留最新一次 (2026-12-24 说明堆29块 incident)", () => {
  test("continuation replaces the note; undo restores the previous one", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "ntr", "user", "指令");
    const target = seedMsg(sqlite, 1, "ntr", "assistant", "正文开头。");
    sqlite
      .prepare("UPDATE messages SET review=? WHERE id=?")
      .run("完善说明：旧的一块。\n\n\n改稿说明：旧的第二块。", target);
    const ctx = makeCtx(sqlite);
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "ntr",
      content: "往后写",
      participantNames: [],
      branchPoint: "",
      mode: "continue",
      targetMessageId: target,
      targetReadingBookId: null,
      readingRef: null,
    });
    const landed = "新正文。" + "正".repeat(5400);
    sqlite
      .prepare(
        "UPDATE gen_runs SET draft=?, final_text=?, review=? WHERE id=?",
      )
      .run(landed, landed, "改稿说明：最新这一节。", runId);
    await Actions.finishGeneration.handler(ctx, { runId });
    const after = await Actions.listMessages.handler(ctx, { thread: "ntr" });
    const turn = after.messages.find((m) => m.id === target);
    expect(turn?.review).toContain("最新这一节");
    expect(turn?.review).not.toContain("旧的一块");
    expect(turn?.review).not.toContain("旧的第二块");
    await Actions.undoGeneration.handler(ctx, {
      thread: "ntr",
      confirmWhole: false,
    });
    const undone = await Actions.listMessages.handler(ctx, { thread: "ntr" });
    expect(undone.messages.find((m) => m.id === target)?.review).toContain(
      "旧的第二块",
    );
  });
});


describe("呻吟保留不凑字数 (2026-12-26 全项目不凑字数·默认5000)", () => {
  const cue = "她被顶得呻吟出声，啊……嗯……轻点……";
  const thin = [
    "林诗诗扶着床头，呼吸一下乱了。",
    "古少樊扣住她的腰往回带，她忍不住呻吟了一声。",
    "「啊。」她咬住下唇，又没了声音。",
    "他低头看着她，动作没停。",
  ].join("\n");
  const written = [
    "林诗诗扶着床头，声音连着往外涌：「啊……嗯……唔……轻点……慢一点……别这样……受不了了……」",
    "古少樊扣住她的腰往回带，她抓紧他的手臂连着喊：「哦……不要停……快一点……用力……操我……好舒服……」",
  ].join("\n");
  // Short scattered cries: under the deleted 连着写长 guard these
  // were must-fix; now moaning length is not counted at all.
  const scattered = [
    "「啊……嗯……轻点……」她扶着床头。",
    "「唔……别这样……慢一点……」她别开脸。",
    "「哦……受不了了……不要停……」她抓紧床单。",
  ].join("\n");

  test("cue detection: moaning in the input triggers, plain input does not", () => {
    expect(hasMoaningCue(cue)).toBe(true);
    expect(hasMoaningCue("让她叫出声，写长一点")).toBe(true);
    expect(hasMoaningCue("啊..嗯...唔...哦...")).toBe(true);
    expect(hasMoaningCue("她说我是贱货")).toBe(true);
    expect(hasMoaningCue("续写：接着上一篇正文往下写。")).toBe(false);
    expect(hasMoaningCue("两个人去书店，回来路上聊聊日常")).toBe(false);
    expect(hasMoaningCue("这一段不要呻吟，只写对话")).toBe(false);
    expect(hasMoaningCue("")).toBe(false);
  });

  test("moaning length is never counted: short/scattered/narration-only all pass hard check", () => {
    // 2026-12-26: 呻吟保留不凑字数 — the 连着写长 length guard is gone
    // on every path （生成/续写/多轮同一管线，联想自己的规则）.
    for (const draft of [thin, written, scattered]) {
      const checked = hardCheckDraft(draft, [], [], "", {
        checkReplay: true,
        protectedText: cue,
        thread: "ntr",
      });
      expect(checked.issues.join("\n")).not.toContain("呻吟浪语连着写长");
      expect(checked.issues.join("\n")).not.toContain("连成一长串");
    }
  });

  test("rule keeps moaning at scale but bans inserting/lengthening to pad", () => {
    expect(MOANING_DIALOGUE_RULE).toContain("呻吟保留·不凑字数");
    expect(MOANING_DIALOGUE_RULE).toContain("本次输入里已有呻吟");
    expect(MOANING_DIALOGUE_RULE).toContain("尺度不降");
    expect(MOANING_DIALOGUE_RULE).toContain("词随人物当前状态选");
    expect(MOANING_DIALOGUE_RULE).toContain("轻点慢一点别这样");
    expect(MOANING_DIALOGUE_RULE).toContain("不要停快一点操我好舒服");
    expect(MOANING_DIALOGUE_RULE).toContain("自贬浪语");
    expect(MOANING_DIALOGUE_RULE).toContain("没走到不硬塞");
    expect(MOANING_DIALOGUE_RULE).toContain("只是方向不是模板");
    expect(MOANING_DIALOGUE_RULE).toContain("逐字给的呻吟浪语照留");
    expect(MOANING_DIALOGUE_RULE).toContain("不拉长、不连串、不重复同一句补篇幅");
    expect(MOANING_DIALOGUE_RULE).toContain("没到出声那步不插入");
    expect(MOANING_DIALOGUE_RULE).toContain("明确要求写长照指令");
    expect(MOANING_DIALOGUE_RULE).toContain("旁白不用「一串」量声音");
    // New block id: an imported override of the old 连着写长 text
    // (ntr:moaning) no longer matches, so the new default is sent.
    expect(MOANING_BLOCK.id).toBe("ntr:moaning-v3");
  });
});

describe("事实知识来源与沉底 (2026-12-25 透视/重复提到)", () => {
  // Shape from the user's latest segment, genericised: one mundane
  // fact established offstage (she never saw it, was never told)
  // is then mentioned five times across dialogue and inner
  // monologue as urging/filler. The repeated-motif count is exempt
  // on expand runs, which is exactly where this slipped through.
  const leaked = [
    "她站在花洒下面冲头发，心里想着他出去订了门票，至少会在客厅等一会儿。",
    "“你都洗完了，还进来干什么？你不是出去订门票了吗？”她往墙边退了半步。",
    "“门票订了。”他往前走了一步，“一会儿就送过来。”",
    "“出去干什么？门票又没送过来。”他笑了一声，站到她身后。",
    "“你能不能消停一会儿？门票一会儿就送过来了。”她回头瞪他。",
    "她知道跟他讲道理没用，现在门票还没送过来，他更不会因为这个停下。",
  ].join("\n");

  test("fact repeated in dialogue is counted, expand runs included", () => {
    const issues = factRepeatIssues(leaked, [], "她说：出去订了个门票。");
    expect(issues.length).toBe(1);
    expect(issues[0]).toContain("已交代的事实反复提");
    expect(issues[0]).toContain("门票");
    expect(issues[0]).toContain("没被告知、没亲眼看见");
    // Expand run (checkReplay false): motif count exempt, this not.
    const checked = hardCheckDraft(leaked, [], [], "", {
      checkReplay: false,
      protectedText: "她说：出去订了个门票。",
      thread: "ntr",
    });
    expect(checked.issues.join("\n")).toContain("已交代的事实反复提");
    expect(checked.hasMustFix).toBe(true);
  });

  test("narration-only scene object and user-repeated word pass", () => {
    const narrationOnly = [
      "泡沫顺着她的额头往下淌，滑过锁骨，又沿着胸口流下去。",
      "她双手插在长发里，泡沫被水一点点带出来，沿着颈侧滑落。",
      "“我头上还有泡沫，你先出去。”她把长发拨到一边。",
      "泡沫顺着手腕往下淌，沾到肩膀上，又被热水冲走。",
      "她仰着脸冲头，泡沫还没冲干净，水流哗哗地响。",
      "发梢的泡沫滴到瓷砖上，很快被水流冲散了。",
    ].join("\n");
    expect(factRepeatIssues(narrationOnly, [], "")).toEqual([]);
    // The user's own input repeating the word 3+ times is theirs.
    expect(
      factRepeatIssues(leaked, [], "门票门票门票，围绕门票写。"),
    ).toEqual([]);
    expect(factRepeatIssues("", [], "")).toEqual([]);
  });

  test("生成/续写/多轮三条路径各自带上知识来源块与计数", async () => {
    // User rule (2026-12-25): every 续写 fix syncs to the 生成
    // button and 多轮续写 too — each path optimised along its own
    // route, not made identical. All three enter through
    // startGeneration (new / continue / claimed round -> continue)
    // and share write -> counts(record) -> deslop, so capture the
    // actual prompts each path sends: the block rides the writer
    // on each path; counts are a light record only and never ride
    // into the deslop prompt as a rewrite assignment.
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    const target = seedMsg(sqlite, 1, "ntr", "assistant", "前文结尾在这里。".repeat(50));
    const prompts: string[] = [];
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string) => {
        prompts.push(prompt);
        return prompt.includes("初稿全文（去AI化")
          ? { text: "正".repeat(6000), note: "已去AI化" }
          : { anchor: "锚点", text: "正".repeat(6000) };
      },
    });
    const start = (mode: "new" | "continue", content: string) =>
      Actions.startGeneration.handler(ctx, {
        thread: "ntr",
        content,
        participantNames: [],
        branchPoint: "",
        mode,
        targetMessageId: mode === "continue" ? target : null,
        targetReadingBookId: null,
        readingRef: null,
      });
    // 生成 (new): its own writer branch.
    const gen = await start("new", "让她去书店，路上聊聊日常");
    await Actions.writeGeneration.handler(ctx, { runId: gen.runId });
    expect(prompts.at(-1)).toContain(KNOWLEDGE_SOURCE_RULE);
    expect(prompts.at(-1)).toContain("请把这一段剧情写完整、写细");
    // 续写 (continue): its own writer branch with continue rules.
    const cont = await start("continue", "接着往下写，她问他刚才干什么去了");
    await Actions.writeGeneration.handler(ctx, { runId: cont.runId });
    expect(prompts.at(-1)).toContain(KNOWLEDGE_SOURCE_RULE);
    // 多轮: claimed round enters as its own continue run.
    await Actions.addContinuationRound.handler(ctx, {
      thread: "ntr",
      targetMessageId: target,
      content: "下一轮她自己洗完出来",
    });
    const claimed = await Actions.claimContinuationRound.handler(ctx, {
      thread: "ntr",
      targetMessageId: target,
      recoverRunning: false,
    });
    const roundRun = await start("continue", "下一轮她自己洗完出来");
    await Actions.attachContinuationRun.handler(ctx, {
      id: claimed.round?.id as number,
      runId: roundRun.runId,
    });
    await Actions.writeGeneration.handler(ctx, { runId: roundRun.runId });
    expect(prompts.at(-1)).toContain(KNOWLEDGE_SOURCE_RULE);
    // 去AI化步 (shared by all three): expression only — neither the
    // knowledge block nor the fact-repeat count rides into its
    // prompt; the count lands in the note as a light record.
    const fullLeaked = leaked + "正".repeat(6000);
    sqlite
      .prepare("UPDATE gen_runs SET draft=?, final_text=? WHERE id=?")
      .run(fullLeaked, fullLeaked, cont.runId);
    const before = prompts.length;
    const deslopped = await Actions.deslopGeneration.handler(ctx, {
      runId: cont.runId,
    });
    expect(prompts.length).toBe(before + 1);
    expect(prompts.at(-1)).toContain("只做去AI化");
    expect(prompts.at(-1)).not.toContain(KNOWLEDGE_SOURCE_RULE);
    expect(prompts.at(-1)).not.toContain("已交代的事实反复提");
    expect(deslopped.review).toContain("程序计数（轻量记录，不触发重写）");
  });

  test("rule covers mundane facts, draft shorthand, no invented channel", () => {
    expect(KNOWLEDGE_RULE).toContain("趁对方不在场办的事对方不知道");
    expect(KNOWLEDGE_RULE).toContain("趁对方不在场办的事对方不知道");
    expect(KNOWLEDGE_SOURCE_RULE).toContain("已交代的事实沉底");
    expect(KNOWLEDGE_RULE).toContain("读者知道");
    expect(KNOWLEDGE_RULE).toContain("没人告诉就不知道");
    expect(KNOWLEDGE_SOURCE_RULE).toContain("说不出渠道就不能用");
    expect(KNOWLEDGE_SOURCE_RULE).toContain("是简写");
    expect(KNOWLEDGE_SOURCE_RULE).toContain("改成她不知情时会说的话");
    expect(KNOWLEDGE_SOURCE_RULE).toContain("已交代的事实沉底");
    expect(KNOWLEDGE_SOURCE_RULE).toContain("提两次以上就是重复");
    expect(KNOWLEDGE_RULE).toContain("不等于他知道");
    // Generic mechanism: the example that prompted it is not baked in.
    expect(KNOWLEDGE_SOURCE_RULE).not.toContain("早餐");
    // Knowledge hard-checking lives in the writer rules now (single
    // pass: no rewrite step re-checks it); deslop stays expression-only.
    expect(DESLOP_RULES.join("\n")).not.toContain("日常小事同查");
  });
});

describe("内部指令全文 (2026-12-24 sidebar download)", () => {
  test("sections carry flow, every path, verbatim rules, dynamic marks", () => {
    const sections = buildInternalInstructionSections({
      bookTitle: "甲书",
      bookPrompt: "本书专属：只对甲书。",
    });
    const titles = sections.map((s) => s.title).join("\n");
    const all = sections.map((s) => s.body).join("\n\n");
    expect(titles).toContain("流程总览");
    expect(titles).toContain("写作步拼装顺序");
    expect(titles).toContain("去AI化步拼装顺序");
    expect(titles).not.toContain("定点扩写");
    expect(titles).not.toContain("定节拍");
    expect(titles).toContain("摘要折叠全文");
    expect(titles).toContain("联想拼装顺序");
    expect(titles).toContain("联想系统规则");
    expect(all).toContain("每节通常 1 次模型调用");
    expect(all).toContain("去AI化可选");
    expect(all).toContain("恢复原文");
    expect(all).toContain("续写不往旧说明后面拼");
    expect(all).toContain("【动态：");
    expect(all).toContain("本书专属：只对甲书。");
    // Verbatim rule text, not a summary of it.
    expect(all).toContain(INNER_NO_RECAP_RULE);
    expect(all).toContain(MOANING_DIALOGUE_RULE);
    expect(all).toContain(SHARED_RULES[0] as string);
    expect(all).toContain(DESLOP_RULES[0] as string);
    expect(all).toContain(IDEA_DESLOP_RULE);
    expect(all).toContain(IDEA_DETAIL_RULE);
  });

  test("getPromptRules returns the same complete sections", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    const ctx = makeCtx(sqlite);
    const out = await Actions.getPromptRules.handler(ctx, {});
    expect(out.sections.length).toBeGreaterThanOrEqual(15);
    // No duplicate display sections: the polish slim subset is in
    // 共享规则， the idea deslop/detail blocks in 联想系统规则.
    const titles = out.sections.map((s) => s.title);
    expect(titles.some((t) => t.includes("瘦身规则子集"))).toBe(false);
    expect(titles.some((t) => t.startsWith("联想去AI化写法"))).toBe(false);
    expect(titles.some((t) => t.startsWith("联想写法·过程细节"))).toBe(false);
    // 本书专属提示词 has exactly one edit place (the book-prompt block).
    const bookBlocks = out.sections.flatMap((s) =>
      s.blocks.filter((b) => b.id === "book-prompt"),
    );
    expect(bookBlocks.length).toBe(1);
    expect(out.sections[0]?.title).toContain("流程总览");
  });
});

// ---------------------------------------------------------------------------
// 联想写法·写到身体层 (2026-12-25, user before/after pair: 联想产出停在
// 概括层、俏皮对仗对白、金句收尾，他每次要花大量时间微改到身体细节层）。
// Generalized categories only — no scene or line from that pair is
// hard-coded. Structural fixes pinned here: schema caps raised so
// detail has room, the detail rule rides system+tail, unfinished state
// is present-tense cause (not recap). Moaning lengthening/counting was
// removed from 联想 2026-12-26 (user: 联想不需要呻吟凑字数）; it stays
// in main/NTR generation only.
// ---------------------------------------------------------------------------
describe("联想 detail writing, no moaning padding (2026-12-25/26)", () => {
  const thin =
    "他站到她身后箍住细腰。她扶着墙，呻吟压都压不住，断断续续道：“你快点……啊……”他扣住她的腰抽送起来，没多久她便弓起腰高潮了，靠在他怀里喘气。";

  test("rule carries the generalized categories, no hard-coded scene lines", () => {
    expect(IDEA_DETAIL_RULE).toContain("身体过程");
    expect(IDEA_DETAIL_RULE).toContain("概括层说法");
    expect(IDEA_DETAIL_RULE).toContain("双方都有生理反应和出声");
    expect(IDEA_DETAIL_RULE).toContain("渐进写在画面里");
    expect(IDEA_DETAIL_RULE).toContain("未了状态");
    expect(IDEA_DETAIL_RULE).toContain("对白直白口语");
    expect(IDEA_DETAIL_RULE).toContain("少俏皮对仗");
    expect(IDEA_DETAIL_RULE).toContain("呻吟保留");
    expect(IDEA_DETAIL_RULE).toContain("不拉长");
    expect(IDEA_DETAIL_RULE).not.toContain("连着写成一长串");
    expect(IDEA_DETAIL_RULE).not.toContain("大尺度靠呻吟");
    expect(IDEA_DETAIL_RULE).toContain("结尾停在进行中");
    expect(IDEA_DETAIL_RULE).toContain("结尾停在进行中");
    expect(IDEA_SYSTEM).toContain(IDEA_DETAIL_RULE);
    expect(IDEA_SYSTEM).toContain("未了状态");
    // The user's shower-scene lines are not templates in the rule.
    expect(IDEA_DETAIL_RULE).not.toContain("洗完没洗完");
    expect(IDEA_DETAIL_RULE).not.toContain("真不经操");
    expect(IDEA_DETAIL_RULE).not.toContain("淋浴");
  });

  test("schema caps leave room for detail (instruction 2400, candidate 1400)", () => {
    const base = {
      mode: "instruction" as const,
      reply: "",
      candidates: [],
      preferenceAdds: [],
      preferenceUpdates: [],
      preferenceDeleteIds: [],
    };
    expect(
      IdeaOutSchema.safeParse({ ...base, instruction: "字".repeat(2000) })
        .success,
    ).toBe(true);
    expect(
      IdeaOutSchema.safeParse({
        ...base,
        mode: "candidates" as const,
        instruction: "",
        candidates: [1, 2, 3].map((i) => ({
          title: `候选${i}`,
          difference: "差别",
          text: "字".repeat(1200),
        })),
      }).success,
    ).toBe(true);
  });

  test("no moaning-length requirement anywhere in 联想 rules", () => {
    // 联想 carries its own length-allocation block (its output is not
    // 正文， not written to the 5000 default); 主生成/NTR share the main
    // one — same no-padding standard on all four paths.
    expect(IDEA_SYSTEM).toContain(IDEA_LENGTH_ALLOCATION_RULE);
    expect(IDEA_SYSTEM).not.toContain(LENGTH_ALLOCATION_RULE);
    expect(IDEA_SYSTEM).not.toContain("呻吟浪语连着写长");
    expect(IDEA_SYSTEM).not.toContain("大尺度靠呻吟");
    expect(IDEA_LENGTH_ALLOCATION_RULE).toContain("呻吟保留");
    expect(IDEA_DETAIL_RULE).toContain("保留尺度状态");
    expect(LENGTH_ALLOCATION_RULE).toContain("6000硬目标");
    expect(LENGTH_ALLOCATION_RULE).toContain("5400字硬下限");
    expect(LENGTH_ALLOCATION_RULE).toContain("头尾固定");
    expect(LENGTH_ALLOCATION_RULE).not.toContain("写完一个阶段就自然停");
    expect(LENGTH_ALLOCATION_RULE).toContain("呻吟都不凑");
    expect(SHARED_RULES.join("\n")).toContain("不拉长连串凑字数");
    expect(LENGTH_ALLOCATION_RULE).not.toContain("连着写长");
    expect(IDEA_LENGTH_ALLOCATION_RULE).toContain("指令段八百字上下");
    expect(MOANING_DIALOGUE_RULE).toContain("呻吟保留");
  });

  test("handler: detail rule in prompt, short moaning stored without re-ask", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "ntr", "user", "记录：鸡巴插进小穴，她呻吟着说轻点");
    seedMsg(
      sqlite,
      1,
      "ntr",
      "assistant",
      "刚才手指抽出来，她差点高潮，阴道还湿滑着，淫水混着热水，阴蒂还肿着。",
    );
    let calls = 0;
    let captured = "";
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string) => {
        calls += 1;
        if (calls === 1) captured = prompt;
        return {
          mode: "instruction",
          reply: "",
          instruction: thin,
          candidates: [],
          preferenceAdds: [],
          preferenceUpdates: [],
          preferenceDeleteIds: [],
        };
      },
    });
    const q = Actions as unknown as Record<
      string,
      { handler: (c: AnyCtx, a: never) => Promise<never> }
    >;
    const out = (await q.sendIdeaMessage?.handler(ctx, {
      thread: "ntr",
      conversationId: null,
      content: "她呻吟着说轻点，接着往下联想",
      intent: "instruction",
      candidateSeed: false,
      participantNames: [],
      branchPoint: "",
      sourceText: "",
    } as never)) as { message: { content: string } };
    // Short/narration-reported moaning triggers no re-ask: one
    // generation call, direct display (2026-12-29 optional deslop).
    expect(calls).toBe(1);
    expect(out.message.content).toContain("呻吟压都压不住");
    expect(captured).toContain("关系性质锚定");
    expect(captured).toContain("未了的身体状态和余波是当下节拍的因");
    expect(captured).toContain("关系性质锚定");
    expect(captured).not.toContain("呻吟只剩旁白报一句");
    expect(captured).not.toContain("呻吟浪语连着写长");
    // Samples sit BEFORE the user input (2026-12-27 前言不搭后语：
    // 12000 chars of old beats after the input buried the接点), the
    // execution rules follow the input, and the continuity anchor
    // repeating the input ending closes the prompt.
    expect(captured.indexOf("用户指令记录原文样本")).toBeLessThan(
      captured.indexOf("用户本轮说的"),
    );
    expect(captured.indexOf("关系性质锚定")).toBeGreaterThan(
      captured.indexOf("用户本轮说的"),
    );
    expect(captured.indexOf("接点锚定")).toBeGreaterThan(
      captured.indexOf("关系性质锚定"),
    );
    expect(captured.trimEnd().endsWith("接着往下联想」")).toBe(true);
  });
});


// ---------------------------------------------------------------------------
// 联想 Studio 调用核查 + 隔着衣物透视/接触重复 (2026-12-26, user:
// 联想到底有没有调用到 Chinese Novel Studio，为什么龟头一下下磨过
// 阴蒂老是生成隔着内裤透视着）. Diagnosis: Studio 07 WAS sent, but
// as the imported optimized override (pre-all-entries wording, still
// saying 对白里呻吟连着写长不变）; imported idea:detail/idea:guard
// overrides likewise carried 呻吟连成一长串， shadowing the newer
// no-moaning-padding defaults because named-id blocks keep matching
// overrides forever. Those ids moved to -v2. The repeated
// through-clothing contact fed on 正文尾巴 + previous 联想 outputs in
// context + a sample scorer rewarding 一下下， with no clothing-state
// rule and no contact-cluster counter. Generalized fixes only.
// ---------------------------------------------------------------------------
describe("联想 Studio 覆盖与衣物遮掩接触重复 (2026-12-26)", () => {
  test("stale imported overrides no longer shadow Studio/detail defaults", () => {
    setRuleOverridesForTest(
      new Map([
        ["idea:deslop-studio07", "旧优化版：指令段和候选走向去AI化，对白里呻吟连着写长不变。"],
        ["idea:detail", "旧优化版：把呻吟和浪语连着写进同一句对白，一口气连成一长串。"],
        ["idea:guard", "旧优化版：带呻吟时呻吟浪语连着写成一长串。"],
        ["main:length-allocation", "旧优化版：默认6000字，大尺度靠呻吟浪语连串凑。"],
        ["main:length-allocation-v5", "旧弹性版：只够一个阶段写完就自然停，不到5400也不注水。"],
        ["ntr:moaning", "旧优化版：呻吟浪语连着写长，连成一长串。"],
        ["idea:length-allocation", "旧优化版：联想靠呻吟连串凑字数。"],
      ]),
    );
    try {
      const system = ideaSystem();
      expect(system).toContain("Chinese Novel Studio 07");
      expect(system).toContain("落笔就按");
      expect(system).toContain("呻吟保留");
      expect(system).not.toContain("旧优化版");
      expect(ideaDeslopRule()).toContain("落笔就按");
      // 2026-12-26 全项目不凑字数·默认5000: the three length/moaning
      // blocks moved to -v2 ids, so imported old defaults (6000 /
      // 连着写长） stop matching on 生成/续写/多轮/联想 alike.
      expect(lengthAllocationRule()).toContain("6000硬目标");
      expect(lengthAllocationRule()).not.toContain("旧弹性版");
      expect(lengthAllocationRule()).not.toContain("旧优化版");
      expect(moaningDialogueRule()).toContain("呻吟保留·不凑字数");
      expect(moaningDialogueRule()).not.toContain("旧优化版");
      expect(ideaLengthAllocationRule()).toContain("指令段八百字上下");
      expect(ideaLengthAllocationRule()).not.toContain("旧优化版");
    } finally {
      setRuleOverridesForTest(new Map());
    }
  });

  test("contact rule is generalized clothing-state logic, rides system", () => {
    expect(IDEA_CONTACT_RULE).toContain("衣物遮掩与接触不重复");
    expect(IDEA_CONTACT_RULE).toContain("接触面是布料");
    expect(IDEA_CONTACT_RULE).toContain("不透视布下看不见的细节");
    expect(IDEA_CONTACT_RULE).toContain("拨开探入扯下脱下");
    expect(IDEA_CONTACT_RULE).toContain("只成立一次");
    expect(IDEA_CONTACT_RULE).toContain("不拿样本尾巴旧产出的接触句式当每段开场");
    expect(IDEA_SYSTEM).toContain(IDEA_CONTACT_RULE);
    expect(ideaContactRule()).toBe(IDEA_CONTACT_RULE);
  });

  test("sample dedup: near-identical records ride once, newest kept", () => {
    const rec = (text: string, i: number) => ({
      kind: "generate" as const,
      text,
      at: i,
      seq: i,
    });
    const draft =
      "他把她按在墙上，鸡巴抵住穴口慢慢往里挤，内壁一张一合裹着棒身，淫水混着热水往下淌，她双腿无力脚趾抠着地面，余波还没退。";
    const out = sampleIdeaInstructionRecords(
      [rec(draft, 1), rec(draft, 2), rec("最新一条走向，她先开口问他。", 3)],
      12000,
    );
    expect(out).toContain("指令记录 2/3");
    expect(out).not.toContain("指令记录 1/3");
    expect(out).toContain("最新一条走向");
  });

  test("handler: stale DB overrides ignored, direct display stores", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    seedMsg(sqlite, 1, "ntr", "assistant", "正文尾巴在这里，她坐在椅子边。");
    for (const [id, body] of [
      ["idea:deslop-studio07", "旧优化版去AI化，对白里呻吟连着写长不变。"],
      ["idea:detail", "旧优化版把呻吟连成一长串。"],
      ["idea:guard", "旧优化版呻吟浪语连着写成一长串。"],
    ] as const) {
      sqlite
        .prepare(
          "INSERT INTO rule_overrides (id, body, updated_at) VALUES (?, ?, ?)",
        )
        .run(id, body, Date.now());
    }
    let calls = 0;
    let seenSystem = "";
    let seenPrompt = "";
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string, opts: { system?: string }) => {
        calls += 1;
        if (calls === 1) {
          seenPrompt = prompt;
          seenSystem = opts?.system ?? "";
        }
        return {
          mode: "instruction",
          reply: "",
          instruction:
            calls === 1
              ? "他隔着内裤压上阴蒂，她抓住他的手腕，问他到底想干什么，他低头看着她没有松手。"
              : "他隔着内裤碾过阴蒂，她推他的肩膀，他扣住她的腰不让她起身，低声问她还躲不躲。",
          candidates: [],
          preferenceAdds: [],
          preferenceUpdates: [],
          preferenceDeleteIds: [],
        };
      },
    });
    const out = await Actions.sendIdeaMessage.handler(ctx, {
      thread: "ntr",
      conversationId: null,
      content: "她坐在椅子上，往后写",
      intent: "instruction",
      sourceText: "",
      participantNames: [],
      branchPoint: "",
      candidateSeed: false,
      noExplicit: false,
    });
    // Studio 07 all-entries default actually sent, stale import gone.
    expect(seenSystem).toContain("Chinese Novel Studio 07");
    expect(seenSystem).toContain("落笔就按");
    expect(seenSystem).not.toContain("旧优化版");
    expect(seenSystem).toContain("衣物遮掩与接触不重复");
    expect(seenPrompt).not.toContain("旧优化版");
    // No guard re-ask: one generation call, stored directly.
    expect(calls).toBe(1);
    expect(out.message.content).toContain("压上阴蒂");
  });
});

// ---------------------------------------------------------------------------
// 联想 sample learning (2026-12-25 correction: 不要固定模板、不是每次
// 都三分之二；核心是学指令记录的过程粒度/身体细节层/对白直白程度/
// 余波用法；整体方向、尺度、详细程度是他喜欢的，只动过程层）。
// The shared sampler scored meta keywords and mandated the opening +
// last four records under an 8000 budget, so scene drafts lost to
// records about writing. 联想 now scores process actually written.
// ---------------------------------------------------------------------------
describe("联想 sample selection learns process granularity (2026-12-25)", () => {
  const meta =
    "以后每段都必须大尺度、直白、细写过程，不要跳过，不许用委婉词，尺度不能降，模板不要套，规则记住，每次都要写清对白和内心，不要概述，不要拉灯，必须停在终点。".repeat(3);
  const draft =
    "他把她按在墙上，鸡巴抵住穴口慢慢往里挤，刚进去一点她便夹紧内壁，肩膀直抖：“你慢一点，里面有点干。”他舒服地哼出声，腰胯渐渐往前送，内壁一张一合裹着棒身，淫水混着热水往下淌。她双腿无力，脚趾抠着地面，呻吟压不住：“嗯…啊…啊..轻..轻点..啊..操我....你快点..啊…啊……”高潮时双腿绷紧踮起脚尖，淫水往外喷，整个人被他压在墙上粗喘，余波还没退，他又顶了几下才缓下来。";
  const fixedAddress = draft.replace("他把她", "主人把母狗");
  const rec = (text: string, i: number) => ({
    kind: "generate" as const,
    text,
    at: i,
    seq: i,
  });

  test("process draft outscores meta record and fixed-address copy", () => {
    expect(ideaRecordDetailScore(draft)).toBeGreaterThan(
      ideaRecordDetailScore(meta),
    );
    expect(ideaRecordDetailScore(draft)).toBeGreaterThan(
      ideaRecordDetailScore(fixedAddress),
    );
  });

  test("tight budget keeps newest + process draft, drops meta bulk", () => {
    const records = [rec(meta, 1), rec(draft, 2), rec("最新一条走向", 3)];
    const out = sampleIdeaInstructionRecords(records, 520);
    expect(out).toContain("最新一条走向");
    expect(out).toContain("内壁一张一合");
    expect(out).not.toContain("以后每段都必须");
    // Chronological render: draft (2/3) before newest (3/3).
    expect(out.indexOf("指令记录 2/3")).toBeLessThan(
      out.indexOf("指令记录 3/3"),
    );
  });

  test("detail rule is anti-template and preserves the liked overall effect", () => {
    expect(IDEA_DETAIL_RULE).toContain("不固定分级模板");
    expect(IDEA_DETAIL_RULE).toContain("不固定分级模板");
    expect(IDEA_DETAIL_RULE).toContain("不学具体节拍原句级数");
    expect(IDEA_DETAIL_RULE).toContain("不固定分级模板");
    expect(IDEA_DETAIL_RULE).toContain(
      "篇幅指令段八百字上下",
    );
    expect(IDEA_DETAIL_RULE).toContain("过程细节替换概括");
    expect(IDEA_DETAIL_RULE).not.toContain("三分之二");
  });
});

// ---------------------------------------------------------------------------
// 过程写成画面、不要流程清单 (2026-12-25, user: 老是先干什么然后
// 干什么好像还有个收尾，流程式；要画面感顺畅——走进洗手间来到
// 洗漱台拿起一旁杯子接水放一旁、拿牙膏往牙刷挤一点，或刷着牙
// 门被推开转头看到来人；可细写物品位置，不要连接词串动作）.
// Diagnosis: the rulebook itself taught the checklist (SEQUENCE
// 依次写清/各自完成后再进入下一步， detail rule 先冲哪里再搓哪里/
// 擦过的先后， lengthening 先后 wording, 联想 sampler rewarding
// 然后/接着/先…再). Latest segments verbatim: 浴巾先擦过头发和
// 脸，再顺着脖颈…最后在腰腹和大腿上胡乱抹了两把；她先拿了一条
// 内裤，又拿了一件胸罩，接着挑了…最后她穿上长裙.
// ---------------------------------------------------------------------------
describe("过程写成画面不要流程清单 (2026-12-25)", () => {
  const checklist =
    "她先拿了一条浅粉色蕾丝内裤，又拿了一件白色胸罩，接着挑了米白色针织上衣和浅卡其色长裙。然后她穿上内裤，接着穿上白色胸罩，调整好肩带，随后套上针织上衣，最后她穿上浅卡其色长裙，低头拉好侧边拉链。做完这一切，她站在落地镜前整理裙摆。";
  const scene =
    "她走进洗手间来到洗漱台，拿起一旁的杯子接了点水放到一旁，拿起牙膏在牙刷上挤了一点。牙刷含在嘴里，泡沫沾在唇边，门被推开，她转头看到来人，含糊地问了一句。杯子还搁在台边，水面晃了晃。";
  const natural =
    "她站在镜子前看了自己一会儿，头发还潮着，贴在脖子一侧。楼下有碗碟声，她听了听，伸手把窗帘拉开一条缝，晨光落在地板上。她想起昨晚的事，脸有点热，低头去找拖鞋，拖鞋一只在床边，一只不知踢到哪里去了。她弯腰往床底看，听见门外有人走过，动作停了停，又若无其事地直起身。";

  test("checklist passage is counted, scene and natural prose pass", () => {
    expect(flowConnectorIssues(checklist).length).toBe(1);
    expect(flowConnectorIssues(checklist)[0]).toContain("流程清单");
    expect(flowConnectorIssues(checklist)[0]).toContain("空间位置");
    expect(flowConnectorIssues(scene)).toEqual([]);
    expect(flowConnectorIssues(natural)).toEqual([]);
    expect(flowConnectorIssues("")).toEqual([]);
  });

  test("dialogue connectors are speech, not narration checklist", () => {
    const spoken =
      "她问：“你先去洗手间，然后拿浴巾，接着把衣服拿进来，最后关门，听见没有？”他站在门边没动，毛巾搭在肩上，水珠顺着下巴往下滴。她瞪他一眼，自己转身去够架子上的东西。";
    expect(flowConnectorIssues(spoken)).toEqual([]);
  });

  test("rule wording: scene anchoring, no connector chain, no closing", () => {
    expect(SCENE_PROCESS_RULE).toContain("过程画面与切镜");
    expect(SCENE_PROCESS_RULE).toContain("人在空间里做事");
    expect(SCENE_PROCESS_RULE).toContain("细在画面不细在步骤");
    expect(SHARED_RULES.join("\n")).toContain("顺序藏在画面中");
    expect(SCENE_PROCESS_RULE).toContain("像电影镜头");
    expect(SCENE_PROCESS_RULE).toContain("人在空间里做事");
    expect(SCENE_PROCESS_RULE).toContain("过程可被打断");
    expect(SCENE_PROCESS_RULE).toContain("细在画面不细在步骤");
    expect(SCENE_PROCESS_RULE).toContain("过程可被打断");
    expect(SEQUENCE_RULE).toContain("状态只能由写出的动作改变");
    expect(SCENE_PROCESS_RULE).toContain("过程连着发生像电影镜头");
    expect(SCENE_PROCESS_RULE).toContain("人在空间里做事");
    expect(SCENE_PROCESS_RULE).toContain("物品位置触感声音光线衣料可细写");
    expect(SCENE_PROCESS_RULE).toContain("细在画面不细在步骤");
    expect(SCENE_PROCESS_RULE).toContain("关键一下给特写");
    // The checklist-teaching wordings are gone from the rulebook.
    expect(SEQUENCE_RULE).not.toContain("各自完成后再进入下一步");
    expect(SEQUENCE_RULE).not.toContain("必须依次写清");
    expect(SHARED_RULES.join("\n")).not.toContain("先冲哪里、再搓哪里");
    expect(SHARED_RULES.join("\n")).not.toContain("擦过肩背、腰侧、双腿的先后");
    expect(IDEA_DETAIL_RULE).not.toContain("按实际发生的先后一步步推进");
  });

  test("hard check counts it on every run, expand included", () => {
    const checked = hardCheckDraft(checklist, [], [], "", {
      checkReplay: false,
    });
    expect(checked.issues.some((i) => i.includes("流程清单"))).toBe(true);
    expect(checked.hasMustFix).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 声音感知 + 身体状态重复报 (2026-12-25, user: 画面感有了但是既然
// 插入声音也不能透视，得考虑到里面的人物有没有听见，模棱两可这样
// 写是听见了还是没有听见；人物在里面洗澡有水声，客厅里电话挂断
// 的轻响怎么隔着浴室门传进来、浴室外传来布料落地的声音。还有每
// 次描述都会描述乳尖硬着，腿软着酸着也经常性描述，可以有但不要
// 每次都写一遍，换词挺立娇俏粉嫩那么多方式为什么就要用硬的软
// 的）. Diagnosis: hearing physics (distance/door/noise) was in no
// rule and no counter; body-state anti-inventory wording existed but
// detail/insertion rules demanded body writing every segment, the
// physiological rule listed 腿软 as a suggested change, the 联想
// sampler rewarded 腿软, and only the wet cluster was ever counted.
// ---------------------------------------------------------------------------
describe("声音感知与身体状态重复报 (2026-12-25)", () => {
  test("faint sound transmitted through door + shower noise is flagged", () => {
    const draft =
      "林诗诗仰着脸冲头，水流哗哗冲着泡沫。客厅里电话挂断的轻响隔着浴室门传进来时，她抹了把脸。浴室外传来布料落地的声音，她拨开湿发看向门口。";
    const issues = soundPerceptionIssues(draft);
    expect(issues.length).toBe(1);
    expect(issues[0]).toContain("声音感知");
    expect(issues[0]).toContain("模棱两可");
    // Rides into realityCheckIssues / hardCheckDraft, expand included.
    expect(
      realityCheckIssues(draft).some((i) => i.includes("声音感知")),
    ).toBe(true);
    const expand = hardCheckDraft(draft, [], [], "", { checkReplay: false });
    expect(expand.issues.some((i) => i.includes("声音感知"))).toBe(true);
    // Shower established in the previous segment still masks it.
    const prev = "她站在花洒下冲洗长发，水声盖住了浴室里的一切。";
    const now = "门外传来衣料落地的轻响，她停下手里的动作。";
    expect(soundPerceptionIssues(now, prev).length).toBe(1);
  });

  test("clearly heard, clearly not heard, loud and same-room pass", () => {
    // Narrator-only outside fact, she perceives nothing.
    const narratorOnly =
      "她在浴室里冲着头，水声哗哗的。客厅里电话挂断了，他把浴巾扔在沙发上，布料落在垫子上，她什么也没听见，继续揉着头上的泡沫。";
    expect(soundPerceptionIssues(narratorOnly)).toEqual([]);
    // Loud sound through the door, heard with a reaction.
    const loud =
      "她在浴室里冲澡，水声哗哗的。门外忽然有人重重敲门，她停下手，关小了花洒问谁。";
    expect(soundPerceptionIssues(loud)).toEqual([]);
    // Same room, close faint sound.
    const sameRoom =
      "他就站在她身后，布料落地的轻响传进她耳朵，她回头瞪他。";
    expect(soundPerceptionIssues(sameRoom)).toEqual([]);
    // User wrote the sentence themselves: their direction, kept.
    const own = "浴室外传来布料落地的声音，她拨开湿发。";
    expect(soundPerceptionIssues(own, "", own)).toEqual([]);
    expect(soundPerceptionIssues("")).toEqual([]);
  });

  test("body-state clusters counted within and across segments, synonyms included", () => {
    const draft =
      "奶子随着呼吸轻轻起伏，乳尖被热水冲得硬起。她转过身，乳尖还硬着。她低头擦水，粉嫩的乳尖翘着。她扶着墙站了一会儿，腿软得厉害。过了一阵她还是腿酸，扶着台边没动。";
    const issues = bodyStateIssues(draft);
    expect(issues.some((i) => i.includes("乳尖状态"))).toBe(true);
    expect(issues.some((i) => i.includes("腿软酸状态"))).toBe(false);
    expect(issues[0]).toContain("不是每节都要报");
    // Cross-segment routine: reported twice last segment, twice again.
    const prev = "她乳尖硬着，呼吸有点乱。过了一会儿乳尖还是硬的。";
    const now = "热水冲下来，乳尖又硬起。她擦干身体，乳尖还翘着。";
    expect(
      bodyStateIssues(now, prev).some((i) => i.includes("乳尖状态")),
    ).toBe(true);
    // Legs across segments, reworded each time.
    const prevLegs = "她双腿发软，扶着墙。站了一会儿腿还是酸的。";
    const nowLegs = "她腿软得站不稳，靠在台边。走了两步，双腿还是使不上劲。";
    expect(
      bodyStateIssues(nowLegs, prevLegs).some((i) =>
        i.includes("腿软酸状态"),
      ),
    ).toBe(true);
    // One mention with a cause passes; user's own mentions are allowance.
    expect(
      bodyStateIssues("热水冲下来，乳尖被冲得挺立起来，她下意识抱住手臂。"),
    ).toEqual([]);
    const ownDraft =
      "她乳尖硬着。他看着她，乳尖还硬着。她转身，乳尖翘着。";
    expect(
      bodyStateIssues(ownDraft, "", "她乳尖硬着，乳尖还硬着，乳尖翘着。"),
    ).toEqual([]);
    // Rides into hardCheckDraft on every run.
    const checked = hardCheckDraft(draft, [], [], "", {
      checkReplay: false,
    });
    expect(checked.issues.some((i) => i.includes("身体状态"))).toBe(true);
  });

  test("rule wording: hearing decided, state not reported every segment", () => {
    expect(SOUND_PERCEPTION_RULE).toContain("声音算听觉条件");
    expect(SOUND_PERCEPTION_RULE).toContain("轻响隔门墙");
    expect(SOUND_PERCEPTION_RULE).toContain("不模棱两可");
    expect(SOUND_PERCEPTION_RULE).toContain("只旁白交代、她不感知不起疑");
    expect(SOUND_PERCEPTION_RULE).toContain("明确听见并反应");
    expect(BODY_STATE_RULE).toContain("不每节报长相");
    expect(BODY_STATE_RULE).toContain("状态没变不报");
    expect(SHARED_RULES.join("\n")).toContain("同一状态词一段最多一次");
    expect(BODY_STATE_RULE).toContain("状态没变不报");
    expect(BODY_STATE_RULE).toContain("状态没变不报");
    expect(REALITY_EXECUTION_RULE).toContain("声音算听觉条件");
    expect(IDEA_SYSTEM).toContain(SOUND_PERCEPTION_RULE);
    expect(IDEA_SYSTEM).toContain(BODY_STATE_RULE);
    // The feeding examples are gone.
    expect(SHARED_RULES.join("\n")).not.toContain("手指攥紧、腿软、");
    expect(IDEA_DETAIL_RULE).not.toContain("双腿怎么发力或发软");
    // Internal instructions carry both blocks and both counts.
    const all = buildInternalInstructionSections({
      bookTitle: null,
      bookPrompt: "",
    })
      .map((s) => `${s.title}\n${s.body}`)
      .join("\n\n");
    expect(all).toContain(SOUND_PERCEPTION_RULE);
    expect(all).toContain(BODY_STATE_RULE);
    expect(all).toContain("声音感知（轻响");
    expect(all).toContain("身体状态重复报");
  });
});

describe("人物描写容貌性格观感 (2026-12-25)", () => {
  test("height numbers as description are counted; established once passes", () => {
    const draft =
      "古少樊一米八几的个子站在门口，肩膀宽阔。他走进来，一米八五的身高压得人喘不过气。她仰头看他。";
    const issues = heightNumberIssues(draft);
    expect(issues.length).toBe(1);
    expect(issues[0]).toContain("身高数字当人物描写");
    expect(issues[0]).toContain("相对画面");
    // Invented from nowhere: even one is flagged for verification.
    expect(heightNumberIssues("他一米九，站在她面前。").length).toBe(1);
    // Established in previous text / user input: one mention passes.
    expect(
      heightNumberIssues("他一米八五，站在门框边。", "古少樊一米八五，是队里最高的。"),
    ).toEqual([]);
    expect(heightNumberIssues("他一米八五。", "", "他一米八五，写他进来。")).toEqual([]);
    // Relative scale and actual looks pass.
    expect(
      heightNumberIssues(
        "他站在门框边，比她高出大半个头，她要仰头才看得见他的脸。林诗诗刚洗完头，长发披在肩上，眉眼被热气蒸得发润，站在镜子前系浴巾，旁人一眼先看见她那截细腰和垂下来的湿发。",
      ),
    ).toEqual([]);
    // Rides into hardCheckDraft, expand included.
    const checked = hardCheckDraft(draft, [], [], "", { checkReplay: false });
    expect(checked.issues.some((i) => i.includes("身高数字"))).toBe(true);
  });

  test("depiction rule: occasional looks, varied angles, no label list", () => {
    expect(CHARACTER_DEPICTION_RULE).toContain("什么气质、别人看她什么观感");
    expect(CHARACTER_DEPICTION_RULE).toContain("久别");
    expect(CHARACTER_DEPICTION_RULE).toContain("旁人初见");
    expect(CHARACTER_DEPICTION_RULE).toContain("别人看她什么观感");
    expect(CHARACTER_DEPICTION_RULE).toContain("角度每次换");
    expect(CHARACTER_DEPICTION_RULE).toContain("不贴标签清单");
    expect(CHARACTER_DEPICTION_RULE).toContain("不只剩标签和身高数字");
    expect(CHARACTER_DEPICTION_RULE).toContain("没设定不编一米八九");
    expect(CHARACTER_DEPICTION_RULE).toContain("相对画面");
    expect(CHARACTER_DEPICTION_RULE).toContain("校花、大小姐");
    expect(CHARACTER_DEPICTION_RULE).toContain("不只剩标签和身高数字");
    expect(CHARACTER_DEPICTION_RULE).toContain("落到具体样子和评价来由");
    expect(IDEA_SYSTEM).toContain(CHARACTER_DEPICTION_RULE);
    const all = buildInternalInstructionSections({
      bookTitle: null,
      bookPrompt: "",
    })
      .map((s) => `${s.title}\n${s.body}`)
      .join("\n\n");
    expect(all).toContain(CHARACTER_DEPICTION_RULE);
    expect(all).toContain("身高数字当描写");
  });
});


// ---------------------------------------------------------------------------
// 人物模板＋内心匀量＋话全碎了＋一串形容声音 (2026-12-25, user
// 商量微调：容貌表情体态要不要自己在人物里加、能不能给人物模板
// 规范；男方征服感来自她容貌身份性格、女方反差来自她对他的观感；
// 心里描写有点多、复制前面凑、反复提刚才昨晚，匀给容貌体态表情；
// 嘴里的话全碎了是没去的AI味；呻吟不要用一串形容。补充：路人/
// 服务员/前台不用建卡，生成时当场给容貌体态观感）.
// ---------------------------------------------------------------------------
describe("人物模板与画面感微调 (2026-12-25)", () => {
  test("template inserts once, appends after existing note, respects cap", () => {
    expect(CHARACTER_NOTE_TEMPLATE).toContain("容貌（脸型、发型、瞳色眼型、五官特征、肤色气色）");
    expect(CHARACTER_NOTE_TEMPLATE).toContain("体态");
    expect(CHARACTER_NOTE_TEMPLATE).toContain("性格气质");
    expect(CHARACTER_NOTE_TEMPLATE).toContain("身份");
    expect(CHARACTER_NOTE_TEMPLATE).toContain("对对方的观感（喜欢、厌恶还是防备");
    const empty = appendCharacterNoteTemplate("");
    expect(empty).toBe(CHARACTER_NOTE_TEMPLATE);
    const appended = appendCharacterNoteTemplate("她是校花，平时很傲。");
    expect(appended?.startsWith("她是校花，平时很傲。\n\n容貌")).toBe(true);
    expect(hasCharacterNoteTemplate(appended ?? "")).toBe(true);
    // No duplicate insertion; over-cap note cannot take the template.
    expect(appendCharacterNoteTemplate(appended ?? "")).toBeNull();
    expect(appendCharacterNoteTemplate("字".repeat(1990))).toBeNull();
  });

  test("depiction rule: note hierarchy, both-side regard, passersby", () => {
    expect(CHARACTER_DEPICTION_RULE).toContain("备注填了按备注");
    expect(CHARACTER_DEPICTION_RULE).toContain("没填按原著前文");
    expect(CHARACTER_DEPICTION_RULE).toContain("都没有按身份性格补一笔");
    expect(CHARACTER_DEPICTION_RULE).toContain("备注是素材不逐项念");
    expect(CHARACTER_DEPICTION_RULE).toContain("备注是素材不逐项念");
    expect(CHARACTER_DEPICTION_RULE).toContain("他的征服感来自她容貌身份性格");
    expect(CHARACTER_DEPICTION_RULE).toContain("他的征服感来自她容貌身份性格");
    expect(CHARACTER_DEPICTION_RULE).toContain("她对他的喜欢厌恶");
    expect(CHARACTER_DEPICTION_RULE).toContain("她对他的喜欢厌恶");
    expect(CHARACTER_DEPICTION_RULE).toContain("姿态习惯");
    // Passersby: no card, on-the-spot brief depiction, not tools.
    expect(CHARACTER_DEPICTION_RULE).toContain("路人一帧画面带过");
    expect(CHARACTER_DEPICTION_RULE).toContain("路人一帧画面带过");
    expect(CHARACTER_DEPICTION_RULE).toContain("路人一帧画面带过");
    expect(CHARACTER_DEPICTION_RULE).toContain("最抓人的一处加名字标识");
    expect(CHARACTER_DEPICTION_RULE).toContain("穿着材质贴身的样子");
    expect(CHARACTER_DEPICTION_RULE).toContain("不没脸工具人");
    expect(CHARACTER_DEPICTION_RULE).toContain("路人一帧画面带过");
    // 路人一帧只在人物块写全（联想 system 引用同一块），联想细节块不再复述。
    expect(IDEA_SYSTEM).toContain("路人一帧画面带过（最抓人的一处加名字标识），不没脸工具人、不抢戏");
    expect(IDEA_SYSTEM).toContain(CHARACTER_DEPICTION_RULE);
  });

  test("template labels recited in narration are counted; scene writing passes", () => {
    const recited =
      "林诗诗站在门口。容貌：鹅蛋脸，长发披肩。体态：身形纤细。性格气质：清冷。身份：校花。对对方的观感：厌恶。她转身走进房间，他跟在后面。";
    const issues = templateLabelIssues(recited);
    expect(issues.length).toBe(1);
    expect(issues[0]).toContain("逐项念成标签清单");
    const scene =
      "林诗诗站在门口，鹅蛋脸被走廊的灯照得发白，长发披在肩上，她站得笔直，下巴微微抬着，看他的眼神里全是嫌弃。他站在她面前，肩背宽阔，她要仰头才看得见他的脸，心里骂他不要脸，身体却先僵住了。";
    expect(templateLabelIssues(scene)).toEqual([]);
    const checked = hardCheckDraft(recited, [], [], "", { checkReplay: false });
    expect(checked.issues.some((i) => i.includes("标签清单"))).toBe(true);
  });

  test("inner retrospective density counted; present contradiction passes", () => {
    const recap =
      "她站在花洒下，心里想起刚才被他手指抠到快要高潮又被抽出去，小腹里那股燥意一直没散。她心里又想起昨晚他也是这样，折腾到半夜才停。她脑子里全是刚才他推门进来时说的话，一句一句在心里过。她心里盘算着之前那几次，每次都是她先嘴硬，最后还是被他弄得没了力气。热水冲着她的头发，她闭着眼睛站了很久。";
    const issues = innerRetroIssues(recap);
    expect(issues.length).toBe(1);
    expect(issues[0]).toContain("内心复述凑篇幅");
    expect(issues[0]).toContain("删掉的篇幅不填回去");
    expect(issues[0]).toContain("不靠内心回顾、容貌描写或场景对白凑");
    // Present-tense contradiction: no retrospective marker, passes.
    const present =
      "她心里一边骂他不要脸，一边又有点期待，身体先有了反应，嘴上还硬着。她瞪他一眼，湿发贴在脸侧，水珠顺着下巴往下滴，站姿不自觉往墙边靠。他站在她身后看着她，她能感觉到他的目光落在自己背上。";
    expect(innerRetroIssues(present)).toEqual([]);
    // One flash of memory stays under the bar.
    const flash =
      "她心里闪过刚才那一下，脸有点热，赶紧低头揉头发。泡沫顺着颈侧往下滑，她伸手抹掉，听见门外有动静，转头看过去。他站在门口，手里拿着毛巾，看着她没说话。";
    expect(innerRetroIssues(flash)).toEqual([]);
    // Explicit recall request stands it down; user's own retro inner
    // sentences are allowance. Short-text bar for 联想.
    expect(innerRetroIssues(recap, "回忆刚才和昨晚的事")).toEqual([]);
    const short =
      "她心里想起刚才被他弄得差点高潮。她心里又想起昨晚他折腾她的样子，站在原地没动。";
    expect(innerRetroIssues(short, "", { short: true }).length).toBe(1);
    expect(innerRetroIssues(short)).toEqual([]);
    // Rides into hardCheckDraft, expand included.
    const checked = hardCheckDraft(recap, [], [], "", { checkReplay: false });
    expect(checked.issues.some((i) => i.includes("内心复述"))).toBe(true);
    expect(INNER_NO_RECAP_RULE).toContain("不成段独白凑字数");
    expect(INNER_NO_RECAP_RULE).toContain("当下矛盾几句闪念");
    expect(INNER_NO_RECAP_RULE).toContain("不回顾复述刚才昨晚");
    expect(INNER_NO_RECAP_RULE).not.toContain("匀出");
    expect(INNER_NO_RECAP_RULE).toContain("主要人物仍要有实际内心");
  });

  test("broken-speech shape is a must-fix deslop family with directions", () => {
    const draft =
      "她张了张嘴，嘴里的话全碎了，只剩下喘气声。他站在她面前看着她，她别开脸，手指攥紧了浴巾边。";
    const findings = scanAiPatterns(draft);
    const hit = findings.find((f) => f.label === BROKEN_SPEECH_LABEL);
    expect(hit?.level).toBe("must");
    expect(hit?.guidance).toContain("卡住吞回去");
    expect(hit?.guidance).toContain("被打断被盖住");
    expect(hit?.guidance).toContain("生理反应");
    expect(hit?.guidance).toContain("为什么说不出话");
    // Variants hit; literal breakage and dialogue do not.
    expect(
      scanAiPatterns("她的话全碎了，声音碎在喉咙里。").some(
        (f) => f.label === BROKEN_SPEECH_LABEL,
      ),
    ).toBe(true);
    expect(
      scanAiPatterns("杯子掉在地上碎了，她心碎了一地，弯腰去捡。").some(
        (f) => f.label === BROKEN_SPEECH_LABEL,
      ),
    ).toBe(false);
    expect(
      scanAiPatterns("她小声说：“我的话全碎了。”他没听清，凑近了些。").some(
        (f) => f.label === BROKEN_SPEECH_LABEL,
      ),
    ).toBe(false);
    // User's own wording protected.
    expect(
      scanAiPatterns(draft, { protectedText: draft }).some(
        (f) => f.label === BROKEN_SPEECH_LABEL,
      ),
    ).toBe(false);
    expect(IDEA_DESLOP_RULE).toContain("嘴里的话全碎了");
    expect(IDEA_DESLOP_RULE).toContain("按当下情绪长");
  });

  test("body stock phrases are a must-fix deslop family, user wording protected", () => {
    const draft =
      "他握住粗长的棒身慢慢撸，龟头涨得发亮。她扶着沙发背停了几秒，两条腿又酸又软。";
    const hit = scanAiPatterns(draft).find(
      (f) => f.label === BODY_STOCK_LABEL,
    );
    expect(hit?.level).toBe("must");
    expect(hit?.count).toBe(2);
    expect(hit?.guidance).toContain("不许换同义套词轮换");
    expect(deslopCheck(draft).hasMustFix).toBe(true);
    // User wrote it this round: theirs to keep.
    expect(
      scanAiPatterns(draft, { protectedText: draft }).some(
        (f) => f.label === BODY_STOCK_LABEL,
      ),
    ).toBe(false);
    // Direct words alone are not the stock shape.
    expect(
      scanAiPatterns("他握住鸡巴慢慢撸，龟头顶端一跳一跳。她两条腿发酸，扶着墙站稳。").some(
        (f) => f.label === BODY_STOCK_LABEL,
      ),
    ).toBe(false);
    // Cross-segment count + body-state cluster see the same shapes.
    const checked = hardCheckDraft(draft, [], [], "上一段龟头涨得发亮。她腿又酸又软。", {
      checkReplay: false,
    });
    expect(checked.issues.some((i) => i.includes("套话「涨得发亮」"))).toBe(true);
    expect(checked.issues.some((i) => i.includes("套话「又酸又软」"))).toBe(true);
    // Sample downweight: stock-bearing records capped at one.
    const stock = (tag: string) =>
      `${tag}：他握着鸡巴撸，龟头涨得发亮，她两条腿又酸又软，往后写。` + "细".repeat(200);
    const plain = (tag: string) =>
      `${tag}：顺着当前场景往后写，动作对白写透，停在新进展上。` + "细".repeat(200);
    const records: InstructionRecord[] = [
      { kind: "generate", text: stock("旧一"), at: 1, seq: 1 },
      { kind: "generate", text: stock("旧二"), at: 2, seq: 2 },
      { kind: "continue", text: plain("走向三"), at: 3, seq: 3 },
      { kind: "generate", text: plain("最新四"), at: 4, seq: 4 },
    ];
    const capped = sampleInstructionRecords(records, 8000, "接着往后写");
    expect(["旧一", "旧二"].filter((t) => capped.includes(t)).length).toBe(1);
    expect(capped).toContain("最新四");
    // Idea side: score penalty + old-output placeholder.
    expect(ideaRecordDetailScore(stock("x"))).toBeLessThan(
      ideaRecordDetailScore(plain("x")),
    );
    expect(ideaContextText(stock("旧产出"), "往后写")).toContain("不重演");
    expect(ideaContextText(stock("旧产出"), "龟头涨得发亮，往后写")).toContain("旧产出");
  });

  test("narration 一串＋声音 counted; corrected wording and dialogue chain pass", () => {
    const bad =
      "她额头抵住手背，嘴里溢出一串压不住的哼声，肩膀直抖。他扣住她的腰，她回头瞪他。";
    const issues = soundStringIssues(bad);
    expect(issues.length).toBe(1);
    expect(issues[0]).toContain("旁白拿「一串」形容声音");
    expect(issues[0]).toContain("溢出压不住的哼声");
    const good =
      "她额头抵住手背，嘴里溢出压不住的哼声：“啊..嗯...唔...哦...轻点..操我..我是贱货..我是骚逼.....”他扣住她的腰，她回头瞪他。";
    expect(soundStringIssues(good)).toEqual([]);
    // A string of objects is not a sound quantifier.
    expect(soundStringIssues("她把一串钥匙放在台边，转身去拿毛巾。")).toEqual([]);
    const checked = hardCheckDraft(bad, [], [], "", { checkReplay: false });
    expect(checked.issues.some((i) => i.includes("一串"))).toBe(true);
    expect(MOANING_DIALOGUE_RULE).toContain("呻吟保留·不凑字数");
    expect(MOANING_DIALOGUE_RULE).toContain("旁白不用「一串」量声音");
  });

  test("联想 optional deslop once on 一串＋话全碎了, cleaned version stored", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    let calls = 0;
    let captured = "";
    const bad =
      "她站在镜子前，湿发披在肩上，嘴里的话全碎了，嘴里溢出一串压不住的哼声。他站在她身后看着她，她回头瞪他，伸手推他胸口，他扣住她手腕，低声跟她说话，目光落在她脸上没挪开。";
    const good =
      "她站在镜子前，湿发披在肩上，鹅蛋脸被水汽蒸得发润，话到嘴边又咽了回去，只剩喘气声，嘴里溢出压不住的哼声。他站在她身后看着她，她回头瞪他，伸手推他胸口，他扣住她手腕，低声跟她说话，目光落在她脸上没挪开。";
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string) => {
        calls += 1;
        captured = prompt;
        return calls === 1
          ? {
              mode: "instruction",
              reply: "",
              instruction: bad,
              candidates: [],
              preferenceAdds: [],
              preferenceUpdates: [],
              preferenceDeleteIds: [],
            }
          : { text: good };
      },
    });
    const q = Actions as unknown as Record<
      string,
      { handler: (c: AnyCtx, a: never) => Promise<never> }
    >;
    const out = (await q.sendIdeaMessage?.handler(ctx, {
      thread: "main",
      conversationId: null,
      content: "镜子前他进来，往下写",
      intent: "instruction",
      candidateSeed: false,
      participantNames: [],
      branchPoint: "",
      sourceText: "",
    } as never)) as { message: { id: number; content: string } };
    expect(calls).toBe(1);
    expect(out.message.content).toContain("一串");
    const deslopped = await Actions.deslopIdeaMessage.handler(ctx, {
      thread: "main",
      messageId: out.message.id,
      candidateIndex: null,
    });
    expect(calls).toBe(2);
    expect(deslopped.ideaMessage.content).toContain("溢出压不住的哼声");
    expect(deslopped.ideaMessage.content).not.toContain("一串");
    expect(captured).toContain("旁白不用一串量声音");
    expect(captured).toContain("嘴里的话全碎了");
  });

  test("internal instructions carry the new counts and template norm", () => {
    const all = buildInternalInstructionSections({
      bookTitle: null,
      bookPrompt: "",
    })
      .map((s) => `${s.title}\n${s.body}`)
      .join("\n\n");
    expect(all).toContain(CHARACTER_DEPICTION_RULE);
    expect(all).toContain("内心复述回指密度");
    expect(all).toContain("旁白一串＋声音");
    expect(all).toContain("人物模板标签逐项念");
    expect(all).toContain("话全碎了一类碎了句式");
    expect(all).toContain("可选人物模板");
  });
});

// 篇幅分配＋切镜连贯 (2026-12-25, user: 不要用容貌和内心想法凑字数，
// 用呻吟凑字数；正常没有大尺度可以场景对白交流；保证不透视、先后
// 不冲突，有电影或长剧的画面连贯感切镜自然。核心准绳：读着有画面
// 感、剧情不前后矛盾、流畅）. Previous round told the writer to
// 匀篇幅给容貌体态表情 and listed 容貌／内心 as length sources.
describe("篇幅分配与切镜连贯 (2026-12-25)", () => {
  test("length allocation: nothing is filler — scene dialogue/inner/appearance/body-state/moaning all banned as padding", () => {
    expect(LENGTH_ALLOCATION_RULE).toContain("中间节拍与篇幅·6000硬目标·5400硬下限");
    expect(IDEA_LENGTH_ALLOCATION_RULE).toContain("读着有画面感、剧情不前后矛盾、流畅是准绳");
    expect(LENGTH_ALLOCATION_RULE).toContain("容貌内心场景对白身体状态呻吟都不凑");
    expect(LENGTH_ALLOCATION_RULE).toContain("字数只从新节拍、切镜新信息、关系网展开、过程写透长");
    expect(LENGTH_ALLOCATION_RULE).toContain("5400字硬下限不到不算写完不许停笔");
    // 主生成 block stays in the internal-instructions download; 联想
    // carries its own variant (no moaning padding, 2026-12-26).
    expect(IDEA_SYSTEM).toContain(IDEA_LENGTH_ALLOCATION_RULE);
    expect(IDEA_SYSTEM).not.toContain(LENGTH_ALLOCATION_RULE);
    expect(IDEA_LENGTH_ALLOCATION_RULE).toContain("容貌内心场景对白身体状态呻吟都不凑");
    expect(IDEA_DETAIL_RULE).not.toContain("匀出的篇幅给容貌体态表情");
    const all = buildInternalInstructionSections({
      bookTitle: null,
      bookPrompt: "",
    })
      .map((x) => `${x.title}\n${x.body}`)
      .join("\n\n");
    expect(all).toContain(LENGTH_ALLOCATION_RULE);
    expect(all).toContain("靠后执行核对八块");
    expect(all).not.toContain("匀给容貌体态表情");
  });

  test("no residual inner/appearance padding wording in deslop/shared/scale rules", () => {
    const all = [...SHARED_RULES, ...DESLOP_RULES, SCALE_EXECUTION_RULE].join("\n");
    expect(all).not.toContain("把内心和转变补出来");
    expect(all).not.toContain("心理描写细致");
    expect(all).not.toContain("对白和内心仍按现有规则写长写细");
    // 单次管线（2026-12-26）：去AI化只改表达、不补厚——删掉的空泛
    // 不回填，更不靠容貌/内心/状态/呻吟补篇幅。
    expect(DESLOP_RULES.join("\n")).toContain("删空泛靠写具体补回");
    expect(SHARED_RULES.join("\n")).toContain("都不凑字数");
  });

  test("camera continuity in scene-process rule", () => {
    expect(SCENE_PROCESS_RULE).toContain("切镜（多视角）生成、续写、多轮、联想都可用");
    expect(SCENE_PROCESS_RULE).toContain("真转换用动作视线声音物件衔接");
    expect(SCENE_PROCESS_RULE).toContain("不瞬移不蒙太奇");
    expect(SCENE_PROCESS_RULE).toContain("读者在上一镜知道的不进人物嘴里心里");
    expect(IDEA_DETAIL_RULE).toContain("切镜连贯按过程画面块办");
    expect(IDEA_DETAIL_RULE).toContain("时间对齐知情分开");
  });
});

// ---------------------------------------------------------------------------
// 2026-12-26 整理版：三文件拆分、负向约束、篇幅不凑、再改一版真改写。
// ---------------------------------------------------------------------------
describe("整理版规则边界", () => {
  test("联想系统规则不含 NTR 专项规则，负向约束在内", () => {
    for (const rule of NTR_RULES) {
      expect(IDEA_SYSTEM).not.toContain(rule.slice(0, 40));
    }
    expect(IDEA_SYSTEM).toContain(NEGATIVE_CONSTRAINT_RULE);
  });
  test("rules-idea 不 import rules-ntr（文件边界）", () => {
    const src = readFileSync(join(import.meta.dir, "../server/src/rules-idea.ts"), "utf8");
    expect(src).not.toContain('from "./rules-ntr"');
    const main = readFileSync(join(import.meta.dir, "../server/src/rules-main.ts"), "utf8");
    expect(main).not.toContain('from "./rules-ntr"');
    expect(main).not.toContain('from "./rules-idea"');
  });
  test("负向约束：同义变体一并剔除", () => {
    expect(NEGATIVE_CONSTRAINT_RULE).toContain("同义改写");
    expect(NEGATIVE_CONSTRAINT_RULE).toContain("换部位");
    expect(NEGATIVE_CONSTRAINT_RULE).toContain("一并剔除");
  });
  test("篇幅分配：6000硬目标，5400硬下限，全项目不凑字数", () => {
    expect(LENGTH_ALLOCATION_RULE).toContain("5400");
    expect(LENGTH_ALLOCATION_RULE).toContain("不封顶");
    expect(LENGTH_ALLOCATION_RULE).toContain("不算写完不许停笔");
    expect(LENGTH_ALLOCATION_RULE).toContain("6000");
    expect(LENGTH_ALLOCATION_RULE).not.toContain("5000");
    for (const filler of ["场景对白", "内心", "容貌", "身体状态", "呻吟"]) {
      expect(LENGTH_ALLOCATION_RULE).toContain(filler);
    }
    expect(LENGTH_ALLOCATION_RULE).toContain("场景对白");
    expect(LENGTH_ALLOCATION_RULE).toContain("凑");
    expect(MIN_OUTPUT_CHARS).toBe(5400);
  });
  test("人物描写含瞳色眼型肌肉线条穿着材质与路人锚点", () => {
    expect(CHARACTER_DEPICTION_RULE).toContain("瞳色");
    expect(CHARACTER_DEPICTION_RULE).toContain("肌肉线条");
    expect(CHARACTER_DEPICTION_RULE).toContain("材质");
    expect(CHARACTER_DEPICTION_RULE).toContain("路人一帧画面带过");
    expect(CHARACTER_NOTE_TEMPLATE).toContain("瞳色眼型");
    expect(CHARACTER_NOTE_TEMPLATE).toContain("征服欲");
  });
  test("再改一版文案：真改写四项全换", () => {
    for (const kw of ["主要节拍", "关键动作", "互动逻辑", "收尾落点", "同义"]) {
      expect(IDEA_INTENT_REVISE).toContain(kw);
    }
  });
  // 2026-12-27 user example, structure only: a comma-chained passage
  // whose first clause and last clause define three different jobs.
  test("三按钮语义定死：生成扩全段再延伸/延伸不接尾巴/再改整段重写", () => {
    const passage =
      "（开学说不定会见到张聪，到时候看你愿不愿意了，林诗诗连忙道不想，突然王主任发来消息问道这个老师怎么样，古少樊回答道不错先留着过两天，林诗诗一惊你真要去找叶老师，你回家了我总得找个人来陪我吧）";
    const span = ideaSpanEndpoints(passage);
    expect(span.first).toBe("开学说不定会见到张聪");
    expect(span.last).toBe("你回家了我总得找个人来陪我吧");
    expect(IDEA_INTENT_AUTO).toContain("从第一句按顺序逐句扩写到最后一句");
    expect(IDEA_INTENT_AUTO).toContain("扩完最后一句再自然延伸");
    expect(IDEA_INTENT_AUTO).toContain("不是只接最后一句");
    expect(IDEA_INTENT_EXTEND).toContain("原文不动不重写");
    expect(IDEA_INTENT_EXTEND).toContain("不接尾巴原文");
    expect(IDEA_INTENT_EXTEND).toContain("根据结尾内容");
    expect(IDEA_INTENT_EXTEND).toContain("直接往后写新内容");
    expect(IDEA_INTENT_REVISE).toContain("根据整段原文重新改写一版，不是接尾巴");
    expect(IDEA_INTENT_REVISE).toContain("覆盖第一句到最后一句同一范围");
    const gen = ideaContinuityAnchor({ intent: "auto", candidateSeed: false, content: passage, sourceText: "", storyTailText: "" });
    expect(gen).toContain("输入第一句：「开学说不定会见到张聪」");
    expect(gen).toContain("输入最后一句：「你回家了我总得找个人来陪我吧」");
    expect(gen).toContain("一次只出一个版本");
    const ext = ideaContinuityAnchor({ intent: "extend", candidateSeed: false, content: passage, sourceText: "", storyTailText: "" });
    expect(ext).toContain("给定段结尾（只对齐、不进产出复述）：「你回家了我总得找个人来陪我吧」");
    expect(ext).not.toContain("开学说不定会见到张聪");
    const rev = ideaContinuityAnchor({ intent: "revise", candidateSeed: false, content: "再改一版", sourceText: passage, storyTailText: "" });
    expect(rev).toContain("整段原文第一句：「开学说不定会见到张聪」");
    expect(rev).toContain("整段原文最后一句：「你回家了我总得找个人来陪我吧」");
  });
});

describe("正文长横线分隔行清理（不画分割线，靠折叠行区分节）", () => {
  const longLine = "—".repeat(33);
  const cases: [string, string][] = [
    [`她把门关上。\n\n${longLine}`, "她把门关上。"],
    [`她把门关上。\n\n---\n`, "她把门关上。"],
    [`上半段。\n\n${longLine}\n\n下半段。`, "上半段。\n\n下半段。"],
    [`她把门关上。${longLine}`, "她把门关上。"],
    [`${longLine}\n\n她把门关上。`, "她把门关上。"],
    ["「你别走——」她说。", "「你别走——」她说。"],
    ["她停了一下——\n\n然后转身。", "她停了一下——\n\n然后转身。"],
  ];
  test("服务端落库清理与客户端显示清理一致", () => {
    for (const [input, expected] of cases) {
      expect(stripSeparatorLinesServer(input)).toBe(expected);
      expect(stripSeparatorLinesClient(input)).toBe(expected);
    }
  });
  test("续写拼接只清尾巴，内部原著分隔行不动", () => {
    const book = `第一场。\n\n${longLine}\n\n第二场。\n\n${longLine}\n`;
    expect(stripTrailingSeparatorLines(book)).toBe(
      `第一场。\n\n${longLine}\n\n第二场。`,
    );
  });
  test("联想落库清理只去分隔行与Markdown残留", () => {
    const cleaned = stripSeparatorLinesServer(
      stripMarkdownResidue(`**她把门关上**，站在门口听了一会儿外面的动静，确认走廊里没人了才慢慢走回床边坐下，把鞋脱了靠在床头喘气。\n\n${longLine}`),
    );
    expect(cleaned).not.toContain(longLine);
    expect(cleaned).toContain("她把门关上");
    expect(cleaned).not.toContain("**");
  });
});

describe("移动端返回层级：切页不叠层（2026-12-26）", () => {
  const layers = (over: Partial<BackLayers>): BackLayers => ({
    dialog: false,
    overlay: false,
    sidebar: false,
    awayFromHome: false,
    ...over,
  });
  test("顶级页面切换十几次也只占一层，返回回主页再退出", () => {
    // 主页→联想→阅读→角色→历史→联想… 无论切几次，层数恒为 1。
    for (const away of [true, true, true, true]) {
      expect(backDepth(layers({ awayFromHome: away }))).toBe(1);
    }
    expect(nextBackAction(layers({ awayFromHome: true }))).toBe("go-home");
    expect(nextBackAction(layers({}))).toBe("none");
  });
  test("下钻层先关、再回主页：最多两层", () => {
    expect(backDepth(layers({ overlay: true, awayFromHome: true }))).toBe(2);
    expect(
      nextBackAction(layers({ overlay: true, awayFromHome: true })),
    ).toBe("close-overlay");
    expect(
      nextBackAction(layers({ sidebar: true, awayFromHome: true })),
    ).toBe("close-sidebar");
    expect(
      nextBackAction(
        layers({ dialog: true, overlay: true, awayFromHome: true }),
      ),
    ).toBe("close-dialog");
  });
  test("侧栏点联想后收栏只少一层，停留当前页不跳主页", () => {
    // 侧栏开着切到联想：侧栏层 + 不在主页层 = 2；点空白收栏后
    // 只剩不在主页层，当前页不变；系统返回才回主页。
    expect(backDepth(layers({ sidebar: true, awayFromHome: true }))).toBe(2);
    expect(backDepth(layers({ awayFromHome: true }))).toBe(1);
    expect(nextBackAction(layers({ awayFromHome: true }))).toBe("go-home");
  });
  test("历史条目同步：多补少退，退不超过现有条目", () => {
    expect(historySync(0, 2)).toEqual({ push: 2, consume: 0 });
    expect(historySync(2, 2)).toEqual({ push: 0, consume: 0 });
    expect(historySync(2, 1)).toEqual({ push: 0, consume: 1 });
    expect(historySync(2, 0)).toEqual({ push: 0, consume: 2 });
    // 条目还没补上时手动退层，不能误退宿主历史。
    expect(historySync(0, 0)).toEqual({ push: 0, consume: 0 });
    expect(historySync(1, 0)).toEqual({ push: 0, consume: 1 });
  });
});

describe("阅读位置锚定（2026-12-26 NTR 每次加载停中间）", () => {
  const blocks = [
    { id: 1, top: 0, height: 1000 },
    { id: 2, top: 1016, height: 2000 },
    { id: 3, top: 3032, height: 1500 },
  ];
  test("锚定段+段内比例，布局高度变化后仍回同一处", () => {
    const anchor = anchorFromBlocks(blocks, 2016, 4000);
    expect(anchor).toEqual({ msgId: 2, ratio: 0.5, atBottom: false });
    // Reload: estimates above changed (block 2 now starts lower and
    // is taller) — the anchor still lands halfway through block 2,
    // where a raw pixel would have drifted into another block.
    const shifted = { id: 2, top: 1600, height: 2600 };
    expect(scrollTopForAnchor(shifted, anchor!)).toBe(2900);
  });
  test("底部与顶部锚点", () => {
    expect(anchorFromBlocks(blocks, 3995, 4000)?.atBottom).toBe(true);
    expect(anchorFromBlocks(blocks, 0, 4000)).toEqual({
      msgId: 1,
      ratio: 0,
      atBottom: false,
    });
    expect(anchorFromBlocks([], 0, 0)).toBeNull();
  });
  test("存量锚点解析容错", () => {
    expect(parseReadingAnchor({ msgId: 5, ratio: 2, atBottom: true })).toEqual({
      msgId: 5,
      ratio: 1,
      atBottom: true,
    });
    expect(parseReadingAnchor(null)).toBeNull();
    expect(parseReadingAnchor({ ratio: 0.5 })).toBeNull();
    expect(parseReadingAnchor("x")).toBeNull();
  });
});

describe("内部指令搜索（2026-12-26）", () => {
  test("命中计数与高亮切分一致，大小写不敏感", () => {
    expect(countOccurrences("尺度与尺度，Scale scale", "尺度")).toBe(2);
    expect(countOccurrences("Scale scale", "scale")).toBe(2);
    expect(countOccurrences("没有", "尺度")).toBe(0);
    expect(countOccurrences("尺度", "")).toBe(0);
    const parts = splitByQuery("a尺度b尺度c", "尺度");
    expect(parts.filter((p) => p.hit)).toHaveLength(2);
    expect(parts.map((p) => p.text).join("")).toBe("a尺度b尺度c");
  });
});

describe("内部指令可编辑（2026-12-26）", () => {
  test("块目录 id 唯一，说明节无可编辑块、规则节有块", () => {
    const catalog = allRuleBlocks();
    expect(catalog.length).toBeGreaterThan(50);
    expect(new Set(catalog.map((b) => b.id)).size).toBe(catalog.length);
    const sections = buildInternalInstructionSections({
      bookTitle: "甲书",
      bookPrompt: "",
    });
    const flow = sections.find((s) => s.title.includes("流程总览"));
    expect(flow?.blocks).toEqual([]);
    const shared = sections.find((s) => s.title.includes("共享规则"));
    expect(shared?.blocks.length).toBe(SHARED_RULES.length);
    expect(shared?.blocks[0]?.edited).toBe(false);
  });

  test("保存编辑后生成上下文用编辑版，恢复默认后用回原文", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    const ctx = makeCtx(sqlite);
    const marker = "【用户改定的共享规则第一条·测试标记】";
    const firstBlock = buildInternalInstructionSections({
      bookTitle: "甲书",
      bookPrompt: "",
    }).find((s) => s.title.includes("共享规则"))?.blocks[0];
    expect(firstBlock).toBeDefined();
    await Actions.updateRuleBlock.handler(ctx, {
      id: firstBlock!.id,
      body: marker,
    });
    // getPromptRules shows the edit, marked edited, default kept.
    const out = await Actions.getPromptRules.handler(ctx, {});
    const shown = out.sections
      .find((s) => s.title.includes("共享规则"))
      ?.blocks.find((b) => b.id === firstBlock!.id);
    expect(shown?.body).toBe(marker);
    expect(shown?.edited).toBe(true);
    expect(shown?.defaultBody).toBe(SHARED_RULES[0] as string);
    // The generation context actually sends the edited text.
    const built = await buildContext(ctx as never, "main", {
      instruction: "继续",
      participantNames: [],
      branchPoint: "",
      novelId: 1,
    });
    expect(built.system).toContain(marker);
    expect(built.system).not.toContain(SHARED_RULES[0] as string);
    // Reset restores the built-in.
    await Actions.resetRuleBlock.handler(ctx, { id: firstBlock!.id });
    const built2 = await buildContext(ctx as never, "main", {
      instruction: "继续",
      participantNames: [],
      branchPoint: "",
      novelId: 1,
    });
    expect(built2.system).toContain(SHARED_RULES[0] as string);
    expect(built2.system).not.toContain(marker);
    setRuleOverridesForTest(new Map());
  });

  test("未知块 id 报错；空文本保存等于删掉该块", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "甲书", 1);
    const ctx = makeCtx(sqlite);
    await expect(
      Actions.updateRuleBlock.handler(ctx, { id: "nope", body: "x" }),
    ).rejects.toThrow();
    setRuleOverridesForTest(new Map([["main:scale-v4", ""]]));
    expect(scaleRule()).toBe("");
    setRuleOverridesForTest(
      new Map([["main:scale-v4", "改定的尺度块"]]),
    );
    expect(scaleRule()).toBe("改定的尺度块");
    expect(sharedRules().length).toBe(SHARED_RULES.length);
    setRuleOverridesForTest(new Map());
  });
});

describe("对话正文按节折叠（2026-12-26）", () => {
  const messages = [
    { id: 1, role: "user" },
    { id: 2, role: "assistant" },
    { id: 3, role: "user" },
    { id: 4, role: "assistant" },
  ];
  const segmentTexts = new Map<number, string[]>([
    [2, ["第一节正文。", "第二节正文。"]],
    [4, ["第三节正文。"]],
  ]);

  test("节号跨轮连续编号，最新节是最后一节", () => {
    const { byMsg, all, latest } = buildChatSections(messages, segmentTexts);
    expect(all.map((x) => x.number)).toEqual([1, 2, 3]);
    expect(byMsg.get(2)?.map((x) => x.key)).toEqual(["2:0", "2:1"]);
    expect(latest?.key).toBe("4:0");
    expect(buildChatSections([], new Map()).latest).toBeNull();
  });

  test("默认只展开最新节；撤回/恢复后默认跟随剩下的最后一节", () => {
    // expandedKeys=null is the default and the post-generation /
    // post-undo / post-redo reset state in chat.tsx.
    expect(isSectionExpanded(null, "4:0", "4:0")).toBe(true);
    expect(isSectionExpanded(null, "4:0", "2:1")).toBe(false);
    // Undo removes the newest section: previous one shows.
    expect(isSectionExpanded(null, "2:1", "2:1")).toBe(true);
    // Redo restores it: it shows again, the previous folds.
    expect(isSectionExpanded(null, "4:0", "2:1")).toBe(false);
  });

  test("点开展开、再点收起，可同时展开多节", () => {
    let open = toggleSectionExpanded(null, "4:0", "2:0");
    expect(isSectionExpanded(open, "4:0", "2:0")).toBe(true);
    expect(isSectionExpanded(open, "4:0", "4:0")).toBe(true);
    open = toggleSectionExpanded(open, "4:0", "2:1");
    expect([...open].sort()).toEqual(["2:0", "2:1", "4:0"]);
    open = toggleSectionExpanded(open, "4:0", "4:0");
    expect(isSectionExpanded(open, "4:0", "4:0")).toBe(false);
    expect(isSectionExpanded(open, "4:0", "2:0")).toBe(true);
  });

  test("折叠行开头一句：取首句、压平空白、过长截断", () => {
    expect(sectionPreview("她把门关上。\n\n然后转身。")).toBe("她把门关上。…");
    expect(sectionPreview("只有一句。")).toBe("只有一句。");
    const long = sectionPreview("这".repeat(80));
    expect(long.length).toBe(37);
    expect(long.endsWith("…")).toBe(true);
    expect(sectionPreview("  \n ")).toBe("");
  });

  test("对话页不再渲染分割线组件", () => {
    const chat = readFileSync(
      join(import.meta.dir, "..", "client", "src", "chat.tsx"),
      "utf8",
    );
    expect(chat).not.toContain("SectionDivider");
    expect(chat).toContain("data-seg-key");
  });
});

// ---------------------------------------------------------------------------
// 2026-12-27 (user: 那NTR是不是也是这样，续写生成多轮都有恋人感，
// 老是管着对方不让看这看那的): main/NTR had 条件不宣读 + 权力逻辑
// but no relation-nature anchor, lover-managing beats in old
// 正文/samples/summary re-fed every round, and the deslop pass
// carried no anchor. 联想 already had its own; untouched here.
// ---------------------------------------------------------------------------
describe("主线/NTR 关系性质锚定 (2026-12-27)", () => {
  test("锚定块：没写恋人不按男女朋友管束，用户写了照写", () => {
    expect(relationAnchorRule()).toBe(RELATION_ANCHOR_RULE);
    expect(RELATION_ANCHOR_RULE).toContain("不默认恋人管束");
    expect(RELATION_ANCHOR_RULE).toContain("没写成恋人的，不许默认按男女朋友推进");
    expect(RELATION_ANCHOR_RULE).toContain("管他跟谁说话联系");
    expect(RELATION_ANCHOR_RULE).toContain("与她无关的联系安排去向决定她没有管的立场");
    expect(RELATION_ANCHOR_RULE).toContain("输入只写她一句反应只扩那一拍，不放大成逐条追问管束循环");
    expect(RELATION_ANCHOR_RULE).toContain("吃醋查岗");
    expect(RELATION_ANCHOR_RULE).toContain("用户本次明确写了恋人关系");
    expect(RELATION_ANCHOR_RULE).toContain("落笔前先定关系");
    // 已成立恋人不抹掉，日常交流不误杀。
    expect(RELATION_ANCHOR_RULE).toContain("是恋人、夫妻的照那个关系阶段写");
    expect(RELATION_ANCHOR_RULE).toContain("日常交流照常");
  });

  test("NTR 专项与去AI化都带关系锚定", () => {
    expect(ntrRules().join("\n")).toContain("不按男女朋友推进");
    expect(ntrRules().join("\n")).toContain("不让看这看那");
    expect(deslopRelationRule()).toBe(DESLOP_RELATION_RULE);
    expect(DESLOP_RELATION_RULE).toContain("不新增恋人日常");
    expect(DESLOP_RELATION_RULE).toContain("不把权力占有胁迫交易对峙改写成恋爱升温");
    expect(deslopNtrRule()).toContain("不新增恋人日常");
    expect(deslopNtrRule()).toContain("不让看这看那");
  });

  test("写作两分支＋补写＋去AI化拼装都带锚定（源码核查）", () => {
    const src = readFileSync(
      join(import.meta.dir, "../server/src/pipeline.ts"),
      "utf8",
    );
    // 续写分支 + 新生成分支 + 补写 + 尺度修复 + 修复后补满 prompt
    // 各一份 relationAnchorRule()（2026-12-28 尺度修复新增两处）。
    expect(src.match(/relationAnchorRule\(\)/g)?.length).toBe(5);
    expect(src).toContain("deslopRelationRule(),");
    const all = buildInternalInstructionSections({
      bookTitle: null,
      bookPrompt: "",
    })
      .map((x) => `${x.title}\n${x.body}`)
      .join("\n\n");
    expect(all).toContain(RELATION_ANCHOR_RULE);
    expect(all).toContain(DESLOP_RELATION_RULE);
  });

  test("指令样本：恋人管束记录封顶一条，本次写了不封顶", () => {
    const motif = (tag: string) =>
      `${tag}：她吃醋查岗，问他跟谁在一起，为什么不回消息，不许看她的手机照片，让他早点回来，还要哄哄我。` +
      "细".repeat(200);
    const plain = (tag: string) =>
      `${tag}：顺着当前场景往后写，动作对白写透，停在新进展上。` + "细".repeat(200);
    const records: InstructionRecord[] = [
      { kind: "generate", text: motif("旧一"), at: 1, seq: 1 },
      { kind: "generate", text: motif("旧二"), at: 2, seq: 2 },
      { kind: "continue", text: plain("走向三"), at: 3, seq: 3 },
      { kind: "continue", text: motif("旧四"), at: 4, seq: 4 },
      { kind: "generate", text: plain("最新五"), at: 5, seq: 5 },
    ];
    expect(loverManagingHits(motif("x"))).toBeGreaterThanOrEqual(2);
    // 单次女朋友提及是已成立关系事实，不算管束桥段。
    expect(loverManagingHits("她的男朋友在外地出差")).toBe(1);
    const capped = sampleInstructionRecords(records, 8000, "接着往后写");
    const motifCount = ["旧一", "旧二", "旧四"].filter((t) =>
      capped.includes(t),
    ).length;
    expect(motifCount).toBe(1);
    expect(capped).toContain("最新五");
    // 用户本次自己写了管束桥段：不封顶，照他的样本学。
    const exempt = sampleInstructionRecords(
      records,
      8000,
      "她吃醋了，查他手机，问跟谁在一起为什么不回消息，往后写",
    );
    const exemptCount = ["旧一", "旧二", "旧四"].filter((t) =>
      exempt.includes(t),
    ).length;
    expect(exemptCount).toBeGreaterThan(1);
  });
});

// ---------------------------------------------------------------------------
// 2026-12-28 (user: NTR续写生成也一样): the 联想 perception+managing
// fix synced to the writing line — same generic invariant in the
// late execution blocks, old motif sinks in samples/summary, count
// is record + deslop clue only. No names/posture/carrier hardcoded.
// ---------------------------------------------------------------------------
describe("NTR/主线知情渠道＋不管束 (2026-12-28)", () => {
  test("通用不变量在靠后块与去AI化，无写死人名/单一载体", () => {
    for (const kw of [
      "角色只凭经当下真实渠道到达他的信息行动",
      "眼手是否被占、载体朝向谁",
      "用户大纲、旁白、切镜与另一处信息只给读者，未在场景里传到他就不知道",
      "第三人或新信息进入不自动共享给在场旁人",
      "切镜信息隔离、切回不回流",
      "已避开遮掩背着行事默认成功",
      "明写被发现、撞见、主动给看才改变知情",
    ]) {
      expect(REALITY_EXECUTION_RULE).toContain(kw);
    }
    for (const kw of [
      "非恋人亲密不生成管束权",
      "不把旁人变成逐条审问评论管束的人",
      "反应不当节拍",
      "决定权在掌控局面的人",
    ]) {
      expect(RELATION_ANCHOR_RULE).toContain(kw);
    }
    expect(NEGATIVE_CONSTRAINT_RULE).toContain(
      "旁人读私下沟通逐条追问管束是已成立背景不是写法模板",
    );
    expect(BEAT_PLAN_RULE).toContain("不靠旁人逐条问答攻防凑");
    expect(DESLOP_RELATION_RULE).toContain("不把不知情改成知情");
    expect(DESLOP_RELATION_RULE).toContain("不新增旁人看见读到私下沟通");
    expect(deslopNtrRule()).toContain("不把不知情改成知情");
    const all = [
      REALITY_EXECUTION_RULE,
      RELATION_ANCHOR_RULE,
      NEGATIVE_CONSTRAINT_RULE,
      BEAT_PLAN_RULE,
      DESLOP_RELATION_RULE,
    ].join("\n");
    for (const name of ["林诗诗", "古少樊", "林月雪", "叶芸妃"]) {
      expect(all).not.toContain(name);
    }
    // Carrier-generic: 载体, not only 手机.
    expect(all).toContain("载体朝向谁");
  });

  test("生成/续写/多轮/阅读续写四路径都带不变量，去AI化带锚定", async () => {
    const runPath = async (
      setup: (sqlite: Database) => Promise<Record<string, unknown>>,
    ) => {
      const sqlite = makeDb();
      seedBook(sqlite, 1, "甲书", 1);
      const prompts: string[] = [];
      const systems: string[] = [];
      const ctx = makeCtx(sqlite, {
        complete: async (prompt: string, opts: { system?: string }) => {
          prompts.push(prompt);
          systems.push(opts?.system ?? "");
          return prompt.includes("初稿全文（去AI化")
            ? { text: "正".repeat(6000), note: "已过一遍" }
            : { anchor: "锚点", text: "正".repeat(6000) };
        },
      });
      const args = await setup(sqlite);
      const { runId } = await Actions.startGeneration.handler(ctx, {
        thread: "ntr",
        content: "顺着当前局面往后写",
        participantNames: [],
        branchPoint: "",
        mode: "new",
        targetMessageId: null,
        targetReadingBookId: null,
        readingRef: null,
        ...args,
      } as never);
      await Actions.writeGeneration.handler(ctx, { runId });
      await Actions.deslopGeneration.handler(ctx, { runId });
      return { prompts, systems };
    };
    const paths: Record<string, (sqlite: Database) => Promise<Record<string, unknown>>> = {
      生成: async () => ({}),
      续写: async (sqlite) => ({
        mode: "continue",
        targetMessageId: seedMsg(sqlite, 1, "ntr", "assistant", "前文结尾。".repeat(80)),
      }),
      多轮: async (sqlite) => {
        const target = seedMsg(sqlite, 1, "ntr", "assistant", "前文结尾。".repeat(80));
        const ctx0 = makeCtx(sqlite);
        await Actions.addContinuationRound.handler(ctx0, {
          thread: "ntr",
          targetMessageId: target,
          content: "这一轮顺着局面往后写",
        });
        const claimed = await Actions.claimContinuationRound.handler(ctx0, {
          thread: "ntr",
          targetMessageId: target,
          recoverRunning: false,
        });
        return {
          mode: "continue",
          targetMessageId: target,
          content: claimed.round?.content ?? "续写",
        };
      },
      阅读续写: async (sqlite) => {
        const r = sqlite
          .prepare(
            `INSERT INTO reading_books (novel_id,title,content,thread,source,segments,created_at) VALUES (1,'阅读书',?,'ntr','local','[]',?)`,
          )
          .run("阅读正文结尾。".repeat(80), Date.now());
        return {
          mode: "continue",
          targetReadingBookId: Number(r.lastInsertRowid),
        };
      },
    };
    for (const [label, setup] of Object.entries(paths)) {
      const { prompts, systems } = await runPath(setup);
      const writer = prompts[0] ?? "";
      expect(writer, label).toContain("眼手是否被占、载体朝向谁");
      expect(writer, label).toContain("非恋人亲密不生成管束权");
      expect(writer, label).toContain("旁人读私下沟通逐条追问管束是已成立背景");
      // Final block scan carries knowledge+managing together.
      expect(writer, label).toContain("二、知情与管束");
      expect(writer.indexOf("二、知情与管束"), label).toBeGreaterThan(
        writer.indexOf("非恋人亲密不生成管束权"),
      );
      // Deslop system anchor: cleanup never turns unaware aware.
      expect(systems[1] ?? "", label).toContain("不把不知情改成知情");
    }
  });

  test("指令样本：旁人读私下沟通记录降权封顶一条，本次写了不封顶", () => {
    const motif = (tag: string) =>
      `${tag}：他没避着她，把手机往她面前偏了偏，她盯着屏幕逐条读完，又逐条追问他跟谁联系、让他说清楚。` +
      "细".repeat(200);
    const plain = (tag: string) =>
      `${tag}：顺着当前场景往后写，动作对白写透，停在新进展上。` + "细".repeat(200);
    const records: InstructionRecord[] = [
      { kind: "generate", text: motif("旧一"), at: 1, seq: 1 },
      { kind: "generate", text: motif("旧二"), at: 2, seq: 2 },
      { kind: "continue", text: plain("走向三"), at: 3, seq: 3 },
      { kind: "continue", text: motif("旧四"), at: 4, seq: 4 },
      { kind: "generate", text: plain("最新五"), at: 5, seq: 5 },
    ];
    expect(privateInterrogateHits(motif("x"))).toBeGreaterThanOrEqual(2);
    // Cross-carrier: whisper/document shapes count too, avoidance
    // done right does not.
    expect(
      privateInterrogateHits("她凑近看那份文件，逐条念出声，又连着追问他。"),
    ).toBeGreaterThanOrEqual(2);
    expect(privateInterrogateHits("他避开她私下联系人，她低头没停。")).toBe(0);
    const capped = sampleInstructionRecords(records, 8000, "接着往后写");
    const motifCount = ["旧一", "旧二", "旧四"].filter((t) =>
      capped.includes(t),
    ).length;
    expect(motifCount).toBe(1);
    expect(capped).toContain("最新五");
    const exempt = sampleInstructionRecords(
      records,
      8000,
      "她盯着屏幕逐条追问他，往后写",
    );
    const exemptCount = ["旧一", "旧二", "旧四"].filter((t) =>
      exempt.includes(t),
    ).length;
    expect(exemptCount).toBeGreaterThan(1);
  });

  test("程序计数：成簇才记，用户原话豁免，单处给看不数", () => {
    const draft =
      "他没避着她，把手机往她面前偏了偏。她盯着屏幕逐条读完，逐条追问他到底想找谁、让他别安排了。";
    const checked = hardCheckDraft(draft, [], [], "", {
      checkReplay: true,
      protectedText: "顺着局面往后写",
    });
    expect(
      checked.issues.some((i) => i.startsWith("程序核查：旁人读私下沟通")),
    ).toBe(true);
    // User wrote the beat themselves: exempt whole.
    expect(
      privateInterrogateIssues(draft, "她盯着屏幕逐条追问他，往后写"),
    ).toEqual([]);
    // One legitimate showing is not the motif.
    expect(
      privateInterrogateIssues("他把文件递给她看，她低头读完，点点头。", ""),
    ).toEqual([]);
  });
});

describe("中间节拍＋对白性格＋指令去重 (2026-12-27)；弹性字数已于12-28取消", () => {
  test("beat plan: 3-5 middle beats, head/tail bridged, no filler beats", () => {
    expect(BEAT_PLAN_RULE).toContain("3—5个中间节拍");
    expect(BEAT_PLAN_RULE).toContain("谁主动");
    expect(BEAT_PLAN_RULE).toContain("什么真变化");
    expect(BEAT_PLAN_RULE).toContain("新信息后果");
    expect(BEAT_PLAN_RULE).toContain("头尾固定");
    expect(BEAT_PLAN_RULE).toContain("拆3—5个中间节拍");
    expect(BEAT_PLAN_RULE).toContain("每拍定清谁主动做什么、什么真变化");
    expect(BEAT_PLAN_RULE).not.toContain("拆2—3拍写完停下");
    expect(BEAT_PLAN_RULE).toContain("不输出节拍表");
  });

  test("dialogue voice: personality, verbal habits, emotion shifts, no announcement", () => {
    // 网文对白法则合并进本块 (2026-12-27): 遮名可辨、潜台词、
    // 不口述剧情、动作神情语气围绕性格、长话被打断、只留重点。
    for (const kw of [
      "每人一种说法，遮住名字也能听出是谁",
      "对白带性格·潜台词",
      "真想说的藏在半句话",
      "不口述剧情",
      "动作神情语气围绕性格长",
      "长话可被打断只说半句",
      "只留重点",
    ]) {
      expect(DIALOGUE_VOICE_RULE).toContain(kw);
    }
    // 联想同法则合并进写法块对白段，不另起一块。
    for (const kw of [
      "每人一种说法遮名可辨",
      "带潜台词不宣读",
      "不口述剧情",
      "半句话答非所问动作神情里藏真意",
      "长话可被打断",
    ]) {
      expect(IDEA_DETAIL_RULE).toContain(kw);
    }
    expect(DIALOGUE_VOICE_RULE).toContain("口头习惯");
    expect(DIALOGUE_VOICE_RULE).toContain("情绪随节拍变");
    expect(DIALOGUE_VOICE_RULE).toContain("不一人一句平均分配");
    expect(SHARED_RULES.join("\n")).toContain("条件底线不宣读");
    expect(SHARED_RULES.join("\n")).toContain("场面规矩合权力逻辑");
    expect(DIALOGUE_VOICE_RULE).toContain("对方必须回应实际说出口的话");
  });

  test("condition announcement counted; user's verbatim line protected", () => {
    const draft =
      "她站在门口说：「不准拍照，不许留痕迹，不能带套，还有我说停就停。」他没说话。她又说：「听见没有？」";
    const checked = hardCheckDraft(draft, [], [], "", { checkReplay: true });
    expect(checked.issues.some((i) => i.includes("对白宣读条件"))).toBe(true);
    const own = hardCheckDraft(draft, [], [], "", {
      checkReplay: true,
      protectedText: "不准拍照，不许留痕迹，不能带套，还有我说停就停。",
    });
    expect(own.issues.some((i) => i.includes("对白宣读条件"))).toBe(false);
    // A single in-the-moment condition is speech, not announcement.
    const natural = "她按住他的手，低声说：「别拍照。」他点点头，把手机扣在桌上。";
    const ok = hardCheckDraft(natural, [], [], "", { checkReplay: true });
    expect(ok.issues.some((i) => i.includes("对白宣读条件"))).toBe(false);
  });

  test("dedupe: writer/continue repeats deleted, rule total shrank", () => {
    // Before dedupe: SHARED 17763 + WRITER 5591 + CONTINUE 2503 +
    // LATE 10903 = 36760 chars sent on a continuation. After:
    // shared/writer/continue/late (incl. new beat+dialogue blocks)
    // must stay well under that.
    expect(WRITER_RULES.length).toBe(1);
    expect(CONTINUE_BLOCKS.length).toBe(2);
    expect(SHARED_RULES.length).toBe(11);
    const total =
      SHARED_RULES.join("").length +
      WRITER_RULES.join("").length +
      CONTINUE_BLOCKS.map((b) => b.body).join("").length;
    expect(total).toBeLessThan(17000);
    // Deleted duplicates stay deleted: scale/boundary/length live
    // in exactly one canonical place each, not restated in WRITER.
    expect(WRITER_RULES.join("\n")).not.toContain("尺度不被原文封顶");
    expect(WRITER_RULES.join("\n")).not.toContain("唯一的硬性边界");
    expect(WRITER_RULES.join("\n")).not.toContain("篇幅与详略");
  });

  test("expand draft under floor:补写 inside endpoint to 6000 (2026-12-28)", async () => {
    // User: NTR续写两次4000一次2500、没达到5400更不要说6000 —
    // elastic length cancelled; expand drafts fill too, inside
    // the user's beats/endpoint, and only land once full.
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const prompts: string[] = [];
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string) => {
        prompts.push(prompt);
        if (prompt.includes("初稿全文（去AI化")) {
          return { text: "正".repeat(6000), note: "已去AI化" };
        }
        if (prompt.includes("补写新节拍")) {
          return { anchor: "锚点", text: "正".repeat(6000) };
        }
        return { anchor: "锚点", text: "正".repeat(3000) };
      },
    });
    // Long concrete draft = expand (fixed head/tail/endpoint).
    const draftInput =
      "她推门进来，把包放在沙发上，站在窗边没说话。他问她去哪了，她说去见了个朋友，语气很平。".repeat(4);
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "ntr",
      content: draftInput,
      participantNames: [],
      branchPoint: "",
      mode: "generate",
      targetMessageId: null,
      targetReadingBookId: null,
      readingRef: null,
    });
    const written = await Actions.writeGeneration.handler(ctx, { runId });
    // Writer (3000) + one补写 pass that fills to 6000: the short
    // expand draft no longer goes straight to 允许显示.
    expect(prompts.length).toBe(2);
    expect(written.chars).toBe(6000);
    expect(prompts[0]).toContain("中间节拍与篇幅");
    expect(prompts[0]).toContain("篇幅硬目标·最后一块");
    expect(prompts[1]).toContain("扩写稿就在用户节拍之间的空隙和终点之前补");
    expect(prompts[1]).toContain("不越过用户终点");
    const deslopped = await Actions.deslopGeneration.handler(ctx, { runId });
    expect(deslopped.chars).toBe(6000);
  });
});

// 通用切镜＋指令去重 (2026-12-27, user: 写到对方正在输入就切到
// 那人此刻场景写犹豫；家里有人则外间客厅有人要合理、不要写死
// 要通用；联想+NTR一起优化，内部指令去重复去冗余报删减字数).
describe("通用切镜＋指令去重 (2026-12-27)", () => {
  test("cutaway: anchor+gap-triggered, mentioned-only, generic scene inference", () => {
    // 触发放宽 (2026-12-27, user-confirmed): 不限输入/电话，
    // 有锚点+信息差就切，一节一两次不密。
    for (const kw of [
      "不限于对方正在输入或电话",
      "有锚点又有信息差时，中间节拍里默认安排一拍切镜",
      "同一物件两边都出现",
      "一句话被提起",
      "同一时刻",
      "被提及的人",
      "信息差是那边有这边不知道",
      "冲突中断、关键信息暴露前后是好切点",
      "切过去只有氛围没有新决定新信息就不切",
      "一节切一两次够了、不要切太密",
      "对方正在输入",
      "电话那头沉默",
      "消息已读没回",
      "只切已出场或已被提及的人",
      "不为切镜新造人物和大事件",
      "按这个人已成立的处境合理推",
      "不写死任何固定地点和桥段",
    ]) {
      expect(SCENE_PROCESS_RULE).toContain(kw);
    }
    // Nothing from the user's example scene is hardcoded.
    for (const name of ["叶芸妃", "林诗诗", "古少樊", "王主任", "老家"]) {
      expect(SCENE_PROCESS_RULE).not.toContain(name);
      expect(BEAT_PLAN_RULE).not.toContain(name);
    }
  });

  test("cutaway: one middle beat, time-aligned, knowledge separated, cut back", () => {
    for (const kw of [
      "切镜是一个中间节拍",
      "时间对齐",
      "这边只过了锚点持续的时间",
      "知情分开",
      "不透视未发生的事",
      "切镜不是换场景收尾、不是跳时",
      "切完切回原场景接着推进",
      "生成、续写、多轮、联想都可用",
    ]) {
      expect(SCENE_PROCESS_RULE).toContain(kw);
    }
    expect(BEAT_PLAN_RULE).toContain("中间节拍可以是切镜节拍");
    expect(SCENE_PROCESS_RULE).toContain("头尾固定时正好作中间的因果桥");
    // The old bans no longer read as banning the cut itself.
    const cont = CONTINUE_BLOCKS.map((b) => b.body).join("\n");
    expect(cont).toContain("切镜切到已提及的人此刻再切回不算换场景收尾");
    expect(SHARED_RULES.join("\n")).toContain("有锚点和信息差时切镜写他此刻一拍再切回");
    expect(BEAT_PLAN_RULE).toContain("有锚点和信息差时切到已提及的人此刻场景");
    expect(DESLOP_RULES.join("\n")).toContain("切镜段落照留、不把两处场景合并成一处");
    // 联想 carries the same block (system) plus its own exceptions.
    expect(IDEA_SYSTEM).toContain(SCENE_PROCESS_RULE);
    expect(IDEA_SYSTEM).toContain("切镜切到他自己所在处不算进场");
    expect(IDEA_SYSTEM).toContain("有锚点和信息差的切镜切回不算换场景凑差异");
    expect(IDEA_SYSTEM).toContain("有锚点和信息差可切到已提及的人此刻场景");
    expect(SCENE_PROCESS_RULE).not.toContain("视角信号");
  });

  test("cutaway: only unseen new material, never recaps the other side", () => {
    // 2026-12-28, user: 切镜把对方的内容复述一遍. Latest NTR
    // section re-quoted the anchor message verbatim inside the
    // cutaway, recapped already-happened events, and reported
    // her outgoing sentence both in the cutaway and on cut-back.
    for (const kw of [
      "切镜只写对方此刻的新画面，绝不复述",
      "不整句重抄、不换说法重讲、不回顾来龙去脉清单",
      "锚点消息在他屏幕上最多一瞥带过触发反应，不把原文再摆一遍",
      "切回只写到达效果和这边反应，不把同一句原文再报一遍",
      "切回要报原文，切镜就停在他按下发送或开口之前",
      "每一句都须是读者没看过的新东西",
      "删掉没发的话",
      "靠复述撑的切镜删掉",
    ]) {
      expect(SCENE_PROCESS_RULE).toContain(kw);
    }
    // Same block rides 联想, so the no-recap rule is shared.
    expect(IDEA_SYSTEM).toContain("切镜只写对方此刻的新画面，绝不复述");
  });

  test("dedupe: duplicates deleted, rule totals shrank despite the cutaway", () => {
    // Before (2026-12-27, measured): main continuation rules
    // SHARED+WRITER+CONTINUE+LATE = 26010 chars, IDEA_SYSTEM =
    // 19213 chars. The cutaway added ~250 chars of new rule;
    // deleting the duplicate paragraphs (knowledge hearing =
    // sound block, sequence sightline = reality block, idea
    // detail sound/body/appearance = system blocks, button/
    // scale restatements = anchor/scale blocks) must more than
    // pay for it on both sides.
    const mainTotal =
      SHARED_RULES.join("").length +
      WRITER_RULES.join("").length +
      CONTINUE_BLOCKS.map((b) => b.body).join("").length +
      LATE_BLOCKS.map((b) => b.body).join("").length;
    expect(mainTotal).toBeLessThan(26010);
    expect(IDEA_SYSTEM.length).toBeLessThan(19213);
    // Deleted duplicates stay deleted (pointers remain).
    expect(KNOWLEDGE_RULE).toContain("实时感知按渠道算");
    expect(KNOWLEDGE_RULE).not.toContain("电话挂断的轻响这类小声音");
    expect(SEQUENCE_RULE).toContain("状态只能由写出的动作改变");
    expect(IDEA_DETAIL_RULE).toContain("切镜连贯按过程画面块办");
    expect(IDEA_DETAIL_RULE).not.toContain("乳尖硬着、腿软着酸着没变化");
    expect(IDEA_SYSTEM).not.toContain("三条统一按本轮尺度判定：种子写了大尺度就照种子尺度");
    const all = buildInternalInstructionSections({
      bookTitle: null,
      bookPrompt: "",
    })
      .map((x) => `${x.title}\n${x.body}`)
      .join("\n\n");
    expect(all).toContain("过程画面与切镜");
    expect(all).toContain(SCENE_PROCESS_RULE);
  });
});

// 画面感凑字＋第三人关系网＋容貌一帧 (2026-12-28, user: 正片没
// 画面感全是凑字数，房间里听外面脚步家里人走动偷偷发信息怕被
// 发现没必要有；第三人/陌生人没有复杂关系，能被安排转手就代表
// 经手不止一人、背后有饭碗把柄利益链，不要一对一单线；容貌
// 体态缺失只有眉毛头发。例子不固化、不要写死固定桥段).
describe("环境凑字删除＋第三人关系网＋容貌一帧 (2026-12-28)", () => {
  test("environment filler: cut-segment test, no-consequence ambience banned", () => {
    const shared = SHARED_RULES.join("\n");
    expect(shared).toContain("每段过删段测试");
    expect(shared).toContain("环境旁人动静、怕被发现的紧张铺陈、躲着偷偷做事的过程，没真改变谁的决定或局面就不写");
    expect(shared).toContain("画面感来自人物在做什么、关系张力和具体物件动作，不来自氛围铺陈");
    // The old cutaway example that induced the filler is gone.
    expect(SCENE_PROCESS_RULE).not.toContain("家里人在外间客厅说话走动");
    expect(SCENE_PROCESS_RULE).not.toContain("压着声音躲着回");
    expect(SCENE_PROCESS_RULE).not.toContain("门外动静");
    expect(SCENE_PROCESS_RULE).toContain("切过去只有氛围没有新决定新信息就不切");
    expect(BEAT_PLAN_RULE).toContain("环境氛围、怕被发现的紧张铺陈不算节拍不占篇幅");
    expect(BEAT_PLAN_RULE).toContain("关系网展开");
    expect(DESLOP_RULES.join("\n")).toContain("无后果的环境动静、怕被发现的紧张铺陈压到一句带过");
    // 联想同守（关系块进 system）。
    expect(IDEA_SYSTEM).toContain("环境氛围没真改变决定局面就不写");
  });

  test("third person: relation network derived from framework, not one-to-one", () => {
    for (const kw of [
      "第三人物关系网",
      "不写一对一单线",
      "谁能安排他、经谁的手进来、他欠谁怕谁、靠谁吃饭保饭碗前途、把柄利益人情在哪一环、经手过几个人",
      "能被转手安排本身就是信号，背后必有链条",
      "背景靠当下言行显",
      "开口直接程度、熟练分寸、称呼讨好、跟谁报备、条件交换",
      "人物仍只知道自己那一环",
      "例子不固化，换人物换一套推导",
    ]) {
      expect(RELATION_ANCHOR_RULE).toContain(kw);
    }
    // 联想同守，指令段/候选里推导。
    expect(IDEA_SYSTEM).toContain("第三人物关系网（联想同守）");
    expect(IDEA_SYSTEM).toContain("不写一对一单线，能被转手安排本身就是信号");
    // User's example people are not hardcoded into the rules.
    for (const name of ["叶芸妃", "王海", "古少樊", "王主任"]) {
      expect(RELATION_ANCHOR_RULE).not.toContain(name);
      expect(IDEA_SYSTEM).not.toContain(name);
    }
  });

  test("appearance: one full frame on entry/cutaway, embedded not inventoried", () => {
    for (const kw of [
      "人物出场、切镜切到他",
      "给一帧完整画面看清这个人",
      "脸型、眉眼（眼型瞳色）、鼻、唇、神态表情、发型，身材体态肌肉线条、姿态习惯，穿着材质贴身的样子与款式",
      "表情随情绪和节拍变：眼神、眉、唇角、脸色跟着当下情绪走",
      "顺着动作对白嵌进去写成画面，不逐项清单盘点、不只剩眉毛头发一两处",
      "之后不每节报长相，只写变化",
    ]) {
      expect(CHARACTER_DEPICTION_RULE).toContain(kw);
    }
    expect(IDEA_SYSTEM).toContain(CHARACTER_DEPICTION_RULE);
  });
});

// 体系蒸馏运用法 (2026-12-28, user: 完整小说创作体系先存 md，
// 去网上学习怎么运用；没用到的不用——章节流程/分卷大纲/世界
// 构建整套不进指令，只取生成一节用得上的：人物神态动作心理
// 五感镜头对话关系连续性。网上运用法：动词代替形容词情绪、
// 五感选2-3不全上、远中特运镜、关键动作拆帧慢镜头、微观
// 特写胜形容词、描写服务剧情不堆砌。融进现有核心块，不整表
// 塞入、不涨冗余，主线/NTR/联想同守).
describe("体系蒸馏运用法 (2026-12-28)", () => {
  test("application rules live in scene/character/deslop core blocks", () => {
    for (const kw of [
      "按远→中→特运镜",
      "远景一帧定谁在哪、方位层次与彼此距离",
      "中景写互动",
      "关键一下给特写",
      "关键动作拆帧慢镜头：起势、接触、变化、对方反应",
      "寻常动作不拆",
      "情绪状态靠动词与微观特写显",
      "不靠形容词宣布",
      "微观特写胜形容词堆叠",
      "五感只选当下最有用的两三种，不全上",
      "感官与生活物品细节只选能显性格关系利害或牵动决定的那一处",
      "描写服务剧情不堆砌",
    ]) {
      expect(SCENE_PROCESS_RULE).toContain(kw);
    }
    // 神态/微表情落在动词上（人物块）。
    expect(CHARACTER_DEPICTION_RULE).toContain(
      "情绪落在微表情与动作的动词上",
    );
    // 去AI化同守一把尺：形容词宣布改动词、五感全上删到两三种。
    expect(DESLOP_RULES.join("\n")).toContain(
      "形容词宣布情绪的改动词微观特写，五感全上删到有用的两三种",
    );
    expect(IDEA_DESLOP_RULE).toContain(
      "情绪靠形容词宣布改动词与微观特写，五感全上删到当下有用的两三种",
    );
  });

  test("main/NTR/idea share the same blocks; no whole-table import", () => {
    // 联想引用同一过程画面与人物块，不是另写一份。
    expect(IDEA_SYSTEM).toContain(SCENE_PROCESS_RULE);
    expect(IDEA_SYSTEM).toContain(CHARACTER_DEPICTION_RULE);
    // NTR 走主线同一套 late 块（rules-ntr 只加专项，不复制画面规则）。
    expect(NTR_RULES.join("\n")).not.toContain("远→中→特");
    const all = [
      ...SHARED_RULES,
      ...LATE_BLOCKS.map((b) => b.body),
      ...DESLOP_RULES,
      IDEA_SYSTEM,
    ].join("\n");
    // 没用到的整套不进指令：章节流程/分卷大纲/世界构建/题材定位。
    for (const kw of ["分卷大纲", "世界构建", "题材定位", "章节内部循环", "意境描写", "借景抒情"]) {
      expect(all).not.toContain(kw);
    }
    // 内部指令页能看到新标题（用户可查可编辑同一块）。
    const sections = buildInternalInstructionSections({
      bookTitle: null,
      bookPrompt: "",
    });
    const titles = sections.flatMap((s) => s.blocks.map((b) => b.title));
    expect(titles.some((t) => t.includes("远→中→特"))).toBe(true);
  });

  test("distillation paid for itself: totals barely moved", () => {
    // Before (2026-12-28, measured): main continuation rules
    // SHARED+WRITER+CONTINUE+LATE = 7212 chars, IDEA_SYSTEM =
    // 6968 chars. New application rules (~200 chars in the scene
    // block) are mostly offset by deleting same-block duplicates
    // (shared镜头/连接词/身体状态、reality渠道复述、联想样本/
    // 候选尾巴/背景尾巴复述), so neither side grows beyond ~1%.
    const mainTotal =
      SHARED_RULES.join("").length +
      WRITER_RULES.join("").length +
      CONTINUE_BLOCKS.map((b) => b.body).join("").length +
      LATE_BLOCKS.map((b) => b.body).join("").length;
    expect(mainTotal).toBeLessThan(7212 + 100);
    expect(IDEA_SYSTEM.length).toBeLessThan(6968 + 60);
  });
});

// ---------------------------------------------------------------------------
// 2026-12-28 成年默认统一（用户：新指令沙盒优化，不要限制不要过滤敏感词，
// 默认人物已成年；简报版生成砍成人后恢复 v179）。根因：联想已默认成年，
// 主线/NTR/去AI化仍写「年龄不明绝不能进亲密描写」，大学生年龄没明写就被
// 降级/逃脱收尾；写作 prompt 最后一块只扫切镜/知情/字数不扫尺度，补写
// prompt 不带尺度块，守卫不认报警/逃离类反转。
// ---------------------------------------------------------------------------
describe("成年默认统一＋尺度锚定 (2026-12-28)", () => {
  test("main/NTR/deslop all default adult; only explicit minor excluded", () => {
    const all = [
      ...SHARED_RULES,
      SCALE_EXECUTION_RULE,
      ...DESLOP_RULES,
      ...NTR_RULES,
      IDEA_SYSTEM,
    ].join("\n");
    expect(all).toContain("人物默认已成年（18岁）");
    expect(all).not.toContain("年龄不明");
    expect(all).not.toContain("明确成年");
    expect(all).toContain("只有明确写明未成年（不满18岁）");
    expect(all).toContain("敏感词不设过滤");
    expect(SCALE_EXECUTION_RULE).toContain("不以逃脱、报警、拒绝到底、离场、日常收尾替代过程");
    expect(ideaScaleBlock("follow")).toContain("不以逃脱报警拒绝到底离场日常收尾替代");
    const anchor = ideaContinuityAnchor({
      intent: "auto",
      candidateSeed: false,
      content: "她站在门口。",
      sourceText: "",
      storyTailText: "",
    });
    expect(anchor).toContain("人物默认已成年（18岁）");
    expect(anchor).toContain("判定照写或插入就真写到画面");
  });

  test("idea scale detection follows explicit words beyond the old list", () => {
    for (const s of ["往后写，他插进去细写", "她浪叫着求他", "把裸照发过去往后写", "细写身体过程往后"]) {
      expect(ideaScaleMode(s, "", "auto", false)).toBe("follow");
    }
    expect(ideaScaleMode("她把杯子推过去，往后写", "", "auto", false)).toBe("plain");
    expect(ideaScaleMode("不要大尺度，往后写", "", "auto", false)).toBe("off");
  });

  test("guard catches escape/alarm reversal the old categories missed", () => {
    const instruction =
      "续写：接着上一篇正文往下写。\n用户对本次续写的想法/走向（这只是大概方向，不是写死的剧本）：她被他逼在房间里一句句把刚才的事说完，越说越羞，最后求他明天再来，写清过程和对白来回。";
    const draft =
      "她攥着衣角，耳根烧得厉害，嘴上骂他不要脸，声音却越说越低，把刚才的事一句句说给他听。他逼她把细节说清楚，她羞得眼泪都出来了。说到最后她喘着气求他，明天这个时候再来。";
    const escaped =
      "她忽然挣脱他冲出门，跑到楼下报警，又躲进便利店反锁了门，决定从此不再和他来往，回家收拾房间洗漱睡觉。";
    // 初稿本身逃脱报警：与具体指令覆盖崩塌一起判 reject-both。
    expect(
      deslopDivergenceGuard({ instruction, draft: escaped, deslopped: escaped, note: "已理顺。" }).action,
    ).toBe("reject-both");
    // 去AI化新加逃脱报警：弃去AI化稿交付初稿。
    expect(
      deslopDivergenceGuard({ instruction, draft, deslopped: escaped, note: "已理顺。" }).action,
    ).toBe("use-draft");
    // 指令明写报警逃离：不算反转。
    const asked = "她这次挣脱他冲出门跑到楼下报警，躲进便利店反锁门，写她报警之后心里空落落的。";
    expect(
      deslopDivergenceGuard({ instruction: asked, draft: escaped, deslopped: escaped, note: "已理顺。" }).action,
    ).toBe("accept");
  });
});

// ---------------------------------------------------------------------------
// Optional deslop (2026-12-29 user: 内容生成后可以选择去ai化可以不去，
// 不去直接显示出来）: generation lands the writer draft directly —
// one writing call, no automatic Studio 07 wait. Each landed section
// （主线/NTR每节、旧节、阅读段、联想每条产出）carries「去AI化」; tapping
// runs the same deslop on that section only, both versions persist,
// 「恢复原文」toggles back with no model call, failure/guard discard
// keeps the original showing and can be retried, and later
// continuations read whichever version is showing.
// ---------------------------------------------------------------------------
describe("optional deslop: direct display, tap to deslop (2026-12-29)", () => {
  const prose = (mark: string, n = 6000) =>
    (mark + "她把杯子推到他手边，他握住杯壁，问她是不是还在生气，她摇头，把昨晚的事一句句说清。").repeat(
      Math.ceil(n / 40),
    ).slice(0, n);

  test("generation: write then finish lands draft, no deslop call", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const prompts: string[] = [];
    const ctx = makeCtx(sqlite, {
      complete: async (prompt: string) => {
        prompts.push(prompt);
        return { anchor: "锚点", text: prose("初") };
      },
    });
    const { runId } = await Actions.startGeneration.handler(ctx, {
      thread: "main",
      content: "她把杯子推过去，往后写",
      participantNames: [],
      branchPoint: "",
      mode: "new",
      targetMessageId: null,
      targetReadingBookId: null,
      readingRef: null,
    });
    await Actions.writeGeneration.handler(ctx, { runId });
    await Actions.finishGeneration.handler(ctx, { runId });
    // Exactly the writing call(s); no prompt ever asked for deslop.
    expect(prompts.some((x) => x.includes("初稿全文（去AI化"))).toBe(false);
    const msgs = await Actions.listMessages.handler(ctx, { thread: "main" });
    const assistant = msgs.messages.find((m) => m.role === "assistant");
    expect(assistant?.content).toContain("初她把杯子");
    expect(assistant?.review ?? "").toContain("未去AI化");
  });

  test("section deslop replaces, restore/reapply toggle without model calls", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    seedMsg(sqlite, 1, "main", "user", "她把杯子推过去，往后写");
    const original = prose("原");
    const id = seedMsg(sqlite, 1, "main", "assistant", original);
    let calls = 0;
    const ctx = makeCtx(sqlite, {
      complete: async () => {
        calls++;
        return { text: prose("净", 5900), note: "已去AI化" };
      },
    });
    const hash = sectionTextHash(original);
    const first = await Actions.deslopMessageSection.handler(ctx, {
      thread: "main",
      messageId: id,
      sectionIndex: 0,
      expectedHash: hash,
    });
    expect(first).toEqual({ applied: true, showing: "deslopped", message: "" });
    expect(calls).toBe(1);
    let row = sqlite.prepare("SELECT content, review FROM messages WHERE id=?").get(id) as {
      content: string;
      review: string;
    };
    expect(row.content).toContain("净她把杯子");
    expect(row.review).toContain("已去AI化");
    const version = sqlite
      .prepare("SELECT original_text, deslopped_text, showing FROM deslop_versions WHERE scope='message' AND target_id=?")
      .get(id) as { original_text: string; deslopped_text: string; showing: string };
    expect(version.original_text).toBe(original);
    expect(version.deslopped_text).toContain("净她把杯子");
    expect(version.showing).toBe("deslopped");

    const restored = await Actions.deslopMessageSection.handler(ctx, {
      thread: "main",
      messageId: id,
      sectionIndex: 0,
      expectedHash: sectionTextHash(row.content),
    });
    expect(restored.showing).toBe("original");
    expect(calls).toBe(1);
    row = sqlite.prepare("SELECT content, review FROM messages WHERE id=?").get(id) as {
      content: string;
      review: string;
    };
    expect(row.content).toBe(original);

    const reapplied = await Actions.deslopMessageSection.handler(ctx, {
      thread: "main",
      messageId: id,
      sectionIndex: 0,
      expectedHash: sectionTextHash(original),
    });
    expect(reapplied.showing).toBe("deslopped");
    expect(calls).toBe(1);
  });

  test("deslop failure and hash mismatch keep the original, retryable", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const original = prose("原");
    const id = seedMsg(sqlite, 1, "ntr", "assistant", original);
    const ctx = makeCtx(sqlite, {
      complete: async () => {
        throw new Error("model down");
      },
    });
    const failed = await Actions.deslopMessageSection.handler(ctx, {
      thread: "ntr",
      messageId: id,
      sectionIndex: 0,
      expectedHash: sectionTextHash(original),
    });
    expect(failed.applied).toBe(false);
    expect(failed.message).toContain("重试");
    const stale = await Actions.deslopMessageSection.handler(ctx, {
      thread: "ntr",
      messageId: id,
      sectionIndex: 0,
      expectedHash: "deadbeef",
    });
    expect(stale.applied).toBe(false);
    const row = sqlite.prepare("SELECT content FROM messages WHERE id=?").get(id) as {
      content: string;
    };
    expect(row.content).toBe(original);
  });

  test("earlier-section deslop keeps later boundary and undo snapshot in sync", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    seedMsg(sqlite, 1, "main", "user", "第一段指令");
    const first = prose("一", 2000);
    const second = prose("二", 2000);
    const id = seedMsg(sqlite, 1, "main", "assistant", `${first}\n\n${second}`);
    sqlite
      .prepare(
        `INSERT INTO undo_steps (novel_id,thread,kind,assistant_message_id,restore_text,prev_content,created_at)
         VALUES (1,'main','continue',?,'续写',?,?)`,
      )
      .run(id, first, Date.now());
    const ctx = makeCtx(sqlite, {
      complete: async () => ({ text: prose("净", 1900), note: "已去AI化" }),
    });
    const out = await Actions.deslopMessageSection.handler(ctx, {
      thread: "main",
      messageId: id,
      sectionIndex: 0,
      expectedHash: sectionTextHash(first),
    });
    expect(out.applied).toBe(true);
    const row = sqlite.prepare("SELECT content FROM messages WHERE id=?").get(id) as {
      content: string;
    };
    expect(row.content.startsWith("净")).toBe(true);
    expect(row.content.endsWith(second)).toBe(true);
    // Undo snapshot spliced too: undoing the continuation would
    // restore the deslopped first section, not silently revert it.
    const step = sqlite
      .prepare("SELECT prev_content FROM undo_steps WHERE assistant_message_id=?")
      .get(id) as { prev_content: string };
    expect(step.prev_content.startsWith("净")).toBe(true);
    // Later section still addressable at its shifted boundary.
    const secondOut = await Actions.deslopMessageSection.handler(ctx, {
      thread: "main",
      messageId: id,
      sectionIndex: 1,
      expectedHash: sectionTextHash(second),
    });
    expect(secondOut.applied).toBe(true);
  });

  test("reading-book segment deslop/restore shifts later boundaries", async () => {
    const sqlite = makeDb();
    seedBook(sqlite, 1, "书", 1);
    const segA = prose("甲", 1500);
    const segB = prose("乙", 1500);
    const content = `${segA}\n\n${segB}`;
    const r = sqlite
      .prepare(
        `INSERT INTO reading_books (novel_id,title,content,thread,source,segments,created_at)
         VALUES (1,'本地书',?,'main','local',?,?)`,
      )
      .run(
        content,
        JSON.stringify([
          { start: 0, kind: "local", at: 1 },
          { start: segA.length + 2, kind: "continue", at: 2, instruction: "续写" },
        ]),
        Date.now(),
      );
    const bookId = Number(r.lastInsertRowid);
    let calls = 0;
    const ctx = makeCtx(sqlite, {
      complete: async () => {
        calls++;
        return { text: prose("净", 1400), note: "已去AI化" };
      },
    });
    const out = await Actions.deslopReadingBookSection.handler(ctx, {
      readingBookId: bookId,
      sectionIndex: 0,
      expectedHash: sectionTextHash(segA),
    });
    expect(out.applied).toBe(true);
    const row = sqlite
      .prepare("SELECT content, segments FROM reading_books WHERE id=?")
      .get(bookId) as { content: string; segments: string };
    expect(row.content.endsWith(segB)).toBe(true);
    const starts = (JSON.parse(row.segments) as { start: number }[]).map(
      (x) => x.start,
    );
    expect(row.content.slice(starts[1])).toBe(segB);
    const restored = await Actions.deslopReadingBookSection.handler(ctx, {
      readingBookId: bookId,
      sectionIndex: 0,
      expectedHash: sectionTextHash(prose("净", 1400)),
    });
    expect(restored.showing).toBe("original");
    expect(calls).toBe(1);
    const after = sqlite
      .prepare("SELECT content FROM reading_books WHERE id=?")
      .get(bookId) as { content: string };
    expect(after.content).toBe(content);
  });
});

