/**
 * Side chat panel — the right panel's "quick ask" tab.
 *
 * A side chat is a full hidden session (kind="side") parented to the ACTIVE
 * main session: it streams, approves tools and runs turns fully concurrent
 * with its parent (RuntimeManager keys everything by sessionId), never
 * appears in the left-bar lists, and its history survives restarts. One main
 * session can own many side chats — this panel lists them per parent and
 * hosts one at a time in a reused ChatPane.
 *
 * The list ALSO surfaces the main session's live SUBAGENTS (Task-tool
 * children) above the side-chat list: running first, finished ones kept for
 * review until the next turn. Clicking one opens a read-only transcript view
 * (no composer — the subagent is driven by the model, not the user) fed by
 * the `subagent.transcript` event channel.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Session } from "@contracts/session";
import type { SubagentSnapshot, SubagentTranscriptBlock } from "@contracts/runtime";
import { cn } from "@renderer/lib/cn.js";
import { copyText } from "@renderer/lib/clipboard.js";
import { fmtTokens } from "@renderer/lib/contextWindow.js";
import { flattenFileCitations } from "@renderer/lib/fileCitation.js";
import { isElectron } from "@renderer/lib/platform.js";
import { formatRelativeTime } from "@renderer/lib/time.js";
import {
  IconArrowLeft,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconCopy,
  IconGitFork,
  IconLoader2,
  IconMessages,
  IconPlus,
  IconTrash,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import {
  useSessionStore,
  type Block,
  type ChatMessage,
  type TurnMeta,
} from "@renderer/stores/sessionStore.js";
import { ConfirmDialog } from "@renderer/components/ui/index.js";
import { ChatPane } from "@renderer/components/chat/ChatPane.js";
import { MessageBlocks, TurnPanel } from "./MessageBlocks.js";
import { RenderErrorBoundary } from "./RenderErrorBoundary.js";
import { SUBAGENT_STATUS_META, fmtUsage } from "./activityShared.js";

export function SideChatPanel() {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const sideChats = useSessionStore((s) =>
    s.activeSessionId ? s.sideChatsByParent[s.activeSessionId] : undefined,
  );
  const activeSideChatId = useSessionStore((s) => s.activeSideChatId);
  const subagents = useSessionStore((s) =>
    s.activeSessionId ? s.subagentsBySession[s.activeSessionId] : undefined,
  );
  const hydrateSideChats = useSessionStore((s) => s.hydrateSideChats);
  const createSideChat = useSessionStore((s) => s.createSideChat);
  const selectSideChat = useSessionStore((s) => s.selectSideChat);
  const closeSideChatView = useSessionStore((s) => s.closeSideChatView);
  const openTab = useSessionStore((s) => s.openTab);
  // The subagent whose read-only transcript is open (by taskId). Local state:
  // leaving the tab or switching the parent session falls back to the list —
  // derived, so a roster rebuild that drops the id also resets the view.
  const [viewSubagentTaskId, setViewSubagentTaskId] = useState<string | null>(null);
  useEffect(() => {
    setViewSubagentTaskId(null);
  }, [activeSessionId]);
  // One-shot open request from OUTSIDE the panel (the activity console's
  // subagent row): enter the requested view when it belongs to the current
  // parent, then drain the request either way (chatFileQueue hand-off
  // pattern). The panel mounts on tab switch — its first effect run consumes
  // whatever request opened it.
  const pendingSubagentView = useSessionStore((s) => s.pendingSubagentView);
  const clearPendingSubagentView = useSessionStore((s) => s.clearPendingSubagentView);
  useEffect(() => {
    if (!pendingSubagentView) return;
    if (pendingSubagentView.sessionId === activeSessionId) {
      setViewSubagentTaskId(pendingSubagentView.taskId);
    }
    clearPendingSubagentView();
  }, [pendingSubagentView, activeSessionId, clearPendingSubagentView]);
  const viewedSubagent = viewSubagentTaskId
    ? subagents?.find((a) => a.taskId === viewSubagentTaskId)
    : undefined;

  // Parent row lookup (title + liveness) spans the active window + pinned
  // bucket — a pinned main session still owns its side chats.
  const mainSessions = useSessionStore((s) => s.sessionsByProject[s.activeProjectId ?? ""]);
  const pinnedSessions = useSessionStore((s) => s.pinnedSessions);
  const parentRow = useMemo(
    () =>
      activeSessionId
        ? mainSessions?.find((x) => x.id === activeSessionId) ??
          pinnedSessions.find((x) => x.id === activeSessionId)
        : undefined,
    [activeSessionId, mainSessions, pinnedSessions],
  );
  const parentProjectId = parentRow?.projectId ?? null;
  const parentProjectPath = useSessionStore((s) => {
    const pid = parentProjectId ?? s.activeProjectId;
    return pid ? (s.projects.find((p) => p.id === pid)?.path ?? null) : null;
  });
  const effectiveProjectPath = parentRow?.worktreePath ?? parentProjectPath;

  // Hydrate the active parent's list (covers first open + main-session
  // switches; the fetch itself is cheap and idempotent).
  useEffect(() => {
    if (activeSessionId) void hydrateSideChats(activeSessionId);
  }, [activeSessionId, hydrateSideChats]);

  if (viewedSubagent && activeSessionId) {
    return (
      <SubagentView
        key={viewedSubagent.taskId}
        agent={viewedSubagent}
        sessionId={activeSessionId}
        projectPath={effectiveProjectPath}
        onBack={() => setViewSubagentTaskId(null)}
      />
    );
  }

  // The chat view only applies when the active side chat belongs to the
  // CURRENT parent — after a main-session switch the stale id falls back to
  // the list view (derived, so no reset effect is needed).
  const activeSide = activeSideChatId
    ? sideChats?.find((x) => x.id === activeSideChatId)
    : undefined;
  const view: "list" | "chat" = activeSide ? "chat" : "list";

  if (view === "chat" && activeSide) {
    return <SideChatView session={activeSide} parentRow={parentRow} />;
  }
  return (
    <SideChatListView
      hasMainSession={!!activeSessionId}
      parentTitle={parentRow?.title}
      sideChats={sideChats}
      subagents={subagents}
      onOpenSubagent={setViewSubagentTaskId}
      onCreate={() => void createSideChat()}
      onOpen={(id) => void selectSideChat(id)}
    />
  );
}

/* ── List view ── */

