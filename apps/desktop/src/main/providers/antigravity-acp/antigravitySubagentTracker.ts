/**
 * Antigravity ACP subagent tracker — bridges `agy acp`'s native subagent tools
 * (`invoke_subagent`, `manage_subagents`, `send_message`, plus forwarded child
 * tool calls `<childConvId>:<toolCallId>`) and on-disk `transcript.jsonl` logs
 * into Mcode's provider-neutral `subagent.update` and `subagent.transcript`
 * channels.
 *
 * Pure Node (no Electron imports) so headless smoke tests can exercise both the
 * ACP-only path and the disk-tailing path directly.
 */
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderContext } from "@contracts/provider";
import type {
  SubagentSnapshot,
  SubagentTranscriptBlock,
  TurnDoneReason,
} from "@contracts/runtime";
import type { AcpToolCallUpdate } from "./acpProtocol.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHILD_TOOL_ID_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;

const POLL_INTERVAL_MS = 300;
const SESSION_MTIME_SLACK_MS = 60_000;
const SUMMARY_MAX_CHARS = 240;

export interface NormalizedAgyTool {
  toolName: string;
  input: unknown;
  filePath?: string;
  isMutation: boolean;
  isRead: boolean;
}

export interface AntigravitySubagentCarryover {
  subagents: SubagentSnapshot[];
  transcripts: Record<string, SubagentTranscriptBlock[]>;
  childConvToTaskId: Array<[string, string]>;
  tailedStates?: Array<[string, TailedFileSnapshot]>;
}

interface TailedFileSnapshot {
  byteOffset: number;
  partialLine: string;
  seenStepIndices: number[];
  cumulativeTokens: number;
  toolUses: number;
  pendingToolBlockIndices: number[];
  reportedToParent: boolean;
  latestSummary?: string;
}

interface TailedFileState {
  byteOffset: number;
  partialLine: string;
  seenStepIndices: Set<number>;
  cumulativeTokens: number;
  toolUses: number;
  pendingToolBlockIndices: number[];
  reportedToParent: boolean;
  latestSummary?: string;
}

interface ActiveChildTool {
  taskId: string;
  childConvId: string;
  blockIndex: number;
  toolName: string;
  claimedByTranscript: boolean;
}

interface QueuedChildToolEvent {
  rawCallId: string;
  update: AcpToolCallUpdate;
  norm: NormalizedAgyTool;
}

export interface AntigravitySubagentTrackerDeps {
  sessionId: string;
  acpSessionId: string;
  appDataRoot?: string;
  sessionOpenedAt?: number;
  abortSignal: AbortSignal;
  ctx: ProviderContext;
  normalizeToolCall: (update: {
    kind?: string;
    name?: string;
    title?: string;
    rawInput?: unknown;
    locations?: Array<{ path?: string }>;
  }) => NormalizedAgyTool;
  extractToolOutput: (update: AcpToolCallUpdate) => unknown;
  onTaskSettled?: (toolUseId: string, isError: boolean, summary: string) => void;
  carryover?: AntigravitySubagentCarryover;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val != null && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function firstStr(rec: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!rec) return undefined;
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

function clampSummary(text: string): string {
  const single = text.trim().replace(/\s+/g, " ");
  return single.length > SUMMARY_MAX_CHARS ? `${single.slice(0, SUMMARY_MAX_CHARS - 1)}…` : single;
}

/** `agy` `transcript.jsonl` serializes string tool arguments as JSON-encoded
 *  strings (e.g. `"\"D:/foo.ts\""`). Safely unwrap once when valid JSON. */
export function unwrapTranscriptArgValue(val: unknown): unknown {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\"")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    trimmed === "true" ||
    trimmed === "false" ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

function unwrapTranscriptArgs(raw: unknown): Record<string, unknown> {
  const rec = asRecord(raw);
  if (!rec) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = unwrapTranscriptArgValue(v);
  }
  return out;
}

/** Parse `<childConversationUuid>:<childToolCallId>` emitted by `agy acp` when
 *  forwarding waiting child steps (permission prompts / questions). */
export function parseChildToolCallId(
  toolCallId: string,
  parentAcpSessionId?: string,
): { childConvId: string; childToolCallId: string } | null {
  const m = CHILD_TOOL_ID_RE.exec(toolCallId);
  if (!m) return null;
  const childConvId = m[1]!;
  const childToolCallId = m[2]!;
  if (parentAcpSessionId && childConvId.toLowerCase() === parentAcpSessionId.toLowerCase()) {
    return null;
  }
  return { childConvId, childToolCallId };
}

