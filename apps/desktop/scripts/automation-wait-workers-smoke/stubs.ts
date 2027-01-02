import type { Automation } from "@contracts/automation";
import type { Bot } from "@contracts/bot";
import type { RuntimeEvent } from "@contracts/runtime";
import type { Project, Session } from "@contracts/session";

export interface RecordedWebhook {
  automationId: string;
  status: string;
  resultText: string;
  durationMs: number;
  errorMessage?: string;
}

export interface RecordedSessionWebhook {
  event: string;
  sessionId: string;
  summary?: string;
  errorMessage?: string;
}

export const state = {
  automations: new Map<string, Automation>(),
  sessions: new Map<string, Session>(),
  bots: new Map<string, Bot>(),
  projects: new Map<string, Project>(),
  settings: new Map<string, string>(),
  logs: { info: [] as string[], warn: [] as string[], error: [] as string[] },
  notifications: [] as string[],
  webhooks: [] as RecordedWebhook[],
  sessionWebhooks: [] as RecordedSessionWebhook[],
  sentTurns: [] as Array<{ sessionId: string; prompt: string; sourceLabel?: string }>,
  disposedSessions: [] as string[],
  observers: new Set<(e: RuntimeEvent) => void>(),
  singleObserver: null as ((e: RuntimeEvent) => void) | null,
  busySessions: new Set<string>(),
  activeDelegationsByParent: new Map<string, number>(),
  sendTurnHandler: null as
    | ((raw: unknown, sourceLabel?: string) => Promise<void>)
    | null,
  windowFocused: false,
  nextSeq: 1,
};

export function resetState(): void {
  state.automations.clear();
  state.sessions.clear();
  state.bots.clear();
  state.projects.clear();
  state.settings.clear();
  state.logs.info.length = 0;
  state.logs.warn.length = 0;
  state.logs.error.length = 0;
  state.notifications.length = 0;
  state.webhooks.length = 0;
  state.sessionWebhooks.length = 0;
  state.sentTurns.length = 0;
  state.disposedSessions.length = 0;
  state.busySessions.clear();
  state.activeDelegationsByParent.clear();
  state.sendTurnHandler = null;
  state.windowFocused = false;
  state.nextSeq = 1;
}

export function emitEvent(e: RuntimeEvent): void {
  for (const fn of Array.from(state.observers)) fn(e);
  state.singleObserver?.(e);
}

export const log = {
  info: (m: string) => state.logs.info.push(m),
  warn: (m: string) => state.logs.warn.push(m),
  error: (m: string) => state.logs.error.push(m),
  debug: () => undefined,
};

export const uid = (prefix = "") => `${prefix}id_${state.nextSeq++}`;
export const is = { dev: false };
export async function awaitDb(): Promise<void> {}
export function getDb(): unknown { return {}; }
export function persist(): void {}

export const app = {
  getPath: () => "/tmp",
  getVersion: () => "0.0.0",
};

export const safeStorage = {
  isEncryptionAvailable: () => false,
  encryptString: (s: string) => Buffer.from(s, "utf8"),
  decryptString: (b: Buffer) => b.toString("utf8"),
};

export function getMainWindow() {
  return {
    isDestroyed: () => false,
    isFocused: () => state.windowFocused,
    isMinimized: () => false,
    restore: () => undefined,
    show: () => undefined,
    focus: () => undefined,
  };
}

export function sendToRenderer(channel: string, payload: unknown): void {
  if (channel === "automation:event" && payload && typeof payload === "object") {
    const p = payload as { automationId?: string };
    if (p.automationId) state.notifications.push(p.automationId);
  }
}

export class Notification {
  static isSupported(): boolean { return false; }
  on(): void {}
  show(): void {}
}

export const AutomationRepo = {
  get: (id: string) => state.automations.get(id) ?? null,
  list: () => Array.from(state.automations.values()),
  listByBot: (botId: string) =>
    Array.from(state.automations.values()).filter((a) => a.botId === botId && a.deletedAt == null),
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
  listDue: () => [],
};

export const SessionRepo = {
  get: (id: string) => state.sessions.get(id) ?? null,
  getSlim: (id: string) => state.sessions.get(id) ?? undefined,
  listByBot: (botId: string) =>
    Array.from(state.sessions.values()).filter((s) => s.botId === botId),
  listBotWorkersForSummary: () => [],
  getContextModel: () => null,
  create: (s: Session) => { state.sessions.set(s.id, { ...s }); },
  updateStatus: (id: string, status: Session["status"]) => {
    const cur = state.sessions.get(id);
    if (cur) state.sessions.set(id, { ...cur, status });
  },
  updateSettings: (id: string, patch: Partial<Session>) => {
    const cur = state.sessions.get(id);
    if (cur) state.sessions.set(id, { ...cur, ...patch });
  },
  delete: (id: string) => { state.sessions.delete(id); },
  setArchived: (id: string, archived: boolean) => {
    const cur = state.sessions.get(id);
    if (cur) state.sessions.set(id, { ...cur, archived });
  },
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
};

export const SettingRepo = {
  get: (key: string) => state.settings.get(key) ?? null,
};

export const BotRepo = {
  get: (id: string) => state.bots.get(id) ?? null,
  list: () => Array.from(state.bots.values()),
};

