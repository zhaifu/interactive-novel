import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
AlertTriangle,
BookOpen,
Check,
ChevronDown,
FileUp,
Loader2,
Pencil,
Plus,
RefreshCw,
Trash2,
X,
} from "lucide-react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";
import { errText } from "./download";
import { CharacterNoteTemplateButton } from "./character-note-template";

const FIELDS = actionFields<typeof Actions>();

type Novel = NonNullable<ApiResponse<typeof api, "getState">["novel"]>;
export type Book = ApiResponse<typeof api, "getState">["books"][number];
export type NovelName = ApiResponse<typeof api, "getState">["names"][number];
export type Character = ApiResponse<typeof api, "getState">["characters"][number];

export const inputCls =
"w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]";
const labelCls = "block text-xs text-[var(--dim)] mb-1";

// ---------------------------------------------------------------------------
// Import panel
// ---------------------------------------------------------------------------

export function ImportPanel({
novel,
onDone,
mode,
newHeading,
}: {
novel: Novel | null;
// "new" adds a separate book to the shelf (the import becomes the
// current book, existing books untouched); "reimport" replaces the
// current book's text only. Default: reimport when a novel is
// passed, new otherwise.
mode?: "reimport" | "new";
newHeading?: string;
onDone?: () => void;
}) {
const isNew = mode? mode === "new": !novel;
const queryClient = useQueryClient();
const [title, setTitle] = useState("");
const [text, setText] = useState("");
const [titleError, setTitleError] = useState("");
const [textError, setTextError] = useState("");
const [failMsg, setFailMsg] = useState("");
const [confirmOverwrite, setConfirmOverwrite] = useState(false);
const fileRef = useRef<HTMLInputElement>(null);

const invalidate = () =>
queryClient.invalidateQueries({ queryKey: ["state"]});

// Import is instant now: the server just stores the full text. No
// learning pass, no progress — generation retrieves from the text live.
const importMut = useMutation({
mutationFn: async () =>
isNew
? await api.importNewBook({ title: title.trim(), text})
: await api.importNovel({ title: title.trim(), text}),
onSuccess: () => {
setFailMsg("");
setText("");
setConfirmOverwrite(false);
invalidate();
onDone?.();
},
onError: (e) => {
setFailMsg(errText(e));
invalidate();
},
});

const busy = importMut.isPending;

const onFile = async (file: File) => {
try {
const content = await file.text();
setText(content);
setTextError("");
if (!title.trim()) {
setTitle(file.name.replace(/\.txt$/i, ""));
}
} catch {
setTextError("文件读取失败，请换一个.txt 文件或直接粘贴文本。");
}
};

const submit = () => {
let ok = true;
if (!title.trim()) {
setTitleError("请填写书名");
ok = false;
} else setTitleError("");
if (text.trim().length < 200) {
setTextError("小说内容太短，至少粘贴 200 字");
ok = false;
} else setTextError("");
if (!ok) return;
setFailMsg("");
// Re-importing over the current book needs an explicit confirmation
// that spells out what is replaced and what is kept. Importing a new
// book replaces nothing, so it goes straight through.
if (!isNew && novel) {
setConfirmOverwrite(true);
return;
}
importMut.mutate();
};

return (
<section aria-label="导入小说" className="px-4 pt-4">
<div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4">
<h2 className="font-story text-base font-semibold text-[var(--text)]">
{isNew? (newHeading?? "导入小说"): "重新导入小说"}
</h2>

{!isNew && novel && !novel.hasFullText && (
<div
role="alert"
className="mt-3 rounded-[var(--radius)] border border-[var(--danger)] p-3 text-sm text-[var(--danger)]"
>
<p className="flex items-start gap-2">
<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
<span>无全文</span>
</p>
</div>
)}

<div className="mt-3">
<label htmlFor="novel-title" className={labelCls}>
书名
</label>
<input
id="novel-title"
{...FIELDS.importNovel.title}
className={inputCls}
value={title}
onChange={(e) => setTitle(e.target.value)}
placeholder="书名"
/>
{titleError && (
<p className="mt-1 text-xs text-[var(--danger)]">{titleError}</p>
)}
</div>

<div className="mt-3">
<label htmlFor="novel-text" className={labelCls}>
小说全文
</label>
<textarea
id="novel-text"
{...FIELDS.importNovel.text}
className={`${inputCls} font-story leading-6`}
rows={8}
value={text}
onChange={(e) => setText(e.target.value)}
placeholder="全文"
/>
<div className="mt-1 flex items-center justify-between">
<span className="text-xs text-[var(--dim)]">
{text.length > 0? `已输入 ${text.length} 字`: ""}
</span>
<button
type="button"
onClick={() => fileRef.current?.click()}
className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-[var(--border)] px-3 text-sm text-[var(--text)]"
>
<FileUp className="h-4 w-4" />
选择.txt 文件
</button>
<input
ref={fileRef}
type="file"
accept=".txt,text/plain"
className="hidden"
aria-label="选择小说文本文件"
onChange={(e) => {
const f = e.target.files?.[0];
if (f) void onFile(f);
e.target.value = "";
}}
/>
</div>
{textError && (
<p className="mt-1 text-xs text-[var(--danger)]">{textError}</p>
)}
</div>

{failMsg && (
<p role="alert" className="mt-3 text-sm text-[var(--danger)]">
{failMsg}
</p>
)}

{confirmOverwrite && !isNew && novel && (
<div
role="alert"
className="mt-3 rounded-[var(--radius)] border border-[var(--danger)] p-3 text-sm leading-6 text-[var(--text)]"
>
<p>
重新导入《{novel.title}》？
</p>
<div className="mt-2 flex gap-2">
<button
type="button"
disabled={busy}
onClick={() => {
setConfirmOverwrite(false);
importMut.mutate();
}}
className="inline-flex min-h-9 items-center gap-1.5 rounded-full bg-[var(--danger)] px-4 text-sm text-[var(--on-danger)] disabled:opacity-50"
>
确认重新导入
</button>
<button
type="button"
onClick={() => setConfirmOverwrite(false)}
className="inline-flex min-h-9 items-center rounded-full border border-[var(--border)] px-4 text-sm text-[var(--text)]"
>
取消
</button>
</div>
</div>
)}

<button
type="button"
onClick={submit}
disabled={busy}
className="mt-4 flex min-h-11 w-full items-center justify-center gap-2 rounded-[var(--radius)] bg-[var(--accent)] text-base font-medium text-[var(--on-accent)] disabled:opacity-50"
>
<BookOpen className="h-5 w-5" />
{importMut.isPending
? "正在保存…"
: isNew
? (newHeading?? "导入")
: "重新导入"}
</button>
</div>
</section>
);
}

