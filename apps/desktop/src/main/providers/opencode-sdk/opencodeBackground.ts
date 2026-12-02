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
import { stripAnsiEscapes } from "@main/lib/taskOutputFile.js";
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
  pid?: number;
  exit?: number;
  signal?: string;
  time?: { started?: number; completed?: number };
  metadata?: Record<string, unknown>;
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

export class OpencodeBackgroundWatcher {
  private readonly deps: BackgroundWatcherDeps;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly now: () => number;
  private readonly pollMs: number;

  /** shell jobs keyed by the JOB id (the roster snapshot's taskId). The
   *  shellID (sp_…) is kept alongside for the shell/output/stop routes. */
  private readonly shells = new Map<
    string,
    {
      shellId: string;
      command: string;
      status: BashTaskSnapshot["status"];
      startedAt: number;
      endedAt?: number;
      pid?: number;
      output?: string;
      outputTruncated?: boolean;
      exitCode?: number;
    }
  >();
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
   *  stops, bus edges alone drive the roster. */
  private jobApiUnavailable = false;
  /** Set once the watcher decided it has nothing left to track — it stops
   *  holding the bus and timer until the next turn re-kicks it. */
  private stopped = false;
  /** callID → job id, learned when the adapter hands a backgrounded bash
   *  tool call over (see adoptBackgroundedShell). Improves toolUseId
   *  correlation in the renderer; absent for jobs adopted mid-watch. */
  private readonly callIdByJobId = new Map<string, string>();

