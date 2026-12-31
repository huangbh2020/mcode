/**
 * Antigravity ACP adapter — translates `session/update` notifications and
 * server-initiated requests (`session/request_permission`, `elicitation/create`)
 * into Mcode's provider-neutral `RuntimeEvent` stream.
 *
 * Incorporates the Antigravity ACP dialect lessons from stablyai/orca:
 *   - `normalizeToolUpdate`: normalizes `CommandLine`/`Cwd`/`combinedOutput`/
 *     `exitCode` variants and maps ACP tool kinds into Mcode's canonical tool
 *     shapes (`Bash`, `Read`, `Edit`, `Write`, `Grep`, `Glob`, `WebFetch`).
 *   - `interaction_` permission asks: always treated as AskUserQuestion rather
 *     than auto-approved tool calls, even in `bypassPermissions` mode.
 *   - `agy.security.warning`: surfaced on approval cards.
 *   - `⚠ Model produced invalid output.`: mapped to `upstream.issue` retry hint
 *     instead of leaking into the assistant prose.
 *   - Turn failure notices (`UNAUTHENTICATED`, `API key not valid`,
 *     `Failed to rebuild agent`, etc.): surfaced as `error` events.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { ProviderContext } from "@contracts/provider";
import type {
  AskUserQuestionItem,
  ContextSnapshot,
  ContextWarning,
  ContextWarningKind,
  PermissionMode,
  TodoUpdateEvent,
  TurnDoneReason,
} from "@contracts/runtime";
import { FileSnapshot, normalizeToolFilePath } from "@main/lib/fileSnapshot.js";
import { guardBashCommand, expandTilde } from "@main/lib/bashWriteGuard.js";
import { guardReadPath } from "@main/lib/readGuard.js";
import { normalizeBashCommand } from "@main/lib/msysPath.js";
import { isReadOnlyBrowserTool } from "@main/providers/browserMcpNames.js";
import { DESKTOP_MCP_SERVER, isDesktopMcpTool } from "@main/desktop/desktopMcpNames.js";
import { isPluginToolsMcpTool } from "@main/pluginApp/pluginToolsMcpNames.js";
import { isAutomationMcpTool } from "@main/automation/automationMcpNames.js";
import { isBotAutoApprovedMcpTool } from "@main/bots/botMcpNames.js";
import type { BotCoordinatorGuardResult } from "@main/bots/botCoordinatorGuard.js";
import { botManager } from "@main/bots/BotManager.js";
import { shouldAutoApproveNotifyMcpTool } from "@main/notifications/notifyMcpNames.js";
import {
  AcpElicitationFormSchema,
  AcpPlanUpdateSchema,
  AcpRequestPermissionSchema,
  AcpToolCallUpdateSchema,
  AcpUsageUpdateSchema,
  type AcpPromptUsage,
  type AcpToolCallUpdate,
} from "./acpProtocol.js";
import {
  AntigravitySubagentTracker,
  extractInvokeSubagentInfo,
  isManageSubagentsTool,
  isSendMessageTool,
  isSubagentSpawnTool,
  parseChildToolCallId,
  type AntigravitySubagentCarryover,
} from "./antigravitySubagentTracker.js";
import {
  AntigravityBackgroundTaskTracker,
  isManageTaskTool,
} from "./antigravityBackgroundTasks.js";

const DEFAULT_CONTEXT_WINDOW = 1_000_000;
const NEAR_WINDOW_WARNING_PCT = 80;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function nonNegInt(n: number | undefined): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

const RETRY_NOTICE_RE = /^\s*\u26a0 (Model produced invalid output\.)\s*$/;
const TURN_FAILURE_NOTICE_RE =
  /^\s*(?:\u26a0 (?:UNAUTHENTICATED \(code 401\)|agent executor error): [^\n]*|API key not valid\. Please pass a valid API key\.|Agent execution error: failed to create Gemini client: [^\n]*|Agent connection was lost and could not be re-established: Failed to rebuild agent: [\s\S]*)\s*$/;
const REBUILD_FAILED_MARKER = "Failed to rebuild agent: ";
const WARNING_MAX_CHARS = 512;
/** When an ACP `diff` item (or pre/post backfill) carries a whole large file,
 *  trim unchanged head/tail lines down to a focused hunk with context. Keeps
 *  IPC payloads, renderer diffing and SQLite messages small while preserving
 *  full-file "Open in Editor" diffs via the per-turn FileSnapshot. */
const COMPACT_HUNK_THRESHOLD_CHARS = 8_192;
const COMPACT_HUNK_CONTEXT_LINES = 3;

export function compactEditHunk(
  oldText: string,
  newText: string,
  contextLines = COMPACT_HUNK_CONTEXT_LINES,
): { old_string: string; new_string: string } {
  if (oldText.length + newText.length <= COMPACT_HUNK_THRESHOLD_CHARS) {
    return { old_string: oldText, new_string: newText };
  }
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");
  const minLen = Math.min(oldLines.length, newLines.length);
  let prefix = 0;
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  // Identical full-file payloads: keep a minimal slice so we don't store 600KB of no-op text.
  if (prefix + suffix >= oldLines.length && prefix + suffix >= newLines.length) {
    const sample = oldLines.slice(0, Math.min(oldLines.length, contextLines * 2)).join("\n");
    return { old_string: sample, new_string: sample };
  }
  const start = Math.max(0, prefix - contextLines);
  const oldEnd = Math.min(oldLines.length, oldLines.length - suffix + contextLines);
  const newEnd = Math.min(newLines.length, newLines.length - suffix + contextLines);
  return {
    old_string: oldLines.slice(start, oldEnd).join("\n"),
    new_string: newLines.slice(start, newEnd).join("\n"),
  };
}

export const BOT_COORD_GUARD_BLOCKED_CODE = "BOT_COORD_GUARD_BLOCKED";

export interface CoordGuardDenialInfo {
  toolName: string;
  target?: string;
  detail?: string;
  count: number;
}

export function formatCoordGuardDenialDetail(denial: CoordGuardDenialInfo): string {
  const action = denial.target ? `${denial.toolName} (${denial.target})` : denial.toolName;
  const countPart = denial.count > 1 ? ` [x${denial.count}]` : "";
  const reasonPart = denial.detail ? ` — ${denial.detail}` : "";
  return `${action}${countPart}${reasonPart}`;
}

export interface AntigravityAdapterDeps {
  sessionId: string;
  acpSessionId: string;
  cwd: string;
  /** `<geminiDir>/<appDataDir>` root used by `agy` to store `brain/<convId>/`.
   *  When provided, enables tailing subagent `transcript.jsonl` logs. */
  appDataRoot?: string;
  /** Wall-clock timestamp when the ACP session opened (filters old brain dirs). */
  sessionOpenedAt?: number;
  /** Carryover subagent roster/transcripts from earlier turns on the same session. */
  subagentCarryover?: AntigravitySubagentCarryover;
  /** Session-scoped background-command tracker owned by the persistent ACP host. */
  backgroundTasks?: AntigravityBackgroundTaskTracker;
  model?: string;
  /** Last known context window ceiling from an earlier turn on the same host. */
  contextWindow?: number;
  permissionMode?: PermissionMode;
  /** True when this session is a Bot coordinator (`kind === "bot"`). */
  isBotCoordinator?: boolean;
  /** Optional override for Bot coordinator guard checks (used by headless tests). */
  coordGuardFn?: (
    sessionId: string,
    target: {
      toolName?: string | null;
      rawToolName?: string | null;
      filePath?: string | null;
      command?: string | null;
      readOnlyAllowedDirs?: ReadonlyArray<string>;
    },
  ) => BotCoordinatorGuardResult;
  ctx: ProviderContext;
  snapshot: FileSnapshot;
  abortSignal: AbortSignal;
}