// ---------------------------------------------------------------------------
// Learning profile (collapsible)
// ---------------------------------------------------------------------------

export function NovelProfile({ novel}: { novel: Novel}) {
const [reimportOpen, setReimportOpen] = useState(false);
return (
<>
<section aria-label="已导入小说" className="px-4 pt-4">
<div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4">
<p className="font-story text-base font-semibold text-[var(--text)]">
《{novel.title}》
<span className="ml-2 align-middle text-xs font-normal text-[var(--dim)]">
全文 {novel.totalChars} 字
</span>
</p>
<button
type="button"
aria-expanded={reimportOpen}
onClick={() => setReimportOpen((v) =>!v)}
className="mt-2 inline-flex min-h-9 items-center gap-1.5 rounded-full bg-[var(--accent)] px-4 text-sm font-medium text-[var(--on-accent)]"
>
<RefreshCw className="h-4 w-4" />
重新导入
</button>
</div>
</section>
{reimportOpen && (
<ImportPanel novel={novel} onDone={() => setReimportOpen(false)} />
)}
</>
);
}

// ---------------------------------------------------------------------------
// Bookshelf: every imported book stays on the shelf. Switching only
// moves the current-book flag server-side; each book's text, names,
// characters, settings and conversations are its own. Deleting a book
// deletes all of that book's data (confirmed inline first).
// ---------------------------------------------------------------------------

