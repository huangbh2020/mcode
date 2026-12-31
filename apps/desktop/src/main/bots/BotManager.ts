/**
 * BotManager — main-process controller for persistent local AI coordinators.
 *
 * Responsibilities:
 *  - Serialized CRUD (prevents concurrent home-folder allocation races)
 *  - Manages the hidden `__mcode_bots_home__` system project row so Bot
 *    sessions satisfy SQLite's `sessions.project_id` FK without appearing in
 *    the user's project explorer
 *  - Allocates & maintains `~/.mcode/bots/<slug>/` (`SOUL.md`, `MEMORY.md`, …)
 *  - Creates & opens each Bot's Home Chat and separate topic chats
 *  - Resolves authorized projects & builds per-turn `botSystemAppend`
 *  - Pushes `IPC.BOT_EVENT` updates to the renderer
 */
import {
  BOT_HOME_PROJECT_ID,
  type Bot,
  type BotContextPreview,
  type BotCreateInput,
  type BotDeleteInput,
  type BotForgottenFact,
  type BotGuardAuditEntry,
  type BotHomeFiles,
  type BotMemorySnapshotDetail,
  type BotResetContextInput,
  type BotSkillSummary,
  type BotTemplateInfo,
  type BotUpdateInput,
} from "@contracts/bot";
import { IPC } from "@contracts/ipc";
import type { MessageRecord, Project, Session } from "@contracts/session";
import { BotRepo } from "@main/store/botRepositories.js";
import { MessageRepo, ProjectRepo, SessionRepo } from "@main/store/repositories.js";
import { sendToRenderer } from "@main/window.js";
import { broadcastSessionChanged, broadcastSessionDeleted } from "@main/lib/sessionSync.js";
import { addReadGuardAllowedRoot } from "@main/lib/readGuard.js";
import { is, uid } from "@main/utils.js";
import { log } from "@main/lib/logger.js";
import { BOT_TEMPLATES, findBotTemplate } from "./botTemplates.js";
import {
  getBotHomeDir,
  getMemorySnapshot,
  initBotHomeFiles,
  listBotSkills,
  markBotHomeUninitialized,
  readBotHomeFiles,
  readMemoryTopicFile,
  removeBotHomeDir,
  reserveBotHomeDir,
  resolveBotsRootDir,
  restoreMemorySnapshot,
  saveBotHomeFile,
  saveMemoryTopicFile,
  slugifyBotName,
} from "./botHome.js";
import { listGuardAudit, recordGuardAudit } from "./botAuditService.js";
import { listForgottenFacts, removeForgottenFact } from "./botMemoryService.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  buildBotSystemAppend,
  buildBotSystemAppendParts,
  isContextDividerMessage,
  type BotSystemAppendParts,
} from "./botPreamble.js";
import { probeWorkerProviders } from "./botWorkerProviders.js";
import {
  checkBotCoordinatorBoundary,
  type BotCoordinatorGuardResult,
} from "./botCoordinatorGuard.js";

function emitBotEvent(
  botId: string | null,
  kind: "updated" | "deleted" | "files" | "items" | "channel",
): void {
  sendToRenderer(IPC.BOT_EVENT, {
    channel: IPC.BOT_EVENT,
    botId,
    kind,
  });
}

class BotManager {
  /** Single-file serialization tail so concurrent creates/updates never race. */
  private tail: Promise<unknown> = Promise.resolve();
  /** Pre-turn snapshots of `SOUL.md` & `MEMORY.md` keyed by sessionId so direct
   *  Bot edits get automatic Undo snapshots and `## Never` rule restoration. */
  private turnBaselines = new Map<string, { soul: string; memory: string }>();
  /** Tracks Bots whose one-shot first-launch SOUL enrichment was already kicked off. */
  private soulBootstrapTriggered = new Set<string>();
  /** Short-lived cache + in-flight deduplication for `bot:readHomeFiles` so
   *  overlapping drawer opens / `files` events don't queue duplicate disk reads. */
  private homeFilesCache = new Map<string, { at: number; value: BotHomeFiles }>();
  private homeFilesInFlight = new Map<string, Promise<BotHomeFiles>>();

  invalidateHomeFilesCache(botId?: string): void {
    if (botId) {
      this.homeFilesCache.delete(botId);
    } else {
      this.homeFilesCache.clear();
    }
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work, work);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  getBotsRoot(): string {
    const root = resolveBotsRootDir({ isDev: is.dev });
    addReadGuardAllowedRoot(root);
    return root;
  }