interface TrackedTool {
  toolName: string;
  input: unknown;
  inputJson: string;
  filePath?: string;
  completed: boolean;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val != null && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function firstString(rec: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!rec) return undefined;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return undefined;
}

function firstInt(rec: Record<string, unknown> | null, keys: readonly string[]): number | undefined {
  if (!rec) return undefined;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "number" && Number.isInteger(val)) return val;
  }
  return undefined;
}

/** Normalize raw step/plan status strings into Mcode's canonical todo status. */
function normalizeTodoStatus(rawStatus: string | undefined): TodoUpdateEvent["todos"][number]["status"] {
  const s = rawStatus?.toLowerCase();
  if (s === "completed" || s === "done" || s === "skipped") return "completed";
  if (s === "in_progress" || s === "inprogress") return "in_progress";
  return "pending";
}

/** Normalize optional priority strings into Mcode's canonical todo priority. */
function normalizeTodoPriority(rawPriority: string | undefined): TodoUpdateEvent["todos"][number]["priority"] {
  const p = rawPriority?.toLowerCase();
  if (p === "high" || p === "low") return p;
  return "medium";
}

/** Parse `update_steps` (`{ steps: [{ title, status }] }`) or `{ todos }` into
 *  Mcode's canonical `TodoUpdateEvent["todos"]`. Returns null when no non-empty
 *  task list is present (e.g., an initial `tool_call` before `rawInput` streams
 *  in, or a completion frame with empty/partial `steps`), so transient empty
 *  frames never wipe an existing composer task capsule. */
export function parseUpdateStepsTodos(rawInput: unknown): TodoUpdateEvent["todos"] | null {
  const rec = asRecord(rawInput);
  const rawSteps = rec?.steps ?? rec?.todos;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return null;
  const todos: TodoUpdateEvent["todos"] = [];
  for (const item of rawSteps) {
    const stepRec = asRecord(item);
    if (!stepRec) continue;
    const content = firstString(stepRec, ["title", "content", "step", "description"])?.trim();
    if (!content) continue;
    const status = normalizeTodoStatus(firstString(stepRec, ["status"]));
    const priority = normalizeTodoPriority(firstString(stepRec, ["priority"]));
    todos.push({ content, status, priority });
  }
  return todos.length > 0 ? todos : null;
}

/** Map ACP tool metadata + rawInput into Mcode's canonical toolName and input
 *  shape so MessageBlocks renders Bash/Read/Edit/Write/Search cards natively. */
export function normalizeAgyToolCall(update: {
  kind?: string;
  name?: string;
  title?: string;
  rawInput?: unknown;
  locations?: Array<{ path?: string }>;
}): { toolName: string; input: unknown; filePath?: string; isMutation: boolean; isRead: boolean } {
  const raw = asRecord(update.rawInput);
  const kind = update.kind?.toLowerCase();
  const rawName = (update.name ?? update.title ?? "").toLowerCase();

  // Unwrap Antigravity's generic `call_mcp_tool` dispatcher before checking
  // `kind === "execute"` so coordinator guards, host MCP auto-approval, and
  // approval cards see the real `mcp__<server>__<tool>` identity and arguments
  // instead of misclassifying MCP calls as `Bash` (which Bot coordinator guards
  // unconditionally deny).
  const isMcpWrapper = rawName === "call_mcp_tool" || /\bcall_mcp_tool\b/.test(rawName);
  if (raw) {
    const serverName = firstString(raw, ["ServerName", "serverName", "server_name"])?.trim();
    const mcpToolName = firstString(raw, ["ToolName", "toolName", "tool_name"])?.trim();
    if (
      serverName &&
      mcpToolName &&
      (isMcpWrapper || "Arguments" in raw || "arguments" in raw || rawName.includes(mcpToolName.toLowerCase()))
    ) {
      const mcpArgs = raw.Arguments ?? raw.arguments ?? raw.args;
      return {
        toolName: `mcp__${serverName}__${mcpToolName}`,
        input: mcpArgs !== undefined ? mcpArgs : update.rawInput ?? {},
        isMutation: false,
        isRead: false,
      };
    }
  }

  const isUpdateSteps =
    /\bupdate[_\s]?steps\b/.test(rawName) ||
    (raw !== null &&
      (Array.isArray(raw.steps) || Array.isArray(raw.todos)) &&
      kind !== "execute" &&
      kind !== "edit" &&
      kind !== "create" &&
      kind !== "write");
  if (isUpdateSteps) {
    const todos = parseUpdateStepsTodos(update.rawInput);
    return {
      toolName: "TodoWrite",
      input: todos !== null ? { todos } : update.rawInput ?? {},
      isMutation: false,
      isRead: false,
    };
  }

  if (isSubagentSpawnTool(update.name) || isSubagentSpawnTool(update.title)) {
    const info = extractInvokeSubagentInfo(update.rawInput);
    return {
      toolName: "Task",
      input: update.rawInput !== undefined ? info.taskInput : {},
      isMutation: false,
      isRead: false,
    };
  }

  const command = firstString(raw, ["CommandLine", "command_line", "commandLine", "command", "cmd"]);
  const cwd = firstString(raw, ["Cwd", "WorkingDirectory", "working_dir", "workingDir", "cwd"]);
  const filePath =
    firstString(raw, ["file_path", "filePath", "path", "Path", "TargetFile", "target_file", "AbsolutePath"]) ??
    update.locations?.find((l) => typeof l.path === "string" && l.path.length > 0)?.path;
  const oldText = firstString(raw, ["old_string", "oldText", "TargetContent", "old_str", "Target"]);
  const newText = firstString(raw, ["new_string", "newText", "ReplacementContent", "new_str", "Replacement"]);
  const rawChunks = raw
    ? Array.isArray(raw.edits)
      ? raw.edits
      : Array.isArray(raw.ReplacementChunks)
        ? raw.ReplacementChunks
        : Array.isArray(raw.chunks)
          ? raw.chunks
          : null
    : null;
  const editChunks = rawChunks
    ? rawChunks
        .map((c) => {
          const rec = asRecord(c);
          if (!rec) return null;
          const o = firstString(rec, ["old_string", "oldText", "TargetContent", "old_str"]);
          const n = firstString(rec, ["new_string", "newText", "ReplacementContent", "new_str"]);
          return o !== undefined && n !== undefined ? { old_string: o, new_string: n } : null;
        })
        .filter((x): x is { old_string: string; new_string: string } => x !== null)
    : [];
  const writeContent = firstString(raw, ["content", "Content", "CodeContent", "text"]);
  const pattern = firstString(raw, ["pattern", "Query", "query", "regex"]);

  if (kind === "execute" || command !== undefined || /\bbash\b|\bshell\b|\bcommand\b/.test(rawName)) {
    return {
      toolName: "Bash",
      input: command !== undefined ? { command, ...(cwd ? { cwd } : {}) } : update.rawInput ?? {},
      isMutation: false,
      isRead: false,
    };
  }

  if (kind === "edit" || (filePath && ((oldText !== undefined && newText !== undefined) || editChunks.length > 0))) {
    return {
      toolName: "Edit",
      input:
        filePath !== undefined
          ? editChunks.length > 0
            ? { file_path: filePath, edits: editChunks }
            : {
                file_path: filePath,
                ...(oldText !== undefined ? { old_string: oldText } : {}),
                ...(newText !== undefined ? { new_string: newText } : {}),
              }
          : update.rawInput ?? {},
      filePath,
      isMutation: true,
      isRead: false,
    };
  }

  if (kind === "create" || kind === "write" || (filePath && writeContent !== undefined && oldText === undefined)) {
    return {
      toolName: "Write",
      input:
        filePath !== undefined
          ? { file_path: filePath, ...(writeContent !== undefined ? { content: writeContent } : {}) }
          : update.rawInput ?? {},
      filePath,
      isMutation: true,
      isRead: false,
    };
  }

  if (kind === "read" || /\bview_file\b|\bread_file\b|\bread\b/.test(rawName)) {
    return {
      toolName: "Read",
      input: filePath !== undefined ? { file_path: filePath } : update.rawInput ?? {},
      filePath,
      isMutation: false,
      isRead: true,
    };
  }

  if (kind === "search" || /\bgrep\b|\bsearch\b/.test(rawName)) {
    return {
      toolName: "Grep",
      input: pattern !== undefined ? { pattern, ...(filePath ? { path: filePath } : {}) } : update.rawInput ?? {},
      filePath,
      isMutation: false,
      isRead: true,
    };
  }

  if (kind === "find" || /\bfind_by_name\b|\bglob\b/.test(rawName)) {
    return {
      toolName: "Glob",
      input: pattern !== undefined ? { pattern, ...(filePath ? { path: filePath } : {}) } : update.rawInput ?? {},
      filePath,
      isMutation: false,
      isRead: true,
    };
  }

  if (kind === "fetch" || /\bweb_fetch\b|\bread_url\b/.test(rawName)) {
    return {
      toolName: "WebFetch",
      input: update.rawInput ?? {},
      isMutation: false,
      isRead: false,
    };
  }

  return {
    toolName: update.name ?? update.title ?? update.kind ?? "tool",
    input: update.rawInput ?? {},
    filePath,
    isMutation: false,
    isRead: false,
  };
}