export function isSubagentSpawnTool(nameOrTitle: string | undefined): boolean {
  if (!nameOrTitle) return false;
  return /\binvoke[_\s]?subagent\b/i.test(nameOrTitle);
}

export function isManageSubagentsTool(nameOrTitle: string | undefined): boolean {
  if (!nameOrTitle) return false;
  return /\bmanage[_\s]?subagents\b/i.test(nameOrTitle);
}

export function isSendMessageTool(nameOrTitle: string | undefined): boolean {
  if (!nameOrTitle) return false;
  return /\bsend[_\s]?message\b/i.test(nameOrTitle);
}

export function extractInvokeSubagentInfo(rawInput: unknown): {
  description: string;
  subagentType?: string;
  prompt?: string;
  model?: string;
  taskInput: Record<string, unknown>;
} {
  const rec = asRecord(rawInput);
  const typeName = firstStr(rec, ["TypeName", "typeName", "type_name", "subagent_type"]);
  const role = firstStr(rec, ["Role", "role", "description"]);
  const prompt = firstStr(rec, ["Prompt", "prompt", "task"]);
  const model = firstStr(rec, ["Model", "model"]);
  const description =
    role ||
    typeName ||
    (prompt ? clampSummary(prompt.slice(0, 80)) : "Subagent");
  const taskInput: Record<string, unknown> = {
    description,
    ...(typeName ? { subagent_type: typeName } : {}),
    ...(prompt ? { prompt } : {}),
    ...(model ? { model } : {}),
  };
  return { description, subagentType: typeName, prompt, model, taskInput };
}

/** Extract `sender` and prompt text from line 0 of an `agy` subagent
 *  `transcript.jsonl` `SYSTEM_MESSAGE`. */
export function parseSystemMessageHeader(content: string): {
  sender?: string;
  prompt?: string;
} {
  const senderMatch = /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(
    content,
  );
  const sender = senderMatch?.[1];
  const marker = "content=";
  const idx = content.indexOf(marker);
  let prompt: string | undefined;
  if (idx !== -1) {
    let rest = content.slice(idx + marker.length);
    const endIdx = rest.lastIndexOf("\n</SYSTEM_MESSAGE>");
    if (endIdx !== -1) rest = rest.slice(0, endIdx);
    const trimmed = rest.trim();
    if (trimmed) prompt = trimmed;
  }
  return { sender, prompt };
}

interface RawTranscriptLine {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  thought?: string;
  thinking?: string;
  content?: string;
  tool_calls?: Array<{ name?: string; args?: unknown }>;
}

export class AntigravitySubagentTracker {
  private readonly subagents = new Map<string, SubagentSnapshot>();
  private readonly transcripts = new Map<string, SubagentTranscriptBlock[]>();
  private readonly childConvToTaskId = new Map<string, string>();
  private readonly taskIdToChildConv = new Map<string, string>();
  private readonly pendingUnlinkedTaskIds: string[] = [];
  private readonly settledTaskIds = new Set<string>();
  private readonly tailedFiles = new Map<string, TailedFileState>();
  private readonly activeChildTools = new Map<string, ActiveChildTool>();
  private readonly queuedChildEvents = new Map<string, QueuedChildToolEvent[]>();
  private readonly nonMatchingBrainDirs = new Set<string>();
  private readonly sessionOpenedAt: number;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight: Promise<void> | null = null;
  private finalized = false;

  constructor(private readonly deps: AntigravitySubagentTrackerDeps) {
    this.sessionOpenedAt = deps.sessionOpenedAt ?? Date.now();
    if (deps.carryover) {
      for (const snap of deps.carryover.subagents) {
        this.subagents.set(snap.taskId, { ...snap });
        if (snap.status !== "running" && snap.toolUseId) {
          this.settledTaskIds.add(snap.toolUseId);
        }
      }
      for (const [k, blocks] of Object.entries(deps.carryover.transcripts)) {
        this.transcripts.set(k, [...blocks]);
      }
      for (const [cid, tid] of deps.carryover.childConvToTaskId) {
        this.childConvToTaskId.set(cid, tid);
        this.taskIdToChildConv.set(tid, cid);
      }
      for (const [cid, ts] of deps.carryover.tailedStates ?? []) {
        this.tailedFiles.set(cid, {
          byteOffset: ts.byteOffset,
          partialLine: ts.partialLine,
          seenStepIndices: new Set(ts.seenStepIndices),
          cumulativeTokens: ts.cumulativeTokens,
          toolUses: ts.toolUses,
          pendingToolBlockIndices: [...ts.pendingToolBlockIndices],
          reportedToParent: ts.reportedToParent,
          latestSummary: ts.latestSummary,
        });
      }
    }
  }

