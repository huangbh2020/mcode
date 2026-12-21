/**
 * OpenCode background-job watcher — session-scoped, turn-independent.
 *
 * ## Why this exists (2026-12-01)
 * OpenCode 2.x backgrounds long-running work on the SERVER side: a shell
 * command that outlives its bash tool's timeout turns into a background job
 * ("Script … is still running; its result will arrive in this session"), and
 * Task tools can detach subagents (`experimental.session.background`). The
 * job roster is OpenCode's own ground truth — its `job` store plus the
 * `/api/experimental/job` listing (verified against the installed CLI 2.3.2
 * binary; the SDK 1.19.3 types don't know these shapes, so everything is
 * read structurally).
 *
 * The turn-scoped `OpencodeMessageAdapter` unsubscribes from the global bus
 * when the turn ends, so none of that background lifecycle reached Mcode —
 * the renderer showed nothing while the processes kept running (the user-
 * visible symptom behind this module). This watcher owns the AFTERMATH:
 *
 *   - turn-scoped edges (tool called/succeeded) still come from the adapter
 *     during the turn — here we only track what outlives it;
 *   - while any job is `running`, poll the job list every POLL_MS and
 *     subscribe to the bus for instant `session.shell.started/ended` edges;
 *   - each flush projects jobs onto the provider-neutral rosters:
 *     kind "shell"    → `bash-tasks.update` (BashTaskSnapshot, backgrounded)
 *     kind "subagent" → merged into `subagent.update` (SubagentSnapshot)
 *   - when nothing runs anymore the bus listener is released and polling
 *     stops (the watcher object stays reusable for the next turn);
 *   - a stale server entry whose pid is gone (server restarted over a live
 *     job) is settled honestly instead of spinning "running" forever.
 *
 * Deliberately NOT here: rendering the server's auto-resume of the parent
 * session when a job completes (the "wake" flow) — that needs a
 * provider-initiated turn path in RuntimeManager and is a separate step.
 * The provider logs `session.execution.started` edges that arrive with no
 * active turn as evidence for that work.
 */
import { killProcessTree } from "@main/lib/procTree.js";
import { readTaskOutputTail, stripAnsiEscapes } from "@main/lib/taskOutputFile.js";
import { log } from "@main/lib/logger.js";
import type {
  BashTaskSnapshot,
  RuntimeEvent,
  SubagentSnapshot,
} from "@contracts/runtime";

/** Poll interval for the job list while anything is running. The bus events
 *  cover instant edges; the poll is the level signal (mirrors how the Claude
 *  adapter treats `background_tasks_changed` vs task edges). */
const POLL_MS = 5_000;

/** Output tail attached to a shell job snapshot (already stripped). Smaller
 *  than the Claude spool cap: this is a live progress hint, not an archive —
 *  the full pageable output stays one `shell.output` call away server-side. */
const OUTPUT_TAIL_BYTES = 8 * 1024;

/** Shape of `GET /api/experimental/job` rows (read structurally — the
 *  experimental surface may drift; unknown fields are ignored). */
interface OpenCodeJob {
  kind?: string;
  id?: string;
  sessionID?: string;
  status?: string;
  title?: string;
  time?: { started?: number; completed?: number };
  shellID?: string;
  command?: string;
  childSessionID?: string;
  agent?: string;
  description?: string;
}

/** Shape of `GET /api/shell/:id` (Shell.Info in the 2.3.2 binary). */
interface OpenCodeShellInfo {
  id?: string;
  status?: string;
  command?: string;
  file?: string;
  pid?: number;
  exit?: number;
  signal?: string;
  time?: { started?: number; completed?: number };
  metadata?: Record<string, unknown>;
}

type ListJobsResult =
  | { kind: "ok"; jobs: OpenCodeJob[] }
  | { kind: "unsupported" }
  | { kind: "error"; reason: string };

/** Map OpenCode Shell.Info terminal fields to Mcode's BashTaskSnapshot status.
 *  OpenCode v2.3.2 Shell.Info.status is `"running" | "exited" | "timeout" | "killed"`.
 *  An `"exited"` shell with non-zero exit code crashed/failed — never report it as completed. */
export function mapOpenCodeShellEndStatus(shell: Record<string, unknown>): BashTaskSnapshot["status"] {
  const status = typeof shell["status"] === "string" ? shell["status"] : "";
  const exit = typeof shell["exit"] === "number" ? shell["exit"] : undefined;
  const signal = typeof shell["signal"] === "string" && shell["signal"] ? shell["signal"] : undefined;
  if (status === "error" || status === "timeout") return "failed";
  if (status === "cancelled" || status === "killed") return "killed";
  if (status === "exited") {
    if (exit !== undefined && exit !== 0) return "failed";
    if (signal) return "killed";
    return "completed";
  }
  if (exit !== undefined && exit !== 0) return "failed";
  return "completed";
}

