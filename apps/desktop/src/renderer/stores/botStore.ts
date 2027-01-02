/**
 * Zustand store for Bot coordinators, their per-bot sessions, work items,
 * Needs You counts, and home files.
 *
 * Strictly follows Mcode's Zustand selector stability rules: all fallback empty
 * collections use module-level constants so selectors never return fresh refs.
 */
import { create } from "zustand";
import type {
  Bot,
  BotCreateInput,
  BotHomeFiles,
  BotItem,
  BotItemStatus,
  BotNeedsYouSummary,
  BotTemplateInfo,
  BotUpdateInput,
} from "@contracts/bot";
import type { Session } from "@contracts/session";
import { api } from "@renderer/lib/api.js";
import { reportPerfMark } from "@renderer/lib/perfMonitor.js";
import { registerBotWorkerTabBridge, useSessionStore } from "./sessionStore.js";
import {
  resolveBotIdForSession,
  resolveWorkerCloseTarget,
} from "@renderer/components/bots/botWorkerTabsLayout.js";

export const EMPTY_BOTS: Bot[] = [];
export const EMPTY_BOT_SESSIONS: Session[] = [];
export const EMPTY_WORKER_IDS: string[] = [];
export const EMPTY_BOT_TEMPLATES: BotTemplateInfo[] = [];
export const EMPTY_BOT_ITEMS: BotItem[] = [];
export const EMPTY_NEEDS_YOU_SUMMARIES: BotNeedsYouSummary[] = [];
export const EMPTY_BOT_GROUPS: string[] = [];

const BOT_GROUPS_KEY = "mcode.bots.customGroups.v1";
const BOT_COLLAPSED_GROUPS_KEY = "mcode.bots.collapsedGroups.v1";
const BOT_EXPANDED_BOTS_KEY = "mcode.bots.expandedBots.v1";
const BOT_DISMISSED_ROUTINES_KEY = "mcode.bots.dismissedRoutineRuns.v1";
const BOT_EVENT_DEBOUNCE_MS = 120;

let inFlightLoadBots: Promise<void> | null = null;
let inFlightLoadNeedsYouSummaries: Promise<void> | null = null;
const inFlightLoadSessionsByBot = new Map<string, Promise<Session[]>>();

// Coalesce burst `IPC.BOT_EVENT` notifications over a short window so operations
// like creating a Bot, starting/settling Workers, or toggling routines don't
// stampede `bot:list` / `bot:itemsCounts` / `bot:listSessions`.
let eventFlushTimer: ReturnType<typeof setTimeout> | null = null;
let pendingReloadBots = false;
let pendingReloadNeedsYou = false;
const pendingReloadSessionsForBots = new Set<string>();
const pendingReloadItemsForBots = new Set<string>();
const pendingReloadFilesForBots = new Set<string>();

function scheduleBotEventFlush(flushFn: () => void): void {
  if (eventFlushTimer !== null) return;
  eventFlushTimer = setTimeout(() => {
    eventFlushTimer = null;
    flushFn();
  }, BOT_EVENT_DEBOUNCE_MS);
}

/** Flush queued debounced bot events (internal helper used on deletes / tests). */
function clearPendingEventsForBot(botId: string): void {
  pendingReloadSessionsForBots.delete(botId);
  pendingReloadItemsForBots.delete(botId);
  pendingReloadFilesForBots.delete(botId);
}

function readStringArray(key: string): string[] {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
  } catch {
    return [];
  }
}

function readRecordBool(key: string): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function readRecordNum(key: string): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage quota errors
  }
}

/** True when a Bot child session can be closed/archived from the left sidebar
 *  and tab strip (secondary topic chats, delegated peer-Bot threads, and
 *  external channel threads — never the pinned Home chat). */
export function isArchivableBotSession(
  s: Pick<Session, "id" | "botRole"> | null | undefined,
  homeSessionId: string | null | undefined,
): boolean {
  if (!s || s.id === homeSessionId || s.botRole === "home") return false;
  return s.botRole === "chat" || s.botRole === "delegated" || s.botRole === "channel";
}

/** Return a Bot's user-facing chat windows (`home`, `chat`, `channel`, and `delegated`)
 *  in stable tab order: Home chat pinned first, followed by other chats sorted by creation time.
 *  Overlays fresh rows from `sessionStore.orchWorkersById` so live title/status
 *  updates appear immediately without waiting for a `loadBotSessions` refetch. */
export function getBotChatSessions(
  bot: Pick<Bot, "id" | "homeSessionId"> | null | undefined,
  sessions: ReadonlyArray<Session> | undefined,
  orchWorkersById: Record<string, Session>,
): Session[] {
  if (!bot) return EMPTY_BOT_SESSIONS;
  const byId = new Map<string, Session>();
  for (const s of sessions ?? []) {
    if (s.kind !== "bot" || s.botId !== bot.id || s.archived) continue;
    if (
      s.botRole !== "home" &&
      s.botRole !== "chat" &&
      s.botRole !== "channel" &&
      s.botRole !== "delegated"
    ) {
      continue;
    }
    byId.set(s.id, orchWorkersById[s.id] ?? s);
  }
  // Ensure the Bot's home session appears even before `sessionsByBot` hydrates
  // (e.g. cold-start tab restore) if `orchWorkersById` already holds it.
  if (bot.homeSessionId && !byId.has(bot.homeSessionId)) {
    const homeLive = orchWorkersById[bot.homeSessionId];
    if (homeLive && homeLive.kind === "bot" && !homeLive.archived) {
      byId.set(homeLive.id, homeLive);
    }
  }
  if (byId.size === 0) return EMPTY_BOT_SESSIONS;
  const list = Array.from(byId.values());
  list.sort((a, b) => {
    const aHome = a.botRole === "home" || a.id === bot.homeSessionId ? 0 : 1;
    const bHome = b.botRole === "home" || b.id === bot.homeSessionId ? 0 : 1;
    if (aHome !== bHome) return aHome - bHome;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.id.localeCompare(b.id);
  });
  return list;
}

/** Alias for {@link getBotChatSessions}, explicitly denoting unarchived (open) chat tabs. */
export const getBotOpenChatSessions = getBotChatSessions;

/** Return a Bot's archived (hidden/history) chat windows (`chat`, `channel`, and
 *  `delegated`, excluding `home`), sorted by most recently active first.
 *  Overlays fresh rows from `orchWorkersById` so live updates appear immediately. */