  getSubagentLabel(childConvId: string): string | undefined {
    const taskId = this.childConvToTaskId.get(childConvId);
    if (!taskId) return undefined;
    const snap = this.subagents.get(taskId);
    if (!snap) return undefined;
    return snap.subagentType
      ? `${snap.description} (${snap.subagentType})`
      : snap.description;
  }

  isTaskSettled(toolUseId: string): boolean {
    return this.settledTaskIds.has(toolUseId);
  }

  onInvokeSubagentStart(toolCallId: string, rawInput: unknown): void {
    if (this.finalized) return;
    const info = extractInvokeSubagentInfo(rawInput);
    const existing = this.subagents.get(toolCallId);
    if (!existing) {
      this.subagents.set(toolCallId, {
        taskId: toolCallId,
        toolUseId: toolCallId,
        description: info.description,
        ...(info.prompt ? { prompt: info.prompt } : {}),
        ...(info.subagentType ? { subagentType: info.subagentType } : {}),
        status: "running",
        startedAt: Date.now(),
      });
      this.pendingUnlinkedTaskIds.push(toolCallId);
      this.emitRoster();
      this.ensurePolling();
      this.triggerPollSoon();
    } else {
      this.onInvokeSubagentUpdate(toolCallId, rawInput);
    }
  }

  onInvokeSubagentUpdate(
    toolCallId: string,
    rawInput: unknown,
    status?: string,
    errorOutput?: unknown,
  ): void {
    if (this.finalized) return;
    const snap = this.subagents.get(toolCallId);
    if (!snap) return;

    let changed = false;
    if (rawInput !== undefined) {
      const info = extractInvokeSubagentInfo(rawInput);
      if (info.description && info.description !== "Subagent" && info.description !== snap.description) {
        snap.description = info.description;
        changed = true;
      }
      if (info.prompt && info.prompt !== snap.prompt) {
        snap.prompt = info.prompt;
        changed = true;
      }
      if (info.subagentType && info.subagentType !== snap.subagentType) {
        snap.subagentType = info.subagentType;
        changed = true;
      }
    }

    if (status === "failed" && snap.status === "running") {
      const errText =
        typeof errorOutput === "string" && errorOutput.trim()
          ? errorOutput.trim()
          : "Subagent invocation failed";
      snap.status = "failed";
      snap.endedAt = Date.now();
      snap.error = errText;
      this.removePendingTaskId(toolCallId);
      this.settledTaskIds.add(toolCallId);
      changed = true;
    }

    if (changed) this.emitRoster();
  }

  onParentSendMessage(rawInput: unknown): void {
    if (this.finalized) return;
    const rec = asRecord(rawInput);
    const recipient = firstStr(rec, ["Recipient", "recipient"]);
    if (!recipient) return;
    const taskId = this.childConvToTaskId.get(recipient);
    if (!taskId) return;
    const snap = this.subagents.get(taskId);
    if (!snap || snap.status === "killed") return;

    if (snap.status !== "running") {
      snap.status = "running";
      snap.endedAt = undefined;
      snap.error = undefined;
      const tstate = this.tailedFiles.get(recipient);
      if (tstate) tstate.reportedToParent = false;
      this.emitRoster();
    }
    this.ensurePolling();
    this.triggerPollSoon();
  }

  onManageSubagents(rawInput: unknown, status?: string): void {
    if (this.finalized) return;
    if (status === "failed") return;
    const rec = asRecord(rawInput);
    if (!rec) return;
    const action = firstStr(rec, ["Action", "action"])?.toLowerCase();
    if (action === "kill") {
      const ids = rec.ConversationIds ?? rec.conversationIds ?? rec.conversation_ids;
      if (!Array.isArray(ids)) return;
      let changed = false;
      for (const rawId of ids) {
        if (typeof rawId !== "string") continue;
        const taskId = this.childConvToTaskId.get(rawId);
        if (!taskId) continue;
        const snap = this.subagents.get(taskId);
        if (snap && snap.status === "running") {
          this.settleSubagent(snap, "killed", undefined, "Killed by parent agent");
          changed = true;
        }
      }
      if (changed) this.emitRoster();
    } else if (action === "kill_all") {
      let changed = false;
      for (const snap of this.subagents.values()) {
        if (snap.status === "running") {
          this.settleSubagent(snap, "killed", undefined, "Killed by parent agent");
          changed = true;
        }
      }
      if (changed) this.emitRoster();
    }
  }

