/**
 * Session domain types — projects, sessions, and messages persisted in SQLite.
 */
import type {
  PermissionMode,
  SessionStatus,
  EffortLevel,
  ContextSnapshot,
  SubagentSnapshot,
  SubagentTranscriptBlock,
  PlanUpdateEvent,
  TurnFileEntry,
  TurnUsageRecord,
} from "./runtime.js";

/** A single todo item (mirrors the renderer's TodoItem; kept here so the
 *  persisted Session row is typed on both sides of the IPC boundary). */
export interface SessionTodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority: "high" | "medium" | "low";
}

/** Plan-mode draft snapshot persisted with the session. Same shape as
 *  PlanDraft in the renderer store and PlanUpdateEvent's payload. */
export interface SessionPlanDraft {
  plan: string;
  phase: PlanUpdateEvent["phase"];
}

/** A user-placed bookmark on a chat message (message-level anchor). The
 *  excerpt is the text the user had selected when adding the bookmark —
 *  display-only, used to recognize the entry in lists; jump targeting goes
 *  through `messageId` alone. Bookmarks whose message was later removed
 *  (edit-resend truncation / compact) are kept and shown as stale until the
 *  user deletes them. */
export interface SessionBookmark {
  id: string;
  messageId: string;
  excerpt: string;
  /** User-defined display name (rename). null/empty = lists show the
   *  excerpt instead. `excerpt` itself is NEVER rewritten by a rename — it
   *  stays the whitespace-normalized anchor the jump uses to re-find the
   *  selected text in the rendered DOM for the precise highlight. */
  title: string | null;
  role: "user" | "assistant";
  createdAt: number;
}

