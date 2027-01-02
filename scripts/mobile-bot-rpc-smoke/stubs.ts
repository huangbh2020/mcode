/** Minimal stubs for headless mobile-bot-rpc-smoke (no Electron / SQLite). */
import type { Bot, BotItem, BotNeedsYouSummary } from "@contracts/bot";
import type { Session } from "@contracts/session";

export const calls: Array<{ fn: string; args: unknown[] }> = [];

function record<T>(fn: string, result: T) {
  return (...args: unknown[]): T => {
    calls.push({ fn, args });
    return result;
  };
}

export const log = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

const sampleBot: Bot = {
  id: "bot_1",
  slug: "dev",
  name: "Dev Bot",
  description: "Helper",
  avatar: { icon: "robot", color: "#6366f1" },
  projectScope: "all",
  defaultProjectId: null,
  allowedProjectIds: [],
  providerId: "claude-sdk",
  model: "default",
  effort: "default",
  customModelId: null,
  antigravityAccountId: null,
  permissionMode: "default",
  homeSessionId: "sess_home_1",
  paused: false,
  pinnedAt: null,
  sortOrder: 0,
  folderGroup: null,
  firstRunCompleted: true,
  channels: [],
  allowlist: [],
  prefs: { itemsStaleDays: 5 },
  createdAt: 1000,
  updatedAt: 1000,
};

const sampleSession: Session = {
  id: "sess_chat_2",
  projectId: "__mcode_bots_home__",
  title: "Topic 1",
  status: "idle",
  kind: "bot",
  botId: "bot_1",
  botRole: "chat",
  providerId: "claude-sdk",
  model: "default",
  effort: "default",
  permissionMode: "default",
  createdAt: 2000,
  updatedAt: 2000,
};

const sampleSummary: BotNeedsYouSummary = {
  id: "item_1",
  botId: "bot_1",
  number: 1,
  title: "Confirm deployment target",
  sourceSessionId: "sess_home_1",
  firstQuestion: "Staging or Prod?",
  askCount: 1,
  updatedAt: 3000,
};

const sampleItem: BotItem = {
  id: "item_1",
  botId: "bot_1",
  number: 1,
  title: "Confirm deployment target",
  description: null,
  doneMeans: null,
  status: "in-progress",
  waitNote: null,
  closeNote: null,
  sourceSessionId: "sess_home_1",
  question: null,
  comments: [],
  links: [],
  version: 2,
  createdAt: 1000,
  updatedAt: 3000,
};

export const botManager = {
  list: record("botManager.list", { bots: [sampleBot], botsRoot: "/tmp/bots" }),
  get: record("botManager.get", sampleBot),
  templates: record("botManager.templates", []),
  create: record("botManager.create", Promise.resolve({ bot: sampleBot, homeSession: sampleSession })),
  update: record("botManager.update", Promise.resolve(sampleBot)),
  delete: record("botManager.delete", Promise.resolve({ ok: true as const })),
  setPinned: record("botManager.setPinned", sampleBot),
  reorder: record("botManager.reorder", undefined),
  readHomeFiles: record("botManager.readHomeFiles", Promise.resolve({ homeDir: "/tmp/bots/dev", soul: "", memory: "", snapshots: [], topics: [] })),
  saveHomeFile: record("botManager.saveHomeFile", Promise.resolve({ homeDir: "/tmp/bots/dev", soul: "", memory: "", snapshots: [], topics: [] })),
  restoreMemory: record("botManager.restoreMemory", Promise.resolve({ homeDir: "/tmp/bots/dev", soul: "", memory: "", snapshots: [], topics: [] })),
  openHomeChat: record("botManager.openHomeChat", Promise.resolve({ bot: sampleBot, session: sampleSession })),
  bootstrapSoul: record("botManager.bootstrapSoul", Promise.resolve({ started: true })),
  startChat: record("botManager.startChat", Promise.resolve({ session: sampleSession })),
  listSessions: record("botManager.listSessions", [sampleSession]),
  resetContext: record("botManager.resetContext", Promise.resolve({ session: sampleSession, dividerMessage: { id: "m1" } })),
  switchSessionProvider: record("botManager.switchSessionProvider", Promise.resolve({ session: sampleSession, switched: true })),
  getMemorySnapshotDetail: record("botManager.getMemorySnapshotDetail", Promise.resolve({ id: "snap", content: "" })),
  readMemoryTopic: record("botManager.readMemoryTopic", Promise.resolve({ fileName: "a.md", content: "" })),
  saveMemoryTopic: record("botManager.saveMemoryTopic", Promise.resolve({ fileName: "a.md", content: "" })),
  listForgottenFacts: record("botManager.listForgottenFacts", Promise.resolve([])),
  removeForgottenFact: record("botManager.removeForgottenFact", Promise.resolve({ removed: true, facts: [] })),
  listSkills: record("botManager.listSkills", Promise.resolve([])),
  listGuardAudit: record("botManager.listGuardAudit", Promise.resolve([])),
  previewContext: record("botManager.previewContext", Promise.resolve({ sections: [], totalChars: 0 })),
};