function SideChatListView({
  hasMainSession,
  parentTitle,
  sideChats,
  subagents,
  onOpenSubagent,
  onCreate,
  onOpen,
}: {
  hasMainSession: boolean;
  parentTitle?: string;
  sideChats: ReadonlyArray<Session> | undefined;
  subagents: ReadonlyArray<SubagentSnapshot> | undefined;
  onOpenSubagent: (taskId: string) => void;
  onCreate: () => void;
  onOpen: (id: string) => void;
}) {
  const { t } = useI18n();
  const deleteSession = useSessionStore((s) => s.deleteSession);
  // Row awaiting delete confirmation — held so the dialog can show the
  // row's display title (placeholder resolved) while it's open.
  const [pendingDelete, setPendingDelete] = useState<Session | null>(null);
  // Running first (stable sort keeps arrival order within each group) — the
  // live ones are what the user wants to check; finished ones stay reviewable
  // below until the next turn clears the roster.
  const orderedSubagents = useMemo(
    () =>
      subagents
        ? [...subagents].sort(
            (a, b) =>
              (a.status === "running" ? 0 : 1) - (b.status === "running" ? 0 : 1),
          )
        : undefined,
    [subagents],
  );
  return (
    <div className="flex h-full flex-col">
      {/* Header: owning main session + the create button. */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-edge bg-surface px-2.5">
        <IconMessages size={14} className="shrink-0 text-accent" />
        <div className="min-w-0 flex-1 truncate text-xs text-content-muted">
          {hasMainSession ? (parentTitle ?? "") : t("sideChat.noMainSession")}
        </div>
        <button
          type="button"
          disabled={!hasMainSession}
          onClick={onCreate}
          title={t("sideChat.newChat")}
          className={cn(
            "flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors",
            hasMainSession
              ? "bg-accent/15 text-accent hover:bg-accent/25"
              : "cursor-not-allowed bg-accent/5 text-content-subtle opacity-50",
          )}
        >
          <IconPlus size={14} />
        </button>
      </div>

      {/* List body. */}
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {/* Live subagents (model-initiated Task children) — read-only
            transcripts behind each row. */}
        {orderedSubagents && orderedSubagents.length > 0 && (
          <div className="mb-2">
            <div className="px-2 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-wide text-content-subtle">
              {t("sideChat.subagentsSection")}
            </div>
            <ul className="space-y-0.5">
              {orderedSubagents.map((a) => (
                <SubagentRow key={a.taskId} agent={a} onOpen={() => onOpenSubagent(a.taskId)} />
              ))}
            </ul>
          </div>
        )}
        {sideChats === undefined ? (
          <p className="px-2 py-4 text-xs text-content-subtle">{t("sideChat.loading")}</p>
        ) : sideChats.length === 0 && !(orderedSubagents && orderedSubagents.length > 0) ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <IconMessages size={22} className="text-content-subtle" />
            <p className="text-xs font-medium text-content-muted">{t("sideChat.emptyTitle")}</p>
            <p className="text-[11px] leading-relaxed text-content-subtle">{t("sideChat.emptyHint")}</p>
          </div>
        ) : (
          <ul className="space-y-0.5">
            {sideChats.map((s) => (
              <SideChatRow key={s.id} session={s} onOpen={onOpen} onDelete={setPendingDelete} />
            ))}
          </ul>
        )}
      </div>

      {/* Delete confirmation — hard-deletes the side chat (messages cascade
          in the DB); the row leaves the list via applySessionDeletedState. */}
      <ConfirmDialog
        open={pendingDelete != null}
        danger
        title={t("sideChat.deleteChat")}
        description={t("sideChat.deleteChatDesc", {
          title: pendingDelete ? displayTitle(pendingDelete, t("sideChat.titlePlaceholder")) : "",
        })}
        confirmText={t("common.delete")}
        onOpenChange={(open) => { if (!open) setPendingDelete(null); }}
        onConfirm={() => {
          if (pendingDelete) void deleteSession(pendingDelete.id);
        }}
      />
    </div>
  );
}