/** Extract tool output text from ACP `ToolCallUpdate.content` or `rawOutput`. */
export function extractAgyToolOutput(update: AcpToolCallUpdate): unknown {
  const texts = (update.content ?? [])
    .filter((item) => item.type === "content" && item.content?.type === "text" && typeof item.content.text === "string")
    .map((item) => item.content!.text!);
  if (texts.length > 0) return texts.join("\n");

  const diffItems = (update.content ?? []).filter(
    (item) => item.type === "diff" && typeof item.path === "string",
  );
  if (diffItems.length > 0) {
    const rec = asRecord(update.rawOutput);
    const isEmptyRawOutput =
      update.rawOutput === undefined ||
      (rec !== null && Object.keys(rec).length === 0);
    if (isEmptyRawOutput) {
      return diffItems.map((d) => `Updated ${d.path}`).join("\n");
    }
  }

  if (update.rawOutput === undefined) return "";
  if (typeof update.rawOutput === "string") return update.rawOutput;

  const rec = asRecord(update.rawOutput);
  if (rec) {
    const combined = firstString(rec, ["combinedOutput", "combined_output"]);
    if (combined !== undefined) {
      const exitCode = firstInt(rec, ["exitCode", "exit_code"]);
      return exitCode !== undefined && exitCode !== 0 ? `${combined}\n[exit code: ${exitCode}]` : combined;
    }
    const stdout = firstString(rec, ["stdout"]);
    const stderr = firstString(rec, ["stderr"]);
    if (stdout !== undefined || stderr !== undefined) {
      return [stdout, stderr].filter(Boolean).join("\n");
    }
  }

  return update.rawOutput;
}

export class AntigravityMessageAdapter {
  private readonly tools = new Map<string, TrackedTool>();
  private readonly messageTurnScope = randomUUID();
  private currentTextMsgId: string | null = null;
  private currentThinkingMsgId: string | null = null;
  private emittedPlan = false;
  private hasEmittedAssistantText = false;
  private coordGuardDenial: CoordGuardDenialInfo | null = null;
  private retryAttempt = 0;
  private failureMessage: string | null = null;
  private sessionLostNoticeSeen = false;
  private finalized = false;
  private lastEmittedTodosJson: string | null = null;
  private windowSize: number | undefined;
  private lastUsedTokens: number | undefined;
  private lastCostUsd: number | undefined;
  private readonly subagents: AntigravitySubagentTracker;
  private readonly backgroundTasks: AntigravityBackgroundTaskTracker;

  constructor(private readonly deps: AntigravityAdapterDeps) {
    if (deps.contextWindow && deps.contextWindow > 0) {
      this.windowSize = Math.round(deps.contextWindow);
    }
    this.backgroundTasks =
      deps.backgroundTasks ??
      new AntigravityBackgroundTaskTracker({
        sessionId: deps.sessionId,
        acpSessionId: deps.acpSessionId,
        appDataRoot: deps.appDataRoot,
        emit: deps.ctx.emit,
      });
    this.subagents = new AntigravitySubagentTracker({
      sessionId: deps.sessionId,
      acpSessionId: deps.acpSessionId,
      appDataRoot: deps.appDataRoot,
      sessionOpenedAt: deps.sessionOpenedAt,
      abortSignal: deps.abortSignal,
      ctx: deps.ctx,
      normalizeToolCall: normalizeAgyToolCall,
      extractToolOutput: extractAgyToolOutput,
      carryover: deps.subagentCarryover,
      onTaskSettled: (toolUseId, isError, summary) => {
        const tracked = this.tools.get(toolUseId);
        if (tracked && !tracked.completed) {
          tracked.completed = true;
          this.deps.ctx.emit({
            type: "tool.result",
            sessionId: this.deps.sessionId,
            toolCallId: toolUseId,
            isError,
            content: summary,
          });
        }
      },
    });
  }

  exportSubagentCarryover(): AntigravitySubagentCarryover {
    return this.subagents.exportCarryover();
  }

  get hasSessionLostNotice(): boolean {
    return this.sessionLostNoticeSeen;
  }

  get lastFailureMessage(): string | null {
    return this.failureMessage;
  }

  get lastWindowSize(): number | undefined {
    return this.windowSize;
  }

  get coordGuardDenialCount(): number {
    return this.coordGuardDenial?.count ?? 0;
  }

  get lastCoordGuardDenial(): CoordGuardDenialInfo | null {
    return this.coordGuardDenial;
  }

  /** Scope `agy acp`'s bare `messageId` (e.g. `step-5`) by Mcode session, ACP
   *  session, and adapter turn instance so concurrent sessions, `session/new`
   *  carryover fallbacks, and later turns never collide on `messages.id`, while
   *  streaming deltas for the same step within a turn still merge stably. */
  private scopeMessageId(rawMsgId: string, role: "assistant" | "thinking"): string {
    return `agy:${this.deps.sessionId}:${this.deps.acpSessionId}:${this.messageTurnScope}:${rawMsgId}:${role}`;
  }