  onChildToolUpdate(
    childConvId: string,
    rawCallId: string,
    update: AcpToolCallUpdate,
    norm: NormalizedAgyTool,
  ): void {
    if (this.finalized) return;
    let taskId = this.childConvToTaskId.get(childConvId);
    if (!taskId) {
      // Fast-path when only one unlinked invoke_subagent is waiting; otherwise
      // queue until pollBrainOnce() resolves exact childConvId via sender+Prompt.
      if (this.pendingUnlinkedTaskIds.length === 1 && !this.deps.appDataRoot) {
        taskId = this.pendingUnlinkedTaskIds.shift()!;
        this.linkChildConv(childConvId, taskId);
      } else {
        const queue = this.queuedChildEvents.get(childConvId) ?? [];
        queue.push({ rawCallId, update, norm });
        this.queuedChildEvents.set(childConvId, queue);
        if (this.deps.appDataRoot) {
          this.ensurePolling();
          void this.pollBrainOnce().then(() => {
            if (!this.finalized && !this.childConvToTaskId.has(childConvId)) {
              this.fallbackLinkAndDrain(childConvId);
            }
          });
        } else {
          this.fallbackLinkAndDrain(childConvId);
        }
        return;
      }
    }
    this.applyChildToolEvent(childConvId, taskId, rawCallId, update, norm);
  }

  private fallbackLinkAndDrain(childConvId: string): void {
    let taskId = this.childConvToTaskId.get(childConvId);
    if (!taskId) {
      if (this.pendingUnlinkedTaskIds.length > 0) {
        taskId = this.pendingUnlinkedTaskIds.shift()!;
      } else {
        taskId = childConvId;
        this.subagents.set(taskId, {
          taskId,
          toolUseId: taskId,
          description: `Subagent ${childConvId.slice(0, 8)}`,
          status: "running",
          startedAt: Date.now(),
        });
        this.emitRoster();
      }
      this.linkChildConv(childConvId, taskId);
    }
    this.drainQueuedChildEvents(childConvId, taskId);
  }

  private drainQueuedChildEvents(childConvId: string, taskId: string): void {
    const queued = this.queuedChildEvents.get(childConvId);
    if (!queued || queued.length === 0) return;
    this.queuedChildEvents.delete(childConvId);
    for (const ev of queued) {
      this.applyChildToolEvent(childConvId, taskId, ev.rawCallId, ev.update, ev.norm);
    }
  }

  private applyChildToolEvent(
    childConvId: string,
    taskId: string,
    rawCallId: string,
    update: AcpToolCallUpdate,
    norm: NormalizedAgyTool,
  ): void {
    const snap = this.subagents.get(taskId);
    if (!snap) return;

    const acpKey = `${childConvId}:${rawCallId}`;
    const blocks = [...(this.transcripts.get(taskId) ?? [])];
    let active = this.activeChildTools.get(acpKey);

    const terminal = update.status === "completed" || update.status === "failed";
    const blockStatus: "running" | "done" | "error" =
      update.status === "failed"
        ? "error"
        : update.status === "completed"
          ? "done"
          : "running";

    if (!active) {
      // Check if transcript.jsonl already pushed a matching running block for this toolName.
      const matchIdx = blocks.findIndex(
        (b, idx) =>
          b.kind === "tool_use" &&
          b.toolName === norm.toolName &&
          b.status === "running" &&
          !Array.from(this.activeChildTools.values()).some((a) => a.taskId === taskId && a.blockIndex === idx),
      );
      if (matchIdx !== -1) {
        active = {
          taskId,
          childConvId,
          blockIndex: matchIdx,
          toolName: norm.toolName,
          claimedByTranscript: true,
        };
        this.activeChildTools.set(acpKey, active);
      } else {
        const blockIndex = blocks.length;
        blocks.push({
          kind: "tool_use",
          toolCallId: acpKey,
          toolName: norm.toolName,
          input: norm.input,
          status: blockStatus,
          ...(terminal ? { result: this.deps.extractToolOutput(update) } : {}),
        });
        active = {
          taskId,
          childConvId,
          blockIndex,
          toolName: norm.toolName,
          claimedByTranscript: false,
        };
        this.activeChildTools.set(acpKey, active);
        if (snap.lastToolName !== norm.toolName) {
          snap.lastToolName = norm.toolName;
          this.emitRoster();
        }
      }
    }

    const existingBlock = blocks[active.blockIndex];
    if (existingBlock && existingBlock.kind === "tool_use") {
      blocks[active.blockIndex] = {
        ...existingBlock,
        toolName: norm.toolName,
        input: update.rawInput !== undefined ? norm.input : existingBlock.input,
        status: blockStatus,
        ...(terminal ? { result: this.deps.extractToolOutput(update) } : {}),
      };
    }

    this.transcripts.set(taskId, blocks);
    this.emitTranscript(taskId, blocks);
  }

