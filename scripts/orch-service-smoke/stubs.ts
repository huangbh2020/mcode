import type { RuntimeEvent } from "@contracts/runtime";

export const pushedEvents: Array<{ channel: string; event: unknown }> = [];
export const sentTurns: Array<{ sessionId: string; prompt: string; cwd: string }> = [];
export const disposedSessions: string[] = [];
export const deletedSessions: string[] = [];
export const createdSessionInputs: Array<Record<string, unknown>> = [];

const settings = new Map<string, string>();
const sessions = new Map<string, Record<string, unknown>>([
  [
    "coord_1",
    {
      id: "coord_1",
      projectId: "proj_git",
      kind: "chat",
      providerId: "claude-sdk",
      model: "opus",
      effort: "high",
      permissionMode: "default",
      customModelId: null,
      status: "idle",
    },
  ],
]);

// Use current repo root (guaranteed to contain .git) so projectIsRepo() returns true.
const projects = new Map<string, { id: string; path: string }>([
  ["proj_git", { id: "proj_git", path: process.cwd() }],
  ["proj_nogit", { id: "proj_nogit", path: "/nonexistent-non-git-dir-xyz" }],
]);

let idCounter = 0;
export function uid(prefix = "id_"): string {
  idCounter += 1;
  return `${prefix}${idCounter}`;
}

export const log = { info: () => {}, warn: () => {}, error: () => {} };

export async function awaitDb(): Promise<void> {}

export function sendToRenderer(_channel: string, msg: { channel: string; event: unknown }): void {
  pushedEvents.push(msg);
}

export const SettingRepo = {
  get: (k: string) => settings.get(k) ?? null,
  set: (k: string, v: string) => {
    settings.set(k, v);
  },
};

export const ProjectRepo = {
  get: (id: string) => projects.get(id),
};

export const SessionRepo = {
  get: (id: string) => sessions.get(id),
  updateStatus: (id: string, status: string) => {
    const s = sessions.get(id);
    if (s) s.status = status;
  },
  delete: (id: string) => {
    deletedSessions.push(id);
    sessions.delete(id);
  },
};

// Intentionally empty DB messages to verify main-process text.delta capture
// works WITHOUT waiting for renderer's async upsertMessages.
export const MessageRepo = {
  listBySession: () => ({ messages: [], hasMore: false }),
};

export function createOrReuseSession(input: Record<string, unknown>): { session: Record<string, unknown> } {
  createdSessionInputs.push(input);
  const id = uid("worker_");
  const session: Record<string, unknown> = {
    id,
    projectId: input.projectId,
    providerId: input.providerId ?? "claude-sdk",
    model: input.model ?? "default",
    effort: input.effort ?? "default",
    permissionMode: input.permissionMode ?? "default",
    customModelId: input.customModelId ?? null,
    kind: input.kind ?? "orch-worker",
    parentSessionId: input.parentSessionId ?? null,
    envMode: input.envMode ?? "local",
    worktreePath: input.worktreePath ?? (input.envMode === "worktree" ? `/tmp/wt/${id}` : null),
    status: "idle",
  };
  sessions.set(id, session);
  return { session };
}

export async function resolveSessionCwd(session: { worktreePath?: string | null }, project: { path: string }): Promise<string> {
  return session.worktreePath ?? project.path;
}

export async function mergeBackWorktree(): Promise<{ ok: boolean; error?: string }> {
  return { ok: true };
}

type Observer = (e: RuntimeEvent) => void;
const observers = new Set<Observer>();

export function emitRuntime(e: RuntimeEvent): void {
  for (const fn of observers) fn(e);
}

/** Optional hook for main.ts to simulate synchronous error + turn.done inside sendTurn. */
export let onSendTurnHook: ((session: Record<string, unknown>, input: { prompt: string; cwd: string }) => void) | null = null;
export function setSendTurnHook(fn: typeof onSendTurnHook): void {
  onSendTurnHook = fn;
}

export const runtimeManager = {
  addObserver(fn: Observer): () => void {
    observers.add(fn);
    return () => observers.delete(fn);
  },
  bindSession: () => {},
  runningSessionIds: () => [] as string[],
  interrupt: () => {},
  dispose: (id: string) => {
    disposedSessions.push(id);
  },
  async sendTurn(session: Record<string, unknown>, input: { prompt: string; cwd: string }): Promise<void> {
    sentTurns.push({ sessionId: String(session.id), prompt: input.prompt, cwd: input.cwd });
    onSendTurnHook?.(session, input);
  },
};