function SubagentRow({
  agent,
  onOpen,
}: {
  agent: SubagentSnapshot;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const running = agent.status === "running";
  const usage = fmtUsage(agent);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        title={agent.description}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-surface-hover"
      >
        <span
          className={cn(
            "h-1.5 w-1.5 shrink-0 rounded-full",
            running
              ? "animate-pulse bg-accent"
              : agent.status === "completed"
                ? "bg-accent/50"
                : agent.status === "failed" || agent.status === "killed"
                  ? "bg-danger/70"
                  : "bg-content-subtle/40",
          )}
        />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            {agent.subagentType && (
              <span className="shrink-0 rounded bg-info/20 px-1 text-[9px] font-medium uppercase tracking-wide text-info">
                {agent.subagentType}
              </span>
            )}
            <span className="min-w-0 flex-1 truncate text-xs text-content">
              {agent.description || t("sideChat.titlePlaceholder")}
            </span>
          </span>
          {(agent.lastToolName || usage) && (
            <span className="mt-0.5 block truncate text-[10px] text-content-subtle">
              {[agent.lastToolName, usage].filter(Boolean).join(" · ")}
            </span>
          )}
        </span>
      </button>
    </li>
  );
}

/** Row/view title with the "Quick ask" placeholder resolved to the locale
 *  label — the raw placeholder (the DB-side sentinel for "never used") must
 *  never reach the UI. */
function displayTitle(session: Session, placeholder: string): string {
  return session.title === "Quick ask" ? placeholder : session.title;
}

function SideChatRow({
  session,
  onOpen,
  onDelete,
}: {
  session: Session;
  onOpen: (id: string) => void;
  onDelete: (session: Session) => void;
}) {
  const { t } = useI18n();
  const running = useSessionStore((s) => !!s.runningBySession[session.id]);
  return (
    // The li is the hover surface; the open action and the delete action are
    // sibling buttons (a button inside a button is invalid HTML). The delete
    // affordance appears on hover, LeftBar row style, and is gated while the
    // chat's turn is running — deleting mid-stream would orphan the runtime.
    <li className="group flex items-center rounded-md pr-0.5 transition-colors hover:bg-surface-hover">
      <button
        type="button"
        onClick={() => onOpen(session.id)}
        className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left"
      >
        <span
          className={cn(
            "h-1.5 w-1.5 shrink-0 rounded-full",
            running ? "animate-pulse bg-accent" : "bg-content-subtle/40",
          )}
          title={session.title}
        />
        <span className="min-w-0 flex-1 truncate text-xs text-content">
          {displayTitle(session, t("sideChat.titlePlaceholder"))}
        </span>
        {session.hasParentContext && (
          <span
            title={t("sideChat.parentContextHint")}
            className="inline-flex shrink-0 items-center text-accent/80"
          >
            <IconGitFork size={11} />
          </span>
        )}
        <span className="shrink-0 text-[10px] text-content-subtle">
          {formatRelativeTime(session.createdAt)}
        </span>
      </button>
      <button
        type="button"
        disabled={running}
        onClick={() => onDelete(session)}
        title={running ? undefined : t("sideChat.deleteChat")}
        className={cn(
          "flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-content-subtle transition-all",
          "hover:bg-surface-hover hover:text-danger focus-visible:opacity-100",
          "opacity-0 group-hover:opacity-100",
          running && "pointer-events-none opacity-0",
        )}
      >
        <IconTrash size={13} />
      </button>
    </li>
  );
}

/* ── Subagent read-only transcript view ── */