export function BookshelfPanel({
books,
onClose,
}: {
books: Book[];
onClose: () => void;
}) {
const queryClient = useQueryClient();
const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
const [addingNew, setAddingNew] = useState(false);
const [actionError, setActionError] = useState("");

const invalidateAll = () => queryClient.invalidateQueries();

const switchMut = useMutation({
mutationFn: async (id: number) => await api.switchBook({ id}),
onSuccess: () => {
setActionError("");
invalidateAll();
onClose();
},
onError: (e) => setActionError(errText(e)),
});

const deleteMut = useMutation({
mutationFn: async (id: number) => await api.deleteBook({ id}),
onSuccess: () => {
setConfirmDeleteId(null);
setActionError("");
invalidateAll();
},
onError: (e) => setActionError(errText(e)),
});

return (
<div className="mx-auto w-full max-w-3xl px-4 pt-4 pb-6">
<div className="flex items-center justify-between gap-2">
<h2 className="font-story text-lg font-semibold text-[var(--text)]">
书架
</h2>
<button
type="button"
aria-label="关闭书架"
onClick={onClose}
className="inline-flex min-h-9 min-w-9 items-center justify-center rounded-full text-[var(--dim)]"
>
<X className="h-5 w-5" />
</button>
</div>

{actionError && (
<p role="alert" className="mt-2 text-sm text-[var(--danger)]">
{actionError}
</p>
)}

{books.length === 0 && (
<p className="py-8 text-center text-sm text-[var(--dim)]">
暂无书
</p>
)}

<ul className="mt-3 space-y-3">
{books.map((b) => (
<li
key={b.id}
className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4"
>
<div className="flex items-start justify-between gap-2">
<p className="font-story min-w-0 text-base font-semibold text-[var(--text)]">
《{b.title}》
</p>
{b.isCurrent && (
<span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-xs text-[var(--accent)]">
当前
</span>
)}
</div>
<p className="mt-0.5 text-xs text-[var(--dim)]">
全文 {b.totalChars} 字
</p>
{confirmDeleteId === b.id? (
<div className="mt-3">
<p className="text-sm leading-6 text-[var(--text)]">
删掉《{b.title}》？
</p>
<div className="mt-2 flex gap-2">
<button
type="button"
disabled={deleteMut.isPending}
onClick={() => deleteMut.mutate(b.id)}
className="inline-flex min-h-9 items-center gap-1 rounded-full bg-[var(--danger)] px-4 text-sm text-[var(--on-danger)] disabled:opacity-50"
>
<Trash2 className="h-4 w-4" />
确认删除
</button>
<button
type="button"
onClick={() => setConfirmDeleteId(null)}
className="inline-flex min-h-9 items-center rounded-full border border-[var(--border)] px-4 text-sm text-[var(--text)]"
>
取消
</button>
</div>
</div>
): (
<div className="mt-2 flex items-center gap-2">
{!b.isCurrent && (
<button
type="button"
disabled={switchMut.isPending}
onClick={() => switchMut.mutate(b.id)}
className="inline-flex min-h-9 items-center rounded-full bg-[var(--accent)] px-4 text-sm font-medium text-[var(--on-accent)] disabled:opacity-50"
>
切换到这本
</button>
)}
<button
type="button"
aria-label={`删除《${b.title}》`}
onClick={() => setConfirmDeleteId(b.id)}
className="inline-flex min-h-9 items-center gap-1 rounded-full border border-[var(--border)] px-3 text-sm text-[var(--danger)]"
>
<Trash2 className="h-4 w-4" />
删除
</button>
</div>
)}
</li>
))}
</ul>

{addingNew? (
<div className="-mx-4">
<ImportPanel
novel={null}
mode="new"
newHeading="导入新书"
onDone={() => {
setAddingNew(false);
invalidateAll();
onClose();
}}
/>
<div className="px-4 pt-2">
<button
type="button"
onClick={() => setAddingNew(false)}
className="inline-flex min-h-9 items-center rounded-full px-2 text-sm text-[var(--dim)]"
>
取消导入
</button>
</div>
</div>
): (
<button
type="button"
onClick={() => setAddingNew(true)}
className="mt-4 flex min-h-11 w-full items-center justify-center gap-2 rounded-[var(--radius)] bg-[var(--accent)] text-base font-medium text-[var(--on-accent)]"
>
<Plus className="h-5 w-5" />
导入新书
</button>
)}
</div>
);
}

// ---------------------------------------------------------------------------
// Characters
// ---------------------------------------------------------------------------

type CharDraft = {
name: string;
role: string;
relations: string;
description: string;
};

const emptyDraft: CharDraft = {
name: "",
role: "",
relations: "",
description: "",
};

function draftOf(c: Character): CharDraft {
return {
name: c.name,
role: c.role,
relations: c.relations,
description: c.description,
};
}