  getBotHomeDir(bot: Pick<Bot, "slug">): string {
    return getBotHomeDir(this.getBotsRoot(), bot.slug);
  }

  private ensureHiddenHomeProject(): void {
    ProjectRepo.ensureHiddenSystemProject(BOT_HOME_PROJECT_ID, "Bots", this.getBotsRoot());
  }

  list(): { bots: Bot[]; botsRoot: string } {
    return {
      bots: BotRepo.list(),
      botsRoot: this.getBotsRoot(),
    };
  }

  get(id: string): Bot | null {
    return BotRepo.get(id);
  }

  templates(): BotTemplateInfo[] {
    return [...BOT_TEMPLATES];
  }

  /** Resolve all projects this Bot is authorized to inspect or dispatch workers into. */
  resolveAuthorizedProjects(bot: Bot): { defaultProject: Project | null; authorizedProjects: Project[] } {
    const allProjects = ProjectRepo.list().filter((p) => !p.archived);
    const byId = new Map(allProjects.map((p) => [p.id, p]));
    const defaultProject = bot.defaultProjectId ? (byId.get(bot.defaultProjectId) ?? null) : null;

    if (bot.projectScope === "all") {
      return { defaultProject, authorizedProjects: allProjects };
    }
    if (bot.projectScope === "selected") {
      const set = new Set(bot.allowedProjectIds);
      if (defaultProject) set.add(defaultProject.id);
      return {
        defaultProject,
        authorizedProjects: allProjects.filter((p) => set.has(p.id)),
      };
    }
    // "bound"
    return {
      defaultProject,
      authorizedProjects: defaultProject ? [defaultProject] : [],
    };
  }

  /** Build the per-turn system prompt supplement parts for a `kind === "bot"`
   *  session (separates the stable prefix fingerprint from volatile `MEMORY.md`
   *  so persistent-transport providers keep prompt cache warm across memory edits). */
  async buildSystemAppendPartsForSession(
    session: Session,
    hasBotMcpTools = false,
  ): Promise<BotSystemAppendParts | undefined> {
    if (session.kind !== "bot" || !session.botId) return undefined;
    const bot = BotRepo.get(session.botId);
    if (!bot) return undefined;
    const homeDir = this.getBotHomeDir(bot);
    addReadGuardAllowedRoot(homeDir);
    const { defaultProject, authorizedProjects } = this.resolveAuthorizedProjects(bot);
    const availableProviders = hasBotMcpTools
      ? await probeWorkerProviders().catch(() => undefined)
      : undefined;
    const peerBots = hasBotMcpTools ? this.listPeerBots(bot.id) : undefined;
    // Capture pre-turn home file baseline for post-turn snapshot & `## Never` guard.
    const [baselineSoul, baselineMemory] = await Promise.all([
      readFile(join(homeDir, "SOUL.md"), "utf8").catch(() => ""),
      readFile(join(homeDir, "MEMORY.md"), "utf8").catch(() => ""),
    ]);
    this.turnBaselines.set(session.id, { soul: baselineSoul, memory: baselineMemory });
    return buildBotSystemAppendParts({
      bot,
      homeDir,
      defaultProject,
      authorizedProjects,
      hasBotMcpTools,
      availableProviders,
      peerBots,
      preloadedHome: { soul: baselineSoul, memory: baselineMemory },
    });
  }

  /** Build the per-turn system prompt supplement for a `kind === "bot"` session. */
  async buildSystemAppendForSession(session: Session, hasBotMcpTools = false): Promise<string | undefined> {
    const parts = await this.buildSystemAppendPartsForSession(session, hasBotMcpTools);
    return parts?.full;
  }

  /** Snapshot `SOUL.md` & `MEMORY.md` before a lightweight `botRole === "init"`
   *  turn without probing worker providers or reading bound project instructions. */
  async captureTurnBaseline(sessionId: string, bot: Pick<Bot, "slug">): Promise<void> {
    const homeDir = this.getBotHomeDir(bot);
    addReadGuardAllowedRoot(homeDir);
    const [baselineSoul, baselineMemory] = await Promise.all([
      readFile(join(homeDir, "SOUL.md"), "utf8").catch(() => ""),
      readFile(join(homeDir, "MEMORY.md"), "utf8").catch(() => ""),
    ]);
    this.turnBaselines.set(sessionId, { soul: baselineSoul, memory: baselineMemory });
  }