  private linkChildConv(childConvId: string, taskId: string, drainQueue = true): void {
    this.childConvToTaskId.set(childConvId, taskId);
    this.taskIdToChildConv.set(taskId, childConvId);
    this.removePendingTaskId(taskId);
    if (drainQueue) {
      this.drainQueuedChildEvents(childConvId, taskId);
    }
  }

  private removePendingTaskId(taskId: string): void {
    const idx = this.pendingUnlinkedTaskIds.indexOf(taskId);
    if (idx !== -1) this.pendingUnlinkedTaskIds.splice(idx, 1);
  }

  private ensurePolling(): void {
    if (this.finalized || this.pollTimer || !this.deps.appDataRoot) return;
    this.pollTimer = setInterval(() => {
      if (this.finalized || this.deps.abortSignal.aborted) {
        this.stopPolling();
        return;
      }
      void this.pollBrainOnce();
    }, POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
  }

  private triggerPollSoon(): void {
    if (this.finalized || !this.deps.appDataRoot) return;
    const t = setTimeout(() => {
      if (!this.finalized) void this.pollBrainOnce();
    }, 60);
    t.unref?.();
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async pollBrainOnce(): Promise<void> {
    if (!this.deps.appDataRoot) return;
    if (this.pollInFlight) return this.pollInFlight;
    const work = this.doPollBrainOnce().finally(() => {
      if (this.pollInFlight === work) this.pollInFlight = null;
    });
    this.pollInFlight = work;
    return work;
  }

  private async doPollBrainOnce(): Promise<void> {
    const root = this.deps.appDataRoot;
    if (!root) return;
    const brainRoot = join(root, "brain");

    // 1. Discover any new child conversation dirs belonging to this acpSessionId
    let entries: Array<{ name: string; isDirectory: () => boolean }>;
    try {
      entries = await readdir(brainRoot, { withFileTypes: true });
    } catch {
      return;
    }

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const dirName = ent.name;
      if (!UUID_RE.test(dirName)) continue;
      if (dirName.toLowerCase() === this.deps.acpSessionId.toLowerCase()) continue;
      if (this.nonMatchingBrainDirs.has(dirName)) continue;
      if (this.childConvToTaskId.has(dirName)) continue;

      const logPath = join(brainRoot, dirName, ".system_generated", "logs", "transcript.jsonl");
      const st = await stat(logPath).catch(() => null);
      if (!st) continue;
      if (st.mtimeMs < this.sessionOpenedAt - SESSION_MTIME_SLACK_MS) {
        this.nonMatchingBrainDirs.add(dirName);
        continue;
      }

      const firstChunk = await readPrefixUtf8(logPath, 8192);
      if (!firstChunk) continue;
      const newlineIdx = firstChunk.indexOf("\n");
      if (newlineIdx === -1 && st.size > firstChunk.length) continue;
      const firstLine = (newlineIdx === -1 ? firstChunk : firstChunk.slice(0, newlineIdx)).trim();
      if (!firstLine) continue;

      let parsed0: RawTranscriptLine;
      try {
        parsed0 = JSON.parse(firstLine) as RawTranscriptLine;
      } catch {
        continue;
      }
      if (typeof parsed0.content !== "string") continue;
      const hdr = parseSystemMessageHeader(parsed0.content);
      if (!hdr.sender || hdr.sender.toLowerCase() !== this.deps.acpSessionId.toLowerCase()) {
        this.nonMatchingBrainDirs.add(dirName);
        continue;
      }

      const taskId = this.matchPendingTaskForChild(dirName, hdr.prompt);
      // Defer draining queued ACP child tool calls until after tailing
      // transcript.jsonl so earlier disk steps land before the waiting ACP step.
      this.linkChildConv(dirName, taskId, false);
    }

    // 2. Tail transcript.jsonl for all linked child conversations that are running
    // (or have unread bytes during finalization).
    let rosterDirty = false;
    for (const [childConvId, taskId] of this.childConvToTaskId) {
      const snap = this.subagents.get(taskId);
      if (!snap) continue;
      if (snap.status !== "running" && !this.finalized) continue;

      const logPath = join(brainRoot, childConvId, ".system_generated", "logs", "transcript.jsonl");
      const changed = await this.tailChildTranscript(childConvId, taskId, snap, logPath);
      if (changed.rosterChanged) rosterDirty = true;
      if (changed.transcriptChanged) {
        const blocks = this.transcripts.get(taskId);
        if (blocks) this.emitTranscript(taskId, blocks);
      }
      this.drainQueuedChildEvents(childConvId, taskId);
    }

    if (rosterDirty) {
      this.emitRoster();
    }
  }

  private matchPendingTaskForChild(childConvId: string, childPrompt?: string): string {
    if (this.pendingUnlinkedTaskIds.length > 0) {
      if (childPrompt) {
        const needle = childPrompt.trim();
        const exactIdx = this.pendingUnlinkedTaskIds.findIndex((tid) => {
          const p = this.subagents.get(tid)?.prompt?.trim();
          return p && p === needle;
        });
        if (exactIdx !== -1) {
          return this.pendingUnlinkedTaskIds.splice(exactIdx, 1)[0]!;
        }
        const prefixIdx = this.pendingUnlinkedTaskIds.findIndex((tid) => {
          const p = this.subagents.get(tid)?.prompt?.trim();
          return p && (needle.includes(p) || p.includes(needle));
        });
        if (prefixIdx !== -1) {
          return this.pendingUnlinkedTaskIds.splice(prefixIdx, 1)[0]!;
        }
      }
      return this.pendingUnlinkedTaskIds.shift()!;
    }

    // Fallback: subagent discovered on disk without an in-memory invoke_subagent call
    const snap: SubagentSnapshot = {
      taskId: childConvId,
      toolUseId: childConvId,
      description: childPrompt ? clampSummary(childPrompt.slice(0, 60)) : `Subagent ${childConvId.slice(0, 8)}`,
      ...(childPrompt ? { prompt: childPrompt } : {}),
      status: "running",
      startedAt: Date.now(),
    };
    this.subagents.set(childConvId, snap);
    this.emitRoster();
    return childConvId;
  }

  private async tailChildTranscript(
    childConvId: string,
    taskId: string,
    snap: SubagentSnapshot,
    logPath: string,
  ): Promise<{ rosterChanged: boolean; transcriptChanged: boolean }> {
    const st = await stat(logPath).catch(() => null);
    if (!st) return { rosterChanged: false, transcriptChanged: false };

    let state = this.tailedFiles.get(childConvId);
    if (!state) {
      state = {
        byteOffset: 0,
        partialLine: "",
        seenStepIndices: new Set(),
        cumulativeTokens: snap.totalTokens ?? 0,
        toolUses: snap.toolUses ?? 0,
        pendingToolBlockIndices: [],
        reportedToParent: false,
      };
      this.tailedFiles.set(childConvId, state);
    }

    if (st.size <= state.byteOffset) {
      return { rosterChanged: false, transcriptChanged: false };
    }

    const chunk = await readRangeUtf8(logPath, state.byteOffset, st.size - state.byteOffset);
    state.byteOffset = st.size;
    if (!chunk) return { rosterChanged: false, transcriptChanged: false };

    const combined = state.partialLine + chunk;
    const parts = combined.split(/\r?\n/);
    state.partialLine = parts.pop() ?? "";

    let rosterChanged = false;
    let transcriptChanged = false;
    const blocks = [...(this.transcripts.get(taskId) ?? [])];

    for (const rawLine of parts) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let entry: RawTranscriptLine;
      try {
        entry = JSON.parse(trimmed) as RawTranscriptLine;
      } catch {
        continue;
      }

      const stepIdx = typeof entry.step_index === "number" ? entry.step_index : -1;
      if (stepIdx >= 0) {
        if (state.seenStepIndices.has(stepIdx)) continue;
        state.seenStepIndices.add(stepIdx);
      }

      if (entry.type === "SYSTEM_MESSAGE") {
        if (stepIdx > 0 && snap.status !== "running" && snap.status !== "killed") {
          snap.status = "running";
          snap.endedAt = undefined;
          state.reportedToParent = false;
          rosterChanged = true;
        }
        continue;
      }

      if (entry.type === "PLANNER_RESPONSE") {
        const stepTokens =
          nonNegInt(entry.input_tokens) +
          nonNegInt(entry.cache_read_tokens) +
          nonNegInt(entry.output_tokens);
        if (stepTokens > 0) {
          state.cumulativeTokens += stepTokens;
          if (state.cumulativeTokens > (snap.totalTokens ?? 0)) {
            snap.totalTokens = state.cumulativeTokens;
            rosterChanged = true;
          }
        }

        const thought =
          typeof entry.thought === "string" && entry.thought.trim()
            ? entry.thought
            : typeof entry.thinking === "string" && entry.thinking.trim()
              ? entry.thinking
              : undefined;
        if (thought) {
          blocks.push({ kind: "thinking", text: thought });
          transcriptChanged = true;
        }

        const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
        if (toolCalls.length > 0) {
          for (let i = 0; i < toolCalls.length; i++) {
            const tc = toolCalls[i]!;
            const rawName = typeof tc.name === "string" && tc.name ? tc.name : "tool";
            const args = unwrapTranscriptArgs(tc.args);

            if (rawName === "send_message") {
              const recipient = firstStr(args, ["Recipient", "recipient"]);
              const msg = firstStr(args, ["Message", "message"]);
              const isToParent =
                recipient?.toLowerCase() === this.deps.acpSessionId.toLowerCase();
              if (isToParent) {
                state.reportedToParent = true;
                if (msg) {
                  state.latestSummary = msg;
                  snap.summary = clampSummary(msg);
                  rosterChanged = true;
                }
              }
              const blockIdx = blocks.length;
              blocks.push({
                kind: "tool_use",
                toolCallId: `${childConvId}:step-${stepIdx}-${i}`,
                toolName: "SendMessage",
                input: {
                  recipient: isToParent ? "parent" : recipient,
                  ...(msg ? { message: msg } : {}),
                },
                status: "running",
              });
              state.pendingToolBlockIndices.push(blockIdx);
              transcriptChanged = true;
              continue;
            }

            const norm = this.deps.normalizeToolCall({ name: rawName, rawInput: args });
            state.toolUses += 1;
            snap.toolUses = state.toolUses;
            snap.lastToolName = norm.toolName;
            rosterChanged = true;

            // Reconcile against any live ACP child tool_call (<childConvId>:<rawCallId>)
            // so a permission-prompted tool call isn't rendered twice.
            let matchedActive: ActiveChildTool | undefined;
            for (const act of this.activeChildTools.values()) {
              if (
                act.taskId === taskId &&
                !act.claimedByTranscript &&
                act.toolName === norm.toolName
              ) {
                matchedActive = act;
                break;
              }
            }

            if (matchedActive) {
              matchedActive.claimedByTranscript = true;
              state.pendingToolBlockIndices.push(matchedActive.blockIndex);
              const existing = blocks[matchedActive.blockIndex];
              if (existing && existing.kind === "tool_use") {
                blocks[matchedActive.blockIndex] = {
                  ...existing,
                  input: norm.input,
                };
                transcriptChanged = true;
              }
            } else {
              const blockIdx = blocks.length;
              blocks.push({
                kind: "tool_use",
                toolCallId: `${childConvId}:step-${stepIdx}-${i}`,
                toolName: norm.toolName,
                input: norm.input,
                status: "running",
              });
              state.pendingToolBlockIndices.push(blockIdx);
              transcriptChanged = true;
            }
          }
        }

        if (typeof entry.content === "string" && entry.content.trim().length > 0) {
          blocks.push({ kind: "text", text: entry.content });
          transcriptChanged = true;

          if (toolCalls.length === 0 && state.reportedToParent && snap.status === "running") {
            const summary = state.latestSummary || entry.content;
            this.settleSubagent(snap, "completed", summary);
            rosterChanged = true;
          }
        }
        continue;
      }

      if (entry.type === "GENERIC" || entry.type === "TOOL_RESULT" || entry.type === "ERROR") {
        const blockIdx = state.pendingToolBlockIndices.shift();
        if (blockIdx !== undefined) {
          const blk = blocks[blockIdx];
          if (blk && blk.kind === "tool_use") {
            const isErr = entry.status === "ERROR" || entry.type === "ERROR";
            // Preserve richer rawOutput if the ACP child event already populated it.
            const hasExistingResult =
              blk.status !== "running" && blk.result !== undefined && blk.result !== "";
            blocks[blockIdx] = {
              ...blk,
              status: isErr ? "error" : "done",
              result: hasExistingResult ? blk.result : (entry.content ?? ""),
            };
            transcriptChanged = true;
          }
        }
      }
    }

    if (transcriptChanged) {
      this.transcripts.set(taskId, blocks);
    }

    return { rosterChanged, transcriptChanged };
  }