export interface Project {
  id: string;
  name: string;
  /** Absolute filesystem path that claude will use as cwd. */
  path: string;
  /** Soft-delete flag: archived projects are hidden from the main tree and
   *  live in the "archived" section; they can be restored or hard-deleted. */
  archived: boolean;
  /** Optional user-assigned group name. Projects sharing the same non-null
   *  group are clustered under a collapsible group header in the left bar's
   *  "grouped" view. null/undefined in the flat view or when ungrouped. */
  group?: string | null;
  /** User-reorderable position within the left bar. Lower sorts first;
   *  created_at is the tiebreaker for projects with equal sort_order (e.g.
   *  pre-migration rows, which all default to 0). New projects are appended
   *  with MAX(sort_order)+1 so they land at the end. */
  sortOrder: number;
  /** Pin timestamp (ms epoch) when the user pinned this project to the top of
   *  the left bar; null = not pinned. Pinned projects leave the flat list /
   *  their group and render in a dedicated pinned section above the tree
   *  (most recent pin first) until unpinned — mirroring sessions' pinnedAt.
   *  sort_order is NOT touched by pinning, so unpinning returns the project
   *  to its drag-order position. */
  pinnedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface Session {
  id: string;
  projectId: string;
  /** The provider powering this session. Defaults to "claude-sdk". */
  providerId: string;
  /** claude's own session id, used for `--resume`. Null until first turn. */
  claudeSessionId: string | null;
  /** Session role: "chat" = a normal session shown in the left-bar list;
   *  "side" = a side-chat Q&A session (right-panel ask tab). Side sessions
   *  are excluded from every list/search/reuse query and are managed only by
   *  the side-chat panel, keyed by their parent session. "orch-worker" = an
   *  orchestration worker sub-session (parentSessionId = coordinator); like
   *  side sessions it is invisible to every list and is managed only by the
   *  orchestrator (DAG panel). "automation" = one run of a scheduled
   *  automation task (parentSessionId = null; the owning task is referenced
   *  by automationId) — created directly by the automation scheduler in
   *  main, invisible to every list/search query, surfaced only inside the
   *  automation page's run history. "terminal" = a live PTY session running
   *  the user's own Claude CLI in interactive TTY mode (TerminalSessionPane)
   *  — visible in the normal lists like chat, but with NO message stream:
   *  the transcript lives inside the terminal; only a serialized scrollback
   *  snapshot is persisted for restart restore. claudeSessionId holds the
   *  pre-generated CLI session UUID so a restart can `claude --resume` it. */
  kind: "chat" | "side" | "orch-worker" | "automation" | "terminal" | "bot" | "bot-worker";
  /** For side/orch-worker/bot-worker sessions: the id of the parent session this
   *  subordinate thread belongs to. Null for main sessions; set back to null
   *  when the parent is deleted (the subordinate itself is kept). */
  parentSessionId: string | null;
  /** True when a side chat (kind="side") was forked with a cloned parent
   *  model transcript so it carries the parent session's conversation context.
   *  Undefined/false for fresh shells or providers without transcript cloning. */
  hasParentContext?: boolean;
  /** Owning automation task (kind="automation" only). Null elsewhere. Kept
   *  denormalized on the session row so the automation page can list a
   *  task's runs with one indexed query. */
  automationId?: string | null;
  /** Owning Bot id for `kind="bot"` coordinator chats and `kind="bot-worker"`
   *  dispatched worktree sessions. Null/undefined for regular sessions. */
  botId?: string | null;
  /** Role of a Bot-owned session ("home" | "chat" | "channel" | "worker" | "delegated" | "tidy" | "look-around" | "routine" | "init"). */
  botRole?: "home" | "chat" | "channel" | "worker" | "delegated" | "tidy" | "look-around" | "routine" | "init" | null;
  /** Optional BotItem id linked to this worker/chat session. */
  botItemId?: string | null;
  /** External IM channel source when woken by a connector (e.g. "dingtalk"). */
  channelSource?: string | null;
  /** External IM conversation/thread id for channel-linked bot sessions. */
  channelExternalId?: string | null;
  title: string;
  status: SessionStatus;
  /** Model alias or full name ("default" = let claude pick). → --model. */
  model: string;
  /** Reasoning effort ("default" = don't pass --effort). → --effort. */
  effort: EffortLevel;
  permissionMode: PermissionMode;
  /** Id of the user's custom-model config bound to this session (null = use
   *  built-in credential discovery). Set when the user picks a custom model
   *  in the composer; persisted so a resumed session keeps its endpoint. */
  customModelId: string | null;
  /** Antigravity account profile id bound to this session (null/undefined =
   *  follow the global active Antigravity account). Persisted so different
   *  sessions can stay on different Antigravity accounts independently. */
  antigravityAccountId?: string | null;
  /** Soft-delete flag: archived sessions are hidden from the main tree and
   *  live in the "archived" section; they can be restored or hard-deleted. */
  archived: boolean;
  /** Pin timestamp (ms epoch) when the user pinned this session to the top of
   *  its project's session list; null = not pinned. Pinned sessions sort above
   *  unpinned ones (most recent pin first) within their project only. */
  pinnedAt: number | null;
  /** Normalized ContextSnapshot from the most recent token-usage.updated
   *  event, serialized as JSON. Null for sessions that never saw a turn. */
  contextSnapshot: ContextSnapshot | null;
  /** Capsule state persisted so the top-right status pill reloads on
   *  session reopen. Each is null for sessions that never produced the
   *  corresponding activity. JSON-serialized in the DB. */
  todos: SessionTodoItem[] | null;
  subagents: SubagentSnapshot[] | null;
  planDraft: SessionPlanDraft | null;
  /** Per-turn token/cost breakdown, appended at each turn-end. Survives
   *  restart so the context-stats history popover shows all turns. */
  usageHistory: TurnUsageRecord[] | null;
  /** Files touched by the most recent turn (persisted so the "本轮修改" card
   *  survives a session reopen). Null for sessions that never saw a file edit.
   *  Cleared (set to null) after a rewind. JSON-serialized in the DB. */
  turnFiles: TurnFileEntry[] | null;
  /** Working environment of this session's turns. "worktree" = turns run in
   *  an isolated git worktree instead of the project root, so parallel
   *  sessions never stomp on each other's working tree. Recorded as INTENT at
   *  session creation; the worktree is materialized (and `worktreePath`
   *  backfilled) when the first turn is sent. Undefined (= "local") for all
   *  pre-existing rows. */
  envMode?: "local" | "worktree";
  /** Worktree FORM, only read while envMode="worktree" and un-materialized:
   *  "branch" materializes the worktree on a generated `mcode/*` branch
   *  (commits are named and durable — real feature work), "detached" (the
   *  default, also NULL/absent) materializes the classic detached checkout
   *  (experimental verification; merge-back then discard). Pure intent — once
   *  materialized the form is self-evident from the checkout itself, and this
   *  field stops mattering. */
  wtStyle?: "detached" | "branch" | null;
  /** Absolute path of this session's worktree once materialized. Null while
   *  still intent-only and for local sessions forever. Persisted so a
   *  restarted app keeps routing the session's turns into the worktree. */
  worktreePath?: string | null;
  /** User-placed message bookmarks (persisted so the capsule + timeline
   *  markers survive a session reopen). Null for sessions with no bookmarks.
   *  JSON-serialized in the DB. */
  bookmarks: SessionBookmark[] | null;
  /** Final subagent transcripts of the most recent turn, keyed by the
   *  spawning Task tool_use id (same keys as SubagentSnapshot.toolUseId).
   *  Persisted so the side-panel subagent viewer still works after a session
   *  reopen; cleared when a new turn starts (mirrors the roster cycle).
   *  Null for sessions that never ran subagents. JSON-serialized in the DB. */
  subagentTranscripts: Record<string, SubagentTranscriptBlock[]> | null;
  createdAt: number;
  updatedAt: number;
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  /** Content stored as JSON: text blocks, tool_use, tool_result, etc. */
  content: unknown;
  createdAt: number;
}

/** Input to start a new session turn. */
export interface TurnInput {
  sessionId: string;
  prompt: string;
  /** File paths attached via @file references. */
  attachments?: string[];
}

/** A user's decision on an approval request. */
export interface ApprovalDecision {
  sessionId: string;
  requestId: string;
  granted: boolean;
  /** If true, remember the decision for this tool type this session. */
  always?: boolean;
}
