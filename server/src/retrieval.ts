// Lightweight passage retrieval over a book's stored full text: split into passages, score by picked names / dialogue density / branch-point and instruction overlap, with a small in-process cache.
// Split out of the former single-file actions.ts (mechanical move,
// no logic change). See MODULES.md at the artifact root for the map.


// ---------------------------------------------------------------------------
// Lightweight passage retrieval over the stored full text.
//
// The text is split into paragraph-based passages once per call (cheap
// string work, no model). Passages are scored by: how many of the picked
// character names they contain, how much dialogue they carry, and how
// much they overlap the branch point / instruction wording. The anchor
// passage (the original text nearest the branch point) is always
// included so the writer can see exactly where the branch leaves the
// original plot.
// ---------------------------------------------------------------------------

type Passage = { text: string; start: number};

function splitPassages(fullText: string): Passage[] {
const out: Passage[] = [];
const paras = fullText.split(/\n+/);
let offset = 0;
let buf = "";
let bufStart = 0;
const flush = () => {
if (buf.trim()) out.push({ text: buf, start: bufStart});
buf = "";
};
for (const p of paras) {
const start = fullText.indexOf(p, offset);
offset = start >= 0? start + p.length: offset + p.length;
if (!p.trim()) continue;
if (buf && buf.length + p.length > 800) flush();
if (!buf) bufStart = start >= 0? start: offset;
buf = buf? `${buf}\n${p}`: p;
if (buf.length >= 500) flush();
}
flush();
return out;
}

// Keyword phrases from a user string: punctuation-separated segments of
// 2–12 chars, longest first — used to locate the anchor and to score
// topical overlap without a name list.
function phrasesOf(s: string): string[] {
const segs = s
.split(/[，。、；：！？,.!?;:\s「」“”『』（）()]+/)
.map((x) => x.trim())
.filter((x) => x.length >= 2);
const out: string[] = [];
for (const seg of segs) {
out.push(seg.slice(0, 12));
if (seg.length > 4) out.push(seg.slice(0, 4));
}
return [...new Set(out)].sort((a, b) => b.length - a.length).slice(0, 10);
}

export function countOccurrences(haystack: string, needle: string): number {
if (!needle) return 0;
let n = 0;
let i = haystack.indexOf(needle);
while (i >= 0) {
n++;
i = haystack.indexOf(needle, i + needle.length);
}
return n;
}

// Find the character offset in the full text closest to the branch
// point the user described. Tries the whole phrase, then its segments.
function findAnchorOffset(fullText: string, branchPoint: string): number {
if (!branchPoint.trim()) return -1;
const direct = fullText.indexOf(branchPoint.trim());
if (direct >= 0) return direct;
for (const seg of phrasesOf(branchPoint)) {
const idx = fullText.indexOf(seg);
if (idx >= 0) return idx;
}
return -1;
}

export type Retrieval = {
passagesText: string;
anchorFound: boolean;
};

export function retrievePassages(
fullText: string,
names: string[],
branchPoint: string,
queryText: string,
): Retrieval {
if (!fullText) return { passagesText: "", anchorFound: false};
const passages = splitPassages(fullText);
const anchorOffset = findAnchorOffset(fullText, branchPoint);
const branchPhrases = phrasesOf(branchPoint);
const queryPhrases = phrasesOf(queryText).filter(
(p) =>!names.includes(p),
);
// Name-like keys derived from the query itself: 2–3 char substrings
// of the instruction / branch point that occur often in the full text
// are almost always character names or key places. This is how the
// main thread (which has no name picker) still retrieves by person.
const probe = `${branchPoint} ${queryText.slice(0, 300)} ${queryText.slice(-300)}`;
const ngramCounts = new Map<string, number>();
for (let len = 3; len >= 2; len--) {
for (let i = 0; i + len <= probe.length; i++) {
const g = probe.slice(i, i + len);
if (/[\s，。、；：！？,.!?;:\d]/.test(g)) continue;
if (ngramCounts.has(g)) continue;
const c = countOccurrences(fullText, g);
if (c >= 5) ngramCounts.set(g, c);
}
}
const derivedKeys = [...ngramCounts.entries()]
.sort((a, b) => b[1] - a[1])
.map(([g]) => g)
.filter((g) =>!names.some((n) => n.includes(g) || g.includes(n)))
.slice(0, 10);

const scored = passages.map((p) => {
let score = 0;
for (const n of names) score += countOccurrences(p.text, n) * 6;
const quotes = (p.text.match(/[「“"『]/g)?? []).length;
score += Math.min(quotes, 6) * 1.5;
for (const ph of branchPhrases) {
score += countOccurrences(p.text, ph) * 4;
}
for (const ph of queryPhrases.slice(0, 5)) {
score += countOccurrences(p.text, ph) * 1;
}
for (const g of derivedKeys) {
score += countOccurrences(p.text, g) * 3;
}
if (anchorOffset >= 0 && Math.abs(p.start - anchorOffset) < 900) {
score += 8;
}
return { p, score};
});
scored.sort((a, b) => b.score - a.score);

const picked: Passage[] = [];
const take = (p: Passage) => {
if (picked.some((q) => Math.abs(q.start - p.start) < 500)) return;
picked.push(p);
};
// Anchor neighbourhood first: the writer must see where the branch
// leaves the original plot.
if (anchorOffset >= 0) {
const near = passages
.filter((p) => Math.abs(p.start - anchorOffset) < 900)
.sort(
(a, b) =>
Math.abs(a.start - anchorOffset) - Math.abs(b.start - anchorOffset),
);
for (const p of near.slice(0, 2)) take(p);
}
for (const s of scored) {
if (picked.length >= 6) break;
if (s.score <= 0 && picked.length >= 2) break;
take(s.p);
}
// Always give the opening as a baseline for the original's voice.
const opening = passages[0];
if (opening && picked.length < 6) take(opening);
picked.sort((a, b) => a.start - b.start);
return {
passagesText: picked.map((p) => `……${p.text}……`).join("\n"),
anchorFound: anchorOffset >= 0,
};
}

// Retrieval is pure CPU work over the whole full text (ngram scans),
// and one generation calls buildContext up to three times (write,
// audit, revise) with the same inputs. Memoize the last few results
// per book version so the audit and revise steps don't rescan the
// book; the book's updatedAt in the key invalidates on re-import.
const retrievalCache = new Map<string, Retrieval>();
export function retrievePassagesCached(
book: { id: number; updatedAt: Date },
fullText: string,
names: string[],
branchPoint: string,
queryText: string,
): Retrieval {
// Key hashes the WHOLE query: the old key (length + first/last 120
// chars) collided for two instructions with the same head, tail and
// length but a different middle — the second run silently retrieved
// passages for the first one's middle.
let hash = 0x811c9dc5;
for (let i = 0; i < queryText.length; i++) {
hash ^= queryText.charCodeAt(i);
hash = Math.imul(hash, 0x01000193);
}
const key = [
book.id,
book.updatedAt.getTime(),
names.join("、"),
branchPoint,
queryText.length,
(hash >>> 0).toString(36),
].join("|");
const hit = retrievalCache.get(key);
if (hit) return hit;
const out = retrievePassages(
fullText,
names,
branchPoint,
queryText,
);
retrievalCache.set(key, out);
if (retrievalCache.size > 12) {
const oldest = retrievalCache.keys().next().value;
if (oldest) retrievalCache.delete(oldest);
}
return out;
}