/** Extract text + truncated flag from `session.shell.ended`'s `output` field,
 *  which is an object `{ output, cursor, size, truncated }` on OpenCode v2.3.2
 *  (and may be a plain string in mocks / older builds). */
export function extractOpenCodeShellOutput(raw: unknown): { text?: string; truncated?: boolean } {
  if (typeof raw === "string") {
    return raw ? { text: raw } : {};
  }
  if (raw && typeof raw === "object") {
    const rec = raw as { output?: unknown; truncated?: unknown; data?: unknown };
    const inner =
      rec.data && typeof rec.data === "object"
        ? (rec.data as { output?: unknown; truncated?: unknown })
        : rec;
    if (typeof inner.output === "string" && inner.output) {
      return {
        text: inner.output,
        truncated: inner.truncated === true ? true : undefined,
      };
    }
  }
  return {};
}

function describeShellFailure(shell: Record<string, unknown>, status: BashTaskSnapshot["status"]): string | undefined {
  if (status === "completed" || status === "running") return undefined;
  const rawStatus = typeof shell["status"] === "string" ? shell["status"] : "";
  const exit = typeof shell["exit"] === "number" ? shell["exit"] : undefined;
  const signal = typeof shell["signal"] === "string" && shell["signal"] ? shell["signal"] : undefined;
  if (rawStatus === "timeout") return "Command timed out";
  if (signal) return `Terminated by signal ${signal}`;
  if (exit !== undefined && exit !== 0) return `Exited with code ${exit}`;
  return undefined;
}

/** Minimal surface of the server handle the watcher needs (the real handle
 *  in opencodeServerManager satisfies this structurally; tests inject fakes). */
export interface BackgroundFetchLike {
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

export interface BackgroundWatcherDeps {
  /** Mcode session id — every emitted event carries it. */
  sessionId: string;
  /** The opencode session the jobs belong to (descendants included). */
  opencodeSessionId: string;
  /** Project root — rides the `location[directory]` query param of the
   *  location-scoped shell routes. */
  cwd: string;
  /** Authenticated raw fetch against the embedded server. */
  server: BackgroundFetchLike;
  /** RuntimeEvent sink (the ProviderContext emit). */
  emit: (e: RuntimeEvent) => void;
  /** Bus subscription (opencodeServerManager's onOpenCodeEvent). Returning
   *  an off-switch lets the watcher release the server's idle hold. */
  onEvent: (handler: (ev: { type?: string; data?: Record<string, unknown> }) => void) => () => void;
  /** Liveness probe for a pid. Injectable for smoke tests; defaults to a
   *  signal-0 kill() probe (ESRCH = gone). */
  isPidAlive?: (pid: number) => boolean;
  /** Poll interval override (smoke tests shrink the 5s default). */
  pollMs?: number;
  now?: () => number;
}

/** True when the response means "this CLI doesn't have the experimental job
 *  API" — the watcher degrades to bus-events-only instead of spamming. */
function isMissingEndpoint(status: number): boolean {
  return status === 404 || status === 405 || status === 501;
}

/** Default pid liveness: signal 0 throws when the process is gone. */
function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface TrackedShell {
  shellId: string;
  command: string;
  status: BashTaskSnapshot["status"];
  startedAt: number;
  endedAt?: number;
  pid?: number;
  file?: string;
  output?: string;
  outputTruncated?: boolean;
  exitCode?: number;
  error?: string;
  /** True once a terminal shell has already fetched its final output tail. */
  finalOutputFetched?: boolean;
}

export class OpencodeBackgroundWatcher {
  private readonly deps: BackgroundWatcherDeps;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly now: () => number;
  private readonly pollMs: number;

  /** shell jobs keyed by the JOB id (the roster snapshot's taskId). The
   *  shellID (sh_… / sp_…) is kept alongside for the shell/output/stop routes. */
  private readonly shells = new Map<string, TrackedShell>();
  /** Background subagent jobs keyed by the JOB id. */
  private readonly subagents = new Map<
    string,
    {
      childSessionId: string;
      description: string;
      prompt?: string;
      agent?: string;
      status: SubagentSnapshot["status"];
      startedAt: number;
      endedAt?: number;
    }
  >();

  private offBus: (() => void) | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  /** Guards re-entrant refreshes (a flush triggered from a bus edge while a
   *  poll request is in flight must not double-poll). */
  private refreshing = false;
  /** Set once the job listing proves unavailable on this server — polling
   *  skips /api/experimental/job and relies on bus edges + per-shell polling. */
  private jobApiUnavailable = false;
  /** Set once the watcher decided it has nothing left to track — it stops
   *  holding the bus and timer until the next turn re-kicks it. */
  private stopped = false;
  /** True while the server is running an auto-resume execution after a
   *  background job finished — keeps the bus hold alive so the server doesn't
   *  idle-shutdown mid-resume. */
  private serverExecuting = false;
  /** Whether this watcher has ever emitted non-empty shell/subagent rosters.
   *  Prevents an empty watcher from clobbering turn-scoped foreground rosters. */
  private emittedShells = false;
  private emittedSubagents = false;
  /** callID → job id, learned when the adapter hands a backgrounded bash
   *  tool call over (see adoptBackgroundedShell). Improves toolUseId
   *  correlation in the renderer; absent for jobs adopted mid-watch. */
  private readonly callIdByJobId = new Map<string, string>();