export function getBotArchivedChatSessions(
  bot: Pick<Bot, "id" | "homeSessionId"> | null | undefined,
  sessions: ReadonlyArray<Session> | undefined,
  orchWorkersById: Record<string, Session>,
): Session[] {
  if (!bot) return EMPTY_BOT_SESSIONS;
  const byId = new Map<string, Session>();
  for (const s of sessions ?? []) {
    if (s.kind !== "bot" || s.botId !== bot.id) continue;
    if (s.botRole === "home" || s.id === bot.homeSessionId) continue;
    if (s.botRole !== "chat" && s.botRole !== "channel" && s.botRole !== "delegated") {
      continue;
    }
    const fresh = orchWorkersById[s.id] ?? s;
    if (!fresh.archived) continue;
    byId.set(s.id, fresh);
  }
  if (byId.size === 0) return EMPTY_BOT_SESSIONS;
  const list = Array.from(byId.values());
  list.sort((a, b) => {
    const dt = (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt);
    if (dt !== 0) return dt;
    return a.id.localeCompare(b.id);
  });
  return list;
}

/** Build `<botsRoot>/<slug>` using `botsRoot`'s native separator so it matches
 *  Node's `path.join` output returned by `file:listDir`. */
export function resolveBotHomePath(botsRoot: string, slug: string): string | null {
  if (!botsRoot || !slug) return null;
  const trimmed = botsRoot.replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  const sep = trimmed.includes("\\") ? "\\" : "/";
  return `${trimmed}${sep}${slug}`;
}

export type BotDetailTab =
  | "overview"
  | "items"
  | "workers"
  | "channels"
  | "routines"
  | "soul"
  | "memory"
  | "inspect"
  | "settings";

interface BotState {
  bots: Bot[];
  botsRoot: string;
  loaded: boolean;
  templates: BotTemplateInfo[];
  sessionsByBot: Record<string, Session[]>;
  itemsByBot: Record<string, BotItem[]>;
  needsYouCounts: Record<string, number>;
  /** Lightweight summaries of all `needs-you` items grouped by botId (zero full `listItems` polling). */
  needsYouSummariesByBot: Record<string, BotNeedsYouSummary[]>;
  /** In-memory temporary banner dismissals keyed by `${botId}:${itemId}`. */
  dismissedNeedsYouBannerIds: Record<string, boolean>;
  homeFilesByBot: Record<string, BotHomeFiles>;
  /** Monotonic counter bumped per bot whenever `IPC.BOT_EVENT(kind="files")` arrives,
   *  so the right-hand FilesPanel can auto-refresh the bot's directory tree. */
  filesRevisionByBot: Record<string, number>;
  /** Last opened chat window (`home` or `chat`) per Bot, so clicking a Bot in
   *  the sidebar returns to the tab the user was last working in. */
  lastActiveChatByBot: Record<string, string>;
  /** In-memory open `bot-worker` inspection view tabs grouped by owning Bot id.
   *  Workers NEVER enter `sessionStore.openTabs`; dismissing a chip only
   *  removes its id here and never stops or deletes the underlying Worker. */
  openWorkerTabsByBot: Record<string, string[]>;
  /** Chat session id to return to when closing a given Worker inspection chip. */
  workerOriginsById: Record<string, string>;
  /** Persisted map of `automationId -> dismissedAt` so finished routine rows
   *  closed in the left Bot panel stay hidden until that routine fires again. */
  dismissedRoutineRuns: Record<string, number>;
  expandedBots: Record<string, boolean>;
  sectionOpen: boolean;
  /** User-created empty/ordered sidebar groups persisted in localStorage;
   *  merged with any `bot.folderGroup` values present in SQLite. */
  customGroups: string[];
  collapsedGroups: Record<string, boolean>;
  createDialogOpen: boolean;
  createInitialGroup: string | null;
  activeDetailBotId: string | null;
  detailTab: BotDetailTab;
  /** Optional item id to scroll to & highlight when `BotDetailDialog` opens on the `items` tab. */
  focusItemId: string | null;

  loadBots: () => Promise<void>;
  loadNeedsYouCounts: () => Promise<void>;
  loadNeedsYouSummaries: () => Promise<void>;
  loadTemplates: () => Promise<void>;
  loadBotSessions: (botId: string) => Promise<Session[]>;
  loadBotItems: (botId: string) => Promise<BotItem[]>;
  toggleSectionOpen: () => void;
  toggleBotExpanded: (botId: string) => void;
  setBotExpanded: (botId: string, expanded: boolean) => void;
  addGroup: (name: string) => string | null;
  renameGroup: (oldName: string, newName: string) => Promise<void>;
  deleteGroup: (name: string) => Promise<void>;
  toggleGroupCollapsed: (groupKey: string) => void;
  moveBotToGroup: (botId: string, group: string | null) => Promise<void>;
  openCreateDialog: (initialGroup?: string | null) => void;
  closeCreateDialog: () => void;
  openBotDetail: (botId: string, tab?: BotDetailTab, opts?: { focusItemId?: string | null }) => void;
  openBotNeedsYou: (botId: string, itemId?: string) => Promise<void>;
  clearFocusItemId: () => void;
  dismissNeedsYouBanner: (botId: string, itemId: string) => void;
  closeBotDetail: () => void;
  setDetailTab: (tab: BotDetailTab) => void;