  constructor(deps: BackgroundWatcherDeps) {
    this.deps = deps;
    this.isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
    this.now = deps.now ?? (() => Date.now());
    this.pollMs = deps.pollMs ?? POLL_MS;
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
      this.shells.set(t.taskId, {
        shellId: t.shellId ?? t.taskId,
        command: t.description,
        status: "running",
        startedAt: t.startedAt ?? this.now(),
        endedAt: t.endedAt,
        pid: t.pid,
        output: t.output,
        outputTruncated: t.outputTruncated,
      });
      if (t.toolUseId) this.callIdByJobId.set(t.taskId, t.toolUseId);
    }
    for (const a of subagents) {
      if (a.status !== "running") continue;
      this.subagents.set(a.taskId, {
        childSessionId: a.taskId,
        description: a.description,
        prompt: a.prompt,
        agent: a.subagentType,
        status: "running",
        startedAt: a.startedAt ?? this.now(),
        endedAt: a.endedAt,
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
   *  watcher alive ONLY while jobs are running; otherwise release everything
   *  (bus hold + timer) so the server can idle out normally. */
  maybeStop(): void {
    if (this.hasRunning()) return;
    this.stop();
  }

  /** Release the bus hold and timer unconditionally (session dispose). */
  stop(): void {
    this.stopped = true;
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
    const shell = this.shells.get(jobId);
    if (shell) {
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
      this.flush();
      return true;
    }
    const sub = this.subagents.get(jobId);
    if (sub) {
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
      const id = shell["id"];
      // The adapter already tracks in-turn foreground calls; adopt only what
      // looks backgrounded (metadata.background === true) or unknown.
      const meta = (shell["metadata"] ?? {}) as Record<string, unknown>;
      const background = meta["background"] === true;
      if (!background && this.shells.has(id)) return;
      this.shells.set(id, {
        shellId: id,
        command: typeof shell["command"] === "string" ? shell["command"] : "",
        status: "running",
        startedAt:
          this.readTime((shell["time"] as Record<string, unknown> | undefined)?.["started"]) ??
          this.now(),
        pid: typeof shell["pid"] === "number" ? shell["pid"] : undefined,
      });
      this.flush();
      return;
    }
    if (type === "session.shell.ended") {
      const shell = data["shell"] as Record<string, unknown> | undefined;
      const sid = data["sessionID"] as string | undefined;
      if (!shell || typeof shell["id"] !== "string") return;
      if (sid && sid !== this.deps.opencodeSessionId) return;
      const cur = this.shells.get(shell["id"]);
      if (!cur || cur.status !== "running") return;
      cur.status = this.shellEndStatus(shell);
      cur.endedAt =
        this.readTime((shell["time"] as Record<string, unknown> | undefined)?.["completed"]) ??
        this.now();
      if (typeof shell["exit"] === "number") cur.exitCode = shell["exit"];
      const output = typeof data["output"] === "string" ? data["output"] : undefined;
      if (output) {
        cur.output = stripAnsiEscapes(output).slice(-OUTPUT_TAIL_BYTES);
        cur.outputTruncated = output.length > OUTPUT_TAIL_BYTES || undefined;
      }
      this.flush();
      return;
    }
    if (type === "session.execution.started") {
      // Evidence for the (future) auto-resume rendering: the server started a
      // turn nobody in Mcode asked for — almost certainly the job-completion
      // wake. Logged only; the NEXT step builds the renderer path on this.
      log.info(
        `opencode background: server-initiated execution on ${this.deps.opencodeSessionId} (auto-resume?) — no active turn in Mcode`,
      );
    }
  }

  private shellEndStatus(shell: Record<string, unknown>): BashTaskSnapshot["status"] {
    const status = typeof shell["status"] === "string" ? shell["status"] : "";
    if (status === "error") return "failed";
    if (status === "cancelled" || status === "killed") return "killed";
    return "completed";
  }

  private readTime(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
  }

  /* ── level poll ── */

  private armPoll(): void {
    if (this.pollTimer || this.stopped || this.jobApiUnavailable) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.refresh();
    }, this.pollMs);
    this.pollTimer.unref?.();
  }

  /** One job-list poll: reconcile the rosters against the server's level
   *  set, fetch per-shell detail/output for running shell jobs, flush on any
   *  change, then either keep polling or release. Never throws. */
  private async refresh(): Promise<void> {
    if (this.refreshing || this.stopped) return;
    this.refreshing = true;
    try {
      if (!this.jobApiUnavailable) {
        const jobs = await this.listJobs();
        if (jobs === null) {
          this.jobApiUnavailable = true; // degrade to bus-edges-only
        } else {
          this.reconcile(jobs);
        }
      }
      await this.refreshRunningShellDetails();
    } finally {
      this.refreshing = false;
    }
    this.flush();
    if (this.hasRunning()) {
      this.armPoll();
    } else {
      this.stop();
    }
  }

  /** GET the job list; null = endpoint missing (degrade), [] on transient
   *  errors (keep polling — the next tick retries). */
  private async listJobs(): Promise<OpenCodeJob[] | null> {
    let res: Response;
    try {
      res = await this.deps.server.fetch(
        `/api/experimental/job?sessionID=${encodeURIComponent(this.deps.opencodeSessionId)}&descendants=true`,
      );
    } catch {
      return [];
    }
    if (isMissingEndpoint(res.status)) return null;
    if (!res.ok) return [];
    try {
      const body = (await res.json()) as { data?: unknown } | unknown[];
      const rows = Array.isArray(body) ? body : ((body as { data?: unknown })?.data);
      if (!Array.isArray(rows)) return [];
      return rows.filter(
        (r): r is OpenCodeJob => !!r && typeof r === "object",
      );
    } catch {
      return [];
    }
  }

  /** Fold one level snapshot into the rosters. Membership with status
   *  running = alive; a running local entry absent from the level set
   *  settled server-side (completed/failed already known from the job row's
   *  status; absence alone maps to completed). */
  private reconcile(jobs: readonly OpenCodeJob[]): void {
    let changed = false;
    const seenShells = new Set<string>();
    const seenSubs = new Set<string>();
    for (const job of jobs) {
      const id = typeof job.id === "string" ? job.id : null;
      if (!id) continue;
      const status = typeof job.status === "string" ? job.status : "";
      const started =
        this.readTime(job.time?.started) ?? undefined;
      if (job.kind === "shell") {
        seenShells.add(id);
        const shellId = typeof job.shellID === "string" ? job.shellID : id;
        const cur = this.shells.get(id);
        if (status === "running") {
          if (!cur) {
            this.shells.set(id, {
              shellId,
              command: typeof job.command === "string" ? job.command : (job.title ?? ""),
              status: "running",
              startedAt: started ?? this.now(),
            });
            changed = true;
          } else if (cur.status !== "running") {
            // Level says running, our snapshot said settled (an adopt raced
            // the completion edge) — trust the level.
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
        seenSubs.add(id);
        const child = typeof job.childSessionID === "string" ? job.childSessionID : id;
        const cur = this.subagents.get(id);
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
    // restarted and forgot them — the pid cross-check below catches that
    // case for shells we have a pid for; absence here is still the honest
    // default because the level set IS the server's ground truth).
    for (const [id, s] of this.shells) {
      if (s.status === "running" && !seenShells.has(id)) {
        s.status = s.pid && !this.isPidAlive(s.pid) ? "killed" : "completed";
        s.endedAt = s.endedAt ?? this.now();
        changed = true;
      }
    }
    for (const [id, a] of this.subagents) {
      if (a.status === "running" && !seenSubs.has(id)) {
        a.status = "completed";
        a.endedAt = this.now();
        changed = true;
      }
    }
    if (changed) log.info(
      `opencode background: reconciled ${jobs.length} job(s) — shells=${this.shells.size} subagents=${this.subagents.size}`,
    );
  }

  /** Fetch pid/exit for running shell jobs and pull a fresh output tail;
   *  cross-check pid liveness so a server-restart orphan doesn't sit on
   *  "running" forever. */
  private async refreshRunningShellDetails(): Promise<void> {
    for (const s of this.shells.values()) {
      if (s.status !== "running") continue;
      let info: OpenCodeShellInfo | null = null;
      try {
        const res = await this.deps.server.fetch(
          `/api/shell/${encodeURIComponent(s.shellId)}?location[${encodeURIComponent("directory")}]=${encodeURIComponent(this.deps.cwd)}`,
        );
        if (res.ok) {
          const body = (await res.json()) as { data?: unknown } | unknown;
          const raw = Array.isArray(body) ? body : (body as { data?: unknown })?.data;
          if (raw && typeof raw === "object") info = raw as OpenCodeShellInfo;
        } else if (isMissingEndpoint(res.status) || res.status === 404) {
          // The shell record is gone server-side → it exited (route removes
          // on terminate; a restarted server forgot it).
          s.status = s.pid && !this.isPidAlive(s.pid) ? "killed" : "completed";
          s.endedAt = s.endedAt ?? this.now();
          continue;
        }
      } catch {
        continue; // transient — next tick retries
      }
      if (!info) continue;
      if (typeof info.pid === "number") s.pid = info.pid;
      const status = typeof info.status === "string" ? info.status : "";
      if (status && status !== "running") {
        s.status = this.shellEndStatus(info as unknown as Record<string, unknown>);
        s.endedAt =
          this.readTime((info.time as Record<string, unknown> | undefined)?.["completed"]) ??
          s.endedAt ??
          this.now();
        if (typeof info.exit === "number") s.exitCode = info.exit;
        continue;
      }
      // Still running per the detail — but if we have a pid and the OS says
      // it's gone, the server's record is stale (restart survivor).
      if (s.pid && !this.isPidAlive(s.pid)) {
        s.status = "killed";
        s.endedAt = s.endedAt ?? this.now();
        continue;
      }
      // Fresh output tail (best-effort).
      try {
        const res = await this.deps.server.fetch(
          `/api/shell/${encodeURIComponent(s.shellId)}/output?location[${encodeURIComponent("directory")}]=${encodeURIComponent(this.deps.cwd)}&limit=${OUTPUT_TAIL_BYTES}`,
        );
        if (res.ok) {
          const body = (await res.json()) as { output?: unknown; truncated?: unknown };
          if (typeof body.output === "string" && body.output) {
            const stripped = stripAnsiEscapes(body.output).replace(/\r\n/g, "\n").trimEnd();
            const capped = stripped.slice(-OUTPUT_TAIL_BYTES);
            if (capped !== s.output) {
              s.output = capped;
              s.outputTruncated =
                body.truncated === true || stripped.length > OUTPUT_TAIL_BYTES || undefined;
            }
          }
        }
      } catch {
        /* output is optional */
      }
    }
  }

  /* ── roster projection ── */

  /** Emit the current state as one `bash-tasks.update` + one
   *  `subagent.update` pair (REPLACE semantics, mirroring the adapter's
   *  flushes). Called on every edge; the renderer dedupes by content. */
  flush(): void {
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
        ...(s.exitCode !== undefined ? { exitCode: s.exitCode } : {}),
        ...(s.output ? { output: s.output, outputTruncated: s.outputTruncated } : {}),
      });
    }
    this.deps.emit({
      type: "bash-tasks.update",
      sessionId: this.deps.sessionId,
      tasks,
    } satisfies RuntimeEvent);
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