function CharForm({
draft,
setDraft,
nameError,
}: {
draft: CharDraft;
setDraft: (d: CharDraft) => void;
nameError: string;
}) {
const set =
(key: keyof CharDraft) =>
(
e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
) =>
setDraft({...draft, [key]: e.target.value});
return (
<div className="space-y-3">
<div>
<label className={labelCls} htmlFor="char-name">
角色名 *
</label>
<input
id="char-name"
{...FIELDS.addCharacter.name}
className={inputCls}
value={draft.name}
onChange={set("name")}
/>
{nameError && (
<p className="mt-1 text-xs text-[var(--danger)]">{nameError}</p>
)}
</div>
<div>
<label className={labelCls} htmlFor="char-role">
身份 / 定位
</label>
<input
id="char-role"
{...FIELDS.addCharacter.role}
className={inputCls}
value={draft.role}
onChange={set("role")}
/>
</div>
<div>
<label className={labelCls} htmlFor="char-relations">
与他人的关系
</label>
<input
id="char-relations"
{...FIELDS.addCharacter.relations}
className={inputCls}
value={draft.relations}
onChange={set("relations")}
/>
</div>
<div>
<label className={labelCls} htmlFor="char-description">
备注
</label>
<textarea
id="char-description"
{...FIELDS.addCharacter.description}
className={inputCls}
rows={6}
value={draft.description}
onChange={set("description")}
/>
<CharacterNoteTemplateButton
value={draft.description}
onChange={(description) => setDraft({ ...draft, description })}
/>
</div>
</div>
);
}

// ---------------------------------------------------------------------------
// Original-character name list: names extracted from the imported text
// (plus hand-added ones). Names only — deleting one dismisses it for
// good; a missed name can be added by hand here.
// ---------------------------------------------------------------------------

function NamesSection({
names,
namesFromExcerpt,
namesStatus,
hasNovel,
}: {
names: NovelName[];
namesFromExcerpt: boolean;
namesStatus: "verified" | "failed";
hasNovel: boolean;
}) {
const queryClient = useQueryClient();
const [newName, setNewName] = useState("");
const [nameError, setNameError] = useState("");
const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

const invalidate = () =>
queryClient.invalidateQueries({ queryKey: ["state"]});

const reverifyMut = useMutation({
mutationFn: async () => await api.reverifyNames({}),
onSuccess: invalidate,
onError: invalidate,
});

const addMut = useMutation({
mutationFn: async () => await api.addNovelName({ name: newName.trim()}),
onSuccess: () => {
setNewName("");
setNameError("");
invalidate();
},
onError: (e) => setNameError(errText(e)),
});

const deleteMut = useMutation({
mutationFn: async (id: number) => await api.deleteNovelName({ id}),
onSuccess: () => {
setConfirmDeleteId(null);
invalidate();
},
});

if (!hasNovel) return null;

return (
<section aria-label="原作人物名字" className="pb-5">
<h3 className="font-story text-base font-semibold text-[var(--text)]">
原作人物
</h3>
{namesFromExcerpt && (
<p className="mt-1 text-xs leading-5 text-[var(--danger)]">
名单可能不全
</p>
)}
{reverifyMut.isPending? (
<p className="mt-1 flex items-center gap-1.5 text-xs leading-5 text-[var(--dim)]">
<Loader2 className="h-3.5 w-3.5 animate-spin" />
提取中…
</p>
): namesStatus === "failed"? (
<p className="mt-1 text-xs leading-5 text-[var(--danger)]">
未核对
<button
type="button"
onClick={() => reverifyMut.mutate()}
className="ml-1 underline"
>
重新核对
</button>
</p>
): (
<p className="mt-1 text-xs leading-5 text-[var(--dim)]">
{names.length} 人
<button
type="button"
onClick={() => reverifyMut.mutate()}
className="ml-1 underline"
>
重新提取
</button>
</p>
)}
{names.length === 0? (
<p className="mt-2 text-sm leading-6 text-[var(--dim)]">
暂无名字
</p>
): (
<div className="mt-2 flex flex-wrap gap-1.5">
{names.map((n) =>
confirmDeleteId === n.id? (
<span
key={n.id}
className="inline-flex min-h-9 items-center gap-1 rounded-full border border-[var(--danger)] px-2 text-sm"
>
<span className="text-[var(--danger)]">删掉「{n.name}」？</span>
<button
type="button"
onClick={() => deleteMut.mutate(n.id)}
disabled={deleteMut.isPending}
className="min-h-8 rounded-full bg-[var(--danger)] px-2.5 text-xs text-[var(--on-danger)] disabled:opacity-50"
>
确认
</button>
<button
type="button"
onClick={() => setConfirmDeleteId(null)}
className="min-h-8 rounded-full border border-[var(--border)] px-2.5 text-xs text-[var(--text)]"
>
取消
</button>
</span>
): (
<span
key={n.id}
className="inline-flex min-h-9 items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] py-1 pr-1 pl-3 text-sm text-[var(--text)]"
>
{n.name}
{n.origin === "manual" && (
<span className="text-xs text-[var(--dim)]">手动</span>
)}
<button
type="button"
aria-label={`删除名字 ${n.name}`}
onClick={() => setConfirmDeleteId(n.id)}
className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-full text-[var(--dim)]"
>
<X className="h-4 w-4" />
</button>
</span>
),
)}
</div>
)}
<div className="mt-3 flex items-end gap-2">
<div className="min-w-0 flex-1">
<label htmlFor="novel-name-add" className={labelCls}>
名字
</label>
<input
id="novel-name-add"
{...FIELDS.addNovelName.name}
className={inputCls}
value={newName}
onChange={(e) => setNewName(e.target.value)}
placeholder="名字"
/>
{nameError && (
<p className="mt-1 text-xs text-[var(--danger)]">{nameError}</p>
)}
</div>
<button
type="button"
disabled={addMut.isPending}
onClick={() => {
if (!newName.trim()) {
setNameError("请先填写名字");
return;
}
setNameError("");
addMut.mutate();
}}
className="min-h-11 shrink-0 rounded-[var(--radius)] border border-[var(--accent)] px-4 text-sm font-medium text-[var(--accent)] disabled:opacity-50"
>
加入
</button>
</div>
</section>
);
}