  createBot: (input: BotCreateInput) => Promise<{ bot: Bot; homeSession: Session }>;
  updateBot: (input: BotUpdateInput) => Promise<Bot>;
  deleteBot: (id: string, deleteFolder?: boolean) => Promise<void>;
  setPinned: (id: string, pinned: boolean) => Promise<void>;
  openBotHomeChat: (botId: string) => Promise<void>;
  openBotLastChat: (botId: string) => Promise<void>;
  openBotChatTab: (
    botId: string,
    sessionId: string,
    opts?: { replaceSessionId?: string | null },
  ) => Promise<void>;
  /** Open a `bot-worker` session in the Bot titlebar's right-side inspection strip.
   *  Records `originSessionId` so dismissing the chip jumps back accurately. */
  openBotWorkerTab: (
    botId: string,
    workerSessionId: string,
    opts?: { originSessionId?: string | null },
  ) => Promise<void>;
  /** Dismiss a Worker inspection chip ONLY (never stops/archives/deletes the Worker).
   *  Returns focus to `originSessionId` → `lastActiveChatByBot[botId]` → `bot.homeSessionId`. */
  closeBotWorkerTab: (botId: string, workerSessionId: string) => Promise<void>;
  /** Dismiss every Worker inspection chip for a Bot (never stops/deletes any Worker). */
  closeAllBotWorkerTabs: (botId: string) => Promise<void>;
  startBotChat: (botId: string, title?: string) => Promise<Session>;
  renameBotChat: (botId: string, sessionId: string, title: string) => Promise<void>;
  archiveBotChat: (botId: string, sessionId: string, archived: boolean) => Promise<Session | null>;
  deleteBotChat: (botId: string, sessionId: string) => Promise<void>;
  dismissSidebarRoutine: (automationId: string, runAt?: number | null) => void;
  restoreSidebarRoutine: (automationId: string) => void;
  loadHomeFiles: (botId: string) => Promise<BotHomeFiles>;
  saveHomeFile: (botId: string, file: "soul" | "memory", content: string) => Promise<BotHomeFiles>;
  restoreMemory: (botId: string, snapshotId: string) => Promise<BotHomeFiles>;
  answerItem: (
    botId: string,
    itemId: string,
    answers: Record<string, string | string[]>,
    comment?: string,
  ) => Promise<BotItem>;
  setItemStatus: (botId: string, itemId: string, status: BotItemStatus, note?: string) => Promise<BotItem>;
  deleteItem: (botId: string, itemId: string) => Promise<void>;
  stopWorker: (botId: string, workerSessionId: string) => Promise<void>;
  stopDelegation: (botId: string, delegationSessionId: string) => Promise<void>;
  resetBotContext: (botId: string, sessionId?: string) => Promise<void>;
  switchSessionProvider: (
    botId: string,
    sessionId: string,
    providerId: string,
    opts?: {
      model?: string;
      customModelId?: string | null;
      antigravityAccountId?: string | null;
      effort?: string;
      permissionMode?: string;
    },
  ) => Promise<{ session: Session; switched: boolean }>;
  handleBotEvent: (
    botId: string | null,
    kind: "updated" | "deleted" | "files" | "items" | "channel" | "needs-you",
    needsYou?: BotNeedsYouSummary,
  ) => void;
}

