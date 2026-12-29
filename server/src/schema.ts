import {
index,
integer,
sqliteTable,
text,
uniqueIndex,
} from "drizzle-orm/sqlite-core";

// One imported novel = one book on the bookshelf. Import only stores
// the full text — there is no learned profile and no extracted cast:
// generation retrieves passages from fullText live (by character name /
// branch point). Every other table's rows belong to exactly one book
// via their novel_id column; is_current marks the one book the user is
// reading/writing in right now (switching books just moves this flag).
// The world / powerSystem / styleNotes / relationsSummary / learn*
// columns are legacy from the old chunked-learning design and are no
// longer written or read. sampleText keeps the opening excerpt.
export const novel = sqliteTable("novel", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  // 1 on the book currently open; all other books keep 0.
  isCurrent: integer("is_current").notNull().default(0),
  totalChars: integer("total_chars").notNull(),
  // Human-readable note of how learning covered the text, e.g.
  // "全文共 X 字，分 N 块逐块学习，已完整学完全文。".
  sampleNote: text("sample_note").notNull(),
  sampleText: text("sample_text").notNull(),
  // The complete imported text, learned chunk by chunk.
  fullText: text("full_text").notNull().default(""),
  // 1 when full_text is non-empty (migration 0027 backfills; imports
  // maintain it). Lets every non-generation action know a book has
  // its text WITHOUT reading the multi-MB full_text column — the old
  // select() on novel dragged every book's whole text into getState,
  // listMessages, book switching and every other action.
  hasFullText: integer("has_full_text").notNull().default(0),
  // Chunked-learning progress: total chunks and chunks extracted so far.
  // learnPartials holds the JSON array of per-chunk extraction results
  // until finishLearning merges them into the profile.
  learnTotal: integer("learn_total").notNull().default(0),
  learnDone: integer("learn_done").notNull().default(0),
  learnPartials: text("learn_partials").notNull().default("[]"),
  // Whether the lightweight name extraction has run for this text
  // (names only — no character cards). 0 on old rows → getState
  // backfills once on open.
  namesExtracted: integer("names_extracted").notNull().default(0),
  // Whether the extracted name list has been verified against the
  // original text by the one-off model check (rules propose
  // candidates, the model keeps only real character names, merges
  // short forms into full names, completes truncated ones). 0 on
  // rows cleaned by rules alone → getState re-cleans once on open.
  namesVerified: integer("names_verified").notNull().default(0),
  // JSON array of extracted names the user deleted in 角色管理;
  // extraction never re-adds them (also carried across re-imports).
  dismissedNames: text("dismissed_names").notNull().default("[]"),
  // This book's OWN prompt: rules the user wrote for this one novel
  // only (words to avoid, writing norms for this book). It is fed to
  // generation for THIS book alone — every book on the shelf carries
  // its own, and switching books switches the prompt with it. Empty =
  // the book runs under the shared fixed rules only. Kept across
  // re-imports of the book (it belongs to the book, not the text).
  bookPrompt: text("book_prompt").notNull().default(""),
  world: text("world").notNull().default(""),
  powerSystem: text("power_system").notNull().default(""),
  styleNotes: text("style_notes").notNull().default(""),
  relationsSummary: text("relations_summary").notNull().default(""),
  status: text("status", { enum: ["learning", "ready", "failed"] })
    .notNull()
    .default("ready"),
  error: text("error"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Names only: one book's character names, extracted from that book's
// stored text by a lightweight frequency scan at import (and
// backfilled once on open for books imported before this existed).
// A name is ONLY a retrieval key into the full text — no personality,
// relations, or any other profile is stored or frozen here.
// origin='extracted' rows are replaced on re-import of THAT book;
// origin='manual' rows are names the user added by hand in 角色管理
// and survive re-imports. Deleting a name records it in that book's
// novel.dismissedNames so extraction never brings it back. Names are
// unique per book, not globally.
export const novelNames = sqliteTable(
  "novel_names",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    // The book this name belongs to (null only on pre-bookshelf rows
    // the migration could not attribute).
    novelId: integer("novel_id"),
    name: text("name").notNull(),
    origin: text("origin", { enum: ["extracted", "manual"] })
      .notNull()
      .default("extracted"),
    // Occurrences in the source text at extraction time (0 for manual).
    freq: integer("freq").notNull().default(0),
    // The user's own per-name setting note, written by long-pressing
    // the name's chip in the 出场人物 picker. It is the ONLY setting
    // stored for an original character: when the name is picked (or
    // named in the instruction), the note enters the generation
    // context verbatim. Notes are keyed by name across re-extractions
    // — ensureNames / importNovel carry a surviving name's note onto
    // its replacement row; deleting the name drops its note with it.
    note: text("note").notNull().default(""),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => ({
    novelNameUnique: uniqueIndex("novel_names_novel_name_unique").on(
      t.novelId,
      t.name,
    ),
  }),
);

// Characters: ONLY user-added rows are used (origin='added') — a simple
// note (name / role / relations / free-text description). Original-novel
// characters are never extracted or carded; the stored full text is
// their only record, retrieved by name at generation time. Legacy
// origin='original' rows were deleted (migration 0009). The age and
// speechStyle/habits/desires/interactionStyle columns are legacy and
// unused. enabled=0 rows are excluded from generation context.
export const characters = sqliteTable("characters", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // The book this note belongs to; each book has its own added
  // characters. Null only for notes written before any book existed.
  novelId: integer("novel_id"),
  name: text("name").notNull(),
  origin: text("origin", { enum: ["original", "added"] })
    .notNull()
    .default("added"),
  role: text("role").notNull().default(""),
  age: integer("age"),
  description: text("description").notNull().default(""),
  personality: text("personality").notNull().default(""),
  // How this person actually talks and behaves in the original text —
  // extracted at learning so generation writes a living person with a
  // recognizable voice instead of reciting personality labels.
  speechStyle: text("speech_style").notNull().default(""),
  habits: text("habits").notNull().default(""),
  desires: text("desires").notNull().default(""),
  interactionStyle: text("interaction_style").notNull().default(""),
  relations: text("relations").notNull().default(""),
  enabled: integer("enabled").notNull().default(1),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// LEGACY: the 设定补充 feature was removed (2026-12-12). Existing rows
// were converted into reading_books entries (source='settings') by
// migration 0018 and the table is no longer read or written.
export const settings = sqliteTable("settings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id"),
  category: text("category").notNull().default(""),
  title: text("title").notNull(),
  content: text("content").notNull().default(""),
  enabled: integer("enabled").notNull().default(1),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Conversation turns. thread separates the two story lines completely:
// 'main' (主线剧情) and 'ntr' (NTR扩展) never share history or context,
// and novelId separates books the same way: each book keeps its own
// conversations and history. review holds the 去AI化说明 — what the deslop step changed in expression,
// instruction, plus the branch anchor — for assistant turns produced
// by the staged generation pipeline (older turns hold the former
// audit result in the same column); null for user turns and for
// turns written before the pipeline existed. archiveId marks turns archived by the top-bar「+」
// restart: they leave the live conversation (listMessages and the
// generation context only read archiveId-null turns) and stay readable
// in 历史记录 under their thread_archives group until the user deletes
// that group.
export const messages = sqliteTable("messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id"),
  thread: text("thread", { enum: ["main", "ntr"] }).notNull(),
  role: text("role", { enum: ["user", "assistant"] }).notNull(),
  content: text("content").notNull(),
  review: text("review"),
  archiveId: integer("archive_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One standalone book on the 阅读 shelf that is NOT a conversation
// turn: content the user added locally (paste / .txt upload,
// source='local'), or a former 设定补充 entry converted by migration
// 0018 so nothing was lost when that feature was removed
// (source='settings'). Generated 篇 are not stored here — they stay
// live conversation turns and the shelf reads them from messages.
// A local book belongs to one imported novel (novelId) and one
// thread (its continuations run that thread's pipeline and context).
// segments is a JSON array of {start, kind, at} boundaries inside
// content, same shape the reader uses for generated books: the
// first segment is the added text itself, each continuation appends
// one more. Continuations append to content directly; there is no
// undo snapshot for them (the reader has no 撤回).
export const readingBooks = sqliteTable("reading_books", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id"),
  title: text("title").notNull(),
  content: text("content").notNull().default(""),
  thread: text("thread", { enum: ["main", "ntr"] })
    .notNull()
    .default("main"),
  source: text("source", { enum: ["local", "settings"] })
    .notNull()
    .default("local"),
  segments: text("segments").notNull().default("[]"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One archived conversation: every live turn of one book + one thread
// at the moment the user tapped「+」to restart that thread. The turns
// themselves stay in messages with archiveId pointing here; the group
// carries the book, the thread and the archive time that 历史记录
// groups by.
export const threadArchives = sqliteTable("thread_archives", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id"),
  thread: text("thread", { enum: ["main", "ntr"] }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One in-flight generation. The client drives the minimal pipeline step
// by step (write → polish → finish) so it can show which creation-team
// step is running; each step is one action call and intermediate text
// lives here until finishGeneration copies the final text into messages
// and deletes the run. The plan column is legacy (the planner step was
// removed; the writer fixes the anchor).
export const genRuns = sqliteTable("gen_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // The book this run generates for, fixed at startGeneration time so
  // a mid-run book switch can never make it retrieve from another book.
  novelId: integer("novel_id"),
  thread: text("thread", { enum: ["main", "ntr"] }).notNull(),
  instruction: text("instruction").notNull(),
  // Optional user-given timeline branch point (原剧情某事件/阶段之后).
  // Empty = the planner infers the most fitting original-plot stage.
  branchPoint: text("branch_point").notNull().default(""),
  // The branch anchor in force for this run (user-given or writer-
  // inferred), recorded by the write step; the polish note states it.
  // Everything before the anchor must match the original plot;
  // after it the story is a branch extension.
  anchor: text("anchor").notNull().default(""),
  // JSON array of validated NTR participant names (empty for main).
  participantNames: text("participant_names").notNull().default("[]"),
  // JSON array of the characters ON STAGE for this run, computed by
  // startGeneration and scoped by whether the user directed the
  // run: directed runs (any typed instruction/direction) carry only
  // picked names + names the user's own text names — people merely
  // appearing in the previous text are not forced in, so a
  // direction like 「别让家里人发现」 is not overridden by the
  // roster; undirected continuations (empty input box) additionally
  // sweep in known names that actually appear in the tail of the
  // text being continued. The writer and polish prompts carry it as
  // a roster so a multi-person scene is written as one: everyone on
  // stage speaks/acts and is responded to, instead of the scene
  // collapsing onto the picked pair alone. Empty when no roster
  // could be derived.
  castNames: text("cast_names").notNull().default("[]"),
  // JSON array of {label, keys} for the people on stage in the
  // current scene who have NO name in the text (e.g. "他的三个哥们"
  // never named). They cannot be found by name scan, so when the
  // scene tail shows group-presence signals, startGeneration runs
  // one small inventory call that lists each unnamed person by
  // appellation/feature (label) plus the short words prose uses to
  // pick them out (keys). The writer, beat planner and polish
  // editor get them in the roster, and the programmatic hard check
  // counts their presence by keys (or by writer-given new names),
  // so an unnamed person standing silent is counted exactly like a
  // named one and the polish step gives them their lines.
  // Empty when the scene has no unnamed people on stage.
  castExtras: text("cast_extras").notNull().default("[]"),
  // For an undirected continuation (empty input box), the one
  // concrete new beat the beat-planning step fixed BEFORE the
  // writer started, recorded by the write step so the writer and
  // the polish step keep aiming at the same new beat instead of
  // re-deciding (or falling back to replaying old text).
  beat: text("beat").notNull().default(""),
  // How the user's typed input is read this run, classified from
  // the text itself at startGeneration: 'expand' = a long, concrete
  // stretch the user wrote out (plot beats in order, dialogue,
  // specifics) — a draft to EXPAND in the user's order, enriching
  // each beat in place and stopping at the last beat the user
  // wrote, never running past their endpoint; 'direction' = a
  // short steer, read by intent along the prior text's causal
  // chain. '' on runs created before this existed (read as
  // 'direction').
  inputKind: text("input_kind").notNull().default(""),
  plan: text("plan").notNull().default(""),
  draft: text("draft").notNull().default(""),
  finalText: text("final_text").notNull().default(""),
  review: text("review").notNull().default(""),
  // Legacy: how many targeted revisions this run went through under
  // the former audit→revise pipeline. The polish step replaced that
  // loop (the rewrite step perfects the draft in one call), so the column
  // is no longer written; it stays for rows created before the change.
  reviseCount: integer("revise_count").notNull().default(0),
  // 'new' starts a fresh turn pair; 'continue' appends the finished text
  // to targetMessageId's content so the chapter stays one long text.
  mode: text("mode", { enum: ["new", "continue"] })
    .notNull()
    .default("new"),
  targetMessageId: integer("target_message_id"),
  // Continue mode against a standalone reading book (reading_books)
  // instead of a conversation turn: finishGeneration appends to that
  // row's content. Null for every conversation-targeted run.
  targetReadingBookId: integer("target_reading_book_id"),
  // The 阅读 reference the user had checked when this run started,
  // resolved server-side at startGeneration (title + tail-capped
  // content) and fed to the writer/polish editor as the basis.
  // Empty when nothing was checked.
  refText: text("ref_text").notNull().default(""),
  // Undo support: the text finishGeneration puts back into the composer
  // when this run is undone (the instruction for 'new'; the steering
  // idea for 'continue', empty for an undirected continuation), and —
  // for 'continue' — the target message's content/review BEFORE the
  // continuation was appended, so undo restores the draft exactly.
  restoreText: text("restore_text").notNull().default(""),
  // JSON object of per-step wall-clock milliseconds ({write, deslop}),
  // accumulated by each step action so finishGeneration can
  // state in the 去AI化说明 where the segment's minutes actually went
  // (2026-12-23: a 4-minute segment with no per-step record anywhere).
  stepTimings: text("step_timings").notNull().default(""),
  prevContent: text("prev_content"),
  prevReview: text("prev_review"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One undoable generation step, recorded by finishGeneration for every
// finished run of the current pipeline. kind='new': undo deletes the
// user+assistant turn pair and returns restoreText (the instruction)
// to the composer. kind='continue': undo restores the assistant
// message's content/review from prevContent/prevReview (the snapshot
// taken at startGeneration, before the continuation was appended) and
// returns restoreText (the steering idea, possibly empty). Steps stack:
// undoing the latest generation exposes the previous one. Generations
// finished before undo existed have NO step row — the client falls
// back to a confirm-then-delete-whole-turn path for those.
export const undoSteps = sqliteTable("undo_steps", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id"),
  thread: text("thread", { enum: ["main", "ntr"] }).notNull(),
  kind: text("kind", { enum: ["new", "continue"] }).notNull(),
  // The user turn of a 'new' step (null for 'continue').
  userMessageId: integer("user_message_id"),
  assistantMessageId: integer("assistant_message_id").notNull(),
  restoreText: text("restore_text").notNull().default(""),
  branchPoint: text("branch_point").notNull().default(""),
  prevContent: text("prev_content"),
  prevReview: text("prev_review"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// The rolling memory summary of one book + one thread: a compact
// digest of the thread's EARLY generated 正文 — the part that no
// longer fits the verbatim history budget in buildContext. User
// instructions and continuation directions are always carried in
// full (they are short), and the most recent 正文 is carried
// verbatim; everything older lives on ONLY here, folded in chunk by
// chunk as it falls out of the verbatim window, so a continuation
// can still connect to the whole conversation instead of just its
// tail. Coverage is recorded exactly — the JSON list of assistant
// message ids folded in, plus, for the newest folded message (the
// boundary message, whose head fell out while its tail is still
// verbatim), the char offset the summary reaches and a fingerprint
// of the text just before that offset. buildContext validates the
// coverage before trusting it: a folded message that was deleted or
// archived, or a boundary whose text changed (an undo restored an
// earlier snapshot), invalidates the summary and it is rebuilt over
// the current early text. Rows are deleted when their thread is
// archived or their book is deleted.
export const threadSummaries = sqliteTable("thread_summaries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id"),
  thread: text("thread", { enum: ["main", "ntr"] }).notNull(),
  summary: text("summary").notNull().default(""),
  // JSON array of assistant message ids folded into the summary.
  coveredIds: text("covered_ids").notNull().default("[]"),
  // The boundary message: the newest folded message, only partly
  // folded (its head). Null when no message is folded at all.
  coveredMsgId: integer("covered_msg_id"),
  // How far into the boundary message's content the summary reaches.
  coveredOffset: integer("covered_offset").notNull().default(0),
  // The ~30 chars of boundary content just before coveredOffset, so
  // a later edit/restore of that message is detected.
  coveredFingerprint: text("covered_fingerprint").notNull().default(""),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One restorable step, recorded by undoGeneration for every step it
// reverses (the 恢复 button beside 撤回）. Undo DELETES the step's
// turns, so the redo row carries everything needed to put them back
// verbatim: for kind='new', the deleted user turn's content/createdAt
// and the assistant turn's content/review/createdAt (re-inserted with
// their original timestamps so the conversation order is unchanged);
// for kind='continue', the assistant turn still exists —
// assistantMessageId names it and assistantContent/assistantReview
// hold its full pre-undo content/review, which redo writes back.
// restoreText/branchPoint/prevContent/prevReview mirror the undone
// undo_steps row so redo can re-record that undo step exactly (the
// restored generation is undoable again). Steps stack like undo's:
// redo pops the newest first, which re-applies undone generations in
// their original order. A fresh finished generation or an archive
// （顶部「+」) clears the thread's redo steps — redo only ever brings
// back what the immediately preceding undos took away.
export const redoSteps = sqliteTable("redo_steps", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id"),
  thread: text("thread", { enum: ["main", "ntr"] }).notNull(),
  kind: text("kind", { enum: ["new", "continue"] }).notNull(),
  // 'continue': the still-existing assistant turn to restore.
  // 'new': null — redo inserts fresh turns.
  assistantMessageId: integer("assistant_message_id"),
  // 'new' only: the deleted user turn, restored verbatim.
  userContent: text("user_content"),
  userCreatedAt: integer("user_created_at", { mode: "timestamp_ms" }),
  // The assistant turn's full content/review as they were just
  // before the undo (for 'continue', the continuation included).
  assistantContent: text("assistant_content").notNull().default(""),
  assistantReview: text("assistant_review"),
  assistantCreatedAt: integer("assistant_created_at", {
    mode: "timestamp_ms",
  }),
  restoreText: text("restore_text").notNull().default(""),
  branchPoint: text("branch_point").notNull().default(""),
  prevContent: text("prev_content"),
  prevReview: text("prev_review"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One pre-queued continuation round for one live assistant turn. This is
// only the loop/queue around the ordinary continuation pipeline: content
// is the exact input for that round ("" means the existing empty-input
// continuation), and the finished prose still lands through
// finishGeneration on targetMessageId, with its ordinary undo step.
// novelId + thread + targetMessageId pin the round to one book and one
// branch. beforeLength/afterLength and undoStepId are recorded when a
// round finishes, so the stored queue proves the order in which rounds
// were appended and lets a reload reconcile a finish whose final queue
// update was interrupted instead of generating the same round twice.
export const continuationRounds = sqliteTable(
  "continuation_rounds",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    novelId: integer("novel_id"),
    thread: text("thread", { enum: ["main", "ntr"] }).notNull(),
    targetMessageId: integer("target_message_id").notNull(),
    position: integer("position").notNull(),
    content: text("content").notNull().default(""),
    status: text("status", {
      enum: ["pending", "running", "paused", "failed", "done"],
    })
      .notNull()
      .default("pending"),
    // The ordinary gen_runs row while this round is being written; kept
    // after finish as the run that produced the appended text.
    runId: integer("run_id"),
    beforeLength: integer("before_length"),
    afterLength: integer("after_length"),
    undoStepId: integer("undo_step_id"),
    error: text("error").notNull().default(""),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  },
  (t) => ({
    targetPosition: index("continuation_rounds_target_position_idx").on(
      t.targetMessageId,
      t.position,
    ),
  }),
);

// One conversation in the independent 联想 page. The page has its own
// conversation list, composer and history; it never shares the story
// conversation's turns or branch switch. Book + thread remain only the
// background scope whose instruction records and story tail a round may
// read, so lists from different books or story branches never mix.
// A blank new conversation is not stored until its first round lands.
export const ideaConversations = sqliteTable(
  "idea_conversations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    novelId: integer("novel_id").notNull(),
    thread: text("thread", { enum: ["main", "ntr"] }).notNull(),
    // The first user line, shortened for the conversation list.
    title: text("title").notNull().default("联想"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => ({
    bookThreadUpdated: index("idea_conversations_book_thread_updated_idx").on(
      t.novelId,
      t.thread,
      t.updatedAt,
      t.id,
    ),
  }),
);

// One turn in a 联想 conversation: a separate AI chat beside the story
// itself, scoped exactly to one book + one branch so 主线 and NTR (and
// every other book) never share proposals or context. User rows hold what
// the user typed or tapped. Assistant rows are one of three kinds:
// 'chat' (ordinary plot discussion in content), 'instruction' (a
// detailed, directly feedable instruction segment in content), or
// 'candidates' (three next-segment directions as a JSON array of
// {title, text} in candidates). reply carries only a short side note
// when an instruction/candidates round also changed a long-term
// preference. Nothing here is story canon: generation memory still
// comes only from live messages, and a proposal enters the story
// only when the user fills it into the composer or generates it
// through the ordinary pipeline.
export const ideaMessages = sqliteTable(
  "idea_messages",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    novelId: integer("novel_id").notNull(),
    thread: text("thread", { enum: ["main", "ntr"] }).notNull(),
    // Migration 0026 assigned every pre-list turn to one conversation
    // per book + branch; new turns always carry their conversation.
    conversationId: integer("conversation_id"),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    kind: text("kind", { enum: ["chat", "instruction", "candidates"] })
      .notNull()
      .default("chat"),
    content: text("content").notNull().default(""),
    reply: text("reply").notNull().default(""),
    candidates: text("candidates").notNull().default("[]"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => ({
    bookThreadId: index("idea_messages_book_thread_id_idx").on(
      t.novelId,
      t.thread,
      t.id,
    ),
    conversationId: index("idea_messages_conversation_id_idx").on(
      t.conversationId,
      t.id,
    ),
  }),
);

// One long-term 联想 preference — the user's own standing custom
// instruction for one book + one branch, like a small personal skill:
// stated in the 联想 chat ("以后…", "每次…") or written by hand in its
// 偏好 panel, then carried into every later 联想 round for that exact
// book and branch until edited or deleted. One-off requests for a
// single segment are never stored here.
export const ideaPreferences = sqliteTable(
  "idea_preferences",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    novelId: integer("novel_id").notNull(),
    thread: text("thread", { enum: ["main", "ntr"] }).notNull(),
    content: text("content").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => ({
    bookThread: index("idea_preferences_book_thread_idx").on(
      t.novelId,
      t.thread,
      t.id,
    ),
  }),
);

// User-edited internal instruction blocks (2026-12-26: 内部指令页
// 每块可编辑保存，保存后生成实际使用编辑后版本，可恢复默认).
// One row per edited rule block, keyed by the block's stable id
// (rule-overrides.ts); no row = the built-in default text. Global,
// not per book — the fixed rules are shared by every book (the
// per-book prompt stays on novel.book_prompt). Generation loads
// these at the start of every step and resolves each block through
// them, so an edit takes effect on the next generation; deleting
// the row restores the default.
export const ruleOverrides = sqliteTable("rule_overrides", {
  id: text("id").primaryKey(),
  body: text("body").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Optional deslop versions (2026-12-29, user: 内容生成后可以选择
// 去ai化可以不去，不去直接显示出来）. Generation now lands the
// writer's draft immediately; deslop runs only when the user taps
// 「去AI化」 under one section. One row per section that has been
// through that choice (or, for 联想， per output recorded at
// generation time with its round context): scope+targetId+
// sectionIndex locate the section — a conversation turn's Nth
// section (messages), a standalone 阅读 book's Nth segment
// (reading_books), or a 联想 output (idea_messages; sectionIndex
// is the candidate index, -1 for the instruction/chat content).
// originalText is the pre-deslop text exactly as shown,
// desloppedText the Studio 07 result ('' until it has run), and
// showing says which one the stored content currently carries —
// 「恢复原文」/「去AI化」 toggle between the two stored texts with
// no extra model call, so neither version is ever lost and later
// continuations read whichever version is showing. context is a
// JSON bag of round facts a later deslop needs （联想 scale verdict
// / continuity anchor / insert pacing / protected wording).
export const deslopVersions = sqliteTable(
  "deslop_versions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    scope: text("scope", {
      enum: ["message", "reading_book", "idea"],
    }).notNull(),
    targetId: integer("target_id").notNull(),
    sectionIndex: integer("section_index").notNull().default(0),
    novelId: integer("novel_id"),
    thread: text("thread", { enum: ["main", "ntr"] }),
    originalText: text("original_text").notNull().default(""),
    desloppedText: text("deslopped_text").notNull().default(""),
    showing: text("showing", { enum: ["original", "deslopped"] })
      .notNull()
      .default("original"),
    review: text("review").notNull().default(""),
    context: text("context").notNull().default(""),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => ({
    target: uniqueIndex("deslop_versions_target_idx").on(
      t.scope,
      t.targetId,
      t.sectionIndex,
    ),
  }),
);