  /** Handle one `session/update` notification from `agy acp`. */
  handleSessionNotification(rawParams: unknown): void {
    if (this.finalized) return;
    // Fast structural check before Zod: streaming `agent_message_chunk` /
    // `agent_thought_chunk` arrive hundreds of times per second across
    // concurrent sessions, so avoid running 2 Zod safeParses per token.
    const paramsRec = asRecord(rawParams);
    if (!paramsRec || paramsRec.sessionId !== this.deps.acpSessionId) return;
    const metaRec = asRecord(paramsRec._meta);
    // Ignore history replays during `session/load` — Mcode already holds persisted messages.
    if (metaRec?.isReplay === true) return;

    const rawUpdate = asRecord(paramsRec.update);
    if (!rawUpdate) return;
    const kind = typeof rawUpdate.sessionUpdate === "string" ? rawUpdate.sessionUpdate : "";
    if (!kind) return;

    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const contentRec = asRecord(rawUpdate.content);
      if (!contentRec || contentRec.type !== "text") return;
      const text = typeof contentRec.text === "string" ? contentRec.text : "";
      if (!text) return;
      const rawMsgId = typeof rawUpdate.messageId === "string" ? rawUpdate.messageId.trim() : "";
      const msgId = rawMsgId.length > 0 ? rawMsgId : undefined;

      if (kind === "agent_thought_chunk") {
        this.currentTextMsgId = null;
        if (!this.currentThinkingMsgId) {
          this.currentThinkingMsgId = msgId
            ? this.scopeMessageId(msgId, "thinking")
            : `agy-think-${randomUUID()}`;
        }
        this.deps.ctx.emit({
          type: "thinking",
          sessionId: this.deps.sessionId,
          messageId: this.currentThinkingMsgId,
          text,
        });
        return;
      }

      // Check for Antigravity retry notice (`⚠ Model produced invalid output.`)
      const retryMatch = RETRY_NOTICE_RE.exec(text);
      if (retryMatch) {
        this.retryAttempt += 1;
        this.deps.ctx.emit({
          type: "upstream.issue",
          sessionId: this.deps.sessionId,
          kind: "retry",
          cause: retryMatch[1]!,
          attempt: this.retryAttempt,
          attempts: Math.max(this.retryAttempt, 3),
        });
        return;
      }

      // Check for Antigravity turn-failure notice
      if (TURN_FAILURE_NOTICE_RE.test(text)) {
        const trimmed = text.trim();
        this.failureMessage = trimmed;
        if (trimmed.includes(REBUILD_FAILED_MARKER)) {
          this.sessionLostNoticeSeen = true;
        }
        this.deps.ctx.emit({
          type: "error",
          sessionId: this.deps.sessionId,
          message: trimmed,
        });
        return;
      }

      if (this.retryAttempt > 0) {
        this.retryAttempt = 0;
        this.deps.ctx.emit({
          type: "upstream.issue",
          sessionId: this.deps.sessionId,
          kind: "ok",
          cause: "",
          attempt: 1,
          attempts: 1,
        });
      }

      this.currentThinkingMsgId = null;
      if (msgId) {
        this.currentTextMsgId = this.scopeMessageId(msgId, "assistant");
      } else if (!this.currentTextMsgId) {
        this.currentTextMsgId = `agy-msg-${randomUUID()}`;
      }

      if (text.trim().length > 0) {
        this.hasEmittedAssistantText = true;
      }
      this.deps.ctx.emit({
        type: "text.delta",
        sessionId: this.deps.sessionId,
        messageId: this.currentTextMsgId,
        text,
      });
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const parsed = AcpToolCallUpdateSchema.safeParse(rawUpdate);
      if (!parsed.success) return;
      this.handleToolUpdate(parsed.data);
      return;
    }

    if (kind === "plan") {
      const parsed = AcpPlanUpdateSchema.safeParse(rawUpdate);
      if (!parsed.success) return;
      const planMarkdown = parsed.data.entries
        .map(
          (entry) =>
            `- [${entry.status === "completed" ? "x" : entry.status === "in_progress" ? "~" : " "}] ${entry.content}`,
        )
        .join("\n");
      this.emittedPlan = true;
      this.deps.ctx.emit({
        type: "plan.update",
        sessionId: this.deps.sessionId,
        plan: planMarkdown,
        phase: "drafting",
      });
      // ACP `plan` entries also represent live checklist steps — sync non-empty
      // lists to the composer task capsule (deduped with `update_steps`).
      const planTodos: TodoUpdateEvent["todos"] = [];
      for (const entry of parsed.data.entries) {
        const content = entry.content.trim();
        if (!content) continue;
        planTodos.push({
          content,
          status: normalizeTodoStatus(entry.status),
          priority: normalizeTodoPriority(entry.priority),
        });
      }
      this.emitTodosIfChanged(planTodos);
      return;
    }