  constructor(deps: BackgroundWatcherDeps) {
    this.deps = { ...deps };
    this.isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
    this.now = deps.now ?? (() => Date.now());
    this.pollMs = deps.pollMs ?? POLL_MS;
  }

  /** Rebind to the current live server handle / cwd / emit sink at the start
   *  of every turn. The embedded `opencode serve` restarts on idle shutdown
   *  and config drift onto a new ephemeral port — keeping the old handle would
   *  send every watcher poll to a dead port (ECONNREFUSED). */
  rebind(next: {
    server: BackgroundFetchLike;
    cwd: string;
    emit: (e: RuntimeEvent) => void;
  }): void {
    const serverChanged = this.deps.server !== next.server;
    this.deps.server = next.server;
    this.deps.cwd = next.cwd;
    this.deps.emit = next.emit;
    if (serverChanged) {
      this.jobApiUnavailable = false;
    }
  }

  /** Find an existing shell entry by job id OR by its underlying shellId. */
  private findShellEntry(idOrShellId: string): [string, TrackedShell] | null {
    const direct = this.shells.get(idOrShellId);
    if (direct) return [idOrShellId, direct];
    for (const [k, s] of this.shells) {
      if (s.shellId === idOrShellId) return [k, s];
    }
    return null;
  }

  /** Find an existing subagent entry by job id OR by its childSessionId. */
  private findSubagentEntry(idOrChildId: string) {
    const direct = this.subagents.get(idOrChildId);
    if (direct) return [idOrChildId, direct] as const;
    for (const [k, a] of this.subagents) {
      if (a.childSessionId === idOrChildId) return [k, a] as const;
    }
    return null;
  }

  /** Adopt the turn adapter's current background rosters so lifecycle edges
   *  that already happened in-turn don't duplicate as new entries. Called at
   *  watcher start (each turn) with the adapter's exports. */
  absorb(
    bashTasks: readonly BashTaskSnapshot[],
    subagents: readonly SubagentSnapshot[],
  ): void {
    for (const t of bashTasks) {
      if (t.status !== "running") continue;
      const shellId = t.shellId ?? t.taskId;
      const existing = this.findShellEntry(shellId) ?? this.findShellEntry(t.taskId);
      const key = existing ? existing[0] : t.taskId;
      const prev = existing?.[1];
      this.shells.set(key, {
        shellId,
        command: t.description || prev?.command || "",
        status: "running",
        startedAt: prev?.startedAt ?? t.startedAt ?? this.now(),
        endedAt: undefined,
        pid: t.pid ?? prev?.pid,
        file: prev?.file,
        output: t.output ?? prev?.output,
        outputTruncated: t.outputTruncated ?? prev?.outputTruncated,
        finalOutputFetched: false,
      });
      if (t.toolUseId) this.callIdByJobId.set(key, t.toolUseId);
    }
    for (const a of subagents) {
      if (a.status !== "running") continue;
      const existing = this.findSubagentEntry(a.taskId);
      const key = existing ? existing[0] : a.taskId;
      const prev = existing?.[1];
      this.subagents.set(key, {
        childSessionId: prev?.childSessionId ?? a.taskId,
        description: a.description || prev?.description || "",
        prompt: a.prompt ?? prev?.prompt,
        agent: a.subagentType ?? prev?.agent,
        status: "running",
        startedAt: prev?.startedAt ?? a.startedAt ?? this.now(),
        endedAt: undefined,
      });
    }
  }

  /** Start (or resume) watching: subscribe to the bus, kick one refresh and
   *  arm the poll timer if anything is running. Idempotent. */
  start(): void {
    if (this.stopped) {
      this.stopped = false;
      this.jobApiUnavailable = false;
    }
    if (!this.offBus) {
      this.offBus = this.deps.onEvent((ev) => this.handleBusEvent(ev));
    }
    void this.refresh();
  }

  /** Called by the provider when its turn listener unsubscribes: keep the
   *  watcher alive ONLY while jobs are running (or while an initial refresh is
   *  still in flight); otherwise release everything so the server can idle out. */
  maybeStop(): void {
    if (this.refreshing || this.hasRunning() || this.serverExecuting) return;
    this.stop();
  }

  /** Release the bus hold and timer unconditionally (session dispose). */
  stop(): void {
    this.stopped = true;
    this.serverExecuting = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.offBus) {
      this.offBus();
      this.offBus = null;
    }
  }

  hasRunning(): boolean {
    for (const s of this.shells.values()) if (s.status === "running") return true;
    for (const a of this.subagents.values()) if (a.status === "running") return true;
    return false;
  }