export const useBotStore = create<BotState>((set, get) => ({
  bots: EMPTY_BOTS,
  botsRoot: "",
  loaded: false,
  templates: EMPTY_BOT_TEMPLATES,
  sessionsByBot: {},
  itemsByBot: {},
  needsYouCounts: {},
  needsYouSummariesByBot: {},
  dismissedNeedsYouBannerIds: {},
  homeFilesByBot: {},
  filesRevisionByBot: {},
  lastActiveChatByBot: {},
  openWorkerTabsByBot: {},
  workerOriginsById: {},
  dismissedRoutineRuns:
    typeof window !== "undefined" ? readRecordNum(BOT_DISMISSED_ROUTINES_KEY) : {},
  expandedBots: typeof window !== "undefined" ? readRecordBool(BOT_EXPANDED_BOTS_KEY) : {},
  sectionOpen: true,
  customGroups: typeof window !== "undefined" ? readStringArray(BOT_GROUPS_KEY) : EMPTY_BOT_GROUPS,
  collapsedGroups: typeof window !== "undefined" ? readRecordBool(BOT_COLLAPSED_GROUPS_KEY) : {},
  createDialogOpen: false,
  createInitialGroup: null,
  activeDetailBotId: null,
  detailTab: "items",
  focusItemId: null,

  loadBots: async () => {
    if (inFlightLoadBots) return inFlightLoadBots;
    const task = (async () => {
      try {
        const [res, summariesRes] = await Promise.all([
          api.bot.list(),
          api.bot.needsYouSummaries(),
        ]);
        set({
          bots: res.bots,
          botsRoot: res.botsRoot,
          needsYouCounts: summariesRes.counts,
          needsYouSummariesByBot: summariesRes.summariesByBot,
          loaded: true,
        });
      } catch {
        set({ loaded: true });
      }
    })().finally(() => {
      if (inFlightLoadBots === task) inFlightLoadBots = null;
    });
    inFlightLoadBots = task;
    return task;
  },

  loadNeedsYouCounts: async () => {
    await get().loadNeedsYouSummaries();
  },

  loadNeedsYouSummaries: async () => {
    if (inFlightLoadNeedsYouSummaries) return inFlightLoadNeedsYouSummaries;
    const task = (async () => {
      try {
        const res = await api.bot.needsYouSummaries();
        set({
          needsYouCounts: res.counts,
          needsYouSummariesByBot: res.summariesByBot,
        });
      } catch {
        // Fallback to counts-only IPC if an older main build doesn't have summaries
        try {
          const fallback = await api.bot.needsYouCounts();
          set({ needsYouCounts: fallback.counts });
        } catch {
          // ignore
        }
      }
    })().finally(() => {
      if (inFlightLoadNeedsYouSummaries === task) inFlightLoadNeedsYouSummaries = null;
    });
    inFlightLoadNeedsYouSummaries = task;
    return task;
  },

  loadTemplates: async () => {
    if (get().templates.length > 0) return;
    try {
      const res = await api.bot.templates();
      set({ templates: res.templates });
    } catch {
      // ignore
    }
  },

  loadBotSessions: async (botId) => {
    const existing = inFlightLoadSessionsByBot.get(botId);
    if (existing) return existing;
    const task = (async () => {
      try {
        const res = await api.bot.listSessions({
          id: botId,
          includeWorkers: true,
          includeArchived: true,
        });
        useSessionStore.getState().cacheExternalSessions(res.sessions);
        set((s) => ({
          sessionsByBot: { ...s.sessionsByBot, [botId]: res.sessions },
        }));
        return res.sessions;
      } catch {
        return EMPTY_BOT_SESSIONS;
      }
    })().finally(() => {
      if (inFlightLoadSessionsByBot.get(botId) === task) {
        inFlightLoadSessionsByBot.delete(botId);
      }
    });
    inFlightLoadSessionsByBot.set(botId, task);
    return task;
  },

  loadBotItems: async (botId) => {
    try {
      const res = await api.bot.listItems({ botId });
      set((s) => ({
        itemsByBot: { ...s.itemsByBot, [botId]: res.items },
      }));
      return res.items;
    } catch {
      return EMPTY_BOT_ITEMS;
    }
  },

  toggleSectionOpen: () => set((s) => ({ sectionOpen: !s.sectionOpen })),

  toggleBotExpanded: (botId) => {
    get().setBotExpanded(botId, !get().expandedBots[botId]);
  },

  setBotExpanded: (botId, expanded) => {
    if (Boolean(get().expandedBots[botId]) === expanded) {
      if (expanded && get().sessionsByBot[botId] === undefined) {
        void get().loadBotSessions(botId);
      }
      return;
    }
    const next = { ...get().expandedBots, [botId]: expanded };
    if (!expanded) delete next[botId];
    set({ expandedBots: next });
    writeJson(BOT_EXPANDED_BOTS_KEY, next);
    if (expanded) {
      void get().loadBotSessions(botId);
    }
  },

  addGroup: (rawName) => {
    const name = rawName.trim().slice(0, 64);
    if (!name) return null;
    const current = get().customGroups;
    if (!current.includes(name)) {
      const next = [...current, name];
      set({ customGroups: next });
      writeJson(BOT_GROUPS_KEY, next);
    }
    return name;
  },

  renameGroup: async (oldName, rawNewName) => {
    const newName = rawNewName.trim().slice(0, 64);
    if (!newName || newName === oldName) return;
    const nextCustom = Array.from(
      new Set(get().customGroups.map((g) => (g === oldName ? newName : g))),
    );
    if (!nextCustom.includes(newName)) nextCustom.push(newName);
    set({ customGroups: nextCustom });
    writeJson(BOT_GROUPS_KEY, nextCustom);

    const nextCollapsed = { ...get().collapsedGroups };
    const oldKey = `g:${oldName}`;
    if (oldKey in nextCollapsed) {
      nextCollapsed[`g:${newName}`] = nextCollapsed[oldKey]!;
      delete nextCollapsed[oldKey];
      set({ collapsedGroups: nextCollapsed });
      writeJson(BOT_COLLAPSED_GROUPS_KEY, nextCollapsed);
    }

    const targets = get().bots.filter((b) => b.folderGroup === oldName);
    for (const bot of targets) {
      await get().updateBot({ id: bot.id, folderGroup: newName });
    }
  },

  deleteGroup: async (name) => {
    const nextCustom = get().customGroups.filter((g) => g !== name);
    set({ customGroups: nextCustom });
    writeJson(BOT_GROUPS_KEY, nextCustom);

    const targets = get().bots.filter((b) => b.folderGroup === name);
    for (const bot of targets) {
      await get().updateBot({ id: bot.id, folderGroup: null });
    }
  },

  toggleGroupCollapsed: (groupKey) => {
    const next = { ...get().collapsedGroups, [groupKey]: !get().collapsedGroups[groupKey] };
    set({ collapsedGroups: next });
    writeJson(BOT_COLLAPSED_GROUPS_KEY, next);
  },

  moveBotToGroup: async (botId, group) => {
    const trimmed = group ? group.trim().slice(0, 64) || null : null;
    if (trimmed) get().addGroup(trimmed);
    const bot = get().bots.find((b) => b.id === botId);
    if (!bot) return;
    if (bot.pinnedAt != null) {
      await get().setPinned(botId, false);
    }
    if (bot.folderGroup !== trimmed) {
      await get().updateBot({ id: botId, folderGroup: trimmed });
    }
  },

  openCreateDialog: (initialGroup) => {
    const group = typeof initialGroup === "string" && initialGroup.trim() ? initialGroup.trim() : null;
    set({ createDialogOpen: true, createInitialGroup: group });
  },

  closeCreateDialog: () => set({ createDialogOpen: false, createInitialGroup: null }),

  openBotDetail: (botId, tab, opts) => {
    const needsCount = get().needsYouCounts[botId] ?? 0;
    const resolvedTab = tab ?? (needsCount > 0 ? "items" : "soul");
    set({
      activeDetailBotId: botId,
      detailTab: resolvedTab,
      focusItemId: opts?.focusItemId ?? null,
    });
    // Only fetch home files (which read up to 30 memory snapshots on disk)
    // when opening a tab that displays them (`soul` / `memory`).
    if (resolvedTab === "soul" || resolvedTab === "memory") {
      void get().loadHomeFiles(botId);
    }
    void get().loadBotItems(botId);
    void get().loadBotSessions(botId);
  },

  openBotNeedsYou: async (botId, itemId) => {
    const summaries = get().needsYouSummariesByBot[botId] ?? EMPTY_NEEDS_YOU_SUMMARIES;
    const target = itemId
      ? (summaries.find((s) => s.id === itemId) ?? summaries[0])
      : summaries[0];
    const resolvedItemId = itemId ?? target?.id ?? null;

    // Switch to the item's source Bot chat only when the user isn't already viewing
    // a chat session owned by this Bot (or specifically isn't on the source session).
    const sessionState = useSessionStore.getState();
    const activeSid = sessionState.activeSessionId;
    const bot = get().bots.find((b) => b.id === botId);
    const botChats = getBotChatSessions(
      bot,
      get().sessionsByBot[botId],
      sessionState.orchWorkersById,
    );
    const isAlreadyInBotChat =
      activeSid != null &&
      (botChats.some((c) => c.id === activeSid) || activeSid === bot?.homeSessionId);

    if (target?.sourceSessionId && !isAlreadyInBotChat) {
      try {
        await get().openBotChatTab(botId, target.sourceSessionId);
      } catch {
        await get().openBotLastChat(botId);
      }
    } else if (!isAlreadyInBotChat && bot) {
      await get().openBotLastChat(botId);
    }

    get().openBotDetail(botId, "items", { focusItemId: resolvedItemId });
  },

  clearFocusItemId: () => set({ focusItemId: null }),

  dismissNeedsYouBanner: (botId, itemId) =>
    set((s) => ({
      dismissedNeedsYouBannerIds: {
        ...s.dismissedNeedsYouBannerIds,
        [`${botId}:${itemId}`]: true,
      },
    })),

  closeBotDetail: () => set({ activeDetailBotId: null, focusItemId: null }),

  setDetailTab: (tab) => {
    set({ detailTab: tab });
    const botId = get().activeDetailBotId;
    if (botId && (tab === "soul" || tab === "memory") && !get().homeFilesByBot[botId]) {
      void get().loadHomeFiles(botId);
    }
  },

  createBot: async (input) => {
    const res = await api.bot.create(input);
    useSessionStore.getState().cacheExternalSessions([res.homeSession]);
    const needFullLoad = !get().botsRoot || !get().loaded;
    set((s) => {
      const nextExpanded = { ...s.expandedBots, [res.bot.id]: true };
      writeJson(BOT_EXPANDED_BOTS_KEY, nextExpanded);
      return {
        bots: s.bots.some((b) => b.id === res.bot.id)
          ? s.bots.map((b) => (b.id === res.bot.id ? res.bot : b))
          : [...s.bots, res.bot],
        expandedBots: nextExpanded,
        sessionsByBot: { ...s.sessionsByBot, [res.bot.id]: [res.homeSession] },
        createDialogOpen: false,
      };
    });
    // `BotManager.create()` emits a consolidated `BOT_EVENT("updated")` that
    // reconciles sorting/needsYouCounts via the debounced handler; only fetch
    // immediately if `botsRoot` isn't hydrated yet.
    if (needFullLoad) {
      void get().loadBots();
    }
    await useSessionStore.getState().openTab(res.homeSession.id);
    if (res.bot.description.trim().length > 0) {
      void api.bot.bootstrapSoul({ id: res.bot.id }).catch(() => {});
    }
    return res;
  },

  updateBot: async (input) => {
    const res = await api.bot.update(input);
    set((s) => ({
      bots: s.bots.map((b) => (b.id === res.bot.id ? res.bot : b)),
    }));
    return res.bot;
  },

  deleteBot: async (id, deleteFolder = false) => {
    await api.bot.delete({ id, deleteFolder });
    set((s) => {
      const nextSessions = { ...s.sessionsByBot };
      delete nextSessions[id];
      const nextFiles = { ...s.homeFilesByBot };
      delete nextFiles[id];
      const nextItems = { ...s.itemsByBot };
      delete nextItems[id];
      const nextCounts = { ...s.needsYouCounts };
      delete nextCounts[id];
      const nextSummaries = { ...s.needsYouSummariesByBot };
      delete nextSummaries[id];
      const nextDismissed = { ...s.dismissedNeedsYouBannerIds };
      const prefix = `${id}:`;
      for (const k of Object.keys(nextDismissed)) {
        if (k.startsWith(prefix)) delete nextDismissed[k];
      }
      const nextLastActive = { ...s.lastActiveChatByBot };
      delete nextLastActive[id];
      const nextWorkerTabs = { ...s.openWorkerTabsByBot };
      const removedWorkers = nextWorkerTabs[id] ?? EMPTY_WORKER_IDS;
      delete nextWorkerTabs[id];
      const nextWorkerOrigins = removedWorkers.length > 0 ? { ...s.workerOriginsById } : s.workerOriginsById;
      for (const wid of removedWorkers) delete nextWorkerOrigins[wid];
      const nextExpanded = { ...s.expandedBots };
      if (id in nextExpanded) {
        delete nextExpanded[id];
        writeJson(BOT_EXPANDED_BOTS_KEY, nextExpanded);
      }
      return {
        bots: s.bots.filter((b) => b.id !== id),
        expandedBots: nextExpanded,
        sessionsByBot: nextSessions,
        homeFilesByBot: nextFiles,
        itemsByBot: nextItems,
        needsYouCounts: nextCounts,
        needsYouSummariesByBot: nextSummaries,
        dismissedNeedsYouBannerIds: nextDismissed,
        lastActiveChatByBot: nextLastActive,
        openWorkerTabsByBot: nextWorkerTabs,
        workerOriginsById: nextWorkerOrigins,
        activeDetailBotId: s.activeDetailBotId === id ? null : s.activeDetailBotId,
        focusItemId: s.activeDetailBotId === id ? null : s.focusItemId,
      };
    });
  },

  setPinned: async (id, pinned) => {
    await api.bot.pin({ id, pinned });
    await get().loadBots();
  },

  openBotHomeChat: async (botId) => {
    const t0 = performance.now();
    const res = await api.bot.openHomeChat({ id: botId });
    const t1 = performance.now();
    useSessionStore.getState().cacheExternalSessions([res.session], { isFullDetail: true });
    set((s) => ({
      bots: s.bots.map((b) => (b.id === res.bot.id ? res.bot : b)),
      lastActiveChatByBot: { ...s.lastActiveChatByBot, [botId]: res.session.id },
    }));
    void get().loadBotSessions(botId);
    await useSessionStore.getState().openBotTab(botId, res.session.id);
    const t2 = performance.now();
    reportPerfMark("openBotHomeChat", t2 - t0, `ipc=${(t1 - t0).toFixed(1)}ms tab=${(t2 - t1).toFixed(1)}ms`);
    if (!res.bot.firstRunCompleted && res.bot.description.trim().length > 0) {
      void api.bot.bootstrapSoul({ id: res.bot.id }).catch(() => {});
    }
  },

  openBotLastChat: async (botId) => {
    const t0 = performance.now();
    const bot = get().bots.find((b) => b.id === botId);
    const lastId = get().lastActiveChatByBot[botId];
    if (bot && lastId) {
      const existingSessions = get().sessionsByBot[botId];
      const chatList = getBotChatSessions(
        bot,
        existingSessions,
        useSessionStore.getState().orchWorkersById,
      );
      if (chatList.some((s) => s.id === lastId)) {
        await get().openBotChatTab(botId, lastId);
        // `sessionsByBot[botId]` is kept fresh by `IPC.BOT_EVENT`; only fetch
        // on cache miss so switching between already-hydrated Bots doesn't
        // trigger a redundant `bot:listSessions` IPC + full array replacement.
        if (existingSessions === undefined) {
          void get().loadBotSessions(botId);
        }
        reportPerfMark("openBotLastChat", performance.now() - t0, "hit=cached");
        return;
      }
    }
    await get().openBotHomeChat(botId);
    reportPerfMark("openBotLastChat", performance.now() - t0, "hit=home");
  },

  openBotChatTab: async (botId, sessionId, opts) => {
    if (get().lastActiveChatByBot[botId] !== sessionId) {
      set((s) => ({
        lastActiveChatByBot: { ...s.lastActiveChatByBot, [botId]: sessionId },
      }));
    }
    await useSessionStore.getState().openBotTab(botId, sessionId, opts);
  },

  openBotWorkerTab: async (botId, workerSessionId, opts) => {
    const sessionState = useSessionStore.getState();
    const bot = get().bots.find((b) => b.id === botId);
    const chats = getBotChatSessions(bot, get().sessionsByBot[botId], sessionState.orchWorkersById);
    const validChatIds = new Set(chats.map((c) => c.id));

    let origin: string | null = null;
    if (opts?.originSessionId && validChatIds.has(opts.originSessionId)) {
      origin = opts.originSessionId;
    } else if (sessionState.activeSessionId && validChatIds.has(sessionState.activeSessionId)) {
      origin = sessionState.activeSessionId;
    } else if (opts?.originSessionId && opts.originSessionId !== workerSessionId) {
      // Fallback: keep non-worker parentSessionId even if `sessionsByBot` hasn't hydrated yet.
      const candidate = sessionState.orchWorkersById[opts.originSessionId];
      if (!candidate || candidate.kind !== "bot-worker") {
        origin = opts.originSessionId;
      }
    }

    set((s) => {
      const prevList = s.openWorkerTabsByBot[botId] ?? EMPTY_WORKER_IDS;
      const nextList = prevList.includes(workerSessionId)
        ? prevList
        : [...prevList, workerSessionId];
      const nextOrigins =
        origin && s.workerOriginsById[workerSessionId] !== origin
          ? { ...s.workerOriginsById, [workerSessionId]: origin }
          : s.workerOriginsById;
      if (nextList === prevList && nextOrigins === s.workerOriginsById) return {};
      return {
        ...(nextList !== prevList
          ? { openWorkerTabsByBot: { ...s.openWorkerTabsByBot, [botId]: nextList } }
          : {}),
        ...(nextOrigins !== s.workerOriginsById ? { workerOriginsById: nextOrigins } : {}),
      };
    });

    await useSessionStore.getState().activateBotWorkerSession(workerSessionId);
  },

  closeBotWorkerTab: async (botId, workerSessionId) => {
    const sessionState = useSessionStore.getState();
    const wasActive = sessionState.activeSessionId === workerSessionId;
    const savedOrigin = get().workerOriginsById[workerSessionId] ?? null;
    const lastChatId = get().lastActiveChatByBot[botId] ?? null;
    const bot = get().bots.find((b) => b.id === botId) ?? null;

    set((s) => {
      const prevList = s.openWorkerTabsByBot[botId] ?? EMPTY_WORKER_IDS;
      const nextList = prevList.includes(workerSessionId)
        ? prevList.filter((id) => id !== workerSessionId)
        : prevList;
      const hadOrigin = workerSessionId in s.workerOriginsById;
      if (nextList === prevList && !hadOrigin) return {};
      const nextWorkerTabs = { ...s.openWorkerTabsByBot };
      if (nextList.length === 0) delete nextWorkerTabs[botId];
      else nextWorkerTabs[botId] = nextList;
      const nextOrigins = hadOrigin ? { ...s.workerOriginsById } : s.workerOriginsById;
      if (hadOrigin) delete nextOrigins[workerSessionId];
      return {
        openWorkerTabsByBot: nextWorkerTabs,
        ...(hadOrigin ? { workerOriginsById: nextOrigins } : {}),
      };
    });

    if (!wasActive) return;

    const chats = getBotChatSessions(bot, get().sessionsByBot[botId], sessionState.orchWorkersById);
    const validChatIds = new Set(chats.map((c) => c.id));
    const backTarget = resolveWorkerCloseTarget({
      closedWorkerId: workerSessionId,
      originSessionId: savedOrigin,
      lastActiveChatId: lastChatId,
      homeSessionId: bot?.homeSessionId ?? null,
      validChatIds,
    });
    if (backTarget) {
      await get().openBotChatTab(botId, backTarget);
    } else if (bot) {
      await get().openBotHomeChat(botId);
    }
  },

  closeAllBotWorkerTabs: async (botId) => {
    const prevList = get().openWorkerTabsByBot[botId] ?? EMPTY_WORKER_IDS;
    if (prevList.length === 0) return;

    const sessionState = useSessionStore.getState();
    const activeId = sessionState.activeSessionId;
    const activeWasWorker = activeId != null && prevList.includes(activeId);
    const savedOrigin = activeId ? (get().workerOriginsById[activeId] ?? null) : null;
    const lastChatId = get().lastActiveChatByBot[botId] ?? null;
    const bot = get().bots.find((b) => b.id === botId) ?? null;

    set((s) => {
      const nextWorkerTabs = { ...s.openWorkerTabsByBot };
      delete nextWorkerTabs[botId];
      const nextOrigins = { ...s.workerOriginsById };
      for (const wid of prevList) delete nextOrigins[wid];
      return {
        openWorkerTabsByBot: nextWorkerTabs,
        workerOriginsById: nextOrigins,
      };
    });

    if (!activeWasWorker || !activeId) return;

    const chats = getBotChatSessions(bot, get().sessionsByBot[botId], sessionState.orchWorkersById);
    const validChatIds = new Set(chats.map((c) => c.id));
    const backTarget = resolveWorkerCloseTarget({
      closedWorkerId: activeId,
      originSessionId: savedOrigin,
      lastActiveChatId: lastChatId,
      homeSessionId: bot?.homeSessionId ?? null,
      validChatIds,
    });
    if (backTarget) {
      await get().openBotChatTab(botId, backTarget);
    } else if (bot) {
      await get().openBotHomeChat(botId);
    }
  },

  startBotChat: async (botId, title) => {
    const res = await api.bot.startChat({ id: botId, title });
    useSessionStore.getState().cacheExternalSessions([res.session], { isFullDetail: true });
    set((s) => {
      const prev = s.sessionsByBot[botId] ?? EMPTY_BOT_SESSIONS;
      const next = prev.some((x) => x.id === res.session.id)
        ? prev.map((x) => (x.id === res.session.id ? res.session : x))
        : [...prev, res.session];
      return {
        sessionsByBot: { ...s.sessionsByBot, [botId]: next },
        lastActiveChatByBot: { ...s.lastActiveChatByBot, [botId]: res.session.id },
        expandedBots: { ...s.expandedBots, [botId]: true },
      };
    });
    await useSessionStore.getState().openBotTab(botId, res.session.id);
    void get().loadBotSessions(botId);
    return res.session;
  },

  renameBotChat: async (botId, sessionId, title) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    await useSessionStore.getState().renameSession(sessionId, trimmed);
    set((s) => {
      const prev = s.sessionsByBot[botId];
      if (!prev) return {};
      return {
        sessionsByBot: {
          ...s.sessionsByBot,
          [botId]: prev.map((x) => (x.id === sessionId ? { ...x, title: trimmed } : x)),
        },
      };
    });
  },

  archiveBotChat: async (botId, sessionId, archived) => {
    const bot = get().bots.find((b) => b.id === botId);
    if (!bot || sessionId === bot.homeSessionId) return null;
    const sessionState = useSessionStore.getState();
    const rawList = get().sessionsByBot[botId] ?? EMPTY_BOT_SESSIONS;
    const listedTarget = rawList.find((x) => x.id === sessionId);
    const target = listedTarget
      ? (sessionState.orchWorkersById[sessionId] ?? listedTarget)
      : sessionState.orchWorkersById[sessionId];
    if (!target || !isArchivableBotSession(target, bot.homeSessionId)) return null;

    const openChats = getBotChatSessions(bot, rawList, sessionState.orchWorkersById);
    const openIdx = openChats.findIndex((c) => c.id === sessionId);
    const wasActive = sessionState.activeSessionId === sessionId;
    const wasInOpenTabs = sessionState.openTabs.includes(sessionId);
    const fallback = archived
      ? (openChats[openIdx - 1] ??
          openChats[openIdx + 1] ??
          (bot.homeSessionId ? { id: bot.homeSessionId } : null))
      : null;

    const prevSnapshot: Session = target;
    const optimistic: Session = { ...target, archived, updatedAt: Date.now() };

    const applyRow = (row: Session) => {
      useSessionStore.getState().cacheExternalSessions([row]);
      set((s) => {
        const prev = s.sessionsByBot[botId] ?? EMPTY_BOT_SESSIONS;
        const nextList = prev.some((x) => x.id === row.id)
          ? prev.map((x) => (x.id === row.id ? row : x))
          : [...prev, row];
        const nextLastActive = { ...s.lastActiveChatByBot };
        if (row.archived && nextLastActive[botId] === row.id) {
          if (fallback && fallback.id !== row.id) nextLastActive[botId] = fallback.id;
          else delete nextLastActive[botId];
        }
        return {
          sessionsByBot: { ...s.sessionsByBot, [botId]: nextList },
          lastActiveChatByBot: nextLastActive,
        };
      });
    };

    if (archived && (wasActive || wasInOpenTabs) && fallback && fallback.id !== sessionId) {
      await get().openBotChatTab(botId, fallback.id, { replaceSessionId: sessionId });
    }

    applyRow(optimistic);
    try {
      const res = await api.session.archive({ id: sessionId, archived });
      applyRow(res.session);
      return res.session;
    } catch (err) {
      applyRow(prevSnapshot);
      throw err;
    }
  },

  deleteBotChat: async (botId, sessionId) => {
    const bot = get().bots.find((b) => b.id === botId);
    if (!bot || sessionId === bot.homeSessionId) return;
    const sessionState = useSessionStore.getState();
    const rawList = get().sessionsByBot[botId];
    const listedTarget = rawList?.find((c) => c.id === sessionId);
    const resolvedTarget = listedTarget
      ? (sessionState.orchWorkersById[sessionId] ?? listedTarget)
      : sessionState.orchWorkersById[sessionId];
    if (resolvedTarget && resolvedTarget.botRole !== "chat") return;

    const chats = getBotChatSessions(bot, rawList, sessionState.orchWorkersById);
    const targetIdx = chats.findIndex((c) => c.id === sessionId);

    const wasActive = sessionState.activeSessionId === sessionId;
    const wasInOpenTabs = sessionState.openTabs.includes(sessionId);
    const fallback =
      chats[targetIdx - 1] ??
      chats[targetIdx + 1] ??
      (bot.homeSessionId ? { id: bot.homeSessionId } : null);

    if ((wasActive || wasInOpenTabs) && fallback && fallback.id !== sessionId) {
      await get().openBotChatTab(botId, fallback.id, { replaceSessionId: sessionId });
    }

    await useSessionStore.getState().deleteSession(sessionId);
    set((s) => {
      const prev = s.sessionsByBot[botId];
      const nextSessionsByBot = prev
        ? { ...s.sessionsByBot, [botId]: prev.filter((x) => x.id !== sessionId) }
        : s.sessionsByBot;
      const nextLastActive = { ...s.lastActiveChatByBot };
      if (nextLastActive[botId] === sessionId) {
        if (fallback && fallback.id !== sessionId) nextLastActive[botId] = fallback.id;
        else delete nextLastActive[botId];
      }
      return {
        sessionsByBot: nextSessionsByBot,
        lastActiveChatByBot: nextLastActive,
      };
    });
  },

  dismissSidebarRoutine: (automationId, runAt) => {
    const stamp = Math.max(Date.now(), runAt ?? 0);
    const next = { ...get().dismissedRoutineRuns, [automationId]: stamp };
    set({ dismissedRoutineRuns: next });
    writeJson(BOT_DISMISSED_ROUTINES_KEY, next);
  },

  restoreSidebarRoutine: (automationId) => {
    if (!(automationId in get().dismissedRoutineRuns)) return;
    const next = { ...get().dismissedRoutineRuns };
    delete next[automationId];
    set({ dismissedRoutineRuns: next });
    writeJson(BOT_DISMISSED_ROUTINES_KEY, next);
  },

  loadHomeFiles: async (botId) => {
    const files = await api.bot.readHomeFiles({ id: botId });
    set((s) => ({
      homeFilesByBot: { ...s.homeFilesByBot, [botId]: files },
    }));
    return files;
  },

  saveHomeFile: async (botId, file, content) => {
    const files = await api.bot.saveHomeFile({ id: botId, file, content });
    set((s) => ({
      homeFilesByBot: { ...s.homeFilesByBot, [botId]: files },
    }));
    return files;
  },

  restoreMemory: async (botId, snapshotId) => {
    const files = await api.bot.restoreMemory({ id: botId, snapshotId });
    set((s) => ({
      homeFilesByBot: { ...s.homeFilesByBot, [botId]: files },
    }));
    return files;
  },

  answerItem: async (botId, itemId, answers, comment) => {
    const res = await api.bot.answerItem({ botId, itemId, answers, comment });
    await Promise.all([get().loadBotItems(botId), get().loadNeedsYouCounts()]);
    return res.item;
  },

  setItemStatus: async (botId, itemId, status, note) => {
    const res = await api.bot.setItemStatus({ botId, itemId, status, note });
    await Promise.all([get().loadBotItems(botId), get().loadNeedsYouCounts()]);
    return res.item;
  },

  deleteItem: async (botId, itemId) => {
    await api.bot.deleteItem({ botId, itemId });
    await Promise.all([get().loadBotItems(botId), get().loadNeedsYouCounts()]);
  },

  stopWorker: async (botId, workerSessionId) => {
    await api.bot.stopWorker({ botId, workerSessionId });
    void get().loadBotSessions(botId);
  },

  stopDelegation: async (botId, delegationSessionId) => {
    await api.bot.stopDelegation({ botId, delegationSessionId });
    void get().loadBotSessions(botId);
  },

  resetBotContext: async (botId, sessionId) => {
    const res = await api.bot.resetContext({ id: botId, sessionId });
    useSessionStore.getState().applyContextReset(res.session.id, res.dividerMessage);
  },

  switchSessionProvider: async (botId, sessionId, providerId, opts) => {
    const res = await api.bot.switchSessionProvider({
      id: botId,
      sessionId,
      providerId,
      ...opts,
    });
    useSessionStore.getState().cacheExternalSessions([res.session]);
    set((s) => {
      const list = s.sessionsByBot[botId];
      if (!list) return {};
      return {
        sessionsByBot: {
          ...s.sessionsByBot,
          [botId]: list.map((x) => (x.id === res.session.id ? { ...x, ...res.session } : x)),
        },
      };
    });
    if (res.switched) {
      void useSessionStore
        .getState()
        .ensureProviderModelsLoaded(
          res.session.providerId,
          res.session.antigravityAccountId ?? undefined,
        );
    }
    return res;
  },

  handleBotEvent: (botId, kind, needsYou) => {
    const flushPending = () => {
      const doBots = pendingReloadBots;
      const doNeedsYou = pendingReloadNeedsYou && !doBots;
      const sessionBotIds = Array.from(pendingReloadSessionsForBots);
      const itemBotIds = Array.from(pendingReloadItemsForBots);
      const fileBotIds = Array.from(pendingReloadFilesForBots);
      pendingReloadBots = false;
      pendingReloadNeedsYou = false;
      pendingReloadSessionsForBots.clear();
      pendingReloadItemsForBots.clear();
      pendingReloadFilesForBots.clear();

      const state = get();
      if (doBots) {
        void state.loadBots();
      } else if (doNeedsYou) {
        void state.loadNeedsYouSummaries();
      }
      for (const bid of sessionBotIds) {
        void state.loadBotSessions(bid);
      }
      for (const bid of itemBotIds) {
        if (get().activeDetailBotId === bid) {
          void state.loadBotItems(bid);
        }
      }
      for (const bid of fileBotIds) {
        if (get().activeDetailBotId === bid) {
          void state.loadHomeFiles(bid);
        }
      }
    };

    if (kind === "deleted") {
      if (botId) clearPendingEventsForBot(botId);
      pendingReloadBots = false;
      void get().loadBots();
      return;
    }

    if (kind === "files" && botId) {
      const viewingFileTab =
        get().activeDetailBotId === botId &&
        (get().detailTab === "soul" || get().detailTab === "memory");
      set((s) => {
        // Invalidate cached homeFiles when not actively viewing soul/memory so
        // switching to those tabs lazily fetches the latest disk content.
        let nextHomeFiles = s.homeFilesByBot;
        if (!viewingFileTab && botId in s.homeFilesByBot) {
          nextHomeFiles = { ...s.homeFilesByBot };
          delete nextHomeFiles[botId];
        }
        return {
          filesRevisionByBot: {
            ...s.filesRevisionByBot,
            [botId]: (s.filesRevisionByBot[botId] ?? 0) + 1,
          },
          ...(nextHomeFiles !== s.homeFilesByBot ? { homeFilesByBot: nextHomeFiles } : {}),
        };
      });
      if (viewingFileTab) {
        pendingReloadFilesForBots.add(botId);
        scheduleBotEventFlush(flushPending);
      }
      return;
    }

    if (kind === "needs-you" && needsYou) {
      set((s) => {
        const prev = s.needsYouSummariesByBot[needsYou.botId] ?? EMPTY_NEEDS_YOU_SUMMARIES;
        const nextList = [needsYou, ...prev.filter((x) => x.id !== needsYou.id)];
        const dismissKey = `${needsYou.botId}:${needsYou.id}`;
        let nextDismissed = s.dismissedNeedsYouBannerIds;
        if (dismissKey in nextDismissed) {
          nextDismissed = { ...nextDismissed };
          delete nextDismissed[dismissKey];
        }
        return {
          needsYouSummariesByBot: {
            ...s.needsYouSummariesByBot,
            [needsYou.botId]: nextList,
          },
          needsYouCounts: {
            ...s.needsYouCounts,
            [needsYou.botId]: nextList.length,
          },
          dismissedNeedsYouBannerIds: nextDismissed,
        };
      });
      pendingReloadNeedsYou = true;
      if (get().activeDetailBotId === needsYou.botId) {
        pendingReloadItemsForBots.add(needsYou.botId);
      }
      scheduleBotEventFlush(flushPending);
      return;
    }

    if (kind === "items") {
      pendingReloadNeedsYou = true;
      if (botId && get().activeDetailBotId === botId) {
        pendingReloadItemsForBots.add(botId);
      }
      scheduleBotEventFlush(flushPending);
      return;
    }

    // "updated" / "channel": coalesce bursts into one roster refresh and one
    // per-bot session refresh. When `botId === null` (e.g. SSE reconnect sync),
    // refresh every already-hydrated Bot's session list so missed chats/workers
    // catch up cleanly.
    pendingReloadBots = true;
    if (botId === null) {
      for (const bid of Object.keys(get().sessionsByBot)) {
        pendingReloadSessionsForBots.add(bid);
      }
    } else if (
      get().sessionsByBot[botId] !== undefined ||
      get().expandedBots[botId] ||
      get().activeDetailBotId === botId
    ) {
      pendingReloadSessionsForBots.add(botId);
    }
    scheduleBotEventFlush(flushPending);
  },
}));