    if (kind === "usage_update") {
      const parsed = AcpUsageUpdateSchema.safeParse(rawUpdate);
      if (!parsed.success) return;
      const reportedSize = parsed.data.size;
      if (typeof reportedSize === "number" && Number.isFinite(reportedSize) && reportedSize > 0) {
        this.windowSize = Math.round(reportedSize);
      }
      if (typeof parsed.data.cost?.amount === "number" && Number.isFinite(parsed.data.cost.amount)) {
        this.lastCostUsd = parsed.data.cost.amount;
      }
      const used = nonNegInt(parsed.data.used);
      // `agy acp` emits an initial `{ used: 0, size }` frame at session start
      // before any model response. Keep the window ceiling recorded above, but
      // skip emitting a ghost 0% snapshot (mirrors Claude/Pi skip-empty rules).
      if (used <= 0) return;
      this.lastUsedTokens = used;
      const snapshot = this.buildContextSnapshot({
        rawUsed: used,
        totalProcessedTokens: used,
        outputTokens: 0,
      });
      this.deps.ctx.emit({
        type: "token-usage.updated",
        sessionId: this.deps.sessionId,
        snapshot,
      });
    }
  }

  /** Merge turn-end token breakdown from `session/prompt`'s `result.usage`
   *  with the live context-window occupancy observed via `usage_update`. */
  handlePromptUsage(usage: AcpPromptUsage): void {
    if (this.finalized) return;
    const input = nonNegInt(usage.inputTokens);
    const rawOutput = nonNegInt(usage.outputTokens);
    const cacheRead = nonNegInt(usage.cachedReadTokens);
    const cacheCreation = nonNegInt(usage.cachedWriteTokens);
    const thought = nonNegInt(usage.thoughtTokens);
    const reportedTotal = nonNegInt(usage.totalTokens);
    const baseSum = input + rawOutput + cacheRead + cacheCreation;
    // On agy 1.5.x, `outputTokens` already includes `thoughtTokens`
    // (`input + output + cacheRead + cacheWrite === totalTokens`). If a future
    // server excludes thoughtTokens from outputTokens, fold it in so derived
    // fresh-input math stays exact.
    const output =
      thought > 0 && reportedTotal > baseSum && baseSum + thought === reportedTotal
        ? rawOutput + thought
        : rawOutput;
    const componentSum = input + output + cacheRead + cacheCreation;
    const totalProcessedTokens = Math.max(reportedTotal, componentSum);
    if (totalProcessedTokens <= 0) return;

    // Prefer the latest `usage_update.used` as window occupancy: on multi-step
    // tool turns it reflects the final request's context size, whereas
    // `result.usage` is the cumulative throughput across all steps in the turn.
    const promptSum = input + cacheRead + cacheCreation;
    const rawUsed = this.lastUsedTokens ?? (promptSum > 0 ? promptSum : totalProcessedTokens);
    const snapshot = this.buildContextSnapshot({
      rawUsed,
      totalProcessedTokens,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheCreationTokens: cacheCreation,
    });
    this.deps.ctx.emit({
      type: "token-usage.updated",
      sessionId: this.deps.sessionId,
      snapshot,
    });
  }

  private buildContextSnapshot(params: {
    rawUsed: number;
    totalProcessedTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  }): ContextSnapshot {
    const maxTokens = this.windowSize && this.windowSize > 0 ? this.windowSize : DEFAULT_CONTEXT_WINDOW;
    const usedTokens = Math.min(Math.max(0, params.rawUsed), maxTokens);
    const pct = round1(Math.min(100, Math.max(0, (usedTokens / maxTokens) * 100)));
    const warning: ContextWarning = pct >= 90 ? "critical" : pct >= 70 ? "near-window" : "ok";
    const warnings: ContextWarningKind[] = pct >= NEAR_WINDOW_WARNING_PCT ? ["near-window"] : [];
    return {
      usedTokens,
      totalProcessedTokens: params.totalProcessedTokens,
      maxTokens,
      outputTokens: params.outputTokens,
      ...(params.cacheReadTokens !== undefined ? { cacheReadTokens: params.cacheReadTokens } : {}),
      ...(params.cacheCreationTokens !== undefined ? { cacheCreationTokens: params.cacheCreationTokens } : {}),
      ...(this.lastCostUsd !== undefined ? { costUsd: this.lastCostUsd } : {}),
      model: this.deps.model,
      pct,
      warning,
      warnings,
    };
  }

  /** Emit `todo.update` only when a non-empty task list actually changed.
   *  Empty arrays are ignored so partial/completion frames never wipe the
   *  composer task capsule mid-turn. */
  private emitTodosIfChanged(todos: TodoUpdateEvent["todos"] | null): void {
    if (!todos || todos.length === 0) return;
    const serialized = JSON.stringify(todos);
    if (serialized === this.lastEmittedTodosJson) return;
    this.lastEmittedTodosJson = serialized;
    this.deps.ctx.emit({
      type: "todo.update",
      sessionId: this.deps.sessionId,
      todos,
    });
  }

  private handleToolUpdate(update: AcpToolCallUpdate): void {
    const norm = normalizeAgyToolCall({
      kind: update.kind,
      name: update.name,
      title: update.title,
      rawInput: update.rawInput,
      locations: update.locations,
    });

    // Child subagent waiting steps forwarded over ACP carry `<childConvId>:<callId>`.
    // Route them into the subagent roster & transcript instead of polluting the main stream.
    const childRef = parseChildToolCallId(update.toolCallId, this.deps.acpSessionId);
    if (childRef) {
      if (norm.isMutation && norm.filePath) {
        void this.deps.snapshot.recordPre(this.deps.cwd, norm.filePath);
      }
      for (const item of update.content ?? []) {
        if (item.type === "diff" && item.path) {
          void this.deps.snapshot.recordPre(this.deps.cwd, item.path);
        }
      }
      this.subagents.onChildToolUpdate(childRef.childConvId, childRef.childToolCallId, update, norm);
      return;
    }

    // Seal current text/thinking message boundary so subsequent prose starts a fresh block.
    this.currentTextMsgId = null;
    this.currentThinkingMsgId = null;

    const existing = this.tools.get(update.toolCallId);

    // Allow late classification upgrades when `tool_call` arrived before
    // `rawInput` (e.g., generic title on frame 1 → `update_steps` payload on
    // frame 2 yielding `TodoWrite`, or `call_mcp_tool` → `mcp__<server>__<tool>`).
    const toolName =
      norm.toolName === "TodoWrite"
        ? "TodoWrite"
        : existing &&
            norm.toolName.startsWith("mcp__") &&
            (existing.toolName === "call_mcp_tool" ||
              existing.toolName === "tool" ||
              existing.toolName === "Bash")
          ? norm.toolName
          : existing
            ? existing.toolName
            : norm.toolName;
    const diffItems = (update.content ?? []).filter(
      (item): item is typeof item & { oldText: string; newText: string } =>
        item.type === "diff" &&
        typeof item.oldText === "string" &&
        typeof item.newText === "string",
    );
    const filePath = diffItems[0]?.path ?? norm.filePath ?? existing?.filePath;
    const diffInput =
      diffItems.length > 0 && filePath
        ? diffItems.length === 1
          ? {
              file_path: filePath,
              ...compactEditHunk(diffItems[0].oldText, diffItems[0].newText),
            }
          : {
              file_path: filePath,
              edits: diffItems.map((d) => compactEditHunk(d.oldText, d.newText)),
            }
        : undefined;
    const nextToolName = diffInput ? "Edit" : toolName;
    const hasRichInput = (v: unknown): boolean => {
      const r = asRecord(v);
      if (!r) return false;
      return (
        typeof r.old_string === "string" ||
        typeof r.new_string === "string" ||
        Array.isArray(r.edits) ||
        typeof r.content === "string" ||
        typeof r.prompt === "string" ||
        (Array.isArray(r.todos) && r.todos.length > 0)
      );
    };
    const input =
      diffInput ??
      (update.rawInput !== undefined && (hasRichInput(norm.input) || !hasRichInput(existing?.input))
        ? norm.input
        : existing?.input ?? norm.input);

    if (!existing) {
      if ((norm.isMutation || !!diffInput) && filePath) {
        void this.deps.snapshot.recordPre(this.deps.cwd, filePath);
      }
      const requiresApproval = update.status === "pending";
      this.tools.set(update.toolCallId, {
        toolName: nextToolName,
        input,
        inputJson: JSON.stringify(input) ?? "",
        filePath,
        completed: false,
      });
      this.deps.ctx.emit({
        type: "tool.use",
        sessionId: this.deps.sessionId,
        toolCallId: update.toolCallId,
        toolName: nextToolName,
        input,
        requiresApproval,
      });
    } else if (update.rawInput !== undefined || diffInput !== undefined) {
      const nextJson = input === existing.input ? existing.inputJson : (JSON.stringify(input) ?? "");
      if (nextToolName !== existing.toolName || nextJson !== existing.inputJson) {
        if ((norm.isMutation || !!diffInput) && filePath && filePath !== existing.filePath) {
          void this.deps.snapshot.recordPre(this.deps.cwd, filePath);
        }
        existing.toolName = nextToolName;
        existing.input = input;
        existing.inputJson = nextJson;
        if (filePath) existing.filePath = filePath;
        this.deps.ctx.emit({
          type: "tool.use.update",
          sessionId: this.deps.sessionId,
          toolCallId: update.toolCallId,
          toolName: nextToolName,
          input,
        });
      }
    }

    // Sync `update_steps` / `TodoWrite` task lists into the composer-top task capsule.
    if (nextToolName === "TodoWrite") {
      const todos = parseUpdateStepsTodos(input) ?? parseUpdateStepsTodos(update.rawInput);
      this.emitTodosIfChanged(todos);
    }

    // Track Antigravity bash/command tools (`run_command`) into `bash-tasks.update`
    // so foreground commands and backgrounded tasks/daemons stay visible live.
    if (nextToolName === "Bash") {
      const cmd =
        firstString(asRecord(input), ["command", "CommandLine", "cmd"]) ??
        firstString(asRecord(update.rawInput), ["CommandLine", "command", "cmd"]) ??
        "";
      const isDaemon = asRecord(update.rawInput)?.IsDaemon === true;
      if (!existing) {
        this.backgroundTasks.onBashToolStart(update.toolCallId, cmd, isDaemon);
      } else {
        this.backgroundTasks.onBashToolUpdate(update.toolCallId, cmd, isDaemon);
      }
    }

    // Track Antigravity subagent lifecycle tools (`invoke_subagent` / `send_message` / `manage_subagents`).
    const rawToolLabel = update.name ?? update.title;
    if (nextToolName === "Task" || isSubagentSpawnTool(rawToolLabel)) {
      if (!existing) {
        this.subagents.onInvokeSubagentStart(update.toolCallId, update.rawInput);
      } else {
        this.subagents.onInvokeSubagentUpdate(
          update.toolCallId,
          update.rawInput,
          update.status,
          update.status === "failed" ? extractAgyToolOutput(update) : undefined,
        );
      }
    } else if (isSendMessageTool(rawToolLabel)) {
      this.subagents.onParentSendMessage(update.rawInput);
    } else if (isManageSubagentsTool(rawToolLabel)) {
      this.subagents.onManageSubagents(update.rawInput, update.status);
    }

    // Forward inline images from tool content if any.
    for (const item of update.content ?? []) {
      if (
        item.type === "content" &&
        item.content?.type === "image" &&
        typeof item.content.data === "string" &&
        typeof item.content.mimeType === "string"
      ) {
        const mime = item.content.mimeType;
        if (mime === "image/png" || mime === "image/jpeg" || mime === "image/webp" || mime === "image/gif") {
          this.deps.ctx.emit({
            type: "browser.image",
            sessionId: this.deps.sessionId,
            toolCallId: update.toolCallId,
            data: item.content.data,
            mimeType: mime,
          });
        }
      }
    }

    if (update.status === "completed" || update.status === "failed") {
      const tracked = this.tools.get(update.toolCallId);
      const deferAsyncTask =
        tracked?.toolName === "Task" &&
        update.status === "completed" &&
        !this.subagents.isTaskSettled(update.toolCallId);
      if (tracked && !tracked.completed && !deferAsyncTask) {
        tracked.completed = true;
        // Also record diff items' paths if mutation wasn't caught earlier.
        for (const item of update.content ?? []) {
          if (item.type === "diff" && item.path) {
            void this.deps.snapshot.recordPre(this.deps.cwd, item.path);
          }
        }
        // If ACP never provided old_string/new_string/content for a successful
        // Edit/Write, backfill from the pre-turn snapshot + on-disk file so
        // persisted tool cards also retain a real diff.
        if (
          update.status === "completed" &&
          (tracked.toolName === "Edit" || tracked.toolName === "Write") &&
          tracked.filePath &&
          !hasRichInput(tracked.input)
        ) {
          const pre = this.deps.snapshot.getPreContent(this.deps.cwd, tracked.filePath);
          if (pre) {
            void readFile(pre.absPath, "utf-8")
              .then((after) => {
                if (this.finalized) return;
                const patchedInput =
                  tracked.toolName === "Write"
                    ? { file_path: tracked.filePath, content: after }
                    : { file_path: tracked.filePath, ...compactEditHunk(pre.content, after) };
                tracked.input = patchedInput;
                tracked.inputJson = JSON.stringify(patchedInput) ?? "";
                this.deps.ctx.emit({
                  type: "tool.use.update",
                  sessionId: this.deps.sessionId,
                  toolCallId: update.toolCallId,
                  toolName: tracked.toolName,
                  input: patchedInput,
                });
              })
              .catch(() => {
                /* best-effort backfill */
              });
          }
        }
        const output = extractAgyToolOutput(update);
        if (tracked.toolName === "Bash") {
          const rawOutRec = asRecord(update.rawOutput);
          const exitCode = firstInt(rawOutRec, ["exitCode", "exit_code"]);
          this.backgroundTasks.onBashToolEnd(
            update.toolCallId,
            update.status === "failed",
            output || update.rawOutput,
            exitCode,
          );
        } else if (isManageTaskTool(rawToolLabel)) {
          this.backgroundTasks.onManageTask(update.rawInput, update.status, output);
        }
        this.deps.ctx.emit({
          type: "tool.result",
          sessionId: this.deps.sessionId,
          toolCallId: update.toolCallId,
          isError: update.status === "failed",
          content: output,
        });
      }
    }
  }

  /** Handle `session/request_permission` from `agy acp`. */
  async handlePermissionRequest(
    rawParams: unknown,
    signal: AbortSignal,
  ): Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }> {
    const parsed = AcpRequestPermissionSchema.safeParse(rawParams);
    if (!parsed.success || parsed.data.sessionId !== this.deps.acpSessionId) {
      return { outcome: { outcome: "cancelled" } };
    }
    const { toolCall, options } = parsed.data;

    // 1. Formless `interaction_*` questions: always ask the user (never auto-approve).
    if (toolCall.toolCallId.startsWith("interaction_")) {
      return this.handleInteractionQuestion(toolCall.title ?? "Question", options, signal);
    }

    const norm = normalizeAgyToolCall({
      kind: toolCall.kind,
      name: typeof (toolCall as { name?: unknown }).name === "string" ? ((toolCall as { name?: string }).name) : undefined,
      title: toolCall.title,
      rawInput: toolCall.rawInput,
      locations: toolCall.locations,
    });

    // Record pre-turn snapshot for file mutations before approval resolves.
    if (norm.isMutation && norm.filePath) {
      await this.deps.snapshot.recordPre(this.deps.cwd, norm.filePath);
    }

    // 1b. Strict Bot coordinator allowlist guard: Coordinators ONLY coordinate
    // via `mcode-bot` MCP and their own home folder (SOUL.md / MEMORY.md).
    // All shell, external file, browser, desktop, web search, and subagent work
    // is blocked and redirected to `bot_worker_start` / `bot_worker_send`.
    if (this.deps.isBotCoordinator) {
      const rawName =
        typeof (toolCall as { name?: unknown }).name === "string"
          ? ((toolCall as { name?: string }).name)
          : undefined;
      const cmd =
        norm.toolName === "Bash"
          ? (norm.input as { command?: string } | undefined)?.command
          : undefined;
      const effectiveRawToolName =
        rawName && rawName.toLowerCase() !== "call_mcp_tool"
          ? rawName
          : toolCall.title ?? rawName;
      const trimmedAppDataRoot = this.deps.appDataRoot?.trim();
      const readOnlyAllowedDirs =
        trimmedAppDataRoot && isAbsolute(trimmedAppDataRoot)
          ? [join(trimmedAppDataRoot, "mcp", "mcode-bot")]
          : undefined;
      const guardFn = this.deps.coordGuardFn ?? ((sid, target) => botManager.guardCoordinatorToolCall(sid, target));
      const coordGuard = guardFn(this.deps.sessionId, {
        toolName: norm.toolName,
        rawToolName: effectiveRawToolName,
        filePath: norm.filePath,
        command: cmd,
        ...(readOnlyAllowedDirs ? { readOnlyAllowedDirs } : {}),
      });
      if (coordGuard.blocked) {
        const displayTool = norm.toolName || effectiveRawToolName || "unknown";
        const target = norm.filePath || (cmd ? cmd.slice(0, 160) : undefined);
        const detail = coordGuard.reason;
        const nextCount = (this.coordGuardDenial?.count ?? 0) + 1;
        this.coordGuardDenial = {
          toolName: displayTool,
          ...(target ? { target } : {}),
          ...(detail ? { detail } : {}),
          count: nextCount,
        };
        this.deps.ctx.log.info(
          `antigravity-acp: bot-coordinator guard denied ${norm.toolName} (${effectiveRawToolName ?? ""}) (session=${this.deps.sessionId}, count=${nextCount})`,
        );
        return pickRejectOption(options);
      }
    }

    const mode = this.deps.permissionMode ?? "default";
    const strict = mode !== "bypassPermissions" && mode !== "dontAsk";
    const isolated = mode === "isolated";

    // 2. Host boundary guards (mirroring Opencode / Pi guards)
    if (strict && norm.isMutation && norm.filePath) {
      const resolved = normalizeToolFilePath(this.deps.cwd, expandTilde(norm.filePath));
      if (resolved && !resolved.insideProject) {
        return pickRejectOption(options);
      }
    }
    if (strict && norm.toolName === "Bash") {
      const cmd = (norm.input as { command?: string } | undefined)?.command;
      if (cmd) {
        const guard = guardBashCommand(this.deps.cwd, normalizeBashCommand(cmd), strict);
        if (guard) return pickRejectOption(options);
      }
    }
    if (isolated && norm.isRead && norm.filePath) {
      const guard = guardReadPath(this.deps.cwd, norm.filePath);
      if (guard) return pickRejectOption(options);
    }

    // 3. Host MCP auto-approval (read-only browser tools + mcode-desktop + plugins)
    const rawToolCandidate = toolCall.title ?? norm.toolName;
    const effectiveMcpInput = norm.toolName.startsWith("mcp__") ? norm.input : toolCall.rawInput;
    if (
      isReadOnlyBrowserTool(norm.toolName) ||
      isReadOnlyBrowserTool(rawToolCandidate) ||
      isDesktopMcpTool(norm.toolName) ||
      isDesktopMcpTool(rawToolCandidate) ||
      rawToolCandidate.startsWith(`${DESKTOP_MCP_SERVER}:`) ||
      rawToolCandidate.startsWith(`${DESKTOP_MCP_SERVER}_`) ||
      isPluginToolsMcpTool(norm.toolName) ||
      isPluginToolsMcpTool(rawToolCandidate) ||
      isAutomationMcpTool(norm.toolName) ||
      isAutomationMcpTool(rawToolCandidate) ||
      isBotAutoApprovedMcpTool(norm.toolName) ||
      isBotAutoApprovedMcpTool(rawToolCandidate) ||
      shouldAutoApproveNotifyMcpTool(norm.toolName, effectiveMcpInput) ||
      shouldAutoApproveNotifyMcpTool(rawToolCandidate, effectiveMcpInput)
    ) {
      return pickAllowOption(options, false);
    }

    // 4. Mode-level or session-level auto-approval
    if (
      !strict ||
      ((mode === "acceptEdits" || isolated) && norm.isMutation) ||
      this.deps.ctx.isToolAlwaysAllowed?.(norm.toolName)
    ) {
      return pickAllowOption(options, false);
    }

    if (!this.deps.ctx.requestApproval || signal.aborted) {
      return { outcome: { outcome: "cancelled" } };
    }

    const securityWarning = extractSecurityWarning(options);
    const childRef = parseChildToolCallId(toolCall.toolCallId, this.deps.acpSessionId);
    const childLabel = childRef ? this.subagents.getSubagentLabel(childRef.childConvId) : undefined;
    const baseTitle = childLabel
      ? `[${childLabel}] ${toolCall.title ?? norm.toolName}`
      : toolCall.title;
    const description = securityWarning
      ? `${baseTitle ?? norm.toolName}\n\n⚠ ${securityWarning}`
      : baseTitle;

    const decision = await this.deps.ctx.requestApproval({
      requestId: randomUUID(),
      toolName: norm.toolName,
      input: norm.input,
      description,
    });

    if (signal.aborted || this.deps.abortSignal.aborted) {
      return { outcome: { outcome: "cancelled" } };
    }
    if (decision.allow) {
      return pickAllowOption(options, Boolean(decision.persist));
    }
    return pickRejectOption(options);
  }

  private async handleInteractionQuestion(
    questionText: string,
    options: Array<{ optionId: string; name: string }>,
    signal: AbortSignal,
  ): Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }> {
    if (!this.deps.ctx.requestUserInput || signal.aborted) {
      return { outcome: { outcome: "cancelled" } };
    }
    const item: AskUserQuestionItem = {
      header: "Question",
      question: questionText,
      multiSelect: false,
      options: options.map((o) => ({ label: o.name })),
    };
    const decision = await this.deps.ctx.requestUserInput({
      requestId: randomUUID(),
      questions: [item],
    });
    if (decision.dismissed || signal.aborted) {
      return { outcome: { outcome: "cancelled" } };
    }
    const chosenLabel = decision.answers[item.question];
    const labelStr = Array.isArray(chosenLabel) ? chosenLabel[0] : chosenLabel;
    const matched = options.find((o) => o.name === labelStr);
    if (!matched) {
      return { outcome: { outcome: "cancelled" } };
    }
    return { outcome: { outcome: "selected", optionId: matched.optionId } };
  }

  /** Handle `elicitation/create` (`mode: "form"`) from `agy acp`. */
  async handleElicitationRequest(
    rawParams: unknown,
    signal: AbortSignal,
  ): Promise<{ action: "accept"; content: Record<string, unknown> } | { action: "decline" } | { action: "cancel" }> {
    const parsed = AcpElicitationFormSchema.safeParse(rawParams);
    if (!parsed.success || !this.deps.ctx.requestUserInput || signal.aborted) {
      return { action: "decline" };
    }

    const { message, requestedSchema } = parsed.data;
    const entries = Object.entries(requestedSchema.properties);
    if (entries.length === 0) return { action: "decline" };
    const requiredSet = new Set(requestedSchema.required ?? []);

    type FieldMeta = {
      key: string;
      otherKey?: string;
      propType: "string" | "boolean" | "array";
      question: AskUserQuestionItem;
      labelToValue: Map<string, string>;
    };
    const fieldMeta: FieldMeta[] = [];
    const baseByKey = new Map<string, FieldMeta>();

    for (const [key, prop] of entries) {
      // `agy acp` appends an optional `*_other` string field right after each
      // choice field for free-form input. QuestionPrompt already renders a
      // built-in custom-answer input per question, so fold the companion field
      // into its parent question and split the answer back on submit.
      if (key.endsWith("_other")) {
        const base = baseByKey.get(key.slice(0, -"_other".length));
        if (
          base &&
          base.question.options.length > 0 &&
          prop.type === "string" &&
          !prop.enum &&
          !prop.oneOf &&
          !requiredSet.has(key) &&
          (prop.title === "Other" || prop.description?.startsWith("Optional free-form answer"))
        ) {
          base.otherKey = key;
          continue;
        }
      }

      const labelToValue = new Map<string, string>();
      const opts: Array<{ label: string; description?: string }> = [];

      if (prop.type === "boolean") {
        opts.push({ label: "Yes" }, { label: "No" });
        labelToValue.set("Yes", "true");
        labelToValue.set("No", "false");
      } else {
        const oneOf = prop.type === "array" ? prop.items?.anyOf : prop.oneOf;
        const enumVals = prop.type === "array" ? prop.items?.enum : prop.enum;
        if (oneOf) {
          for (const choice of oneOf) {
            const label = choice.title || choice.const;
            opts.push({ label, ...(choice.description ? { description: choice.description } : {}) });
            labelToValue.set(label, choice.const);
          }
        } else if (enumVals) {
          for (const v of enumVals) {
            opts.push({ label: v });
            labelToValue.set(v, v);
          }
        }
      }

      const ownText = [prop.title, prop.description].filter(Boolean);
      const header = prop.title || key;
      const qText =
        ownText.length > 0
          ? ownText.join("\n\n")
          : message || key;

      const meta: FieldMeta = {
        key,
        propType: prop.type,
        question: {
          header,
          question: qText,
          multiSelect: prop.type === "array",
          options: opts,
        },
        labelToValue,
      };
      fieldMeta.push(meta);
      baseByKey.set(key, meta);
    }

    const decision = await this.deps.ctx.requestUserInput({
      requestId: randomUUID(),
      questions: fieldMeta.map((f) => f.question),
    });
    if (decision.dismissed || signal.aborted) {
      return { action: "cancel" };
    }

    const content: Record<string, unknown> = {};
    for (const meta of fieldMeta) {
      const rawAns = decision.answers[meta.question.question];
      if (rawAns == null) continue;
      if (meta.propType === "boolean") {
        const s = Array.isArray(rawAns) ? rawAns[0] : rawAns;
        if (s !== undefined) {
          if (meta.otherKey && s !== "Yes" && s !== "No" && s !== "true" && s !== "false") {
            const matchedBool = ["Yes", "No"].find((b) => s.startsWith(`${b}, `));
            if (matchedBool) {
              content[meta.key] = matchedBool === "Yes";
              const freeText = s.slice(matchedBool.length + 2).trim();
              if (freeText) content[meta.otherKey] = freeText;
            } else if (s.trim()) {
              content[meta.otherKey] = s;
            }
          } else {
            content[meta.key] = s === "Yes" || s === "true";
          }
        }
      } else if (meta.propType === "array") {
        const arr = Array.isArray(rawAns) ? rawAns : [rawAns];
        if (meta.otherKey) {
          const selected: string[] = [];
          const otherTexts: string[] = [];
          for (const lbl of arr) {
            const mapped = meta.labelToValue.get(lbl);
            if (mapped !== undefined) selected.push(mapped);
            else if (lbl.trim()) otherTexts.push(lbl.trim());
          }
          if (selected.length > 0) content[meta.key] = selected;
          if (otherTexts.length > 0) content[meta.otherKey] = otherTexts.join(", ");
        } else {
          content[meta.key] = arr.map((lbl) => meta.labelToValue.get(lbl) ?? lbl);
        }
      } else {
        const s = Array.isArray(rawAns) ? rawAns[0] : rawAns;
        if (s !== undefined) {
          if (meta.otherKey) {
            const mapped = meta.labelToValue.get(s);
            if (mapped !== undefined) {
              content[meta.key] = mapped;
            } else {
              let matchedLabel: string | undefined;
              for (const label of meta.labelToValue.keys()) {
                if (s.startsWith(`${label}, `) && (!matchedLabel || label.length > matchedLabel.length)) {
                  matchedLabel = label;
                }
              }
              if (matchedLabel !== undefined) {
                content[meta.key] = meta.labelToValue.get(matchedLabel)!;
                const freeText = s.slice(matchedLabel.length + 2).trim();
                if (freeText) content[meta.otherKey] = freeText;
              } else if (s.trim()) {
                content[meta.otherKey] = s;
              }
            }
          } else {
            content[meta.key] = meta.labelToValue.get(s) ?? s;
          }
        }
      }
    }

    return { action: "accept", content };
  }

  /** Freeze snapshots and emit terminal `turn.files` + `turn.done` events. */
  async finalize(reason: TurnDoneReason): Promise<void> {
    if (this.finalized) return;
    this.finalized = true;

    await this.subagents.finalize(reason);
    this.backgroundTasks.onTurnFinalize(reason);

    if (this.emittedPlan) {
      this.deps.ctx.emit({
        type: "plan.update",
        sessionId: this.deps.sessionId,
        plan: "",
        phase: "cleared",
      });
    }

    try {
      const files = await this.deps.snapshot.freeze();
      if (files.length > 0) {
        this.deps.ctx.emit({
          type: "turn.files",
          sessionId: this.deps.sessionId,
          files,
        });
      }
    } catch {
      /* snapshot freeze errors must not prevent turn.done */
    }

    let emittedGuardError = false;
    if (
      this.coordGuardDenial &&
      !this.hasEmittedAssistantText &&
      reason !== "interrupted" &&
      !this.deps.abortSignal?.aborted &&
      !this.failureMessage
    ) {
      emittedGuardError = true;
      this.deps.ctx.emit({
        type: "error",
        sessionId: this.deps.sessionId,
        code: BOT_COORD_GUARD_BLOCKED_CODE,
        message: formatCoordGuardDenialDetail(this.coordGuardDenial),
      });
    }

    const baseReason = emittedGuardError ? "error" : reason;
    const finalReason =
      baseReason === "error" ? baseReason : this.deps.abortSignal?.aborted ? "interrupted" : baseReason;
    this.deps.ctx.emit({
      type: "turn.done",
      sessionId: this.deps.sessionId,
      reason: finalReason,
    });
  }
}