/** SubagentTranscriptBlock → renderer Block. The contracts type mirrors the
 *  renderer's Block members field-for-field — the explicit mapping (rather
 *  than a cast) keeps the drift surface visible and the strict style. */
function mapTranscriptBlock(b: SubagentTranscriptBlock): Block {
  if (b.kind === "text") return { kind: "text", text: b.text };
  if (b.kind === "thinking") return { kind: "thinking", text: b.text };
  return {
    kind: "tool_use",
    toolCallId: b.toolCallId,
    toolName: b.toolName,
    input: b.input,
    status: b.status,
    ...(b.result !== undefined ? { result: b.result } : {}),
  };
}

const SUBAGENT_PROMPT_VISIBLE_LINES = 5;

/** Bookkeeping tools that belong to the process ledger but must not anchor the
 *  process/reply split (mirrors ChatPane's META_TOOL_NAMES). */
const SUBAGENT_META_TOOL_NAMES = new Set(["TaskUpdate", "TaskCreate", "TodoWrite"]);

function isSubagentMetaTool(b: Block): boolean {
  return b.kind === "tool_use" && SUBAGENT_META_TOOL_NAMES.has(b.toolName);
}

/** Format a duration (ms) identically to ChatPane's TurnFooterMeta:
 *  < 1s → "<1s", < 60s → "12.3s", < 60m → "1m 23s", else → "1h 05m". */
function fmtSubagentDuration(ms: number): string {
  if (ms < 1000) return "<1s";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return `${m}m ${String(s).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${h}h ${String(mm).padStart(2, "0")}m`;
}

/** Partition a subagent's chronological transcript blocks into the process
 *  ledger (`panelBlocks` → TurnPanel) and the visible reply (`replyBlocks` →
 *  MessageBlocks below TurnPanel), matching ChatPane's main-session turn
 *  layout for both running and completed turns. */
function splitSubagentBlocks(
  blocks: Block[],
  running: boolean,
  errorText?: string,
): { panelBlocks: Block[]; replyBlocks: Block[] } {
  const panelBlocks: Block[] = [];
  const replyBlocks: Block[] = [];

  if (!running) {
    // Completed turn: mirrors ChatPane's groupMessagesForRender — everything up
    // to and including the last real tool call, plus any thinking or meta-tool
    // blocks, folds into TurnPanel; everything after stays visible below.
    let lastToolIdx = -1;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.kind === "tool_use" && !isSubagentMetaTool(b)) {
        lastToolIdx = i;
      }
    }
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.kind === "thinking" || i <= lastToolIdx || isSubagentMetaTool(b)) {
        panelBlocks.push(b);
      } else {
        replyBlocks.push(b);
      }
    }
  } else {
    // Running turn: mirrors ChatPane's wrapLiveSpine — procedural steps and
    // short intermediate narration stay inside the live ledger card, while
    // pure-text streams or long/multiline trailing reply prose render below
    // so they are never clipped by the bounded process viewport.
    let lastProcIdx = -1;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.kind === "thinking" || b.kind === "tool_use") {
        lastProcIdx = i;
      }
    }
    if (lastProcIdx < 0) {
      replyBlocks.push(...blocks);
    } else {
      let trailingTextLen = 0;
      let trailingMultiline = false;
      for (let i = lastProcIdx + 1; i < blocks.length; i++) {
        const b = blocks[i];
        if (b.kind === "text") {
          const trimmed = b.text.trim();
          trailingTextLen += trimmed.length;
          if (!trailingMultiline && trimmed.includes("\n")) trailingMultiline = true;
        }
      }
      const peelTrailing = trailingMultiline || trailingTextLen > 160;
      if (peelTrailing) {
        for (let i = 0; i < blocks.length; i++) {
          if (i <= lastProcIdx) panelBlocks.push(blocks[i]);
          else replyBlocks.push(blocks[i]);
        }
      } else {
        panelBlocks.push(...blocks);
      }
    }
  }

  if (errorText && !replyBlocks.some((b) => b.kind === "error")) {
    replyBlocks.push({ kind: "error", message: errorText });
  }

  return { panelBlocks, replyBlocks };
}

/** Flatten blocks into plain clipboard text (mirrors ChatPane's blocksToText). */
function blocksToPlainText(blocks: ReadonlyArray<Block>): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.kind === "text") {
      out.push(flattenFileCitations(b.text));
    } else if (b.kind === "thinking") {
      const trimmed = flattenFileCitations(b.text).trim();
      if (trimmed) out.push(`> ${trimmed.replace(/\n/g, "\n> ")}`);
    }
  }
  return out.join("\n\n").trim();
}

