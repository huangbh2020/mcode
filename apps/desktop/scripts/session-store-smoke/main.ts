/**
 * Headless smoke for the renderer session store — two areas:
 *
 * 1. The `session.changed` reducer's TWO-SECTION routing of the per-project
 *    thread cache (local list / worktree-bound list, see splitSessionSections).
 *
 *    Regression anchor: removing a git worktree degenerates every referencing
 *    session back to local (main's `removeWorktree` PATCHes worktreePath=NULL
 *    and broadcasts one `session.changed` per row). The reducer used to
 *    materialize the degraded row at the head of the local section while
 *    leaving the stale worktree-bound copy in place — the same id twice in
 *    one cache array. The left bar buckets its tree by `session.worktreePath`,
 *    so the ghost row kept the removed worktree's group on screen
 *    ("删除工作树后工作树还在").
 *
 * 2. The session-scoped right-panel tabs (turns / sidechat / browser):
 *    per-session open/active state (sessionRightTabsBySession), global-tab
 *    switches de-activating but preserving the open set, entry points that
 *    target a non-active session, and deletion cleanup via dropSessionBuckets.
 *
 * 3. The rewind trace: `turn.rewound` must mark EXACTLY the clicked
 *    `turn-files` card. Rounds "write → edit → edit hello.py" all carry the
 *    same path set, and the legacy path-set scan marked every matching card
 *    `rewound` when the user rewound only one — the rewindTurn action now
 *    pins the clicked card (message id) and the handler scopes to it.
 *
 * 4. Leftbar expansion persistence (issue #13): the user-facing expand/
 *    collapse actions coalesce through the debounced diff writer into
 *    `leftbar.expanded*` settings rows, and the hydration-side parser
 *    tolerates malformed blobs.
 *
 * Run: scripts/session-store-smoke/run.sh
 */
import "./prelude.js";
import { smokeSettings, smokeSettingWrites } from "./prelude.js";
import {
  useSessionStore,
  parseExpandedFlagMap,
  resolveEffectiveAntigravityAccountId,
  resolveSessionAntigravityAccountId,
} from "@renderer/stores/sessionStore.js";
import { BOT_HOME_PROJECT_ID } from "@contracts/bot";
import type { Block, ChatMessage } from "@renderer/stores/sessionStore.js";
import type { TurnFileEntry } from "@renderer/lib/turnFiles.js";
import { normWorktreeKey } from "@renderer/lib/worktree.js";
import type { ContextSnapshot, Session } from "@contracts/session";
import type { SessionListEntry } from "@contracts/runtime";

const PROJECT = "p1";
const WT_OLD = "D:\\proj\\.worktrees\\wt-1";
const WT_OTHER = "D:\\proj\\.worktrees\\wt-2";
const WT_NEW = "D:\\proj\\.worktrees\\wt-3";

let failures = 0;
let checks = 0;