  /** Stop one background job: shell → the server's terminate route (then a
   *  pid-tree kill fallback if the process lingers); subagent → interrupt the
   *  child session. Returns false when the id is unknown (caller maps that to
   *  "nothing to stop"). */
  async stopJob(jobId: string): Promise<boolean> {
    const shellHit = this.findShellEntry(jobId);
    if (shellHit) {
      const [, shell] = shellHit;
      // Grab the latest output BEFORE DELETE removes the shell record server-side.
      await this.fetchShellOutputTail(shell);
      try {
        const res = await this.deps.server.fetch(
          `/api/shell/${encodeURIComponent(shell.shellId)}?location[${encodeURIComponent("directory")}]=${encodeURIComponent(this.deps.cwd)}`,
          { method: "DELETE" },
        );
        if (!res.ok && res.status !== 204 && !isMissingEndpoint(res.status)) {
          log.warn(
            `opencode background: shell remove ${shell.shellId} -> ${res.status}`,
          );
        }
      } catch (err) {
        log.warn(`opencode background: shell remove failed: ${(err as Error).message}`);
      }
      // The remove route is "terminate and remove"; give the OS a beat, then
      // make sure the pid is really gone (a stuck tree ignores the server's
      // kill — same fallback the service scanner uses).
      const pid = shell.pid;
      if (pid && this.isPidAlive(pid)) {
        await new Promise((r) => setTimeout(r, 2_000));
        if (this.isPidAlive(pid)) await killProcessTree(pid);
      }
      shell.status = "killed";
      shell.endedAt = this.now();
      shell.finalOutputFetched = true;
      this.flush();
      return true;
    }
    const subHit = this.findSubagentEntry(jobId);
    if (subHit) {
      const [, sub] = subHit;
      try {
        const res = await this.deps.server.fetch(
          `/api/session/${encodeURIComponent(sub.childSessionId)}/interrupt`,
          { method: "POST", body: JSON.stringify({}) },
        );
        if (!res.ok && res.status !== 204) {
          log.warn(`opencode background: child interrupt ${sub.childSessionId} -> ${res.status}`);
        }
      } catch (err) {
        log.warn(`opencode background: child interrupt failed: ${(err as Error).message}`);
      }
      sub.status = "killed";
      sub.endedAt = this.now();
      this.flush();
      return true;
    }
    return false;
  }

  /* ── bus edges ── */

  /** Public edge entry for the provider's bridge listener (the constructor's
   *  onEvent subscription is internal; during a turn the provider ALSO feeds
   *  shell edges here so adoption happens on the adapter's key first). */
  handleBusEventPublic(ev: { type?: string; data?: Record<string, unknown> }): void {
    this.handleBusEvent(ev);
  }