export function CharactersPanel({
characters,
names,
namesFromExcerpt,
namesStatus,
hasNovel,
}: {
characters: Character[];
names: NovelName[];
namesFromExcerpt: boolean;
namesStatus: "verified" | "failed";
hasNovel: boolean;
}) {
const queryClient = useQueryClient();
const [adding, setAdding] = useState(false);
const [draft, setDraft] = useState<CharDraft>(emptyDraft);
const [nameError, setNameError] = useState("");
const [editingId, setEditingId] = useState<number | null>(null);
const [editDraft, setEditDraft] = useState<CharDraft>(emptyDraft);
const [editNameError, setEditNameError] = useState("");
const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
const [expandedId, setExpandedId] = useState<number | null>(null);

const invalidate = () =>
queryClient.invalidateQueries({ queryKey: ["state"]});

const addMut = useMutation({
mutationFn: async () =>
await api.addCharacter({
name: draft.name.trim(),
role: draft.role,
relations: draft.relations,
description: draft.description,
}),
onSuccess: () => {
setAdding(false);
setDraft(emptyDraft);
invalidate();
},
onError: (e) => setNameError(errText(e)),
});

const updateMut = useMutation({
mutationFn: async (id: number) =>
await api.updateCharacter({
id,
name: editDraft.name.trim(),
role: editDraft.role,
relations: editDraft.relations,
description: editDraft.description,
}),
onSuccess: () => {
setEditingId(null);
invalidate();
},
onError: (e) => setEditNameError(errText(e)),
});

const toggleMut = useMutation({
mutationFn: async (v: { id: number; enabled: boolean}) =>
await api.setCharacterEnabled(v),
onSuccess: invalidate,
});

const deleteMut = useMutation({
mutationFn: async (id: number) => await api.deleteCharacter({ id}),
onSuccess: () => {
setConfirmDeleteId(null);
invalidate();
},
});

return (
<div className="px-4 pt-4 pb-6">
<NamesSection
names={names}
namesFromExcerpt={namesFromExcerpt}
namesStatus={namesStatus}
hasNovel={hasNovel}
/>
{!adding? (
<button
type="button"
onClick={() => {
setDraft(emptyDraft);
setNameError("");
setAdding(true);
}}
className="flex min-h-11 w-full items-center justify-center gap-2 rounded-[var(--radius)] bg-[var(--accent)] text-base font-medium text-[var(--on-accent)]"
>
<Plus className="h-5 w-5" />
添加角色
</button>
): (
<div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4">
<CharForm draft={draft} setDraft={setDraft} nameError={nameError} />
<div className="mt-4 flex gap-2">
<button
type="button"
disabled={addMut.isPending}
onClick={() => {
if (!draft.name.trim()) {
setNameError("请填写角色名");
return;
}
setNameError("");
addMut.mutate();
}}
className="flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-[var(--radius)] bg-[var(--accent)] font-medium text-[var(--on-accent)] disabled:opacity-50"
>
<Check className="h-5 w-5" />
{addMut.isPending? "保存中…": "保存角色"}
</button>
<button
type="button"
onClick={() => setAdding(false)}
className="flex min-h-11 items-center justify-center gap-1.5 rounded-[var(--radius)] border border-[var(--border)] px-4 text-[var(--text)]"
>
<X className="h-5 w-5" />
取消
</button>
</div>
</div>
)}

{characters.length === 0 &&!adding && (
<p className="py-10 text-center text-sm text-[var(--dim)]">
暂无角色
</p>
)}

<ul className="mt-4 space-y-3">
{characters.map((c) => {
const expanded = expandedId === c.id;
return (
<li
key={c.id}
className={`rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 ${c.enabled? "": "opacity-60"}`}
>
{editingId === c.id? (
<div>
<CharForm
draft={editDraft}
setDraft={setEditDraft}
nameError={editNameError}
/>
<div className="mt-4 flex gap-2">
<button
type="button"
disabled={updateMut.isPending}
onClick={() => {
if (!editDraft.name.trim()) {
setEditNameError("请填写角色名");
return;
}
setEditNameError("");
updateMut.mutate(c.id);
}}
className="flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-[var(--radius)] bg-[var(--accent)] font-medium text-[var(--on-accent)] disabled:opacity-50"
>
<Check className="h-5 w-5" />
保存修改
</button>
<button
type="button"
onClick={() => setEditingId(null)}
className="flex min-h-11 items-center justify-center rounded-[var(--radius)] border border-[var(--border)] px-4 text-[var(--text)]"
>
取消
</button>
</div>
</div>
): (
<div>
<div className="flex items-start justify-between gap-2">
<button
type="button"
aria-expanded={expanded}
aria-label={`${c.name} 详情`}
onClick={() => setExpandedId(expanded? null: c.id)}
className="flex min-h-9 min-w-0 flex-1 items-center gap-2 text-left"
>
<span className="font-story truncate text-base font-semibold text-[var(--text)]">
{c.name}
</span>
<ChevronDown
className={`h-4 w-4 shrink-0 text-[var(--dim)] transition-transform ${expanded? "rotate-180": ""}`}
/>
</button>
<label className="flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 text-xs text-[var(--dim)]">
<input
type="checkbox"
aria-label={`启用 ${c.name}`}
className="h-5 w-5 accent-[var(--accent)]"
checked={c.enabled}
onChange={(e) =>
toggleMut.mutate({
id: c.id,
enabled: e.target.checked,
})
}
/>
启用
</label>
</div>
{c.role && (
<p className="mt-0.5 text-sm text-[var(--dim)]">{c.role}</p>
)}
{expanded && (
<div className="font-story mt-2 space-y-1.5 text-sm leading-6 text-[var(--text)]">
{c.relations && <p>关系：{c.relations}</p>}
{c.description && <p>{c.description}</p>}
{!c.relations &&!c.description && (
<p className="text-[var(--dim)]">暂无备注。</p>
)}
</div>
)}
<div className="mt-2 flex items-center gap-2">
<button
type="button"
aria-label={`编辑 ${c.name}`}
onClick={() => {
setEditDraft(draftOf(c));
setEditNameError("");
setEditingId(c.id);
}}
className="inline-flex min-h-9 items-center gap-1 rounded-full border border-[var(--border)] px-3 text-sm text-[var(--text)]"
>
<Pencil className="h-4 w-4" />
编辑
</button>
{confirmDeleteId === c.id? (
<>
<button
type="button"
onClick={() => deleteMut.mutate(c.id)}
disabled={deleteMut.isPending}
className="inline-flex min-h-9 items-center gap-1 rounded-full bg-[var(--danger)] px-3 text-sm text-[var(--on-danger)] disabled:opacity-50"
>
<Trash2 className="h-4 w-4" />
确认删除
</button>
<button
type="button"
onClick={() => setConfirmDeleteId(null)}
className="inline-flex min-h-9 items-center rounded-full border border-[var(--border)] px-3 text-sm text-[var(--text)]"
>
取消
</button>
</>
): (
<button
type="button"
aria-label={`删除 ${c.name}`}
onClick={() => setConfirmDeleteId(c.id)}
className="inline-flex min-h-9 items-center gap-1 rounded-full border border-[var(--border)] px-3 text-sm text-[var(--danger)]"
>
<Trash2 className="h-4 w-4" />
删除
</button>
)}
</div>
</div>
)}
</li>
);
})}
</ul>
</div>
);
}