export const BotItemRepo = {
  listByBot: () => [],
  countNeedsYouByBot: () => ({}),
  listNeedsYouSummaries: () => [],
  get: () => null,
  getByNumber: () => null,
};

export const BotChannelLinkRepo = {
  listByBot: () => [],
  get: () => null,
};

export const botManager = {
  getBotHomeDir: (bot: Bot) => `/tmp/bots/${bot.slug}`,
  consumeTurnBaseline: () => null,
  invalidateHomeFilesCache: () => undefined,
  markFirstRunCompleted: () => undefined,
  resolveAuthorizedProjects: () => ({ defaultProject: null, authorizedProjects: [] }),
  ensureRoutineSession: (input: { bot: Bot; role: "look-around" | "tidy" | "routine"; title: string }) => {
    const id = `sess_${state.nextSeq++}`;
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
    return sess;
  },
};

export const botItemService = {
  list: () => [],
  get: () => null,
  getByNumber: () => null,
  attachLink: () => undefined,
  markStaleItems: () => undefined,
};

export function registerNeedsYouCreatedListener(): void {}
export function registerNeedsYouResolvedListener(): void {}
export async function reconcileBotHomeAfterTurn() {
  return { memoryChanged: false, strippedLines: 0, restoredNeverCount: 0, tidyReverted: false };
}
export function resolveWorkerForwardedPlugins() {
  return { pluginKeys: [], pluginMentions: [], addedPluginKeys: [] };
}
export function formatCompactModelName(m?: string | null) { return m ?? undefined; }
export async function probeWorkerProviders() { return []; }
export async function resolveWorkerModelDisplay(input: { model: string }) {
  return { model: input.model, modelLabel: input.model };
}
export function resolveWorkerProviderSelection() {
  return {
    providerId: "claude-sdk",
    providerName: "Claude",
    model: "default",
    effort: "default",
    permissionMode: "default",
    customModelId: null,
    antigravityAccountId: null,
  };
}

export function hasActiveDelegationsForParent(parentSessionId: string): boolean {
  return (state.activeDelegationsByParent.get(parentSessionId) ?? 0) > 0;
}
export function countActiveDelegationsForParent(parentSessionId: string): number {
  return state.activeDelegationsByParent.get(parentSessionId) ?? 0;
}

export const runtimeManager = {
  bindSession: () => undefined,
  dispose: (id: string) => { state.disposedSessions.push(id); },
  interrupt: () => undefined,
  isSessionBusy: (id: string) => state.busySessions.has(id),
  runningSessionIds: () => Array.from(state.busySessions),
  getSessionPluginMentionState: () => ({
    mentionedPluginKeys: [],
    lastTurnPluginMentions: [],
    lastMentionsByPluginKey: new Map(),
  }),
  sendTurn: async (sess: Session, opts: { prompt: string }) => {
    state.sentTurns.push({ sessionId: sess.id, prompt: opts.prompt });
  },
  addObserver: (fn: (e: RuntimeEvent) => void) => {
    state.observers.add(fn);
    return () => { state.observers.delete(fn); };
  },
  setObserver: (fn: ((e: RuntimeEvent) => void) | null) => {
    state.singleObserver = fn;
  },
};

export async function executeSendTurn(raw: unknown, sourceLabel?: string): Promise<{ session: Session }> {
  const input = raw as { sessionId: string; prompt: string };
  if (state.sendTurnHandler) {
    await state.sendTurnHandler(raw, sourceLabel);
  } else {
    state.sentTurns.push({ sessionId: input.sessionId, prompt: input.prompt, sourceLabel });
  }
  const sess = state.sessions.get(input.sessionId);
  if (!sess) throw new Error(`missing session ${input.sessionId}`);
  return { session: sess };
}

export function broadcastRuntimeEvent(e: RuntimeEvent): void {
  emitEvent(e);
}
export function broadcastSessionChanged(): void {}
export function broadcastBotEvent(): void {}
export function broadcastBotUpdated(): void {}
export function broadcastAutomationEvent(automationId: string | null): void {
  if (automationId) state.notifications.push(automationId);
}
export function broadcastAutomationChanged(): void {}
export function broadcastSessionDeleted(): void {}
export async function resolveSessionCwd(_s: Session, p: Project): Promise<string> { return p.path; }
export async function listWorktrees() { return []; }
export async function worktreeStatus() { return null; }
export async function removeWorktree() { return { ok: true }; }
export const providerRegistry = { get: () => null };
export function getEnabledPluginApps(): never[] { return []; }
export async function prebootPluginToolWorkers(): Promise<void> {}
export async function resolvePluginMention(): Promise<{ ok: false; error: string }> {
  return { ok: false, error: "unused" };
}

export async function dispatchAutomationWebhook(
  a: Automation,
  payload: { status: string; resultText: string; durationMs: number; errorMessage?: string },
): Promise<void> {
  state.webhooks.push({
    automationId: a.id,
    status: payload.status,
    resultText: payload.resultText,
    durationMs: payload.durationMs,
    errorMessage: payload.errorMessage,
  });
}

export async function dispatchSessionWebhook(payload: RecordedSessionWebhook): Promise<void> {
  state.sessionWebhooks.push(payload);
}
