// User-edited internal instruction blocks (2026-12-26, user via
// parent brief: 内部指令页加关键词搜索和编辑修改——每块可编辑
// 保存，保存后生成实际使用编辑后版本，可恢复默认，编辑存服务端
// 持久化、刷新不丢).
//
// Every fixed rule text generation sends is an editable BLOCK with
// a stable id. The built-in constants in rules-main.ts /
// rules-ntr.ts / rules-idea.ts (and the step texts in pipeline.ts /
// summary.ts) stay the defaults; a row in rule_overrides replaces
// one block's text everywhere that block is sent. Each generation
// step loads the overrides first (loadRuleOverrides), then resolves
// blocks through ruleText() at prompt-assembly time — so an edit
// saved in the 内部指令 page is what the NEXT generation actually
// sends, and deleting the row (恢复默认） returns to the built-in.
//
// Descriptive sections of the 内部指令 page （流程总览／拼装顺序／
// 程序计数清单） are NOT blocks: they describe the pipeline, they
// are never sent to the model, and editing them could not change
// generation — offering a fake edit there would be a lie. They stay
// searchable/read-only; every text that IS sent is editable.

import type { Ctx } from "@hatch/space-sdk";
import * as schema from "./schema";

let overrides = new Map<string, string>();

/** Refresh the in-memory override map from the database. Called at
 *  the start of every generation step / 联想 round / summary fold
 *  and by getPromptRules, so edits apply without a restart. A read
 *  failure keeps the previous map rather than breaking generation. */
export async function loadRuleOverrides(ctx: Ctx): Promise<void> {
  try {
    const rows = await ctx
      .db<typeof schema>()
      .select()
      .from(schema.ruleOverrides);
    overrides = new Map(rows.map((r) => [r.id, r.body]));
  } catch {
    // Keep whatever was loaded before (defaults on a cold start).
  }
}

/** The text generation sends for one block: the user's edited
 *  version when saved, otherwise the built-in default. An override
 *  saved as empty text means the block is sent as nothing — the
 *  user deleted that rule on purpose. */
export function ruleText(id: string, fallback: string): string {
  return overrides.get(id) ?? fallback;
}

export function hasRuleOverride(id: string): boolean {
  return overrides.has(id);
}

/** Test seam: set the map directly without a database. */
export function setRuleOverridesForTest(map: Map<string, string>): void {
  overrides = new Map(map);
}

export interface RuleBlock {
  id: string;
  /** Section the block belongs to on the 内部指令 page. */
  section: string;
  title: string;
  /** Built-in default text. */
  body: string;
}

/** Stable id for an unnamed array item, derived from its default
 *  text: if a later build changes that default, the old override
 *  simply stops matching instead of landing on the wrong rule. */
export function blockIdFor(prefix: string, text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  }
  return `${prefix}:${hash.toString(36)}:${text.length}`;
}

/** Short display title for an unnamed block: its first clause. */
export function blockTitle(text: string): string {
  const clean = text.replace(/^【([^】]+)】/, "$1：").trim();
  const clause = clean.split(/[：。；，、（]/)[0]?.trim() ?? clean;
  return clause.length > 22 ? `${clause.slice(0, 22)}…` : clause;
}

/** Resolve a list of blocks to the texts generation sends, dropping
 *  blocks the user emptied. */
export function resolveBlocks(blocks: RuleBlock[]): string[] {
  return blocks
    .map((b) => ruleText(b.id, b.body))
    .filter((t) => t.trim().length > 0);
}