export const botItemService = {
  markStaleItems: record("botItemService.markStaleItems", undefined),
  list: record("botItemService.list", [sampleItem]),
  needsYouCounts: record("botItemService.needsYouCounts", { bot_1: 1 }),
  needsYouSummaries: record("botItemService.needsYouSummaries", {
    counts: { bot_1: 1 },
    summariesByBot: { bot_1: [sampleSummary] },
  }),
  recordOwnerAnswer: record("botItemService.recordOwnerAnswer", {
    item: sampleItem,
    wakePrompt: "Owner answered",
  }),
  setStatus: record("botItemService.setStatus", sampleItem),
  delete: record("botItemService.delete", undefined),
};

export const botChannelManager = {
  listChannels: record("botChannelManager.listChannels", { channels: [], links: [] }),
  saveChannel: record("botChannelManager.saveChannel", { channel: {}, bot: sampleBot }),
  deleteChannel: record("botChannelManager.deleteChannel", { ok: true as const, bot: sampleBot }),
  toggleChannel: record("botChannelManager.toggleChannel", { channel: {}, bot: sampleBot }),
  reconnectChannel: record("botChannelManager.reconnectChannel", { ok: true }),
  testChannel: record("botChannelManager.testChannel", Promise.resolve({ ok: true })),
  createPairingCode: record("botChannelManager.createPairingCode", { code: "123456", expiresAt: 9999 }),
  addMember: record("botChannelManager.addMember", { bot: sampleBot }),
  removeMember: record("botChannelManager.removeMember", { bot: sampleBot }),
};

export const configureBuiltinBotLoop = record("configureBuiltinBotLoop", { routine: {}, bot: sampleBot });
export const deleteBotRoutine = record("deleteBotRoutine", { ok: true as const });
export const listBotRoutines = record("listBotRoutines", []);
export const runBotRoutineNow = record("runBotRoutineNow", Promise.resolve({ ok: true }));
export const runBuiltinBotLoopNow = record("runBuiltinBotLoopNow", Promise.resolve({ ok: true }));
export const toggleBotRoutine = record("toggleBotRoutine", {});
export const upsertBotRoutine = record("upsertBotRoutine", {});

export const startSoulBootstrapSession = record("startSoulBootstrapSession", Promise.resolve(true));
export const stopBotWorker = record("stopBotWorker", undefined);
export const wakeBotSession = record("wakeBotSession", Promise.resolve(undefined));

export const listAllDelegationsForBot = record("listAllDelegationsForBot", []);
export const stopBotDelegation = record("stopBotDelegation", undefined);

// Automation core stubs for mobileAutomationRpc parity test
export const listAutomationsCore = record("automation.list", { automations: [] });
export const saveAutomationCore = record("automation.save", { automation: { id: "auto_1" } });
export const deleteAutomationCore = record("automation.delete", { permanent: false });
export const restoreAutomationCore = record("automation.restore", { automation: { id: "auto_1" } });
export const setAutomationEnabledCore = record("automation.setEnabled", { automation: { id: "auto_1", enabled: true } });
export const runAutomationNowCore = record("automation.runNow", Promise.resolve({ session: sampleSession }));
export const parseAutomationIntentCore = record("automation.parseIntent", Promise.resolve({ intent: null }));

export const runtimeManager = {
  runningSessionIds: () => [] as string[],
  dispose: record("runtimeManager.dispose", undefined),
};

const registeredHandlers: Record<string, (input: unknown, ctx: unknown) => unknown> = {};
export function registerMobileRpcHandlers(
  extra: Record<string, (input: unknown, ctx: unknown) => unknown>,
): void {
  Object.assign(registeredHandlers, extra);
}
export function getRegisteredHandlers() {
  return registeredHandlers;
}
