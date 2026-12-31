// Headless smoke for the persistent-transport turn semantics (2026-10-27 fix
// for "model starts a background service → session stuck in running forever"):
//
//  Old world: turn.done was emitted ONLY by flushFinal() when the SDK
//  generator closed, and the generator only closed when the CLI process
//  exited — but the CLI process IGNORES stdin EOF while it babysits live
//  background bash tasks (observed 2026-10-27: alive 9.5 min past EOF with a
//  dev server running). A dev server never exits ⇒ the session never ended,
//  and RuntimeManager.sendTurn rejected every new message with "session is
//  currently running". main.log showed turns whose result arrived but whose
//  "claude turn settled" anchor never did.
//
//  New world (covered here):
//  1. SERVICE case: result + running background bash task → turn.done fires
//     immediately after the settle grace (never waits 60s on a running
//     service), while the feed-close request must NOT fire until the task
//     settles (the CLI process stays alive to babysit the service).
//  2. FAST case: result with nothing running → turn.done + feed close within
//     the settle grace.
//  3. SUBAGENT case: a running subagent still blocks the end indefinitely
//     (its task-notification resume streams turn content) — until its
//     completion edge, which then settles within the grace.
//  4. flushFinal honesty: after the logical end, a generator close must NOT
//     re-emit turn.done, but MUST run the kill-nets (running roster entries
//     die with the process — the CLI is exiting there).
//  5. Carryover: a follow-up adapter seeded from the previous one reconciles
//     lifecycle edges for the previous turn's still-running task (they would
//     otherwise be dropped as orphans).
//  6. flushFinal backstop: a generator close with NO result at all emits
//     turn.done("error"/"interrupted") and resolves the logical-end hook once.
//  7. Follow-up carryover settle: a follow-up turn inheriting a running
//     background service from an earlier turn also settles immediately on
//     result, keeping the feed open until that carried-over service exits.
//
// The adapter runs for real (stubs: logger, serviceScanner's window hooks —
// both electron-adjacent and orthogonal here). White-box internals access
// follows the tool-media-smoke precedent (private fields are compile-time
// only under esbuild).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SdkMessageAdapter, type AdapterCarryover } from "@main/providers/claude-sdk/SdkMessageAdapter.js";
import { FileSnapshot } from "@main/lib/fileSnapshot.js";
import type { ProviderContext } from "@contracts/provider";
import type { RuntimeEvent, SubagentSnapshot, BashTaskSnapshot } from "@contracts/runtime";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Harness {
  adapter: SdkMessageAdapter;
  events: RuntimeEvent[];
  logicalEnds: string[];
  autoResumes: unknown[];
  feedCloseOpts: Array<{ afterBackgroundTask?: boolean } | undefined>;
  feedCloseCount(): number;
  internals: {
    maybeSettle(): void;
    state: {
      settled: boolean;
      lastResultSubtype: string | null;
      lastResultAt: number;
      lastAgentActivityAt: number;
      turnDoneEmitted: boolean;
      bashTasks: Map<string, BashTaskSnapshot>;
      subagents: Map<string, SubagentSnapshot>;
    };
    exportCarryover(): AdapterCarryover;
  };
  abort?: AbortController;
}

