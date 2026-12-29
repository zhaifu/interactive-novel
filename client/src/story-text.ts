// 正文里单独成行的长横线（模型自己加的 ———————— / --- / ___ 一类
// 分隔行）不是正文：对话页靠折叠行区分节、不画任何分割线
// （chat.tsx），正文自带的长线在显示与下载时去掉，旧节也不带线。
// 服务端落库前同样清理（server/src/deslop.ts 的同名函数，
// 两处正则保持一致，tests/property.test.ts 两边都测）。

const SEPARATOR_LINE_RE =
  /^[ \t　]*(?:[-—–_─━=*][ \t　]*){3,}$/;
// 结尾粘在最后一句后面的长横线串（没有换行）：至少 8 个才算分隔
// 残留，正常对白拖音的 —— / ———— 不动。
const TRAILING_SEPARATOR_RE = /(?:[—–─━_=-][ \t　]*){8,}$/;

export function formatTime(iso: string): string {
  return new Date(iso).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function stripSeparatorLines(text: string): string {
  const kept = text
    .split("\n")
    .filter((line) => !SEPARATOR_LINE_RE.test(line))
    .join("\n")
    .trimEnd()
    .replace(TRAILING_SEPARATOR_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // 整段只剩分隔线时不掏空：原样返回，避免空白卡片。
  return kept || text.trim();
}

// FNV-1a over UTF-16 code units + length — the same hash the
// server computes (deslop-versions.ts sectionTextHash) over a
// section's shown text, so an optional-deslop tap on a stale
// render is refused instead of deslopping the wrong text.
export function sectionTextHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${text.length.toString(36)}-${h.toString(36)}`;
}
