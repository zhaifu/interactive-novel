// Keyword search helpers for the 内部指令 page (2026-12-26):
// case-insensitive occurrence counting and highlight splitting.
// Pure functions so the hit count the page shows is exactly the
// number of highlighted spans it renders.

export function countOccurrences(text: string, query: string): number {
  if (!query) return 0;
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    count += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

interface HighlightPart {
  text: string;
  hit: boolean;
}

export function splitByQuery(text: string, query: string): HighlightPart[] {
  if (!query) return [{ text, hit: false }];
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  const parts: HighlightPart[] = [];
  let from = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    if (at > from) parts.push({ text: text.slice(from, at), hit: false });
    parts.push({ text: text.slice(at, at + needle.length), hit: true });
    from = at + needle.length;
    at = haystack.indexOf(needle, from);
  }
  if (from < text.length) parts.push({ text: text.slice(from), hit: false });
  return parts.length > 0 ? parts : [{ text, hit: false }];
}