  private handleBusEvent(ev: { type?: string; data?: Record<string, unknown> }): void {
    const type = ev.type ?? "";
    const data = ev.data ?? {};
    if (type === "session.shell.started") {
      const shell = data["shell"] as Record<string, unknown> | undefined;
      const sid = data["sessionID"] as string | undefined;
      if (!shell || typeof shell["id"] !== "string") return;
      // Only jobs of this session family (the watcher is session-scoped;
      // foreign sessions' shells belong to their own watchers).
      if (sid && sid !== this.deps.opencodeSessionId) return;
      const shellId = shell["id"];
      const meta = (shell["metadata"] ?? {}) as Record<string, unknown>;
      const background = meta["background"] === true;
      const existing = this.findShellEntry(shellId);
      if (!background && existing) return;
      const key = existing ? existing[0] : shellId;
      const prev = existing?.[1];
      this.shells.set(key, {
        shellId,
        command: (typeof shell["command"] === "string" && shell["command"]) || prev?.command || "",
        status: "running",
        startedAt:
          this.readTime((shell["time"] as Record<string, unknown> | undefined)?.["started"]) ??
          prev?.startedAt ??
          this.now(),
        pid: typeof shell["pid"] === "number" ? shell["pid"] : prev?.pid,
        file: typeof shell["file"] === "string" ? shell["file"] : prev?.file,
        output: prev?.output,
        outputTruncated: prev?.outputTruncated,
        finalOutputFetched: false,
      });
      this.flush();
      if (!this.stopped) this.armPoll();
      return;
    }
    if (type === "session.shell.ended") {
      const shell = data["shell"] as Record<string, unknown> | undefined;
      const sid = data["sessionID"] as string | undefined;
      if (!shell || typeof shell["id"] !== "string") return;
      if (sid && sid !== this.deps.opencodeSessionId) return;
      const hit = this.findShellEntry(shell["id"]);
      if (!hit) return;
      const [, cur] = hit;
      if (cur.status !== "running") return;
      cur.status = this.shellEndStatus(shell);
      cur.endedAt =
        this.readTime((shell["time"] as Record<string, unknown> | undefined)?.["completed"]) ??
        this.now();
      if (typeof shell["exit"] === "number") cur.exitCode = shell["exit"];
      if (typeof shell["file"] === "string") cur.file = shell["file"];
      cur.error = describeShellFailure(shell, cur.status) ?? cur.error;
      const { text, truncated } = extractOpenCodeShellOutput(data["output"]);
      if (text) {
        const stripped = stripAnsiEscapes(text).replace(/\r\n/g, "\n").trimEnd();
        cur.output = stripped.slice(-OUTPUT_TAIL_BYTES);
        cur.outputTruncated = truncated || stripped.length > OUTPUT_TAIL_BYTES || undefined;
        cur.finalOutputFetched = true;
      } else {
        void this.fetchShellOutputTail(cur).then((updated) => {
          if (updated) this.flush();
        });
      }
      this.flush();
      return;
    }
    if (type === "shell.exited") {
      const id = typeof data["id"] === "string" ? data["id"] : undefined;
      if (!id) return;
      const hit = this.findShellEntry(id);
      if (!hit) return;
      const [, cur] = hit;
      if (cur.status !== "running") return;
      cur.status = this.shellEndStatus(data);
      cur.endedAt = this.now();
      if (typeof data["exit"] === "number") cur.exitCode = data["exit"];
      cur.error = describeShellFailure(data, cur.status) ?? cur.error;
      this.flush();
      void this.fetchShellOutputTail(cur).then((updated) => {
        if (updated) this.flush();
      });
      return;
    }
    if (type === "session.execution.started") {
      const sid = data["sessionID"] as string | undefined;
      if (sid && sid !== this.deps.opencodeSessionId) return;
      this.serverExecuting = true;
      // Evidence for the (future) auto-resume rendering: the server started a
      // turn nobody in Mcode asked for — almost certainly the job-completion
      // wake. Keeping serverExecuting=true holds the bus open so the embedded
      // server doesn't idle-shutdown while the auto-resume is running.
      log.info(
        `opencode background: server-initiated execution on ${this.deps.opencodeSessionId} (auto-resume?) — holding server alive`,
      );
      return;
    }
    if (
      type === "session.execution.succeeded" ||
      type === "session.execution.failed" ||
      type === "session.execution.interrupted" ||
      type === "session.idle"
    ) {
      const sid = data["sessionID"] as string | undefined;
      if (sid && sid !== this.deps.opencodeSessionId) return;
      if (this.serverExecuting) {
        this.serverExecuting = false;
        if (!this.hasRunning() && !this.refreshing) {
          this.stop();
        }
      }
    }
  }

  private shellEndStatus(shell: Record<string, unknown>): BashTaskSnapshot["status"] {
    return mapOpenCodeShellEndStatus(shell);
  }

  private readTime(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
  }

  /* ── level poll ── */