  private settleSubagent(
    snap: SubagentSnapshot,
    status: "completed" | "failed" | "killed",
    summary?: string,
    error?: string,
  ): void {
    snap.status = status;
    snap.endedAt = Date.now();
    if (snap.startedAt !== undefined && snap.durationMs === undefined) {
      snap.durationMs = Math.max(0, snap.endedAt - snap.startedAt);
    }
    if (summary) snap.summary = clampSummary(summary);
    if (error) snap.error = error;

    const toolUseId = snap.toolUseId ?? snap.taskId;
    if (!this.settledTaskIds.has(toolUseId)) {
      this.settledTaskIds.add(toolUseId);
      const isError = status === "failed" || status === "killed";
      const resultText =
        error || summary || (status === "killed" ? "Subagent stopped" : "Subagent completed");
      this.deps.onTaskSettled?.(toolUseId, isError, resultText);
    }
  }

  async finalize(reason: TurnDoneReason): Promise<void> {
    if (this.finalized) return;
    this.finalized = true;
    this.stopPolling();

    // Wait for any in-flight poll and run one final disk pass so trailing
    // subagent steps/usage written just before session/prompt returned land cleanly.
    if (this.pollInFlight) {
      await this.pollInFlight.catch(() => {});
    }
    if (this.deps.appDataRoot && (this.subagents.size > 0 || this.queuedChildEvents.size > 0)) {
      await this.pollBrainOnce().catch(() => {});
    }

    // Drain any queued child events that could not be linked on disk.
    for (const childConvId of [...this.queuedChildEvents.keys()]) {
      this.fallbackLinkAndDrain(childConvId);
    }

    const terminalStatus: "completed" | "failed" | "killed" =
      reason === "interrupted"
        ? "killed"
        : reason === "error"
          ? "failed"
          : "completed";

    let rosterChanged = false;
    for (const snap of this.subagents.values()) {
      if (snap.status === "running") {
        const childConvId = this.taskIdToChildConv.get(snap.taskId);
        const tstate = childConvId ? this.tailedFiles.get(childConvId) : undefined;
        this.settleSubagent(
          snap,
          terminalStatus,
          tstate?.latestSummary ?? snap.summary,
          terminalStatus === "killed"
            ? "Interrupted"
            : terminalStatus === "failed"
              ? "Parent turn failed"
              : undefined,
        );
        rosterChanged = true;
      }
      // Mark any still-running tool blocks inside this subagent's transcript as settled.
      const blocks = this.transcripts.get(snap.taskId);
      if (blocks && blocks.some((b) => b.kind === "tool_use" && b.status === "running")) {
        const closed = blocks.map((b) =>
          b.kind === "tool_use" && b.status === "running"
            ? { ...b, status: (snap.status === "failed" || snap.status === "killed" ? "error" : "done") as "error" | "done" }
            : b,
        );
        this.transcripts.set(snap.taskId, closed);
        this.emitTranscript(snap.taskId, closed);
      }
    }

    if (rosterChanged) {
      this.emitRoster();
    }
  }