  consumeTurnBaseline(sessionId: string): { soul: string; memory: string } | null {
    const b = this.turnBaselines.get(sessionId) ?? null;
    this.turnBaselines.delete(sessionId);
    return b;
  }

  async previewContext(botId: string): Promise<BotContextPreview> {
    const bot = BotRepo.get(botId);
    if (!bot) throw new Error(`Bot not found: ${botId}`);
    const homeDir = this.getBotHomeDir(bot);
    await initBotHomeFiles(homeDir, { name: bot.name, description: bot.description });
    const { defaultProject, authorizedProjects } = this.resolveAuthorizedProjects(bot);
    const availableProviders = await probeWorkerProviders().catch(() => undefined);
    const peerBots = this.listPeerBots(bot.id);
    const assembled = await buildBotSystemAppend({
      bot,
      homeDir,
      defaultProject,
      authorizedProjects,
      hasBotMcpTools: true,
      availableProviders,
      peerBots,
    });
    // Estimate tokens roughly (CJK ~1.4 chars/tok, ASCII ~4 chars/tok -> blend).
    const estTokensOf = (text: string): number => {
      const cjk = (text.match(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/g) ?? []).length;
      const other = Math.max(0, text.length - cjk);
      return Math.ceil(cjk / 1.3 + other / 3.8);
    };
    const parts = assembled.split(/\n\n(?=## |<mcode-bot-first-run>)/);
    const sections = parts.map((p) => {
      const firstLine = p.split(/\r?\n/)[0]?.replace(/^##\s+/, "").trim() || "Identity";
      return {
        title: firstLine.slice(0, 60),
        chars: p.length,
        estTokens: estTokensOf(p),
      };
    });
    return {
      assembled,
      totalChars: assembled.length,
      estTokens: estTokensOf(assembled),
      sections,
    };
  }

  /** Summarize all other Bots in Mcode for peer delegation discovery. */
  listPeerBots(excludeBotId: string): Array<{
    id: string;
    slug: string;
    name: string;
    description: string;
    paused: boolean;
    defaultProjectName: string | null;
    authorizedProjectNames: string[];
  }> {
    const allProjects = ProjectRepo.list().filter((p) => !p.archived);
    const projById = new Map(allProjects.map((p) => [p.id, p]));
    return BotRepo.list()
      .filter((b) => b.id !== excludeBotId)
      .map((b) => {
        const { defaultProject, authorizedProjects } = this.resolveAuthorizedProjects(b);
        return {
          id: b.id,
          slug: b.slug,
          name: b.name,
          description: b.description,
          paused: b.paused,
          defaultProjectName:
            defaultProject?.name ??
            (b.defaultProjectId ? (projById.get(b.defaultProjectId)?.name ?? null) : null),
          authorizedProjectNames: authorizedProjects.map((p) => p.name),
        };
      });
  }

  /** Create an isolated `kind="bot", botRole="delegated"` session owned by `targetBot`
   *  for a peer-Bot delegation from `parentSessionId`. Uses `targetBot`'s own
   *  engine, model, effort, and permission posture (strictly isolated from caller). */
  createDelegatedSession(input: {
    targetBot: Bot;
    parentSessionId: string;
    title: string;
    botItemId?: string | null;
  }): Session {
    this.ensureHiddenHomeProject();
    const session: Session = {
      ...this.buildBotSession(input.targetBot, "delegated", input.title),
      parentSessionId: input.parentSessionId,
      botItemId: input.botItemId ?? null,
    };
    SessionRepo.create(session);
    broadcastSessionChanged(session);
    emitBotEvent(input.targetBot.id, "updated");
    return session;
  }

  /** Create a dedicated `kind="bot", botRole="channel"` session linked to an IM thread (Phase 3). */
  createChannelSession(input: {
    bot: Bot;
    source: string;
    externalId: string;
    title: string;
  }): Session {
    this.ensureHiddenHomeProject();
    const session: Session = {
      ...this.buildBotSession(input.bot, "channel", input.title),
      channelSource: input.source,
      channelExternalId: input.externalId,
    };
    SessionRepo.create(session);
    broadcastSessionChanged(session);
    emitBotEvent(input.bot.id, "updated");
    return session;
  }

  /** Create a dedicated `kind="bot"` session for a Bot routine or built-in loop (Phase 4). */
  createRoutineSession(
    input: {
      bot: Bot;
      role: "look-around" | "tidy" | "routine";
      title: string;
    },
    opts?: { silent?: boolean },
  ): Session {
    this.ensureHiddenHomeProject();
    const session = this.buildBotSession(input.bot, input.role, input.title);
    SessionRepo.create(session);
    broadcastSessionChanged(session);
    if (!opts?.silent) emitBotEvent(input.bot.id, "updated");
    return session;
  }

  /** Return the existing non-archived routine session if it still exists, or
   *  create a fresh dedicated `kind="bot"` routine session for `bot`. */
  ensureRoutineSession(
    input: {
      bot: Bot;
      role: "look-around" | "tidy" | "routine";
      title: string;
      existingSessionId?: string;
    },
    opts?: { silent?: boolean },
  ): Session {
    if (input.existingSessionId) {
      const existing = SessionRepo.get(input.existingSessionId);
      if (existing && !existing.archived) return existing;
    }
    return this.createRoutineSession(
      {
        bot: input.bot,
        role: input.role,
        title: input.title,
      },
      opts,
    );
  }

  markFirstRunCompleted(botId: string): void {
    const bot = BotRepo.get(botId);
    if (!bot || bot.firstRunCompleted) return;
    BotRepo.update(botId, { firstRunCompleted: true });
    emitBotEvent(botId, "updated");
  }

  /** Trigger the one-shot first-launch `SOUL.md` enrichment inside an isolated
   *  `botRole="init"` session attached as a compact card inside the Home Chat.
   *  Once it completes, its closing greeting is posted directly into Home Chat. */
  async bootstrapSoul(
    botId: string,
    hooks: {
      isRunning: (sessionId: string) => boolean;
      startInitSession: (bot: Bot, homeSession: Session, homeDir: string) => Promise<Session>;
    },
  ): Promise<{ started: boolean }> {
    const bot = BotRepo.get(botId);
    if (!bot || bot.paused || bot.firstRunCompleted) return { started: false };
    if (!bot.description.trim()) return { started: false };
    if (this.soulBootstrapTriggered.has(bot.id)) return { started: false };
    if (!bot.homeSessionId) return { started: false };
    const homeSession = SessionRepo.get(bot.homeSessionId);
    if (!homeSession || homeSession.archived) return { started: false };
    if (hooks.isRunning(homeSession.id)) return { started: false };
    if (MessageRepo.hasAny(homeSession.id)) return { started: false };

    this.soulBootstrapTriggered.add(bot.id);
    const homeDir = this.getBotHomeDir(bot);
    await initBotHomeFiles(homeDir, { name: bot.name, description: bot.description });
    log.info(`bot: launching isolated SOUL init session for ${bot.name} (${bot.id}) via ${bot.providerId}`);
    void hooks.startInitSession(bot, homeSession, homeDir).catch((err) => {
      log.warn(`bot: first-launch SOUL init session failed for ${bot.id}: ${(err as Error).message}`);
    });
    return { started: true };
  }

  private buildBotSession(
    bot: Bot,
    role: "home" | "chat" | "channel" | "delegated" | "tidy" | "look-around" | "routine" | "init",
    title?: string,
  ): Session {
    const now = Date.now();
    return {
      id: uid(),
      projectId: BOT_HOME_PROJECT_ID,
      providerId: bot.providerId,
      claudeSessionId: null,
      kind: "bot",
      parentSessionId: null,
      botId: bot.id,
      botRole: role,
      botItemId: null,
      channelSource: null,
      channelExternalId: null,
      title: title?.trim() || (role === "home" ? bot.name : "New session"),
      status: "idle",
      model: bot.model,
      effort: bot.effort,
      permissionMode: bot.permissionMode,
      customModelId: bot.customModelId,
      antigravityAccountId: bot.antigravityAccountId,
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
      createdAt: now,
      updatedAt: now,
    };
  }

  create(input: BotCreateInput): Promise<{ bot: Bot; homeSession: Session }> {
    return this.serialize(async () => {
      const botsRoot = this.getBotsRoot();
      this.ensureHiddenHomeProject();

      const template = findBotTemplate(input.templateId);
      const preferredSlug = slugifyBotName(input.name);
      const { slug, homeDir } = await reserveBotHomeDir(botsRoot, preferredSlug);

      try {
        await initBotHomeFiles(homeDir, {
          name: input.name,
          description: input.description ?? "",
          soulSeed: input.soulSeed ?? template?.soulSeed,
        });

        const now = Date.now();
        const botId = uid();
        const defaultProjectId = input.defaultProjectId ?? null;
        const projectScope =
          input.projectScope ??
          (defaultProjectId ? "bound" : (input.allowedProjectIds?.length ? "selected" : "all"));

        const draft: Bot = {
          id: botId,
          slug,
          name: input.name,
          avatar: input.avatar ?? template?.avatar ?? { icon: "robot", color: "#6366f1" },
          description: input.description ?? "",
          providerId: input.providerId ?? "claude-sdk",
          model: input.model ?? "default",
          customModelId: input.customModelId ?? null,
          antigravityAccountId: input.antigravityAccountId ?? null,
          effort: input.effort ?? "default",
          permissionMode:
            input.permissionMode ??
            (input.providerId === "codex-sdk" ? "full-access" : "bypassPermissions"),
          defaultProjectId,
          allowedProjectIds: input.allowedProjectIds ?? [],
          projectScope,
          homeSessionId: null,
          paused: false,
          sortOrder: 0,
          pinnedAt: null,
          folderGroup: input.folderGroup ?? null,
          firstRunCompleted: false,
          members: [],
          channels: [],
          prefs: {
            lookAroundEnabled: false,
            tidyUpEnabled: true,
            itemsStaleDays: 5,
          },
          createdAt: now,
          updatedAt: now,
        };

        const created = BotRepo.create(draft);
        const homeSession = this.buildBotSession(created, "home");
        SessionRepo.create(homeSession);
        const saved = BotRepo.update(created.id, { homeSessionId: homeSession.id }) ?? {
          ...created,
          homeSessionId: homeSession.id,
        };

        broadcastSessionChanged(homeSession);
        if (saved.prefs.tidyUpEnabled !== false) {
          try {
            const { configureBuiltinBotLoop } = await import("./botRoutineService.js");
            configureBuiltinBotLoop(
              { botId: saved.id, kind: "tidy", enabled: true },
              { silent: true },
            );
          } catch (err) {
            log.warn(
              `bot: failed to auto-register default tidy routine for ${saved.slug}: ${(err as Error).message}`,
            );
          }
        }
        // Emit a single consolidated `updated` event after both the Bot row and
        // its default tidy routine are persisted.
        emitBotEvent(saved.id, "updated");
        log.info(`bot created: ${saved.name} (${saved.id}) at ${homeDir}`);
        return { bot: saved, homeSession };
      } catch (err) {
        await removeBotHomeDir(botsRoot, slug).catch(() => undefined);
        throw err;
      }
    });
  }

  update(input: BotUpdateInput): Promise<Bot> {
    return this.serialize(async () => {
      const existing = BotRepo.get(input.id);
      if (!existing) throw new Error(`Bot not found: ${input.id}`);

      const updated = BotRepo.update(input.id, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
        ...(input.providerId !== undefined ? { providerId: input.providerId } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.customModelId !== undefined ? { customModelId: input.customModelId } : {}),
        ...(input.antigravityAccountId !== undefined
          ? { antigravityAccountId: input.antigravityAccountId }
          : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
        ...(input.defaultProjectId !== undefined ? { defaultProjectId: input.defaultProjectId } : {}),
        ...(input.allowedProjectIds !== undefined ? { allowedProjectIds: input.allowedProjectIds } : {}),
        ...(input.projectScope !== undefined ? { projectScope: input.projectScope } : {}),
        ...(input.paused !== undefined ? { paused: input.paused } : {}),
        ...(input.folderGroup !== undefined ? { folderGroup: input.folderGroup } : {}),
        ...(input.prefs !== undefined ? { prefs: { ...existing.prefs, ...input.prefs } } : {}),
      });
      if (!updated) throw new Error(`Bot update failed: ${input.id}`);

      // Keep the Home Chat's launch settings in sync when changed in Bot Settings.
      if (updated.homeSessionId) {
        const homeSess = SessionRepo.get(updated.homeSessionId);
        if (homeSess) {
          SessionRepo.updateSettings(homeSess.id, {
            providerId: updated.providerId,
            model: updated.model,
            effort: updated.effort,
            permissionMode: updated.permissionMode,
            customModelId: updated.customModelId,
            antigravityAccountId: updated.antigravityAccountId,
          });
          if (input.name && (homeSess.title === existing.name || homeSess.title === `${existing.name} · Home`)) {
            SessionRepo.updateTitle(homeSess.id, updated.name);
          }
          const fresh = SessionRepo.get(homeSess.id);
          if (fresh) broadcastSessionChanged(fresh);
        }
      }

      emitBotEvent(updated.id, "updated");
      // Keep external IM channels aligned with pause/resume state without circular top-level import.
      void import("./channels/BotChannelManager.js")
        .then(({ botChannelManager }) => botChannelManager.syncBotChannels(updated))
        .catch(() => {});
      return updated;
    });
  }

  delete(
    input: BotDeleteInput,
    disposeSession?: (sessionId: string) => void,
  ): Promise<{ ok: true }> {
    return this.serialize(async () => {
      const existing = BotRepo.get(input.id);
      if (!existing) return { ok: true };

      await import("./channels/BotChannelManager.js")
        .then(({ botChannelManager }) => botChannelManager.cleanupBot(existing.id))
        .catch(() => {});
      await import("./botRoutineService.js")
        .then(({ cleanupRoutinesForBot }) => cleanupRoutinesForBot(existing.id))
        .catch(() => {});
      await import("./botDelegationDispatcher.js")
        .then(({ cleanupDelegationsForBot }) => cleanupDelegationsForBot(existing.id))
        .catch(() => {});
      await import("./botWorkerDispatcher.js")
        .then(({ cleanupWorkersForBot }) => cleanupWorkersForBot(existing.id))
        .catch(() => {});

      const outgoingDelegations = SessionRepo.listDelegationsByCallerBot(existing.id);
      for (const d of outgoingDelegations) {
        this.turnBaselines.delete(d.id);
        disposeSession?.(d.id);
        SessionRepo.delete(d.id);
        broadcastSessionDeleted(d.id);
      }

      const sessions = SessionRepo.listByBot(existing.id, true, true);
      for (const s of sessions) {
        this.turnBaselines.delete(s.id);
        disposeSession?.(s.id);
        SessionRepo.delete(s.id);
        broadcastSessionDeleted(s.id);
      }

      BotRepo.delete(existing.id);
      this.invalidateHomeFilesCache(existing.id);

      if (input.deleteFolder) {
        markBotHomeUninitialized(this.getBotHomeDir(existing));
        await removeBotHomeDir(this.getBotsRoot(), existing.slug).catch((err) => {
          log.warn(`bot: failed to remove home folder for ${existing.slug}: ${(err as Error).message}`);
        });
      }

      emitBotEvent(existing.id, "deleted");
      log.info(`bot deleted: ${existing.name} (${existing.id}), deleteFolder=${Boolean(input.deleteFolder)}`);
      return { ok: true };
    });
  }

  setPinned(id: string, pinned: boolean): Bot {
    const updated = BotRepo.setPinned(id, pinned);
    if (!updated) throw new Error(`Bot not found: ${id}`);
    emitBotEvent(id, "updated");
    return updated;
  }

  reorder(orderedIds: string[]): void {
    BotRepo.reorder(orderedIds);
    emitBotEvent(null, "updated");
  }

  async readHomeFiles(id: string): Promise<BotHomeFiles> {
    const HOME_FILES_CACHE_TTL_MS = 15_000;
    const cached = this.homeFilesCache.get(id);
    if (cached && Date.now() - cached.at < HOME_FILES_CACHE_TTL_MS) {
      return cached.value;
    }
    const inFlight = this.homeFilesInFlight.get(id);
    if (inFlight) return inFlight;

    const bot = BotRepo.get(id);
    if (!bot) throw new Error(`Bot not found: ${id}`);
    const homeDir = this.getBotHomeDir(bot);
    const task = (async (): Promise<BotHomeFiles> => {
      await initBotHomeFiles(homeDir, { name: bot.name, description: bot.description });
      const files = await readBotHomeFiles(homeDir);
      this.homeFilesCache.set(id, { at: Date.now(), value: files });
      return files;
    })().finally(() => {
      if (this.homeFilesInFlight.get(id) === task) {
        this.homeFilesInFlight.delete(id);
      }
    });
    this.homeFilesInFlight.set(id, task);
    return task;
  }

  async saveHomeFile(id: string, file: "soul" | "memory", content: string): Promise<BotHomeFiles> {
    const bot = BotRepo.get(id);
    if (!bot) throw new Error(`Bot not found: ${id}`);
    const homeDir = this.getBotHomeDir(bot);
    const result = await saveBotHomeFile(homeDir, file, content, "manual-edit");
    this.homeFilesCache.set(id, { at: Date.now(), value: result });
    emitBotEvent(id, "files");
    return result;
  }

  async restoreMemory(id: string, snapshotId: string): Promise<BotHomeFiles> {
    const bot = BotRepo.get(id);
    if (!bot) throw new Error(`Bot not found: ${id}`);
    const homeDir = this.getBotHomeDir(bot);
    const result = await restoreMemorySnapshot(homeDir, snapshotId);
    this.homeFilesCache.set(id, { at: Date.now(), value: result });
    emitBotEvent(id, "files");
    return result;
  }

  async getMemorySnapshotDetail(id: string, snapshotId: string): Promise<BotMemorySnapshotDetail> {
    const bot = BotRepo.get(id);
    if (!bot) throw new Error(`Bot not found: ${id}`);
    return getMemorySnapshot(this.getBotHomeDir(bot), snapshotId);
  }

  async readMemoryTopic(id: string, fileName: string): Promise<{ fileName: string; content: string }> {
    const bot = BotRepo.get(id);
    if (!bot) throw new Error(`Bot not found: ${id}`);
    return readMemoryTopicFile(this.getBotHomeDir(bot), fileName);
  }

  async saveMemoryTopic(
    id: string,
    fileName: string,
    content: string,
  ): Promise<{ fileName: string; content: string }> {
    const bot = BotRepo.get(id);
    if (!bot) throw new Error(`Bot not found: ${id}`);
    const res = await saveMemoryTopicFile(this.getBotHomeDir(bot), fileName, content);
    this.invalidateHomeFilesCache(id);
    emitBotEvent(id, "files");
    return res;
  }

  async listForgottenFacts(id: string): Promise<BotForgottenFact[]> {
    const bot = BotRepo.get(id);
    if (!bot) throw new Error(`Bot not found: ${id}`);
    return listForgottenFacts(this.getBotHomeDir(bot));
  }

  async removeForgottenFact(id: string, hash: string): Promise<{ removed: boolean; facts: BotForgottenFact[] }> {
    const bot = BotRepo.get(id);
    if (!bot) throw new Error(`Bot not found: ${id}`);
    const homeDir = this.getBotHomeDir(bot);
    const { removed } = await removeForgottenFact(homeDir, hash);
    emitBotEvent(id, "files");
    return { removed, facts: await listForgottenFacts(homeDir) };
  }

  async listSkills(id: string): Promise<BotSkillSummary[]> {
    const bot = BotRepo.get(id);
    if (!bot) throw new Error(`Bot not found: ${id}`);
    return listBotSkills(this.getBotHomeDir(bot));
  }

  async listGuardAudit(id: string): Promise<BotGuardAuditEntry[]> {
    const bot = BotRepo.get(id);
    if (!bot) throw new Error(`Bot not found: ${id}`);
    return listGuardAudit(this.getBotHomeDir(bot));
  }

  openHomeChat(id: string): Promise<{ bot: Bot; session: Session }> {
    return this.serialize(async () => {
      const bot = BotRepo.get(id);
      if (!bot) throw new Error(`Bot not found: ${id}`);
      this.ensureHiddenHomeProject();

      if (bot.homeSessionId) {
        const existing = SessionRepo.get(bot.homeSessionId);
        if (existing && !existing.archived) {
          if (existing.title === `${bot.name} · Home`) {
            SessionRepo.updateTitle(existing.id, bot.name);
            const healed = SessionRepo.get(existing.id) ?? { ...existing, title: bot.name };
            broadcastSessionChanged(healed);
            return { bot, session: healed };
          }
          return { bot, session: existing };
        }
      }

      const session = this.buildBotSession(bot, "home");
      SessionRepo.create(session);
      const updated = BotRepo.update(bot.id, { homeSessionId: session.id }) ?? {
        ...bot,
        homeSessionId: session.id,
      };
      broadcastSessionChanged(session);
      emitBotEvent(updated.id, "updated");
      return { bot: updated, session };
    });
  }

  startChat(id: string, title?: string): Promise<{ session: Session }> {
    return this.serialize(async () => {
      const bot = BotRepo.get(id);
      if (!bot) throw new Error(`Bot not found: ${id}`);
      this.ensureHiddenHomeProject();

      const session = this.buildBotSession(bot, "chat", title);
      SessionRepo.create(session);
      broadcastSessionChanged(session);
      emitBotEvent(bot.id, "updated");
      return { session };
    });
  }

  listSessions(id: string, includeWorkers = true, includeArchived = false): Session[] {
    return SessionRepo.listByBotSlim(id, includeWorkers, includeArchived);
  }

  /** Check whether a native file/shell tool call on `sessionId` violates the
   *  Bot Coordinator boundary (attempting to inspect or mutate a project folder
   *  directly instead of delegating via `bot_worker_start`). Fast-paths to
   *  `{ blocked: false }` for all non-Bot sessions. */
  guardCoordinatorToolCall(
    sessionId: string,
    target: {
      toolName?: string | null;
      rawToolName?: string | null;
      filePath?: string | null;
      command?: string | null;
      readOnlyAllowedDirs?: ReadonlyArray<string>;
    },
  ): BotCoordinatorGuardResult {
    const sess = SessionRepo.getSlim(sessionId);
    if (!sess || sess.kind !== "bot" || !sess.botId) {
      return { blocked: false };
    }
    const bot = BotRepo.get(sess.botId);
    if (!bot) return { blocked: false };
    const botHomeDir = this.getBotHomeDir(bot);
    const projects = ProjectRepo.list().map((p) => ({
      id: p.id,
      name: p.name,
      path: p.path,
    }));
    const result = checkBotCoordinatorBoundary({
      botHomeDir,
      projects,
      readOnlyAllowedDirs: target.readOnlyAllowedDirs,
      toolName: target.toolName,
      rawToolName: target.rawToolName,
      filePath: target.filePath,
      command: target.command,
    });
    if (result.blocked) {
      void recordGuardAudit(botHomeDir, {
        kind: "tool-blocked",
        sessionId,
        toolName: target.toolName || target.rawToolName || "unknown",
        target: target.filePath || (target.command ? target.command.slice(0, 160) : undefined),
        detail: result.reason ?? "Blocked by Coordinator strict allowlist guard.",
      }).then(() => emitBotEvent(bot.id, "files")).catch(() => undefined);
    }
    return result;
  }

  /** Rotate a Bot contact's underlying provider context without losing its
   *  continuous chat transcript: disposes the live provider session, clears
   *  `claudeSessionId` and `contextSnapshot`, and persists a `context-divider`
   *  system row so future carryover stops at this boundary. */
  resetContext(
    input: BotResetContextInput,
    hooks: {
      isRunning: (sessionId: string) => boolean;
      disposeSession: (sessionId: string) => void;
    },
  ): Promise<{ session: Session; dividerMessage: MessageRecord }> {
    return this.serialize(async () => {
      const bot = BotRepo.get(input.id);
      if (!bot) throw new Error(`Bot not found: ${input.id}`);
      const targetSessionId = input.sessionId ?? bot.homeSessionId;
      if (!targetSessionId) throw new Error(`Bot has no active chat session: ${bot.id}`);
      const session = SessionRepo.get(targetSessionId);
      if (!session || session.botId !== bot.id || session.kind !== "bot") {
        throw new Error(`Invalid bot chat session: ${targetSessionId}`);
      }
      if (hooks.isRunning(session.id)) {
        throw new Error("Bot is currently replying; wait for the turn to finish before starting a new topic.");
      }

      hooks.disposeSession(session.id);
      SessionRepo.updateClaudeSessionId(session.id, null);
      SessionRepo.updateSnapshot(session.id, null);

      const existingMessages = MessageRepo.listBySession(session.id).messages;
      const lastMsg = existingMessages[existingMessages.length - 1];
      let dividerMessage: MessageRecord;
      if (lastMsg && isContextDividerMessage(lastMsg)) {
        // Avoid stacking duplicate consecutive dividers.
        dividerMessage = lastMsg;
      } else {
        const now = Date.now();
        const reason = input.reason ?? "manual";
        dividerMessage = {
          id: `ctx_${now}_${Math.random().toString(36).slice(2, 8)}`,
          sessionId: session.id,
          role: "system",
          content: {
            blocks: [{ kind: "context-divider", reason, createdAt: now }],
          },
          createdAt: now,
        };
        MessageRepo.upsertMany([dividerMessage]);
      }

      const fresh = SessionRepo.get(session.id) ?? {
        ...session,
        claudeSessionId: null,
        contextSnapshot: null,
      };
      broadcastSessionChanged(fresh);
      emitBotEvent(bot.id, "updated");
      log.info(`bot: context reset for ${bot.name} (${bot.id}), session=${session.id}`);
      return { session: fresh, dividerMessage };
    });
  }
}

export const botManager = new BotManager();