function makeHarness(
  project: string,
  carryover?: AdapterCarryover,
  abort?: AbortController,
  onAutoResumeResult = true,
): Harness {
  const events: RuntimeEvent[] = [];
  const logicalEnds: string[] = [];
  const autoResumes: unknown[] = [];
  const feedCloseOpts: Array<{ afterBackgroundTask?: boolean } | undefined> = [];
  let feedCloses = 0;
  const ctx = {
    emit: (e: RuntimeEvent) => {
      events.push(e);
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as ProviderContext;
  const adapter = new SdkMessageAdapter(
    ctx,
    "sess-smoke",
    false,
    project,
    new FileSnapshot("sess-smoke"),
    abort?.signal ?? null,
    null,
    [],
    undefined,
    true,
    {
      carryover,
      hooks: {
        onLogicalEnd: (reason) => logicalEnds.push(reason),
        requestFeedClose: (opts) => {
          feedCloses++;
          feedCloseOpts.push(opts);
        },
        onAutoResume: (firstMsg) => {
          autoResumes.push(firstMsg);
          return onAutoResumeResult;
        },
      },
    },
  );
  const internals = adapter as unknown as Harness["internals"];
  return {
    adapter,
    events,
    logicalEnds,
    autoResumes,
    feedCloseOpts,
    feedCloseCount: () => feedCloses,
    internals,
    abort,
  };
}

function taskStarted(taskId: string, opts?: { backgrounded?: boolean }) {
  return {
    type: "system",
    subtype: "task_started",
    task_id: taskId,
    task_type: "local_bash",
    tool_use_id: `toolu_${taskId}`,
    description: `cmd ${taskId}`,
    is_backgrounded: opts?.backgrounded ?? true,
  } as never;
}

function resultSuccess() {
  return {
    type: "result",
    subtype: "success",
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  } as never;
}

async function main(): Promise<void> {
  const project = await mkdtemp(join(tmpdir(), "mcode-settle-smoke-"));
  try {
    // ── 1. SERVICE case: a running background command must not pin the turn ──
    {
      const h = makeHarness(project);
      await h.adapter.dispatch(taskStarted("srv1", { backgrounded: true }));
      await h.adapter.dispatch({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "srv1", task_type: "local_bash", description: "dev server" }],
      } as never);
      await h.adapter.dispatch(resultSuccess());
      await sleep(2_200); // settle grace (1.5s) + margin
      const done = h.events.filter((e): e is Extract<RuntimeEvent, { type: "turn.done" }> => e.type === "turn.done");
      check("service case: turn.done fires immediately even with running service", done.length === 1, done);
      check("service case: reason derives from the result", done[0]?.reason === "end_turn", done[0]);
      check("service case: logical-end hook fired once", h.logicalEnds.length === 1, h.logicalEnds);
      check(
        "service case: feed NOT closed while the command still runs",
        h.feedCloseCount() === 0,
        h.feedCloseCount(),
      );
      // The command settles → the process is idle → the feed may close.
      await h.adapter.dispatch({
        type: "system",
        subtype: "task_notification",
        task_id: "srv1",
        status: "completed",
      } as never);
      check("service case: feed closes once the command settles", h.feedCloseCount() >= 1, h.feedCloseCount());
    }

    // ── 2. FAST case: nothing running → end + feed close within the grace ──
    {
      const h = makeHarness(project);
      await h.adapter.dispatch(resultSuccess());
      await sleep(2_200);
      const done = h.events.filter((e): e is Extract<RuntimeEvent, { type: "turn.done" }> => e.type === "turn.done");
      check("fast case: turn.done within grace", done.length === 1, done);
      check("fast case: logical-end hook fired", h.logicalEnds.length === 1, h.logicalEnds);
      check("fast case: feed close requested (idle)", h.feedCloseCount() >= 1, h.feedCloseCount());
    }

    // ── 3. SUBAGENT case: a running subagent still blocks the turn ──
    {
      const h = makeHarness(project);
      await h.adapter.dispatch({
        type: "system",
        subtype: "task_started",
        task_id: "agent1",
        task_type: "local_agent",
        tool_use_id: "toolu_agent1",
        description: "researcher",
        is_backgrounded: true,
      } as never);
      await h.adapter.dispatch(resultSuccess());
      await sleep(2_200);
      check(
        "subagent case: running subagent blocks turn.done",
        h.events.filter((e) => e.type === "turn.done").length === 0,
      );
      await h.adapter.dispatch({
        type: "system",
        subtype: "task_updated",
        task_id: "agent1",
        patch: { status: "completed" },
      } as never);
      // The completion edge stamps an agent-activity point; the settle rule
      // (deliberately, see the 2026-08-26 plan-mode incident) requires the
      // result to POSTDATE it — in production the CLI's task-notification
      // resume always produces that second result.
      await h.adapter.dispatch(resultSuccess());
      await sleep(2_200);
      const done = h.events.filter((e): e is Extract<RuntimeEvent, { type: "turn.done" }> => e.type === "turn.done");
      check("subagent case: completion edge settles the turn", done.length === 1, done);
      check("subagent case: feed close requested after settle", h.feedCloseCount() >= 1, h.feedCloseCount());
    }

    // ── 4. flushFinal honesty: late generator close kills running rosters,
    //      never double-emits turn.done ──
    {
      const h = makeHarness(project);
      await h.adapter.dispatch(taskStarted("srv2", { backgrounded: true }));
      await h.adapter.dispatch(resultSuccess());
      await sleep(2_200);
      check(
        "honesty case: turn.done emitted before flushFinal",
        h.events.filter((e) => e.type === "turn.done").length === 1,
      );
      await h.adapter.flushFinal();
      const done = h.events.filter((e) => e.type === "turn.done");
      check("honesty case: flushFinal does not double-emit turn.done", done.length === 1, done);
      check("honesty case: logical-end hook not re-fired", h.logicalEnds.length === 1, h.logicalEnds);
      const task = h.internals.state.bashTasks.get("srv2");
      check("honesty case: running command killed at process exit", task?.status === "killed", task);
      // The generator-close flush runs the exit-path nets regardless of the
      // roster state; after the kill-net empties the roster, a feed-close
      // request MAY follow (harmless — the provider's close is guarded and
      // the feed/process is already going away). What must NOT happen is a
      // second turn.done or a second logical-end fire (asserted above).
      check("honesty case: feed-close requests stay bounded", h.feedCloseCount() <= 1, h.feedCloseCount());
    }

    // ── 5. Carryover: follow-up adapter reconciles the previous turn's task ──
    {
      const h1 = makeHarness(project);
      await h1.adapter.dispatch(taskStarted("srv3", { backgrounded: true }));
      const seed = h1.internals.exportCarryover();
      check("carryover: running task exported", seed.bashTasks.some((t) => t.taskId === "srv3"), seed);
      const h2 = makeHarness(project, seed);
      check("carryover: seeded roster visible", h2.internals.state.bashTasks.get("srv3")?.status === "running");
      await h2.adapter.dispatch({
        type: "system",
        subtype: "task_updated",
        task_id: "srv3",
        patch: { status: "completed" },
      } as never);
      check(
        "carryover: lifecycle edge reconciles on the follow-up adapter",
        h2.internals.state.bashTasks.get("srv3")?.status === "completed",
        h2.internals.state.bashTasks.get("srv3"),
      );
      const updates = h2.events.filter((e): e is Extract<RuntimeEvent, { type: "bash-tasks.update" }> => e.type === "bash-tasks.update");
      check("carryover: roster flushed to the renderer", updates.length >= 1, updates.length);
    }

    // ── 6. flushFinal backstop: crash with no result → error/interrupted + hook ──
    // 2026-12-04: the no-result fallback is abort-aware. A non-abort stream
    // end (CLI died, feed closed early) emits "error" — labeling it
    // "interrupted" made the renderer's stop-race guard DROP the terminal
    // event (no sentinel set), pinning the session busy forever and leaving a
    // phantom open turnMeta that broke every later turn's grouping after a
    // reload. Only a real abort keeps "interrupted".
    {
      const h = makeHarness(project);
      await h.adapter.flushFinal();
      const done = h.events.filter((e): e is Extract<RuntimeEvent, { type: "turn.done" }> => e.type === "turn.done");
      check("backstop: no-result close emits turn.done", done.length === 1, done);
      check("backstop: non-abort close → reason error", done[0]?.reason === "error", done[0]);
      check("backstop: logical-end hook fired", h.logicalEnds.length === 1, h.logicalEnds);

      const hAbort = makeHarness(project, undefined, new AbortController());
      hAbort.abort.abort();
      await hAbort.adapter.flushFinal();
      const doneAbort = hAbort.events.filter((e): e is Extract<RuntimeEvent, { type: "turn.done" }> => e.type === "turn.done");
      check("backstop: abort close → reason interrupted", doneAbort[0]?.reason === "interrupted", doneAbort);
    }

    // ── 7. Follow-up carryover settle: a follow-up turn inheriting a live
    //       service from turn 1 must also settle immediately on result ──
    {
      const h1 = makeHarness(project);
      await h1.adapter.dispatch(taskStarted("srv4", { backgrounded: true }));
      await h1.adapter.dispatch(resultSuccess());
      await sleep(2_200);
      check(
        "follow-up carryover: turn 1 settled with service running",
        h1.events.filter((e) => e.type === "turn.done").length === 1 && h1.feedCloseCount() === 0,
      );
      const h2 = makeHarness(project, h1.internals.exportCarryover());
      await h2.adapter.dispatch(resultSuccess());
      await sleep(2_200);
      const done2 = h2.events.filter((e): e is Extract<RuntimeEvent, { type: "turn.done" }> => e.type === "turn.done");
      check("follow-up carryover: turn 2 settles immediately on result", done2.length === 1, done2);
      check("follow-up carryover: feed stays open while inherited service runs", h2.feedCloseCount() === 0, h2.feedCloseCount());
      await h2.adapter.dispatch({
        type: "system",
        subtype: "task_notification",
        task_id: "srv4",
        status: "completed",
      } as never);
      check("follow-up carryover: feed closes after inherited service completes", h2.feedCloseCount() >= 1, h2.feedCloseCount());
    }

    // ── 8. Live background Bash output-file polling + carryover ──
    {
      const outFile = join(project, "claude-bg.log");
      await writeFile(outFile, "line 1: collector started\n", "utf8");

      const h1 = makeHarness(project);
      // task_started with is_backgrounded=false initially (mimics run_in_background
      // or mid-command backgrounding where output_file is only in tool_result)
      await h1.adapter.dispatch({
        type: "system",
        subtype: "task_started",
        task_id: "bg-live-1",
        tool_use_id: "tu-bg-live-1",
        task_type: "local_bash",
        description: "python collect.py",
        is_backgrounded: false,
      } as never);
      // tool_result carries the background handoff notice + output path
      await h1.adapter.dispatch({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu-bg-live-1",
              is_error: false,
              content: `Command running in background with ID: bg-live-1. Output is being written to: ${outFile}. You will be notified when it completes.`,
            },
          ],
        },
      } as never);
      // Give the immediate fire-and-forget pollRunningBashOutputs() a tick
      await sleep(150);
      const snap1 = h1.internals.state.bashTasks.get("bg-live-1");
      check("bg live output: task stays running + isBackgrounded", snap1?.status === "running" && snap1?.isBackgrounded === true, snap1);
      check("bg live output: initial file content tailed while running", snap1?.output?.includes("collector started") === true, snap1);

      // Carryover preserves bashOutputFiles so turn 2 continues live tailing
      const seed = h1.internals.exportCarryover();
      h1.adapter.stopLivePollers();
      check(
        "bg live output: carryover preserves output file path",
        seed.bashOutputFiles?.some(([id, file]) => id === "bg-live-1" && file === outFile) === true,
        seed.bashOutputFiles,
      );

      await writeFile(outFile, "line 1: collector started\nline 2: 20/54 done\n", "utf8");
      const h2 = makeHarness(project, seed);
      await (h2.internals as unknown as { pollRunningBashOutputs(): Promise<void> }).pollRunningBashOutputs();
      const snap2 = h2.internals.state.bashTasks.get("bg-live-1");
      check("bg live output: follow-up adapter tails updated file content", snap2?.output?.includes("20/54 done") === true, snap2);
      h2.adapter.stopLivePollers();
    }

    // ── 9. Post-turn background task completion: delayed feed-close hint +
    //       auto-resume reopening on system/init, stream_event, assistant ──
    {
      const h = makeHarness(project);
      await h.adapter.dispatch(taskStarted("bg-resume-1", { backgrounded: true }));
      await h.adapter.dispatch(resultSuccess());
      await sleep(2_200);
      check("auto-resume: turn 1 done with service running", h.events.filter((e) => e.type === "turn.done").length === 1);
      check("auto-resume: feed close not yet requested", h.feedCloseCount() === 0);

      // Background task finishes → delayed feed-close hint.
      await h.adapter.dispatch({
        type: "system",
        subtype: "task_notification",
        task_id: "bg-resume-1",
        status: "completed",
      } as never);
      check(
        "auto-resume: task_notification requests delayed feed close",
        h.feedCloseOpts.length === 1 && h.feedCloseOpts[0]?.afterBackgroundTask === true,
        h.feedCloseOpts,
      );
      check("auto-resume: task_notification alone does not reopen turn", h.autoResumes.length === 0);

      // Non-resume frames must not reopen the turn.
      await h.adapter.dispatch({ type: "system", subtype: "background_tasks_changed", tasks: [] } as never);
      await h.adapter.dispatch({ type: "stream_event", parent_tool_use_id: "sub1", event: { type: "content_block_start", index: 0 } } as never);
      await h.adapter.dispatch({ type: "assistant", parent_tool_use_id: "sub1", message: { content: [{ type: "text", text: "hi" }] } } as never);
      await h.adapter.dispatch({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "ok" }] } } as never);
      await h.adapter.dispatch(resultSuccess());
      check("auto-resume: non-main/non-init frames ignored", h.autoResumes.length === 0, h.autoResumes.length);

      // Main-agent system/init, stream_event, assistant DO trigger auto-resume.
      await h.adapter.dispatch({ type: "system", subtype: "init", session_id: "cli-1", model: "m", permissionMode: "default" } as never);
      await h.adapter.dispatch({ type: "stream_event", event: { type: "message_start" } } as never);
      await h.adapter.dispatch({ type: "assistant", message: { content: [{ type: "text", text: "done" }] } } as never);
      check("auto-resume: init/stream_event/assistant trigger onAutoResume", h.autoResumes.length === 3, h.autoResumes.length);

      // Clean turn end requests IMMEDIATE close (no afterBackgroundTask flag).
      const hFast = makeHarness(project);
      await hFast.adapter.dispatch(resultSuccess());
      await sleep(2_200);
      check(
        "auto-resume: clean idle turn end requests immediate feed close",
        hFast.feedCloseOpts.length === 1 && !hFast.feedCloseOpts[0]?.afterBackgroundTask,
        hFast.feedCloseOpts,
      );

      // Aborted adapter must never trigger auto-resume.
      const ac = new AbortController();
      const hAbort = makeHarness(project, undefined, ac);
      await hAbort.adapter.dispatch(resultSuccess());
      await sleep(2_200);
      ac.abort();
      await hAbort.adapter.dispatch({ type: "system", subtype: "init", session_id: "cli-2", model: "m", permissionMode: "default" } as never);
      check("auto-resume: aborted adapter does not reopen turn", hAbort.autoResumes.length === 0);
    }

    // ── 10. Continuation arriving during SETTLE_GRACE_MS cancels pending turn.done ──
    {
      const h = makeHarness(project);
      await h.adapter.dispatch(resultSuccess());
      await sleep(200); // inside 1.5s settle grace (like 02:09:34.097Z -> 02:09:34.220Z)
      await h.adapter.dispatch({ type: "system", subtype: "init", session_id: "cli-3", model: "m", permissionMode: "default" } as never);
      await sleep(1_800); // past original grace deadline
      check(
        "settle-cancel: continuation init inside grace cancels premature turn.done",
        h.events.filter((e) => e.type === "turn.done").length === 0,
      );
      await h.adapter.dispatch(resultSuccess());
      await sleep(2_200);
      check(
        "settle-cancel: subsequent result settles the turn once",
        h.events.filter((e) => e.type === "turn.done").length === 1,
      );
    }

    // ── 11. detach() cancels pending settle and suppresses stale feed close ──
    {
      const h = makeHarness(project);
      await h.adapter.dispatch(resultSuccess());
      h.adapter.detach();
      await sleep(2_000);
      check(
        "detach: pending settle timer cancelled",
        h.events.filter((e) => e.type === "turn.done").length === 0 && h.feedCloseCount() === 0,
      );
    }
  } finally {
    await rm(project, { recursive: true, force: true });
  }

  console.log(`\nsettle-transport smoke: ${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

void main();