function check(name: string, cond: boolean, detail?: unknown): void {
  checks++;
  if (cond) {
    console.log(`  ok   ${name}`);
    return;
  }
  failures++;
  console.log(`  FAIL ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
}

let seq = 0;
function mkSession(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    projectId: PROJECT,
    providerId: "claude-sdk",
    claudeSessionId: null,
    kind: "chat",
    parentSessionId: null,
    title: id,
    status: "idle",
    model: "default",
    effort: "default",
    permissionMode: "default",
    customModelId: null,
    archived: false,
    pinnedAt: null,
    contextSnapshot: null,
    todos: null,
    subagents: null,
    planDraft: null,
    usageHistory: null,
    turnFiles: null,
    bookmarks: null,
    subagentTranscripts: null,
    createdAt: 1,
    updatedAt: 1 + seq++,
    ...over,
  };
}

/** Mirror of main's `toSessionListEntry` — the wire row carries NO heavy
 *  payloads, which is exactly what makes the merge-over-cache path load-bearing. */
function toListEntry(s: Session): SessionListEntry {
  const {
    contextSnapshot: _cs,
    todos: _td,
    subagents: _sa,
    planDraft: _pd,
    usageHistory: _uh,
    turnFiles: _tf,
    bookmarks: _bm,
    subagentTranscripts: _st,
    ...entry
  } = s;
  return entry;
}

function ingest(session: Session | SessionListEntry): void {
  useSessionStore.getState().ingestEvent({
    type: "session.changed",
    sessionId: session.id,
    session: session as SessionListEntry,
  });
}

function cache(project = PROJECT): Session[] {
  return useSessionStore.getState().sessionsByProject[project] ?? [];
}

/** LeftBar's bucketing (components/layout/LeftBar.tsx) verbatim: the tree's
 *  worktree groups are derived from cached rows that still carry a path. */
function worktreeGroups(project = PROJECT): string[] {
  const keys = new Set<string>();
  for (const s of cache(project)) {
    if (s.worktreePath) keys.add(normWorktreeKey(s.worktreePath));
  }
  return [...keys];
}

function rowsOf(id: string, project = PROJECT): Session[] {
  return cache(project).filter((s) => s.id === id);
}

function seed(sessions: Session[], opts: { total?: number; worktreeView?: boolean } = {}): void {
  useSessionStore.setState({
    activeProjectId: PROJECT,
    activeSessionId: null,
    sessionsByProject: { [PROJECT]: sessions },
    sessions,
    sessionsTotalByProject: {
      [PROJECT]: opts.total ?? sessions.filter((s) => !s.worktreePath).length,
    },
    sessionsHasMoreByProject: { [PROJECT]: false },
    pinnedSessions: [],
    archivedSessionsByProject: {},
    worktreeViewByProject: opts.worktreeView ? { [PROJECT]: true } : {},
  });
}

// ── 1. Worktree removal degenerates its sessions back to local ────────────
console.log("\n[1] worktree removal → degraded local row");
{
  const snapshot = { used: 42, total: 200_000 } as unknown as ContextSnapshot;
  const wt = mkSession("wt1", { worktreePath: WT_OLD, contextSnapshot: snapshot });
  const local = mkSession("loc1");
  seed([local, wt], { total: 1 });

  ingest(toListEntry(mkSession("wt1", { worktreePath: null })));

  check("no duplicate row for the degraded session", rowsOf("wt1").length === 1, cache().map((s) => s.id));
  check("degraded row sits in the local section (prepended)", cache()[0]?.id === "wt1");
  check("degraded row lost its worktreePath", cache()[0]?.worktreePath == null);
  check("no stale worktree-bound row remains", cache().every((s) => !s.worktreePath));
  check("left-bar worktree group is gone", worktreeGroups().length === 0, worktreeGroups());
  check(
    "heavy payload survives the degradation (merged over the cached row)",
    cache()[0]?.contextSnapshot === snapshot,
  );
  check("local total grows by one", useSessionStore.getState().sessionsTotalByProject[PROJECT] === 2);
  check("derived `sessions` alias is refreshed", useSessionStore.getState().sessions[0]?.id === "wt1");
}

// ── 2. Degrading the LAST worktree row falls the view back to local ───────
console.log("\n[2] last worktree row degrades → view flip");
{
  seed([mkSession("loc1"), mkSession("wt1", { worktreePath: WT_OLD })], { total: 1, worktreeView: true });
  ingest(toListEntry(mkSession("wt1", { worktreePath: null })));
  check("worktree view flipped back to local", useSessionStore.getState().worktreeViewByProject[PROJECT] !== true);
}

// ── 3. A sibling worktree survives its neighbour's removal ────────────────
console.log("\n[3] one worktree removed, another untouched");
{
  seed(
    [
      mkSession("loc1"),
      mkSession("wt1", { worktreePath: WT_OLD }),
      mkSession("wt2", { worktreePath: WT_OTHER }),
    ],
    { total: 1, worktreeView: true },
  );
  ingest(toListEntry(mkSession("wt1", { worktreePath: null })));
  const groups = worktreeGroups();
  check("only the removed worktree's group disappears", groups.length === 1 && groups[0] === normWorktreeKey(WT_OTHER), groups);
  check("sibling row is still worktree-bound", rowsOf("wt2")[0]?.worktreePath === WT_OTHER);
  check("view stays in the fork view", useSessionStore.getState().worktreeViewByProject[PROJECT] === true);
}

// ── 4. Materialize (local → worktree) still moves the row out of local ────
console.log("\n[4] worktree materialize");
{
  seed([mkSession("loc1"), mkSession("loc2")], { total: 2 });
  ingest(toListEntry(mkSession("loc1", { worktreePath: WT_NEW })));
  check("no duplicate row after materialize", rowsOf("loc1").length === 1, cache().map((s) => s.id));
  check("row left the local section", cache().every((s) => s.id !== "loc1" || !!s.worktreePath));
  check("worktree group appears", worktreeGroups()[0] === normWorktreeKey(WT_NEW), worktreeGroups());
  check("local total shrinks back to one", useSessionStore.getState().sessionsTotalByProject[PROJECT] === 1);
}

// ── 5. Plain local update (rename / settings) keeps the row in place ──────
console.log("\n[5] local row update");
{
  const snapshot = { used: 7, total: 100 } as unknown as ContextSnapshot;
  seed([mkSession("loc1", { contextSnapshot: snapshot }), mkSession("loc2")], { total: 2 });
  ingest(toListEntry(mkSession("loc1", { title: "renamed" })));
  check("row is updated in place", rowsOf("loc1")[0]?.title === "renamed");
  check("row count unchanged", cache().length === 2);
  check("heavy payload preserved", rowsOf("loc1")[0]?.contextSnapshot === snapshot);
  check("local total unchanged", useSessionStore.getState().sessionsTotalByProject[PROJECT] === 2);
}

// ── 6. A session created on another client lands in the local section ─────
console.log("\n[6] remote-created local session");
{
  seed([mkSession("loc1")], { total: 1 });
  ingest(toListEntry(mkSession("brand-new")));
  check("new row prepended exactly once", rowsOf("brand-new").length === 1 && cache()[0]?.id === "brand-new");
  check("local total grows", useSessionStore.getState().sessionsTotalByProject[PROJECT] === 2);
}

// ── 7. Archiving a worktree row drops it from both sections ───────────────
console.log("\n[7] archive a worktree row");
{
  seed([mkSession("loc1"), mkSession("wt1", { worktreePath: WT_OLD })], { total: 1 });
  ingest(toListEntry(mkSession("wt1", { worktreePath: WT_OLD, archived: true })));
  check("archived row leaves the cache entirely", rowsOf("wt1").length === 0, cache().map((s) => s.id));
  check("no worktree group left behind", worktreeGroups().length === 0);
  check("sibling local row survives", rowsOf("loc1").length === 1);
}

// ── 8. Events for an unloaded project are ignored ────────────────────────
console.log("\n[8] unloaded project");
{
  seed([mkSession("loc1")], { total: 1 });
  ingest(toListEntry(mkSession("other", { projectId: "p2", worktreePath: WT_OLD })));
  check("no cache bucket materialized for p2", useSessionStore.getState().sessionsByProject["p2"] === undefined);
  check("p1 untouched", cache().length === 1);
}

// ── 9. Session-scoped right-panel tabs (turns / sidechat) ─────────────────
// The right panel's turn-flow and sub-session panels are opened PER SESSION
// via the rail's "+" menu — every session remembers its own open set + which
// of them is active (sessionRightTabsBySession), and a global tab switch
// de-activates (but keeps open) the session's tabs.
console.log("\n[9] session-scoped right-panel tabs follow the session");
{
  const tabsOf = (id: string) => useSessionStore.getState().sessionRightTabsBySession[id];
  const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  // sA lives in the project cache so the session.deleted reducer at the end
  // of this section actually reaches dropSessionBuckets (unknown ids early-
  // return before the bucket sweep).
  seed([mkSession("sA")], { total: 1 });
  useSessionStore.setState({
    activeSessionId: "sA",
    rightPanelTab: "files",
    sessionRightTabsBySession: {},
    pendingSubagentView: null,
    rightOpen: false,
  });

  useSessionStore.getState().openSessionRightTab("turns");
  check("first open creates the bucket and activates it", eq(tabsOf("sA"), { open: ["turns"], active: "turns" }), tabsOf("sA"));

  useSessionStore.getState().openSessionRightTab("sidechat");
  const both = tabsOf("sA");
  check("second open appends without duplicating", both.open.length === 2 && both.open[0] === "turns" && both.open[1] === "sidechat", both);
  check("second open becomes the showing tab", both.active === "sidechat");

  useSessionStore.getState().closeSessionRightTab("turns");
  check("close removes from the open set and keeps the other active", eq(tabsOf("sA"), { open: ["sidechat"], active: "sidechat" }), tabsOf("sA"));

  useSessionStore.getState().setRightPanelTab("git");
  check("global switch lands in rightPanelTab", useSessionStore.getState().rightPanelTab === "git");
  check("global switch de-activates the session tab, open set preserved", eq(tabsOf("sA"), { open: ["sidechat"], active: null }), tabsOf("sA"));

  useSessionStore.getState().openSessionRightTab("turns");
  check("a de-activated tab can be re-activated", eq(tabsOf("sA"), { open: ["sidechat", "turns"], active: "turns" }), tabsOf("sA"));

  // Switch to a session that never opened one — the panel resolves to the
  // global tab and sA's state must stay untouched.
  useSessionStore.setState({ activeSessionId: "sB" });
  check("fresh session has no session tabs", tabsOf("sB") === undefined);

  // Entry point that targets a NON-active session explicitly (subagent
  // transcript click from another context): the tab must open on the OWNING
  // session, not whatever is active right now.
  useSessionStore.getState().openSubagentTranscript("sB", "task-1");
  check("openSubagentTranscript opens sidechat on the owning session", eq(tabsOf("sB"), { open: ["sidechat"], active: "sidechat" }), tabsOf("sB"));
  check("transcript view request is pending for that session", useSessionStore.getState().pendingSubagentView?.sessionId === "sB");
  check("owning session's open didn't touch sA's active tab", tabsOf("sA")?.active === "turns");

  useSessionStore.getState().closeSessionRightTab("sidechat", "sB");
  check("explicit-session close empties that session only", eq(tabsOf("sB"), { open: [], active: null }) && tabsOf("sA")?.active === "turns");

  // The sidebar browser joins the session layer — same open/close mechanics
  // (its tab list / WebContentsViews stay global; only the panel's visibility
  // is per-session).
  useSessionStore.getState().openSessionRightTab("browser", "sB");
  check("browser opens as a session tab", eq(tabsOf("sB"), { open: ["browser"], active: "browser" }), tabsOf("sB"));
  useSessionStore.setState({ activeSessionId: "sB" });
  useSessionStore.getState().setRightPanelTab("git");
  check("global switch de-activates the browser tab, open preserved", eq(tabsOf("sB"), { open: ["browser"], active: null }), tabsOf("sB"));
  useSessionStore.getState().openSessionRightTab("browser");
  check("browser re-activates like the other session tabs", eq(tabsOf("sB"), { open: ["browser"], active: "browser" }), tabsOf("sB"));

  // No active session — a stray open call is a no-op, no ghost bucket.
  useSessionStore.setState({ activeSessionId: null });
  useSessionStore.getState().openSessionRightTab("turns");
  check("open without an active session is a no-op", !("null" in useSessionStore.getState().sessionRightTabsBySession) && Object.keys(useSessionStore.getState().sessionRightTabsBySession).length === 2, Object.keys(useSessionStore.getState().sessionRightTabsBySession));

  // Hard-deleting a session drops its tab state (shared dropSessionBuckets).
  useSessionStore.getState().ingestEvent({ type: "session.deleted", sessionId: "sA" });
  check("deleting the session drops its tab state", tabsOf("sA") === undefined && tabsOf("sB") !== undefined);
}

// ── 10. Rewind marks EXACTLY the clicked card (same-file multi-turn) ──────
console.log("\n[10] rewind marks only the clicked card");
{
  const HELLO = "D:\\proj\\hello.py";
  const entry = (before: string, kind: "created" | "modified"): TurnFileEntry => ({
    filePath: HELLO,
    kind,
    adds: 1,
    dels: 0,
    before,
  });
  // write → edit → edit: three turns, ONE path. The `before` contents differ
  // per turn — that's the discriminator the precise marker relies on; the
  // path SET is identical across all three cards (the old bug).
  const files1 = [entry("", "created")];
  const files2 = [entry("print('hello')", "modified")];
  const files3 = [entry("print('hello')\nprint('thanks')", "modified")];
  const card = (files: TurnFileEntry[], isLatestTurn: boolean): Block => ({
    kind: "turn-files",
    filesId: "current",
    files,
    isLatestTurn,
  });
  const msgs: ChatMessage[] = [
    { id: "m1", sessionId: "rw1", role: "assistant", blocks: [card(files1, false)], createdAt: 1 },
    { id: "m2", sessionId: "rw1", role: "assistant", blocks: [card(files2, false)], createdAt: 2 },
    { id: "m3", sessionId: "rw1", role: "assistant", blocks: [card(files3, true)], createdAt: 3 },
  ];
  useSessionStore.setState({
    activeSessionId: "rw1",
    messagesBySession: { ...useSessionStore.getState().messagesBySession, rw1: msgs },
    turnFilesBySession: { ...useSessionStore.getState().turnFilesBySession, rw1: files3 },
  });
  const rewoundFlags = () =>
    (useSessionStore.getState().messagesBySession["rw1"] ?? []).map((m) =>
      m.blocks.map((b) => (b.kind === "turn-files" ? b.rewound === true : null)),
    );

  // Rewind round 3 (the latest card): ONLY m3 dims; the live bucket clears.
  await useSessionStore.getState().rewindTurn(files3, [HELLO]);
  useSessionStore.getState().ingestEvent({
    type: "turn.rewound",
    sessionId: "rw1",
    files: [HELLO],
    targetFiles: [HELLO],
  });
  check("latest-turn rewind marks only the clicked card", JSON.stringify(rewoundFlags()) === JSON.stringify([[false], [false], [true]]), rewoundFlags());
  check("latest-turn rewind clears the live bucket", (useSessionStore.getState().turnFilesBySession["rw1"] ?? []).length === 0);

  // Rewind round 2 (historical): ONLY m2 dims; the live bucket must SURVIVE
  // (it belongs to round 3, which was not rewound here).
  useSessionStore.setState({
    turnFilesBySession: { ...useSessionStore.getState().turnFilesBySession, rw1: files3 },
  });
  await useSessionStore.getState().rewindTurn(files2, [HELLO]);
  useSessionStore.getState().ingestEvent({
    type: "turn.rewound",
    sessionId: "rw1",
    files: [HELLO],
    targetFiles: [HELLO],
  });
  check("historical rewind marks only the clicked card", JSON.stringify(rewoundFlags()) === JSON.stringify([[false], [true], [true]]), rewoundFlags());
  check("historical rewind keeps the live bucket", useSessionStore.getState().turnFilesBySession["rw1"] === files3);

  // No marker (rewind started by another client): the legacy path-set scan
  // takes over and marks every not-yet-rewound matching card.
  useSessionStore.getState().ingestEvent({
    type: "turn.rewound",
    sessionId: "rw1",
    files: [HELLO],
    targetFiles: [HELLO],
  });
  check("markerless event falls back to the path-set scan", JSON.stringify(rewoundFlags()) === JSON.stringify([[true], [true], [true]]), rewoundFlags());

  // A rewind of another session must not touch rw1's cards (no marker for
  // rw1 is in flight, and none may be consumed by a foreign event).
  useSessionStore.setState({
    activeSessionId: "rw2",
    messagesBySession: {
      ...useSessionStore.getState().messagesBySession,
      rw2: [
        { id: "n1", sessionId: "rw2", role: "assistant", blocks: [card(files1, true)], createdAt: 1 },
      ],
    },
  });
  await useSessionStore.getState().rewindTurn(files1, [HELLO]);
  useSessionStore.getState().ingestEvent({
    type: "turn.rewound",
    sessionId: "rw2",
    files: [HELLO],
    targetFiles: [HELLO],
  });
  check("other-session rewind stays scoped to its own session", JSON.stringify(rewoundFlags()) === JSON.stringify([[true], [true], [true]]), rewoundFlags());
  check(
    "other session's own card is marked via its marker",
    (useSessionStore.getState().messagesBySession["rw2"] ?? [])[0]?.blocks.some((b) => b.kind === "turn-files" && b.rewound === true) === true,
  );
}

console.log("\n[11] leftbar expansion persistence (issue #13)");
{
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // Fresh project/worktree ids: the earlier groups seeded sessionsByProject
  // for "p1", and toggleProjectExpanded's expand path fire-and-forgets
  // loadWorktreeSessions — an unseen project id exits that fetch at its
  // cache-not-loaded guard instead of touching the stubbed API response.
  const P = "p-expand";
  const WT = "D:\\proj\\.worktrees\\wt-persist";
  const wtKey = normWorktreeKey(WT);

  const st = useSessionStore.getState();
  // Neuter the expand-path worktree refetch: against the deep api stub its
  // response is undefined and it would die as an unhandled rejection once a
  // cache entry exists (the collapse toggle materializes one). Persistence
  // under test here does not depend on that refetch.
  useSessionStore.setState({ loadWorktreeSessions: async () => {} });
  check(
    "expansion defaults are untouched before any toggle",
    JSON.stringify(st.expandedProjects) === "{}" &&
      JSON.stringify(st.expandedWorktrees) === "{}" &&
      st.archivedViewOpen === false &&
      JSON.stringify(st.collapsedGroups) === "{}" &&
      st.pinnedSessionsOpen === true &&
      st.pinnedProjectsOpen === true,
  );

  // A synchronous burst of toggles must coalesce into ONE debounced write
  // per changed key, carrying the final value.
  const writesBefore = smokeSettingWrites.count;
  st.toggleProjectExpanded(P);
  st.toggleProjectExpanded(P); // collapse right back — must coalesce away
  st.toggleProjectExpanded(P); // expand again — final value true
  st.toggleWorktreeExpanded(WT);
  st.setArchivedViewOpen(true);
  st.toggleGroupCollapsed("G"); // fold (absent key flips to true = collapsed)
  st.setPinnedSessionsOpen(false);
  st.setPinnedProjectsOpen(false);
  check(
    "nothing is written before the persist debounce flushes",
    smokeSettingWrites.count === writesBefore,
    smokeSettingWrites.count - writesBefore,
  );
  await sleep(500);
  check(
    "expandedProjects persisted with the coalesced final value",
    smokeSettings.get("leftbar.expandedProjects") === JSON.stringify({ [P]: true }),
    smokeSettings.get("leftbar.expandedProjects"),
  );
  check(
    "expandedWorktrees persisted under the normalized key",
    smokeSettings.get("leftbar.expandedWorktrees") === JSON.stringify({ [wtKey]: true }),
    smokeSettings.get("leftbar.expandedWorktrees"),
  );
  check(
    "archivedOpen persisted as the \"true\" string",
    smokeSettings.get("leftbar.archivedOpen") === "true",
    smokeSettings.get("leftbar.archivedOpen"),
  );
  check(
    "collapsedGroups persisted naming only the folded group",
    smokeSettings.get("leftbar.collapsedGroups") === JSON.stringify({ G: true }),
    smokeSettings.get("leftbar.collapsedGroups"),
  );
  check(
    "pinned section flags persisted as the \"false\" string",
    smokeSettings.get("leftbar.pinnedSessionsOpen") === "false" &&
      smokeSettings.get("leftbar.pinnedProjectsOpen") === "false",
    smokeSettings.get("leftbar.pinnedSessionsOpen"),
  );
  check(
    "the burst coalesced to exactly one write per key",
    smokeSettingWrites.count - writesBefore === 6,
    smokeSettingWrites.count - writesBefore,
  );

  // Per-key diff: flipping only the shelf must rewrite just that one key.
  const writesBefore2 = smokeSettingWrites.count;
  useSessionStore.getState().setArchivedViewOpen(false);
  await sleep(500);
  check(
    "unchanged maps are diff-skipped on the next flush",
    smokeSettingWrites.count - writesBefore2 === 1 && smokeSettings.get("leftbar.archivedOpen") === "false",
    smokeSettingWrites.count - writesBefore2,
  );

  // Same per-key diff for the group map: unfolding one group rewrites only
  // the collapsedGroups key (group headers default open, so the map keeps a
  // false entry rather than dropping the key — same as expandedProjects).
  const writesBefore3 = smokeSettingWrites.count;
  useSessionStore.getState().toggleGroupCollapsed("G");
  await sleep(500);
  check(
    "group unfold rewrote only the collapsedGroups key",
    smokeSettingWrites.count - writesBefore3 === 1 &&
      smokeSettings.get("leftbar.collapsedGroups") === JSON.stringify({ G: false }),
    smokeSettingWrites.count - writesBefore3,
  );

  // Hydration-side parse guard: a malformed or foreign-typed blob must fall
  // back to the node-type defaults instead of poisoning the maps.
  check("parse: absent value → null", parseExpandedFlagMap(null) === null);
  check("parse: malformed JSON → null", parseExpandedFlagMap("{oops") === null);
  check("parse: non-object JSON → null", parseExpandedFlagMap("[true]") === null);
  check(
    "parse: non-boolean entries are dropped",
    JSON.stringify(parseExpandedFlagMap('{"a":true,"b":"yes","c":false}')) === '{"a":true,"c":false}',
    parseExpandedFlagMap('{"a":true,"b":"yes","c":false}'),
  );
  check(
    "parse: a valid map survives the round-trip",
    JSON.stringify(parseExpandedFlagMap(JSON.stringify({ [wtKey]: true }))) === JSON.stringify({ [wtKey]: true }),
  );
}

// ── 8. `session.revised` — conversation-level revision splice (2026-10-20) ─
console.log("\n[8] session.revised splices the revised range, idempotently");
{
  const mk = (id: string, role: "user" | "assistant", at: number): ChatMessage => ({
    id,
    sessionId: "rv1",
    role,
    blocks: [{ kind: "text", text: id }],
    createdAt: at,
  });
  const reset = (): void => {
    useSessionStore.setState({
      messagesBySession: {
        ...useSessionStore.getState().messagesBySession,
        rv1: [mk("u1", "user", 1), mk("a1", "assistant", 2), mk("u2", "user", 3), mk("a2", "assistant", 4), mk("u3", "user", 5), mk("a3", "assistant", 6)],
      },
      turnFilesBySession: { ...useSessionStore.getState().turnFilesBySession, rv1: [] },
    });
  };
  const ids = (): string[] => (useSessionStore.getState().messagesBySession["rv1"] ?? []).map((m) => m.id);

  // from-message splice at u2: removes u2 AND everything after (the ONE scope).
  reset();
  useSessionStore.getState().ingestEvent({
    type: "session.revised",
    sessionId: "rv1",
    messageId: "u2",
    scope: "from-message",
  });
  check("splice removes the message and the tail", JSON.stringify(ids()) === JSON.stringify(["u1", "a1"]), ids());
  check("tail-reaching splice clears the latest-turn bucket",
    (useSessionStore.getState().turnFilesBySession["rv1"] ?? []).length === 0);

  // Replay the SAME event: the message is already gone — a strict no-op.
  useSessionStore.getState().ingestEvent({
    type: "session.revised",
    sessionId: "rv1",
    messageId: "u2",
    scope: "from-message",
  });
  check("replayed revision is an idempotent no-op", JSON.stringify(ids()) === JSON.stringify(["u1", "a1"]), ids());

  // A revision for a message this client never loaded (unknown id) is a
  // silent no-op — it must not corrupt the bucket.
  reset();
  useSessionStore.getState().ingestEvent({
    type: "session.revised",
    sessionId: "rv1",
    messageId: "gone",
    scope: "from-message",
  });
  check("unknown message id is a no-op", ids().length === 6, ids());

  // from-message is POSITIONAL, not tail-only: retracting u1 (mid-thread
  // start) empties everything from u1 on.
  reset();
  useSessionStore.getState().ingestEvent({
    type: "session.revised",
    sessionId: "rv1",
    messageId: "u1",
    scope: "from-message",
  });
  check("retracting the first message empties the thread", ids().length === 0, ids());
}

// ── 9. `session.turnReplay` — mobile mid-turn connect & idempotent reconnect ─
console.log("\n[9] session.turnReplay restores user prompt + streamed progress idempotently");
{
  const sid = "replay1";
  const histUser: ChatMessage = {
    id: "u_hist",
    sessionId: sid,
    role: "user",
    blocks: [{ kind: "text", text: "old prompt" }],
    createdAt: 1000,
  };
  const histAsst: ChatMessage = {
    id: "a_hist",
    sessionId: sid,
    role: "assistant",
    blocks: [{ kind: "text", text: "old reply" }],
    createdAt: 1100,
    turnMeta: { startedAt: 1000, endedAt: 1200 },
  };

  // (a) Fresh mid-turn connect: empty bucket receives full turn replay.
  useSessionStore.setState({
    messagesBySession: { ...useSessionStore.getState().messagesBySession, [sid]: [] },
    runningBySession: { ...useSessionStore.getState().runningBySession, [sid]: false },
  });
  useSessionStore.getState().ingestEvent({
    type: "session.turnReplay",
    sessionId: sid,
    turnStartedAt: 2000,
    events: [
      {
        type: "user.message",
        sessionId: sid,
        messageId: "u_cur",
        createdAt: 2000,
        blocks: [{ kind: "text", text: "current user question" }],
      },
      { type: "thinking", sessionId: sid, messageId: "m_1", text: "thinking..." },
      { type: "text.delta", sessionId: sid, messageId: "m_1", text: "Part 1 " },
      {
        type: "tool.use",
        sessionId: sid,
        toolCallId: "tc_1",
        toolName: "Read",
        input: { path: "a.ts" },
        requiresApproval: false,
        messageId: "m_1",
      },
      {
        type: "tool.result",
        sessionId: sid,
        toolCallId: "tc_1",
        isError: false,
        content: "file content",
      },
      { type: "text.delta", sessionId: sid, messageId: "m_1", text: "Part 2" },
    ],
  });
  const afterFresh = useSessionStore.getState().messagesBySession[sid] ?? [];
  check("fresh replay restores user + assistant messages", afterFresh.length === 2, afterFresh.map((m) => m.id));
  check("fresh replay keeps user message first", afterFresh[0]?.id === "u_cur" && afterFresh[0]?.role === "user");
  check("fresh replay sets runningBySession true", useSessionStore.getState().runningBySession[sid] === true);
  check("fresh replay anchors turnStartedAt", useSessionStore.getState().runningTurnStartedAt[sid] === 2000);
  const blocksFresh = afterFresh[1]?.blocks ?? [];
  check(
    "fresh replay preserves thinking -> text -> tool_use(done) -> text order",
    blocksFresh.length === 4 &&
      blocksFresh[0]?.kind === "thinking" &&
      blocksFresh[1]?.kind === "text" &&
      blocksFresh[1].text === "Part 1 " &&
      blocksFresh[2]?.kind === "tool_use" &&
      blocksFresh[2].status === "done" &&
      blocksFresh[3]?.kind === "text" &&
      blocksFresh[3].text === "Part 2",
    blocksFresh,
  );

  // (b) Reconnect with prior history + partial in-flight tail: history stays intact,
  //     in-flight turn is replaced without duplicating text or user bubble.
  useSessionStore.setState({
    messagesBySession: {
      ...useSessionStore.getState().messagesBySession,
      [sid]: [histUser, histAsst, ...afterFresh],
    },
  });
  useSessionStore.getState().ingestEvent({
    type: "session.turnReplay",
    sessionId: sid,
    turnStartedAt: 2000,
    events: [
      {
        type: "user.message",
        sessionId: sid,
        messageId: "u_cur",
        createdAt: 2000,
        blocks: [{ kind: "text", text: "current user question" }],
      },
      { type: "thinking", sessionId: sid, messageId: "m_1", text: "thinking..." },
      { type: "text.delta", sessionId: sid, messageId: "m_1", text: "Part 1 " },
      {
        type: "tool.use",
        sessionId: sid,
        toolCallId: "tc_1",
        toolName: "Read",
        input: { path: "a.ts" },
        requiresApproval: false,
        messageId: "m_1",
      },
      {
        type: "tool.result",
        sessionId: sid,
        toolCallId: "tc_1",
        isError: false,
        content: "file content",
      },
      { type: "text.delta", sessionId: sid, messageId: "m_1", text: "Part 2 + Part 3" },
    ],
  });
  const afterReconnect = useSessionStore.getState().messagesBySession[sid] ?? [];
  check(
    "reconnect keeps history and replaces in-flight tail without duplication",
    JSON.stringify(afterReconnect.map((m) => m.id)) === JSON.stringify(["u_hist", "a_hist", "u_cur", "m_1"]),
    afterReconnect.map((m) => m.id),
  );
  const lastText = afterReconnect[3]?.blocks[3];
  check(
    "reconnect updates tail text cleanly without doubling",
    lastText?.kind === "text" && lastText.text === "Part 2 + Part 3",
    lastText,
  );

  // (c) Fallback tool.use without messageId uses deterministic a_<toolCallId>.
  const sid2 = "replay_tool_id";
  useSessionStore.setState({
    messagesBySession: { ...useSessionStore.getState().messagesBySession, [sid2]: [] },
  });
  useSessionStore.getState().ingestEvent({
    type: "tool.use",
    sessionId: sid2,
    toolCallId: "call_xyz",
    toolName: "Bash",
    input: { command: "ls" },
    requiresApproval: false,
  });
  const toolOnlyMsgs = useSessionStore.getState().messagesBySession[sid2] ?? [];
  check(
    "tool.use without messageId uses deterministic a_<toolCallId> id",
    toolOnlyMsgs[0]?.id === "a_call_xyz",
    toolOnlyMsgs[0]?.id,
  );
}

/* ────────── Antigravity account resolution & orphan fallback ────────── */
{
  console.log("\n[antigravity-account-resolution]");
  const liveAccounts = [
    { id: "default", name: "Default", method: "default" as const, createdAt: 0 },
    { id: "acc-a", name: "Account A", method: "oauth-personal" as const, createdAt: 1 },
    { id: "acc-b", name: "Account B", method: "oauth-personal" as const, createdAt: 2 },
  ];

  check(
    "accountsLoaded=false preserves candidate account id",
    resolveEffectiveAntigravityAccountId({
      sessionAccountId: "maybe-valid",
      projectId: "p1",
      projectAccounts: { p1: "acc-a" },
      activeAccountId: "acc-b",
      accounts: liveAccounts,
      accountsLoaded: false,
    }) === "maybe-valid",
  );

  check(
    "accountsLoaded=true with empty list does not falsely discard id",
    resolveEffectiveAntigravityAccountId({
      sessionAccountId: "acc-a",
      projectId: "p1",
      projectAccounts: {},
      activeAccountId: "default",
      accounts: [],
      accountsLoaded: true,
    }) === "acc-a",
  );

  check(
    "accountsLoaded=true skips missing session id and falls back to real project preference",
    resolveEffectiveAntigravityAccountId({
      sessionAccountId: "orphan-sess",
      projectId: "p1",
      projectAccounts: { p1: "acc-a" },
      activeAccountId: "acc-b",
      accounts: liveAccounts,
      accountsLoaded: true,
    }) === "acc-a",
  );

  check(
    "accountsLoaded=true skips missing session & project ids and falls back to active account",
    resolveEffectiveAntigravityAccountId({
      sessionAccountId: "orphan-sess",
      projectId: "p1",
      projectAccounts: { p1: "orphan-proj" },
      activeAccountId: "acc-b",
      accounts: liveAccounts,
      accountsLoaded: true,
    }) === "acc-b",
  );

  check(
    "accountsLoaded=true skips missing active account and falls back to default",
    resolveEffectiveAntigravityAccountId({
      sessionAccountId: "orphan-sess",
      projectId: "p1",
      projectAccounts: { p1: "orphan-proj" },
      activeAccountId: "orphan-active",
      accounts: liveAccounts,
      accountsLoaded: true,
    }) === "default",
  );

  check(
    "BOT_HOME_PROJECT_ID preference is ignored so Bots do not ping-pong with activeAccountId",
    resolveEffectiveAntigravityAccountId({
      sessionAccountId: null,
      projectId: BOT_HOME_PROJECT_ID,
      projectAccounts: { [BOT_HOME_PROJECT_ID]: "acc-a" },
      activeAccountId: "acc-b",
      accounts: liveAccounts,
      accountsLoaded: true,
    }) === "acc-b",
  );

  const botSess = mkSession("bot_home_1", {
    projectId: BOT_HOME_PROJECT_ID,
    providerId: "antigravity-acp",
    antigravityAccountId: "orphan-bot-acc",
  });
  const projSess = mkSession("proj_sess_1", {
    projectId: "p1",
    providerId: "antigravity-acp",
    antigravityAccountId: "orphan-sess-acc",
  });
  useSessionStore.setState({
    antigravityAccounts: liveAccounts,
    antigravityAccountsLoaded: true,
    antigravityActiveAccountId: "acc-b",
    antigravityAccountByProject: {
      [BOT_HOME_PROJECT_ID]: "acc-a",
      p1: "acc-a",
    },
    sessionsByProject: {
      ...useSessionStore.getState().sessionsByProject,
      [BOT_HOME_PROJECT_ID]: [botSess],
      p1: [projSess],
    },
  });
  check(
    "resolveSessionAntigravityAccountId skips orphan bot session id AND BOT_HOME_PROJECT_ID",
    resolveSessionAntigravityAccountId(useSessionStore.getState(), "bot_home_1") === "acc-b",
    resolveSessionAntigravityAccountId(useSessionStore.getState(), "bot_home_1"),
  );
  check(
    "resolveSessionAntigravityAccountId skips orphan session id and falls back to real project",
    resolveSessionAntigravityAccountId(useSessionStore.getState(), "proj_sess_1") === "acc-a",
    resolveSessionAntigravityAccountId(useSessionStore.getState(), "proj_sess_1"),
  );
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