  private armPoll(): void {
    if (this.pollTimer || this.stopped) return;
    // Even if /api/experimental/job is unavailable (404), keep polling while
    // shells are running so /api/shell/:id liveness + live output keep updating.
    if (this.jobApiUnavailable && !this.hasRunningShell()) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.refresh();
    }, this.pollMs);
    this.pollTimer.unref?.();
  }

  private hasRunningShell(): boolean {
    for (const s of this.shells.values()) if (s.status === "running") return true;
    return false;
  }

  /** One job-list poll: reconcile the rosters against the server's level
   *  set, fetch per-shell detail/output for running shell jobs, flush on any
   *  change, then either keep polling or release. Never throws. */
  private async refresh(): Promise<void> {
    if (this.refreshing || this.stopped) return;
    this.refreshing = true;
    try {
      if (!this.jobApiUnavailable) {
        const res = await this.listJobs();
        if (res.kind === "unsupported") {
          this.jobApiUnavailable = true; // degrade to bus-edges + per-shell polling
        } else if (res.kind === "ok") {
          this.reconcile(res.jobs);
        } else {
          // Transient error (network / 5xx / parse): NEVER reconcile against an
          // empty array — that would falsely mark still-running jobs completed
          // and release the server idle timer. Keep existing entries and retry.
          log.warn(`opencode background: listJobs failed (${res.reason}); keeping roster and retrying`);
        }
      }
      await this.refreshShellDetails();
    } finally {
      this.refreshing = false;
    }
    this.flush();
    if (this.hasRunning()) {
      this.armPoll();
    } else if (!this.serverExecuting) {
      this.stop();
    }
  }

  /** GET the job list; distinguishes authoritative results, missing endpoint
   *  (404/405/501 → degrade), and transient failures (retry without wiping). */
  private async listJobs(): Promise<ListJobsResult> {
    let res: Response;
    try {
      res = await this.deps.server.fetch(
        `/api/experimental/job?sessionID=${encodeURIComponent(this.deps.opencodeSessionId)}&descendants=true`,
      );
    } catch (err) {
      return { kind: "error", reason: err instanceof Error ? err.message : String(err) };
    }
    if (isMissingEndpoint(res.status)) return { kind: "unsupported" };
    if (!res.ok) return { kind: "error", reason: `HTTP ${res.status}` };
    try {
      const body = (await res.json()) as { data?: unknown } | unknown[];
      const rows = Array.isArray(body) ? body : ((body as { data?: unknown })?.data);
      if (!Array.isArray(rows)) return { kind: "error", reason: "unexpected payload shape" };
      return {
        kind: "ok",
        jobs: rows.filter((r): r is OpenCodeJob => !!r && typeof r === "object"),
      };
    } catch (err) {
      return { kind: "error", reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Fold one level snapshot into the rosters. Membership with status
   *  running = alive; a running local entry absent from the level set
   *  settled server-side (completed/failed already known from the job row's
   *  status; absence alone maps to completed). */
  private reconcile(jobs: readonly OpenCodeJob[]): void {
    let changed = false;
    const seenShellKeys = new Set<string>();
    const seenSubKeys = new Set<string>();
    for (const job of jobs) {
      const id = typeof job.id === "string" ? job.id : null;
      if (!id) continue;
      const status = typeof job.status === "string" ? job.status : "";
      const started = this.readTime(job.time?.started) ?? undefined;
      if (job.kind === "shell") {
        const shellId = typeof job.shellID === "string" ? job.shellID : id;
        // Deduplicate against an entry previously absorbed or learned from the
        // bus under `shellId` instead of `job.id`: migrate it onto `job.id` so
        // we never keep a phantom duplicate that gets falsely retired below.
        let cur = this.shells.get(id);
        if (!cur && shellId !== id) {
          const hit = this.findShellEntry(shellId);
          if (hit) {
            const [oldKey, prev] = hit;
            this.shells.delete(oldKey);
            this.shells.set(id, prev);
            const prevCallId = this.callIdByJobId.get(oldKey);
            if (prevCallId) {
              this.callIdByJobId.delete(oldKey);
              this.callIdByJobId.set(id, prevCallId);
            }
            cur = prev;
          }
        }
        seenShellKeys.add(id);
        if (status === "running") {
          if (!cur) {
            this.shells.set(id, {
              shellId,
              command: typeof job.command === "string" ? job.command : (job.title ?? ""),
              status: "running",
              startedAt: started ?? this.now(),
            });
            changed = true;
          } else {
            if (cur.shellId !== shellId) cur.shellId = shellId;
            if (!cur.command && typeof job.command === "string") cur.command = job.command;
            if (cur.status !== "running") {
              // Level says running, our snapshot said settled (an adopt raced
              // the completion edge) — trust the level.
              cur.status = "running";
              cur.endedAt = undefined;
              cur.finalOutputFetched = false;
              changed = true;
            }
          }
        } else if (cur && cur.status === "running") {
          cur.status =
            status === "error" ? "failed" : status === "cancelled" ? "killed" : "completed";
          cur.endedAt = this.readTime(job.time?.completed) ?? this.now();
          changed = true;
        } else if (!cur && status !== "running") {
          // A job that already finished before we started watching — record
          // it once so the settled summary in the stream is complete.
          this.shells.set(id, {
            shellId,
            command: typeof job.command === "string" ? job.command : (job.title ?? ""),
            status:
              status === "error" ? "failed" : status === "cancelled" ? "killed" : "completed",
            startedAt: started ?? this.now(),
            endedAt: this.readTime(job.time?.completed) ?? this.now(),
          });
          changed = true;
        }
      } else if (job.kind === "subagent") {
        const child = typeof job.childSessionID === "string" ? job.childSessionID : id;
        let cur = this.subagents.get(id);
        if (!cur && child !== id) {
          const hit = this.findSubagentEntry(child);
          if (hit) {
            const [oldKey, prev] = hit;
            this.subagents.delete(oldKey);
            this.subagents.set(id, prev);
            cur = prev;
          }
        }
        seenSubKeys.add(id);
        if (status === "running") {
          if (!cur) {
            this.subagents.set(id, {
              childSessionId: child,
              description: job.description || job.title || `后台子代理 ${child.slice(-6)}`,
              agent: typeof job.agent === "string" ? job.agent : undefined,
              status: "running",
              startedAt: started ?? this.now(),
            });
            changed = true;
          } else if (cur.status !== "running") {
            cur.status = "running";
            cur.endedAt = undefined;
            changed = true;
          }
        } else if (cur && cur.status === "running") {
          cur.status =
            status === "error" ? "failed" : status === "cancelled" ? "killed" : "completed";
          cur.endedAt = this.readTime(job.time?.completed) ?? this.now();
          changed = true;
        } else if (!cur && status !== "running") {
          this.subagents.set(id, {
            childSessionId: child,
            description: job.description || job.title || `后台子代理 ${child.slice(-6)}`,
            agent: typeof job.agent === "string" ? job.agent : undefined,
            status:
              status === "error" ? "failed" : status === "cancelled" ? "killed" : "completed",
            startedAt: started ?? this.now(),
            endedAt: this.readTime(job.time?.completed) ?? this.now(),
          });
          changed = true;
        }
      }
    }
    // Running entries the level set no longer knows: settled (or the server
    // restarted and forgot them — the detail/pid cross-check below verifies
    // exit code & final output).
    for (const [id, s] of this.shells) {
      if (s.status === "running" && !seenShellKeys.has(id)) {
        s.status = s.pid && !this.isPidAlive(s.pid) ? "killed" : "completed";
        s.endedAt = s.endedAt ?? this.now();
        changed = true;
      }
    }
    for (const [id, a] of this.subagents) {
      if (a.status === "running" && !seenSubKeys.has(id)) {
        a.status = "completed";
        a.endedAt = this.now();
        changed = true;
      }
    }
    if (changed) {
      log.info(
        `opencode background: reconciled ${jobs.length} job(s) — shells=${this.shells.size} subagents=${this.subagents.size}`,
      );
    }
  }

  /** Fetch pid/exit for running shell jobs (and final exit/output for newly
   *  settled ones) and pull a fresh output tail; cross-check pid liveness so
   *  a dead process never sits on "running" forever. */
  private async refreshShellDetails(): Promise<void> {
    for (const s of this.shells.values()) {
      const needsFinalFetch = s.status !== "running" && !s.finalOutputFetched;
      if (s.status !== "running" && !needsFinalFetch) continue;
      let info: OpenCodeShellInfo | null = null;
      try {
        const res = await this.deps.server.fetch(
          `/api/shell/${encodeURIComponent(s.shellId)}?location[${encodeURIComponent("directory")}]=${encodeURIComponent(this.deps.cwd)}`,
        );
        if (res.ok) {
          const body = (await res.json()) as unknown;
          const raw =
            body && typeof body === "object" && "data" in (body as Record<string, unknown>)
              ? (body as { data?: unknown }).data
              : body;
          if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            info = raw as OpenCodeShellInfo;
          }
        } else if (isMissingEndpoint(res.status) || res.status === 404) {
          if (s.status === "running") {
            // The shell record is gone server-side → it exited (route removes
            // on terminate; a restarted server forgot it).
            s.status = s.pid && !this.isPidAlive(s.pid) ? "killed" : "completed";
            s.endedAt = s.endedAt ?? this.now();
          }
          await this.fetchShellOutputFromFile(s);
          s.finalOutputFetched = true;
          continue;
        }
      } catch {
        // Server temporarily unreachable — still verify PID liveness locally
        // so a crashed process is caught honestly instead of spinning forever.
        if (s.status === "running" && s.pid && !this.isPidAlive(s.pid)) {
          s.status = "killed";
          s.endedAt = s.endedAt ?? this.now();
          await this.fetchShellOutputFromFile(s);
          s.finalOutputFetched = true;
        }
        continue;
      }
      if (info) {
        if (typeof info.pid === "number") s.pid = info.pid;
        if (typeof info.file === "string" && info.file) s.file = info.file;
        if (typeof info.exit === "number") s.exitCode = info.exit;
        const status = typeof info.status === "string" ? info.status : "";
        if (status && status !== "running") {
          s.status = this.shellEndStatus(info as unknown as Record<string, unknown>);
          s.endedAt =
            this.readTime((info.time as Record<string, unknown> | undefined)?.["completed"]) ??
            s.endedAt ??
            this.now();
          s.error = describeShellFailure(info as unknown as Record<string, unknown>, s.status) ?? s.error;
          await this.fetchShellOutputTail(s);
          s.finalOutputFetched = true;
          continue;
        }
      }
      // Still running per the detail — but if we have a pid and the OS says
      // it's gone, the server's record is stale (restart survivor or crash).
      if (s.status === "running" && s.pid && !this.isPidAlive(s.pid)) {
        s.status = "killed";
        s.endedAt = s.endedAt ?? this.now();
        await this.fetchShellOutputTail(s);
        s.finalOutputFetched = true;
        continue;
      }
      await this.fetchShellOutputTail(s);
      if (s.status !== "running") {
        s.finalOutputFetched = true;
      }
    }
  }

  /** Pull the latest tail of combined stdout/stderr for one shell.
   *  Handles OpenCode v2.3.2's `{ location, data: { output, cursor, size, truncated } }`
   *  envelope + byte-cursor tail seeking, while staying compatible with flat
   *  `{ output, truncated }` mock responses, and falling back to `Shell.Info.file`
   *  on disk if HTTP output is unavailable. */
  private async fetchShellOutputTail(s: TrackedShell): Promise<boolean> {
    const base = `/api/shell/${encodeURIComponent(s.shellId)}/output?location[${encodeURIComponent("directory")}]=${encodeURIComponent(this.deps.cwd)}`;
    const readChunk = async (
      querySuffix: string,
    ): Promise<{ output?: string; size?: number; truncated?: boolean } | null> => {
      try {
        const res = await this.deps.server.fetch(`${base}${querySuffix}`);
        if (!res.ok) return null;
        const body = (await res.json()) as unknown;
        const raw =
          body && typeof body === "object" && "data" in (body as Record<string, unknown>)
            ? (body as { data?: unknown }).data
            : body;
        if (!raw || typeof raw !== "object") return null;
        const rec = raw as { output?: unknown; size?: unknown; truncated?: unknown };
        return {
          output: typeof rec.output === "string" ? rec.output : undefined,
          size: typeof rec.size === "number" && Number.isFinite(rec.size) ? rec.size : undefined,
          truncated: rec.truncated === true ? true : undefined,
        };
      } catch {
        return null;
      }
    };

    // Probe the end of the file first: on real v2.3.2 servers, cursor=MAX_SAFE_INTEGER
    // returns `{ output: "", size, cursor: size }` so we can seek directly to
    // `max(0, size - OUTPUT_TAIL_BYTES)` and always see the LATEST lines.
    // On mocks/older builds that ignore cursor, the first call returns the output directly.
    let chunk = await readChunk(`&cursor=${Number.MAX_SAFE_INTEGER}&limit=${OUTPUT_TAIL_BYTES}`);
    if (chunk && !chunk.output && typeof chunk.size === "number" && chunk.size > 0) {
      const startCursor = Math.max(0, chunk.size - OUTPUT_TAIL_BYTES);
      const tailChunk = await readChunk(`&cursor=${startCursor}&limit=${OUTPUT_TAIL_BYTES}`);
      if (tailChunk) {
        chunk = {
          ...tailChunk,
          truncated: tailChunk.truncated || startCursor > 0 || undefined,
        };
      }
    }
    if (chunk?.output) {
      const stripped = stripAnsiEscapes(chunk.output).replace(/\r\n/g, "\n").trimEnd();
      const capped = stripped.slice(-OUTPUT_TAIL_BYTES);
      const trunc = chunk.truncated || stripped.length > OUTPUT_TAIL_BYTES || undefined;
      if (capped !== s.output || trunc !== s.outputTruncated) {
        s.output = capped;
        s.outputTruncated = trunc;
        return true;
      }
      return false;
    }
    return this.fetchShellOutputFromFile(s);
  }

  private async fetchShellOutputFromFile(s: TrackedShell): Promise<boolean> {
    if (!s.file) return false;
    const { output, truncated } = await readTaskOutputTail(s.file);
    if (!output) return false;
    const capped = output.slice(-OUTPUT_TAIL_BYTES);
    const trunc = truncated || output.length > OUTPUT_TAIL_BYTES || undefined;
    if (capped !== s.output || trunc !== s.outputTruncated) {
      s.output = capped;
      s.outputTruncated = trunc;
      return true;
    }
    return false;
  }

  /* ── roster projection ── */

  /** Emit the current state as `bash-tasks.update` and/or `subagent.update`
   *  (REPLACE semantics, mirroring the adapter's flushes). Skips emitting an
   *  empty roster if this watcher never owned any entries of that kind, so a
   *  background-free turn's foreground commands/subagents aren't wiped away. */
  flush(): void {
    if (this.shells.size > 0 || this.emittedShells) {
      if (this.shells.size > 0) this.emittedShells = true;
      const tasks: BashTaskSnapshot[] = [];
      for (const [jobId, s] of this.shells) {
        tasks.push({
          taskId: jobId,
          toolUseId: this.callIdByJobId.get(jobId),
          shellId: s.shellId,
          pid: s.pid,
          description: s.command,
          status: s.status,
          isBackgrounded: true,
          startedAt: s.startedAt,
          endedAt: s.endedAt,
          ...(s.error ? { error: s.error } : {}),
          ...(s.exitCode !== undefined ? { exitCode: s.exitCode } : {}),
          ...(s.output ? { output: s.output, outputTruncated: s.outputTruncated } : {}),
        });
      }
      this.deps.emit({
        type: "bash-tasks.update",
        sessionId: this.deps.sessionId,
        tasks,
      } satisfies RuntimeEvent);
    }
    if (this.subagents.size > 0 || this.emittedSubagents) {
      if (this.subagents.size > 0) this.emittedSubagents = true;
      const agents: SubagentSnapshot[] = [];
      for (const [jobId, a] of this.subagents) {
        agents.push({
          taskId: jobId,
          toolUseId: a.childSessionId,
          description: a.description,
          prompt: a.prompt,
          subagentType: a.agent,
          status: a.status,
          startedAt: a.startedAt,
          endedAt: a.endedAt,
          isBackgrounded: true,
        });
      }
      this.deps.emit({
        type: "subagent.update",
        sessionId: this.deps.sessionId,
        agents,
      } satisfies RuntimeEvent);
    }
  }
}
