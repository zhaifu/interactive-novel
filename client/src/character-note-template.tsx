// Optional character-note template (2026-12-25, user asked whether
// looks / expression / posture are his to fill in 人物 or a template
// norm is needed): both note editors — the long-press per-name note
// in chat.tsx and the user-added character form in panels.tsx —
// offer one tap to insert these fields into the note. Filling them
// is optional, field by field: generation writes filled fields as
// setting facts, ignores empty ones, falls back to the original's
// looks, and only then fills in from identity/personality
// (CHARACTER_DEPICTION_RULE in server/src/rules-main.ts). The template is
// material for the writer, never recited in prose as a label list
// (templateLabelIssues in server/src/pipeline.ts counts that shape).

export const CHARACTER_NOTE_TEMPLATE = [
  "容貌（脸型、发型、瞳色眼型、五官特征、肤色气色）：",
  "体态（身高体态、肌肉线条、站姿走路的样子）：",
  "穿着（常穿的衣服与材质、穿在身上的样子）：",
  "性格气质：",
  "身份：",
  "对对方的观感（喜欢、厌恶还是防备；对方身材、肌肉、容貌的印象；征服欲/张力从哪来——容貌、身份、性格还是身材反差）：",
].join("\n");

export function hasCharacterNoteTemplate(value: string): boolean {
  return (
    value.includes("对对方的观感") ||
    (value.includes("容貌（") && value.includes("体态（"))
  );
}

// Append the template after whatever the user already wrote; never
// overwrite or duplicate it, and never push the note past the
// server's length limit (both note fields cap at 2000 chars).
export function appendCharacterNoteTemplate(
  value: string,
  maxLength = 2000,
): string | null {
  if (hasCharacterNoteTemplate(value)) return null;
  const base = value.trimEnd();
  const next = base
    ? `${base}\n\n${CHARACTER_NOTE_TEMPLATE}`
    : CHARACTER_NOTE_TEMPLATE;
  return next.length <= maxLength ? next : null;
}

export function CharacterNoteTemplateButton({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  const inserted = hasCharacterNoteTemplate(value);
  const next = appendCharacterNoteTemplate(value);
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <button
        type="button"
        aria-label="插入人物模板"
        disabled={inserted || next == null}
        onClick={() => {
          if (next != null) onChange(next);
        }}
        className="inline-flex min-h-9 items-center rounded-full border border-[var(--border)] px-3 text-sm text-[var(--text)] disabled:opacity-50"
      >
        插入人物模板
      </button>
      <span className="text-xs text-[var(--dim)]">
        {inserted
          ? "已插入，填不填都行"
          : next == null
            ? "备注太长，插不下模板"
            : "容貌、体态、穿着、性格、身份、对对方的观感，填不填都行"}
      </span>
    </div>
  );
}