  exportCarryover(): AntigravitySubagentCarryover {
    const subagents = Array.from(this.subagents.values()).map((s) => ({ ...s }));
    const transcripts: Record<string, SubagentTranscriptBlock[]> = {};
    for (const [k, v] of this.transcripts) {
      transcripts[k] = [...v];
    }
    const tailedStates: Array<[string, TailedFileSnapshot]> = [];
    for (const [cid, ts] of this.tailedFiles) {
      tailedStates.push([
        cid,
        {
          byteOffset: ts.byteOffset,
          partialLine: ts.partialLine,
          seenStepIndices: [...ts.seenStepIndices],
          cumulativeTokens: ts.cumulativeTokens,
          toolUses: ts.toolUses,
          pendingToolBlockIndices: [...ts.pendingToolBlockIndices],
          reportedToParent: ts.reportedToParent,
          latestSummary: ts.latestSummary,
        },
      ]);
    }
    return {
      subagents,
      transcripts,
      childConvToTaskId: Array.from(this.childConvToTaskId.entries()),
      tailedStates,
    };
  }

  private emitRoster(): void {
    this.deps.ctx.emit({
      type: "subagent.update",
      sessionId: this.deps.sessionId,
      agents: Array.from(this.subagents.values()).map((s) => ({ ...s })),
    });
  }

  private emitTranscript(parentToolUseId: string, blocks: SubagentTranscriptBlock[]): void {
    if (blocks.length === 0) return;
    this.deps.ctx.emit({
      type: "subagent.transcript",
      sessionId: this.deps.sessionId,
      parentToolUseId,
      blocks: [...blocks],
    });
  }
}

function nonNegInt(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

async function readPrefixUtf8(filePath: string, maxBytes: number): Promise<string | null> {
  let fh;
  try {
    fh = await open(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return bytesRead > 0 ? buf.subarray(0, bytesRead).toString("utf8") : "";
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function readRangeUtf8(
  filePath: string,
  offset: number,
  length: number,
): Promise<string | null> {
  if (length <= 0) return "";
  let fh;
  try {
    fh = await open(filePath, "r");
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await fh.read(buf, 0, length, offset);
    return bytesRead > 0 ? buf.subarray(0, bytesRead).toString("utf8") : "";
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}