/** Lookup a session across `botStore.sessionsByBot` and `sessionStore.orchWorkersById`
 *  so `resolveBotIdForSession` can walk `parentSessionId` even before caches sync. */
function lookupSessionAcrossStores(id: string): Session | null {
  const ss = useSessionStore.getState();
  const direct = ss.orchWorkersById[id];
  if (direct) return direct;
  const byBot = useBotStore.getState().sessionsByBot;
  for (const list of Object.values(byBot)) {
    const hit = list.find((s) => s.id === id);
    if (hit) return hit;
  }
  return null;
}

registerBotWorkerTabBridge({
  resolveOwningBotId: (session) =>
    resolveBotIdForSession(session, useBotStore.getState().bots, lookupSessionAcrossStores),
  findOwningBotForOpenWorker: (workerSessionId) => {
    const byBot = useBotStore.getState().openWorkerTabsByBot;
    for (const [botId, ids] of Object.entries(byBot)) {
      if (ids.includes(workerSessionId)) return botId;
    }
    return null;
  },
  openWorkerTab: (botId, workerSessionId, opts) =>
    useBotStore.getState().openBotWorkerTab(botId, workerSessionId, opts),
  registerWorkerTab: (botId, workerSessionId) => {
    useBotStore.setState((s) => {
      const prevList = s.openWorkerTabsByBot[botId] ?? EMPTY_WORKER_IDS;
      if (prevList.includes(workerSessionId)) return {};
      return {
        openWorkerTabsByBot: {
          ...s.openWorkerTabsByBot,
          [botId]: [...prevList, workerSessionId],
        },
      };
    });
  },
  closeWorkerTab: (botId, workerSessionId) =>
    useBotStore.getState().closeBotWorkerTab(botId, workerSessionId),
});
