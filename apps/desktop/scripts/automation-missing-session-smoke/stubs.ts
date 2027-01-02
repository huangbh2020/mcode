import type { Automation } from "@contracts/automation";
import type { Bot } from "@contracts/bot";
import type { Project, Session } from "@contracts/session";

export const state = {
  automations: new Map<string, Automation>(),
  sessions: new Map<string, Session>(),
  bots: new Map<string, Bot>(),
  projects: new Map<string, Project>(),
  ipcHandlers: new Map<string, (evt: unknown, raw: unknown) => unknown>(),
  logs: { info: [] as string[], warn: [] as string[], error: [] as string[] },
  notifications: [] as string[],
  webhooks: [] as Array<{
    automationId: string;
    status: string;
    resultText?: string;
    durationMs?: number;
    errorMessage?: string;
  }>,
  sentTurns: [] as Array<{ sessionId: string; prompt: string }>,
  createdRoutineSessions: [] as Array<{ botId: string; role: string; title: string; id: string }>,
  disposedSessions: [] as string[],
  deletedSessions: [] as string[],
  activeWorkersByParent: new Map<string, number>(),
  activeDelegationsByParent: new Map<string, number>(),
  pendingWakeupsBySession: new Map<string, boolean>(),
  wakeupFailureListeners: new Set<(sessionId: string, reason: string) => void>(),
  observers: new Set<(e: unknown) => void>(),
  nextSessionSeq: 1,
  failNextEnsureRoutineSession: null as Error | null,
  failNextSendTurn: null as Error | null,
};

export function resetState(): void {
  state.automations.clear();
  state.sessions.clear();
  state.bots.clear();
  state.projects.clear();
  state.logs.info.length = 0;
  state.logs.warn.length = 0;
  state.logs.error.length = 0;
  state.notifications.length = 0;
  state.webhooks.length = 0;
  state.sentTurns.length = 0;
  state.createdRoutineSessions.length = 0;
  state.disposedSessions.length = 0;
  state.deletedSessions.length = 0;
  state.activeWorkersByParent.clear();
  state.activeDelegationsByParent.clear();
  state.pendingWakeupsBySession.clear();
  state.nextSessionSeq = 1;
  state.failNextEnsureRoutineSession = null;
  state.failNextSendTurn = null;
}

export const log = {
  info: (m: string) => state.logs.info.push(m),
  warn: (m: string) => state.logs.warn.push(m),
  error: (m: string) => state.logs.error.push(m),
  debug: () => undefined,
};

export const uid = (prefix = "") => `${prefix}id_${state.nextSessionSeq++}`;

export async function awaitDb(): Promise<void> {}
export function getDb(): unknown { return {}; }
export function persist(): void {}

export function sendToRenderer(channel: string, payload: unknown): void {
  if (channel === "automation:event" && payload && typeof payload === "object") {
    const p = payload as { automationId?: string };
    if (p.automationId) state.notifications.push(p.automationId);
  }
}

export const AutomationRepo = {
  get: (id: string) => state.automations.get(id) ?? null,
  list: () => Array.from(state.automations.values()),
  listByBot: (botId: string) =>
    Array.from(state.automations.values()).filter((a) => a.botId === botId && a.deletedAt == null),
  findActiveByTaskSessionId: (sessionId: string) =>
    Array.from(state.automations.values()).find(
      (a) => a.taskSessionId === sessionId && a.deletedAt == null,
    ) ?? null,
  create: (a: Automation) => { state.automations.set(a.id, { ...a }); },
  update: (id: string, patch: Partial<Omit<Automation, "id">>) => {
    const cur = state.automations.get(id);
    if (!cur) return null;
    const next: Automation = { ...cur, ...patch, updatedAt: Date.now() };
    state.automations.set(id, next);
    return next;
  },
  softDelete: (id: string) => {
    const cur = state.automations.get(id);
    if (!cur) return null;
    const next: Automation = { ...cur, enabled: false, nextRunAt: null, deletedAt: Date.now() };
    state.automations.set(id, next);
    return next;
  },
  delete: (id: string) => { state.automations.delete(id); },
  listDue: (now: number) =>
    Array.from(state.automations.values()).filter(
      (a) => a.enabled && a.deletedAt == null && a.nextRunAt != null && a.nextRunAt <= now,
    ),
};

export const SessionRepo = {
  get: (id: string) => state.sessions.get(id) ?? null,
  listByBot: (botId: string) =>
    Array.from(state.sessions.values()).filter((s) => s.botId === botId),
  create: (s: Session) => { state.sessions.set(s.id, { ...s }); },
  updateStatus: (id: string, status: Session["status"]) => {
    const cur = state.sessions.get(id);
    if (cur) state.sessions.set(id, { ...cur, status });
  },
  updateSettings: (id: string, patch: Partial<Session>) => {
    const cur = state.sessions.get(id);
    if (cur) state.sessions.set(id, { ...cur, ...patch });
  },
  delete: (id: string) => {
    state.deletedSessions.push(id);
    state.sessions.delete(id);
  },
  setArchived: (id: string, archived: boolean) => {
    const cur = state.sessions.get(id);
    if (cur) state.sessions.set(id, { ...cur, archived });
  },
  updateTitle: () => undefined,
};

export const MessageRepo = {
  listBySession: () => ({ messages: [], total: 0 }),
  upsertMany: () => undefined,
  listRunAnchors: () => [],
  trimTurns: () => 0,
};