function SubagentCopyButton({ text, labeled = false }: { text: string; labeled?: boolean }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const onCopy = useCallback(async () => {
    const ok = await copyText(text);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
    }, 1500);
  }, [text]);

  if (labeled) {
    return (
      <button
        type="button"
        onClick={() => void onCopy()}
        title={copied ? t("common.copied") : t("common.copy")}
        aria-label={copied ? t("common.copied") : t("common.copy")}
        className={cn(
          "inline-flex items-center justify-center rounded-md transition-colors hover:bg-surface-hover",
          copied ? "text-accent" : "text-content-subtle hover:text-content",
          isElectron ? "h-6 gap-1 px-1.5 text-[11.5px]" : "h-7 w-7 active:bg-surface-hover",
        )}
      >
        {copied ? (
          <IconCheck size={isElectron ? 13.5 : 14} />
        ) : (
          <IconCopy size={isElectron ? 13.5 : 14} />
        )}
        {isElectron && <span>{copied ? t("common.copied") : t("common.copy")}</span>}
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => void onCopy()}
      title={copied ? t("common.copied") : t("common.copy")}
      aria-label={copied ? t("common.copied") : t("common.copy")}
      className={cn(
        "inline-flex items-center justify-center rounded text-[10px] transition-colors hover:bg-surface-hover",
        copied ? "text-accent" : "text-content-subtle hover:text-content-muted",
        isElectron ? "px-1 py-0.5" : "h-7 w-7 active:bg-surface-hover",
      )}
    >
      {copied ? <IconCheck size={isElectron ? 12 : 14} /> : <IconCopy size={isElectron ? 12 : 14} />}
    </button>
  );
}

/** Fallback lookup for historical subagents persisted before SubagentSnapshot.prompt
 *  existed: locates the originating Task/Agent tool_use block in the parent
 *  session's message stream and reads its `prompt` (or `task`) input. */
function findPromptInMessages(
  messages: ReadonlyArray<ChatMessage> | undefined,
  toolUseId: string | undefined,
): string | undefined {
  if (!messages || !toolUseId) return undefined;
  const hashIdx = toolUseId.indexOf("#");
  const baseId = hashIdx >= 0 ? toolUseId.slice(0, hashIdx) : toolUseId;
  const batchIdx = hashIdx >= 0 ? Number(toolUseId.slice(hashIdx + 1)) : -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    for (const b of messages[i].blocks) {
      if (b.kind !== "tool_use" || b.toolCallId !== baseId) continue;
      const input = b.input;
      if (!input || typeof input !== "object") continue;
      const rec = input as Record<string, unknown>;
      if (batchIdx >= 0 && Array.isArray(rec.tasks)) {
        const item = rec.tasks[batchIdx] as Record<string, unknown> | undefined;
        if (typeof item?.prompt === "string" && item.prompt.trim()) return item.prompt;
        if (typeof item?.task === "string" && item.task.trim()) return item.task;
      }
      if (typeof rec.prompt === "string" && rec.prompt.trim()) return rec.prompt;
      if (typeof rec.task === "string" && rec.task.trim()) return rec.task;
    }
  }
  return undefined;
}

/** Right-aligned user-style bubble displaying the prompt sent to the subagent
 *  (mirrors ChatPane's MessageRow user bubble: tinted fill, 5-line fold for
 *  long prompts with click-to-expand, and hover copy action). */
