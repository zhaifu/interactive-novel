// 历史记录 panel: the current book's conversation groups (live threads
// plus archived ones), per-group and whole-history .txt export, per-turn
// copy/delete, and whole-archive-group deletion. Split out of panels.tsx
// (mechanical move, no logic change). See MODULES.md for the map.

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
Check,
ChevronDown,
Copy,
Download,
Trash2,
} from "lucide-react";
import { api, type ApiResponse } from "./api";
import { downloadTxt } from "./download";
import { formatTime, stripSeparatorLines } from "./story-text";

type HistoryGroup =
ApiResponse<typeof api, "listHistory">["groups"][number];
type HistoryMessage = HistoryGroup["messages"][number];

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export function HistoryPanel({ bookId}: { bookId: number | null}) {
const queryClient = useQueryClient();
const [filter, setFilter] = useState<"all" | "main" | "ntr">("all");
const [copiedId, setCopiedId] = useState<number | null>(null);
// Expanded groups by key; live （当前对话） groups start expanded,
// archived groups start collapsed.
const [openMap, setOpenMap] = useState<Record<string, boolean>>({});
const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(
null,
);
const history = useQuery({
queryKey: ["history", bookId],
queryFn: () => api.listHistory({ limit: 1000}),
});

const deleteMut = useMutation({
mutationFn: async (id: number) => await api.deleteMessage({ id}),
onSuccess: () => {
queryClient.invalidateQueries({ queryKey: ["history", bookId]});
queryClient.invalidateQueries({ queryKey: ["messages"]});
},
onError: () => undefined,
});

const deleteGroupMut = useMutation({
mutationFn: async (archiveId: number) =>
await api.deleteArchiveGroup({ archiveId}),
onSuccess: () => {
setConfirmDeleteId(null);
queryClient.invalidateQueries({ queryKey: ["history", bookId]});
queryClient.invalidateQueries({ queryKey: ["messages"]});
},
onError: () => undefined,
});

const groups = history.data?.groups?? [];
const shownGroups = groups.filter(
(g) => filter === "all" || g.thread === filter,
);

const groupKey = (g: HistoryGroup) =>
g.id!= null? `a${g.id}`: `live-${g.thread}`;
const isOpen = (g: HistoryGroup) =>
openMap[groupKey(g)]?? g.id === null;
const threadLabel = (t: "main" | "ntr") =>
t === "main"? "主线剧情": "NTR扩展";

const groupLines = (g: HistoryGroup) => [
`${
g.archivedAt? `归档于 ${formatTime(g.archivedAt)}`: "当前对话"
}`,
...g.messages.map(
(m) =>
`[${formatTime(m.createdAt)}] ${m.role === "user"? "我": "正文"}\n${
m.role === "user"? m.content: stripSeparatorLines(m.content)
}`,
),
];

const exportGroup = (g: HistoryGroup) => {
downloadTxt(
`${threadLabel(g.thread)}-${g.archivedAt? "历史对话": "当前对话"}.txt`,
groupLines(g).join("\n\n"),
);
};

const exportHistory = () => {
const lines = shownGroups.flatMap((g) => groupLines(g));
downloadTxt("历史记录.txt", lines.join("\n\n") || "（暂无记录）");
};

const copyOne = async (m: HistoryMessage) => {
const text = m.role === "user"? m.content: stripSeparatorLines(m.content);
try {
await navigator.clipboard.writeText(text);
setCopiedId(m.id);
window.setTimeout(() => setCopiedId(null), 1500);
} catch {
downloadTxt("剧情片段.txt", text);
}
};

return (
<div className="px-4 pt-4 pb-6">
<>
<div className="flex flex-wrap items-center gap-2">
{(
[
["all", "全部"],
["main", "主线剧情"],
["ntr", "NTR扩展"],
] as const
).map(([key, label]) => (
<button
key={key}
type="button"
aria-pressed={filter === key}
onClick={() => setFilter(key)}
className={`min-h-9 rounded-full px-4 text-sm ${filter === key? "bg-[var(--accent)] font-medium text-[var(--on-accent)]": "border border-[var(--border)] text-[var(--text)]"}`}
>
{label}
</button>
))}
<button
type="button"
onClick={exportHistory}
className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-[var(--border)] px-4 text-sm text-[var(--text)]"
>
<Download className="h-4 w-4" />
导出.txt
</button>
</div>

{history.isPending && (
<p className="py-10 text-center text-sm text-[var(--dim)]">加载中…</p>
)}
{history.isError && (
<p className="py-10 text-center text-sm text-[var(--danger)]">
记录加载失败，
<button
type="button"
className="underline"
onClick={() => history.refetch()}
>
点此重试
</button>
</p>
)}
{!history.isPending && shownGroups.length === 0 && (
<p className="py-10 text-center text-sm text-[var(--dim)]">
暂无记录。
</p>
)}

<div className="mt-3 space-y-3">
{shownGroups.map((g) => {
const key = groupKey(g);
const open = isOpen(g);
return (
<section
key={key}
className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]"
>
<div className="flex items-center gap-1 px-3 py-1.5">
<button
type="button"
aria-expanded={open}
aria-label={`${threadLabel(g.thread)}${g.archivedAt? ` ${formatTime(g.archivedAt)}归档`: " 当前对话"}`}
onClick={() =>
setOpenMap((prev) => ({...prev, [key]:!open}))
}
className="flex min-h-9 min-w-0 flex-1 items-center gap-2 text-left"
>
<ChevronDown
className={`h-4 w-4 shrink-0 text-[var(--dim)] transition-transform ${open? "rotate-180": ""}`}
/>
<span className="min-w-0 truncate text-sm text-[var(--text)]">
<span
className={
g.thread === "ntr"
? "text-[var(--vermilion)]"
: "text-[var(--accent)]"
}
>
{threadLabel(g.thread)}
</span>
{" · "}
{g.archivedAt
? `${formatTime(g.archivedAt)} 归档`
: "当前对话"}
{" · "}
{`共 ${g.messages.length} 条`}
</span>
</button>
<button
type="button"
aria-label="导出本组对话"
onClick={() => exportGroup(g)}
className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)]"
>
<Download className="h-4 w-4" />
导出
</button>
{g.id!= null &&
(confirmDeleteId === g.id? (
<>
<button
type="button"
aria-label="确认删除本组"
disabled={deleteGroupMut.isPending}
onClick={() => deleteGroupMut.mutate(g.id as number)}
className="inline-flex min-h-9 shrink-0 items-center rounded-full bg-[var(--danger)] px-3 text-xs text-[var(--on-danger)] disabled:opacity-50"
>
确认删除本组
</button>
<button
type="button"
aria-label="取消删除本组"
onClick={() => setConfirmDeleteId(null)}
className="inline-flex min-h-9 shrink-0 items-center rounded-full border border-[var(--border)] px-3 text-xs text-[var(--text)]"
>
取消
</button>
</>
): (
<button
type="button"
aria-label="删除本组"
onClick={() => setConfirmDeleteId(g.id)}
className="inline-flex min-h-9 shrink-0 items-center rounded-full px-2 text-xs text-[var(--danger)]"
>
<Trash2 className="h-4 w-4" />
</button>
))}
</div>
{open && (
<ul className="space-y-3 border-t border-[var(--border)] px-3 py-3">
{g.messages.map((m) => (
<li key={m.id}>
<div className="flex items-center justify-between gap-2">
<p className="text-xs text-[var(--dim)]">
{m.role === "user"? "我的指令": "正文"}
{" · "}
{formatTime(m.createdAt)}
</p>
<div className="flex shrink-0 items-center gap-1">
<button
type="button"
aria-label="复制这条记录"
onClick={() => void copyOne(m)}
className="inline-flex min-h-9 items-center gap-1 rounded-full px-2 text-xs text-[var(--dim)]"
>
{copiedId === m.id? (
<Check className="h-4 w-4" />
): (
<Copy className="h-4 w-4" />
)}
{copiedId === m.id? "已复制": "复制"}
</button>
<button
type="button"
aria-label="删除这条记录"
onClick={() => deleteMut.mutate(m.id)}
className="inline-flex min-h-9 items-center rounded-full px-2 text-xs text-[var(--danger)]"
>
<Trash2 className="h-4 w-4" />
</button>
</div>
</div>
<p className="font-story mt-1 whitespace-pre-wrap text-sm leading-6 text-[var(--text)]">
{m.role === "user"? m.content: stripSeparatorLines(m.content)}
</p>
</li>
))}
</ul>
)}
</section>
);
})}
</div>
</>
</div>
);
}