export const ProjectRepo = {
  get: (id: string) => state.projects.get(id) ?? null,
  list: () => Array.from(state.projects.values()),
  create: (p: Project) => { state.projects.set(p.id, p); },
  rename: () => undefined,
  delete: () => undefined,
};

export const BotRepo = {
  get: (id: string) => state.bots.get(id) ?? null,
};

export const botManager = {
  getBotHomeDir: (bot: Bot) => `/tmp/bots/${bot.slug}`,
  ensureRoutineSession: (input: {
    bot: Bot;
    role: "look-around" | "tidy" | "routine";
    title: string;
    existingSessionId?: string;
  }) => {
    if (state.failNextEnsureRoutineSession) {
      const err = state.failNextEnsureRoutineSession;
      state.failNextEnsureRoutineSession = null;
      throw err;
    }
    if (input.existingSessionId) {
      const existing = state.sessions.get(input.existingSessionId);
      if (existing && !existing.archived) return existing;
    }
    const id = `rebuilt_${state.nextSessionSeq++}`;
    const sess: Session = {
      id,
      projectId: "__mcode_bots_home__",
      providerId: input.bot.providerId,
      claudeSessionId: null,
      kind: "bot",
      parentSessionId: null,
      botId: input.bot.id,
      botRole: input.role,
      title: input.title,
      status: "idle",
      model: input.bot.model,
      effort: input.bot.effort,
      permissionMode: input.bot.permissionMode,
      customModelId: input.bot.customModelId,
      antigravityAccountId: input.bot.antigravityAccountId,
      archived: false,
      pinnedAt: null,
      contextSnapshot: null,
      todos: null,
      subagents: null,
      planDraft: null,
      turnFiles: null,
      usageHistory: null,
      bookmarks: null,
      subagentTranscripts: null,
      envMode: "local",
      worktreePath: null,
      wtStyle: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    state.sessions.set(id, sess);
    state.createdRoutineSessions.push({ botId: input.bot.id, role: input.role, title: input.title, id });
    return sess;
  },
};

export const runtimeManager = {
  bindSession: () => undefined,
  dispose: (id: string) => { state.disposedSessions.push(id); },
  sendTurn: async (sess: Session, opts: { prompt: string }) => {
    if (state.failNextSendTurn) {
      const err = state.failNextSendTurn;
      state.failNextSendTurn = null;
      throw err;
    }
    state.sentTurns.push({ sessionId: sess.id, prompt: opts.prompt });
  },
  addObserver: (fn: (e: unknown) => void) => {
    state.observers.add(fn);
    return () => { state.observers.delete(fn); };
  },
  runningSessionIds: () => [],
};

export function emitRuntimeEvent(e: unknown): void {
  for (const fn of Array.from(state.observers)) fn(e);
}

export function emitWakeupFailure(sessionId: string, reason: string): void {
  for (const fn of Array.from(state.wakeupFailureListeners)) fn(sessionId, reason);
}

export function hasActiveWorkersForParent(parentSessionId: string): boolean {
  return (state.activeWorkersByParent.get(parentSessionId) ?? 0) > 0;
}

export function countActiveWorkersForParent(parentSessionId: string): number {
  return state.activeWorkersByParent.get(parentSessionId) ?? 0;
}

export function hasActiveDelegationsForParent(parentSessionId: string): boolean {
  return (state.activeDelegationsByParent.get(parentSessionId) ?? 0) > 0;
}

export function countActiveDelegationsForParent(parentSessionId: string): number {
  return state.activeDelegationsByParent.get(parentSessionId) ?? 0;
}

export function hasPendingOrInFlightWakeupsForSession(sessionId: string): boolean {
  return Boolean(state.pendingWakeupsBySession.get(sessionId));
}

export function addWakeupFailureListener(
  fn: (sessionId: string, reason: string) => void,
): () => void {
  state.wakeupFailureListeners.add(fn);
  return () => { state.wakeupFailureListeners.delete(fn); };
}

export async function resolveSessionCwd(_s: Session, p: Project): Promise<string> {
  return p.path;
}

export function getEnabledPluginApps(): never[] { return []; }
export async function prebootPluginToolWorkers(): Promise<void> {}
export async function resolvePluginMention(): Promise<{ ok: false; error: string }> {
  return { ok: false, error: "unused" };
}

export async function dispatchAutomationWebhook(
  a: Automation,
  payload: { status: string; resultText?: string; durationMs?: number; errorMessage?: string },
): Promise<void> {
  state.webhooks.push({
    automationId: a.id,
    status: payload.status,
    resultText: payload.resultText,
    durationMs: payload.durationMs,
    errorMessage: payload.errorMessage,
  });
}

export function broadcastSessionChanged(): void {}
export function broadcastBotUpdated(): void {}
export function broadcastAutomationEvent(automationId: string | null): void {
  if (automationId) state.notifications.push(automationId);
}
export function broadcastAutomationChanged(): void {}
export function broadcastSessionDeleted(): void {}
export function broadcastPluginHostEvent(): void {}
export function logSlowIpcSync(): void {}
export function scheduleScan(): void {}
export async function forkSession(): Promise<never> { throw new Error("unused"); }
export function buildSessionContextPreview(): never { throw new Error("unused"); }

export const ipcMain = {
  handle: (ch: string, fn: (evt: unknown, raw: unknown) => unknown) => {
    state.ipcHandlers.set(ch, fn);
  },
};
