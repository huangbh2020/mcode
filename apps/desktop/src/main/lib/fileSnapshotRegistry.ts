/**
 * Per-session file snapshot map — owned at module scope so the runtime
 * (writer) and the provider (reader) can both reach it without a
 * circular import. Mirrors the same pattern as `providerRegistry`.
 *
 * Why a module-scope singleton: the provider ctor needs to know which
 * session's snapshot to hand to its adapter, but the runtime creates
 * snapshots lazily as sessions bind. A shared Map both can reach solves
 * it without restructuring the AgentProvider interface.
 */
import { FileSnapshot, type FilePreListener } from "./fileSnapshot.js";

const snapshots = new Map<string, FileSnapshot>();
const preListeners = new Map<string, FilePreListener>();

/** Register a live pre-modification file listener for a session's snapshot
 *  (attaches immediately if a snapshot already exists, and carries over to
 *  snapshots created later via getFileSnapshot / getOrSetFileSnapshot). */
export function setFilePreListener(sessionId: string, listener: FilePreListener): void {
  preListeners.set(sessionId, listener);
  snapshots.get(sessionId)?.setPreListener(listener);
}

/** Get (or create) the snapshot for a session. The runtime REPLACES the
 *  entry at each sendTurn (dropFileSnapshot — an in-place clear() would
 *  race an interrupted turn's late freeze() and leak its `frozen` flag
 *  into the new turn), so a captured instance is TURN-scoped: adapters
 *  must freeze/emit via the instance they captured at startTurn, while
 *  recordPre lookups made during the turn resolve to the current turn's
 *  instance. */
export function getFileSnapshot(sessionId: string): FileSnapshot {
  let snap = snapshots.get(sessionId);
  if (!snap) {
    snap = new FileSnapshot();
    const listener = preListeners.get(sessionId);
    if (listener) snap.setPreListener(listener);
    snapshots.set(sessionId, snap);
  }
  return snap;
}

/** Get (or create via factory) the snapshot for a session. Providers whose
 *  snapshot needs extra turn hooks (Codex: unified-diff reconstruction)
 *  pass a factory so a dropFileSnapshot at sendTurn is followed by their
 *  specialized instance at startTurn. */
export function getOrSetFileSnapshot(
  sessionId: string,
  create: () => FileSnapshot,
): FileSnapshot {
  let snap = snapshots.get(sessionId);
  if (!snap) {
    snap = create();
    const listener = preListeners.get(sessionId);
    if (listener) snap.setPreListener(listener);
    snapshots.set(sessionId, snap);
  }
  return snap;
}

/** Replace the session's snapshot with a fresh instance while keeping any
 *  registered pre-modification listener attached (used when a persistent
 *  transport auto-resumes a new logical turn after a background task ends —
 *  the prior turn's snapshot is already frozen). */
export function replaceFileSnapshot(sessionId: string): FileSnapshot {
  const snap = new FileSnapshot();
  const listener = preListeners.get(sessionId);
  if (listener) snap.setPreListener(listener);
  snapshots.set(sessionId, snap);
  return snap;
}

/** Drop the snapshot for a session entirely (e.g. session deleted). */
export function dropFileSnapshot(sessionId: string): void {
  snapshots.delete(sessionId);
  preListeners.delete(sessionId);
}