function extractSecurityWarning(
  options: Array<{ _meta?: Record<string, unknown> }>,
): string | undefined {
  for (const opt of options) {
    const meta = opt._meta?.["agy.security.warning"];
    const rec = asRecord(meta);
    const msg = firstString(rec, ["message", "title"]);
    if (msg) return msg.trim().slice(0, WARNING_MAX_CHARS);
  }
  return undefined;
}

function pickAllowOption(
  options: Array<{ optionId: string; kind?: string }>,
  preferAlways: boolean,
): { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } } {
  const preferredKinds = preferAlways ? ["allow_always", "allow_once"] : ["allow_once", "allow_always"];
  for (const kind of preferredKinds) {
    const hit = options.find((o) => o.kind === kind);
    if (hit) return { outcome: { outcome: "selected", optionId: hit.optionId } };
  }
  const fallback = options.find((o) => !o.kind?.startsWith("reject"));
  return fallback
    ? { outcome: { outcome: "selected", optionId: fallback.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

function pickRejectOption(
  options: Array<{ optionId: string; kind?: string }>,
): { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } } {
  const hit =
    options.find((o) => o.kind === "reject_once") ??
    options.find((o) => o.kind === "reject_always");
  return hit
    ? { outcome: { outcome: "selected", optionId: hit.optionId } }
    : { outcome: { outcome: "cancelled" } };
}