function SubagentPromptBubble({
  text,
  projectPath,
}: {
  text: string;
  projectPath?: string | null;
}) {
  const { t } = useI18n();
  const contentRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const promptBlocks = useMemo<Block[]>(() => [{ kind: "text", text }], [text]);

  useEffect(() => {
    setExpanded(false);
  }, [text]);

  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const measure = () => {
      const style = getComputedStyle(el);
      const fs = parseFloat(style.fontSize) || 14;
      const lh = parseFloat(style.lineHeight) || fs * 1.65;
      setOverflow(el.scrollHeight > lh * SUBAGENT_PROMPT_VISIBLE_LINES + 1);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text]);

  const onBubbleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!overflow) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("a,button,input,textarea,select,[role='button']")) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    setExpanded((v) => !v);
  };

  return (
    <div className="group flex justify-end">
      <div className="max-w-[85%] min-w-0">
        <div
          onClick={overflow ? onBubbleClick : undefined}
          className={cn(
            "relative user-bubble-fill overflow-hidden rounded-[13px_13px_5px_13px] px-3 py-2 text-content [font-size:var(--chat-font-size)]",
            overflow && "cursor-pointer",
          )}
        >
          <div
            ref={contentRef}
            className="relative"
            style={
              overflow && !expanded
                ? {
                    maxHeight: `calc(${SUBAGENT_PROMPT_VISIBLE_LINES} * var(--chat-md-leading) * var(--chat-font-size))`,
                    overflow: "hidden",
                    WebkitMaskImage:
                      "linear-gradient(to bottom, black calc(100% - 2.25em), transparent)",
                    maskImage:
                      "linear-gradient(to bottom, black calc(100% - 2.25em), transparent)",
                  }
                : undefined
            }
          >
            <MessageBlocks blocks={promptBlocks} projectPath={projectPath} />
          </div>
          {overflow &&
            (expanded ? (
              <div className="mt-1 flex justify-end">
                <button
                  type="button"
                  onClick={() => setExpanded(false)}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-content-subtle transition-colors hover:bg-surface-hover/60 hover:text-content-muted [font-size:var(--chat-fs-xxs)]"
                  title={t("chatStream.userMsg.collapse")}
                >
                  <IconChevronUp size={10} /> {t("chatStream.userMsg.collapse")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setExpanded(true)}
                className="absolute bottom-1.5 left-1/2 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border border-edge bg-surface px-2.5 py-0.5 text-content-muted shadow-sm transition-colors hover:bg-surface-hover hover:text-content [font-size:var(--chat-fs-xxs)]"
                title={t("chatStream.userMsg.expand")}
              >
                <IconChevronDown size={12} /> {t("chatStream.userMsg.expand")}
              </button>
            ))}
        </div>
        {text.trim().length > 0 && (
          <div className="mt-1.5 flex items-center justify-end gap-1.5">
            <div
              className={cn(
                "flex items-center transition-opacity",
                isElectron ? "gap-0.5 opacity-0 group-hover:opacity-100" : "gap-1.5 opacity-75",
              )}
            >
              <SubagentCopyButton text={text} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function SubagentView({
  agent,
  sessionId,
  projectPath,
  onBack,
}: {
  agent: SubagentSnapshot;
  sessionId: string;
  projectPath?: string | null;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  // Track whether the user is near the bottom so auto-follow while running
  // never fights manual upward scrolling.
  const nearBottomRef = useRef(true);
  const mountTimeRef = useRef(Date.now());
  const rawBlocks = useSessionStore(
    (s) =>
      (agent.toolUseId ? s.subagentTranscriptsBySession[sessionId]?.[agent.toolUseId] : undefined) ??
      s.subagentTranscriptsBySession[sessionId]?.[agent.taskId],
  );
  const fallbackPrompt = useSessionStore((s) =>
    agent.prompt || !agent.toolUseId
      ? undefined
      : findPromptInMessages(s.messagesBySession[sessionId], agent.toolUseId),
  );
  const promptText = agent.prompt || fallbackPrompt;
  const blocks = useMemo(
    () => (rawBlocks ?? []).map(mapTranscriptBlock),
    [rawBlocks],
  );
  const running = agent.status === "running";
  const usage = fmtUsage(agent);
  const meta = SUBAGENT_STATUS_META[agent.status];

  const { panelBlocks, replyBlocks } = useMemo(
    () =>
      splitSubagentBlocks(
        blocks,
        running,
        agent.status === "failed" ? agent.error : undefined,
      ),
    [blocks, running, agent.status, agent.error],
  );

  // Derive stable TurnMeta matching ChatPane's TurnPanel contract:
  // - running: endedAt undefined (keeps TurnPanel in live running phase)
  // - settled: stable endedAt (never Date.now(), so memo + fold-latch stay stable)
  const hasKnownStart =
    agent.startedAt !== undefined ||
    (agent.endedAt !== undefined && agent.durationMs !== undefined);
  const derivedStart =
    agent.startedAt ??
    (agent.endedAt !== undefined && agent.durationMs !== undefined
      ? agent.endedAt - agent.durationMs
      : undefined);
  const derivedEnd = running
    ? undefined
    : (agent.endedAt ?? (derivedStart !== undefined ? derivedStart + (agent.durationMs ?? 0) : 0));

  const turnMeta = useMemo<TurnMeta>(
    () =>
      running
        ? { startedAt: derivedStart ?? mountTimeRef.current }
        : { startedAt: derivedStart ?? 0, endedAt: derivedEnd ?? 0 },
    [running, derivedStart, derivedEnd],
  );

  const stepCount = useMemo(
    () => panelBlocks.reduce((n, b) => (b.kind === "tool_use" ? n + 1 : n), 0),
    [panelBlocks],
  );
  const turnStats = useMemo(
    () => (stepCount > 0 ? { steps: stepCount } : undefined),
    [stepCount],
  );

  const showTurnPanel =
    running || panelBlocks.length > 0 || (replyBlocks.length > 0 && hasKnownStart);

  const copyPayload = useMemo(() => {
    const replyText = blocksToPlainText(replyBlocks);
    return replyText || blocksToPlainText(blocks);
  }, [replyBlocks, blocks]);

  const footerDurationMs =
    agent.durationMs ??
    (derivedStart !== undefined && derivedEnd !== undefined
      ? Math.max(0, derivedEnd - derivedStart)
      : undefined);
  const showFooter =
    !running &&
    (blocks.length > 0 || replyBlocks.length > 0) &&
    (copyPayload.length > 0 || footerDurationMs !== undefined || agent.totalTokens !== undefined);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }, []);

  const scrollToTop = useCallback(() => {
    scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  // Follow the tail while the subagent is live — only when the user hasn't
  // scrolled up to inspect earlier content.
  useEffect(() => {
    if (running && nearBottomRef.current) {
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
    }
  }, [blocks, running]);

  return (
    <div className="flex h-full flex-col">
      {/* Header: back + subagent description + status/usage. */}
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-edge bg-surface px-2">
        <button
          type="button"
          onClick={onBack}
          title={t("sideChat.backToList")}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        >
          <IconArrowLeft size={15} />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            {agent.subagentType && (
              <span className="shrink-0 rounded bg-info/20 px-1 text-[9px] font-medium uppercase tracking-wide text-info">
                {agent.subagentType}
              </span>
            )}
            <span className="truncate text-xs font-medium text-content">
              {agent.description || t("sideChat.titlePlaceholder")}
            </span>
          </div>
          <div className="flex items-center gap-1 text-[10px] text-content-subtle">
            <span className={cn("flex items-center gap-1", meta.cls)}>
              {running && (
                <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-warning" />
              )}
              {t(meta.labelKey)}
            </span>
            {usage && <span className="truncate">· {usage}</span>}
          </div>
        </div>
      </div>

      {/* Read-only transcript — matches ChatPane's main-session turn formatting:
          [data-chat-root] container gutter + max-w-5xl centering, user prompt
          bubble on top, collapsible TurnPanel for process steps (tools,
          thinking, intermediate narration), and full-size reply prose + split
          footer below. */}
      <div className="relative min-h-0 flex-1" data-chat-root>
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="h-full overflow-y-auto pt-4 pb-6"
        >
          <div className="px-[var(--chat-gutter)]">
            <div className="mx-auto max-w-5xl">
              {promptText && (
                <SubagentPromptBubble text={promptText} projectPath={projectPath} />
              )}

              {!running && blocks.length === 0 && replyBlocks.length === 0 ? (
                <p
                  className={cn(
                    "py-4 text-xs text-content-subtle",
                    promptText && "mt-[var(--chat-row-gap-assistant)]",
                  )}
                >
                  {t("sideChat.subagentWaiting")}
                </p>
              ) : (
                <div
                  className={cn(
                    "chat-turn group",
                    promptText && "mt-[var(--chat-row-gap-assistant)]",
                  )}
                >
                  {showTurnPanel && (
                    <RenderErrorBoundary>
                      <TurnPanel
                        key={agent.taskId}
                        blocks={panelBlocks}
                        turnActive={running}
                        turnMeta={turnMeta}
                        stats={turnStats}
                        projectPath={projectPath}
                      />
                    </RenderErrorBoundary>
                  )}

                  {replyBlocks.length > 0 && (
                    <div
                      className={cn(
                        showTurnPanel && "mt-[var(--chat-block-gap)]",
                        "text-content [font-size:var(--chat-font-size)]",
                      )}
                    >
                      <RenderErrorBoundary>
                        <MessageBlocks
                          blocks={replyBlocks}
                          isStreamingTail={running}
                          liveTurn={running}
                          projectPath={projectPath}
                        />
                      </RenderErrorBoundary>
                    </div>
                  )}

                  {running &&
                    !(
                      replyBlocks[replyBlocks.length - 1]?.kind === "text" &&
                      (replyBlocks[replyBlocks.length - 1] as Extract<Block, { kind: "text" }>).text.trim().length > 0
                    ) && (
                    <div className="mt-1.5 flex items-center gap-1.5">
                      <IconLoader2 size={12} className="animate-spin text-accent" />
                    </div>
                  )}

                  {showFooter && (
                    <div
                      className={cn(
                        "mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-t border-edge/25 pt-2 transition-opacity",
                        isElectron ? "opacity-70 group-hover:opacity-100" : "opacity-85",
                      )}
                    >
                      <div className="-ml-1.5 inline-flex items-center gap-1">
                        {copyPayload.length > 0 && (
                          <SubagentCopyButton text={copyPayload} labeled />
                        )}
                        <button
                          type="button"
                          onClick={scrollToTop}
                          title={t("chatStream.backToTurnTopTooltip")}
                          aria-label={t("chatStream.backToTurnTopTooltip")}
                          className={cn(
                            "inline-flex items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-hover hover:text-content",
                            isElectron
                              ? "h-6 gap-1 px-1.5 text-[11.5px]"
                              : "h-7 w-7 active:bg-surface-hover",
                          )}
                        >
                          <IconArrowUp size={isElectron ? 13.5 : 14} />
                          {isElectron && <span>{t("chatStream.backToTurnTop")}</span>}
                        </button>
                      </div>
                      {(footerDurationMs !== undefined || agent.totalTokens !== undefined) && (
                        <div className="ml-auto flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] leading-none text-content-subtle">
                          {footerDurationMs !== undefined && (
                            <span className="shrink-0 tabular-nums">
                              {fmtSubagentDuration(footerDurationMs)}
                            </span>
                          )}
                          {footerDurationMs !== undefined && agent.totalTokens !== undefined && (
                            <span aria-hidden="true" className="shrink-0 opacity-45">
                              ·
                            </span>
                          )}
                          {agent.totalTokens !== undefined && (
                            <span className="shrink-0 tabular-nums">
                              {t("chatStream.tokensUsed", { n: fmtTokens(agent.totalTokens) })}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── Chat view ── */

function SideChatView({ session, parentRow }: { session: Session; parentRow?: Session }) {
  const { t } = useI18n();
  const closeSideChatView = useSessionStore((s) => s.closeSideChatView);
  const deleteSession = useSessionStore((s) => s.deleteSession);
  const openTab = useSessionStore((s) => s.openTab);
  const running = useSessionStore((s) => !!s.runningBySession[session.id]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const parentGone = !!session.parentSessionId && !parentRow;

  return (
    <div className="flex h-full flex-col">
      {/* Header: back + side chat title + parent jump + delete. */}
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-edge bg-surface px-2">
        <button
          type="button"
          onClick={closeSideChatView}
          title={t("sideChat.backToList")}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        >
          <IconArrowLeft size={15} />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-xs font-medium text-content">
              {displayTitle(session, t("sideChat.titlePlaceholder"))}
            </span>
            {session.hasParentContext && (
              <span
                title={t("sideChat.parentContextHint")}
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/35 bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-accent"
              >
                <IconGitFork size={10} />
                {t("sideChat.parentContextBadge")}
              </span>
            )}
          </div>
          {session.parentSessionId ? (
            <button
              type="button"
              disabled={parentGone}
              onClick={() => void openTab(session.parentSessionId as string)}
              title={parentGone ? t("sideChat.parentDeleted") : t("sideChat.goToParent")}
              className={cn(
                "block max-w-full truncate text-left text-[10px]",
                parentGone
                  ? "cursor-default text-content-subtle"
                  : "text-accent hover:underline",
              )}
            >
              <span className="text-content-subtle">{t("sideChat.parentPrefix")} · </span>
              {parentGone ? t("sideChat.parentDeleted") : (parentRow?.title ?? "")}
            </button>
          ) : (
            <span className="block truncate text-[10px] text-content-subtle">
              {t("sideChat.parentDeleted")}
            </span>
          )}
        </div>
        <button
          type="button"
          disabled={running}
          onClick={() => setConfirmDelete(true)}
          title={running ? undefined : t("sideChat.deleteChat")}
          className={cn(
            "flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-content-muted transition-colors",
            "hover:bg-surface-hover hover:text-danger",
            running && "pointer-events-none opacity-40",
          )}
        >
          <IconTrash size={14} />
        </button>
      </div>

      {/* Delete confirmation — same hard-delete path as the list rows; the
          cleared activeSideChatId drops the view back to the list. */}
      <ConfirmDialog
        open={confirmDelete}
        danger
        title={t("sideChat.deleteChat")}
        description={t("sideChat.deleteChatDesc", {
          title: displayTitle(session, t("sideChat.titlePlaceholder")),
        })}
        confirmText={t("common.delete")}
        onOpenChange={(open) => { if (!open) setConfirmDelete(false); }}
        onConfirm={() => { void deleteSession(session.id); }}
      />

      {/* The chat itself — ChatPane is fully sessionId-parameterized on the
          read side; sends carry the explicit sessionId (see handleSend).
          chipsMode="collapsed": the narrow panel always shows the single-icon
          chip toggle (model / effort / permission behind one icon) instead of
          measuring whether the full chip row fits. */}
      <div className="min-h-0 flex-1">
        <ChatPane sessionId={session.id} isActive chipsMode="collapsed" />
      </div>
    </div>
  );
}
