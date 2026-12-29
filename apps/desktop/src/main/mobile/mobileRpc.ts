/**
 * mobileRpc — the security whitelist + dispatch for mobile→main RPC calls.
 *
 * The mobile client (the shared renderer bundle served over LAN) POSTs
 * `{ method, input }` to `/api/rpc`. Each whitelisted method has a handler
 * here that reuses the exact same lower-level calls the desktop IPC handlers
 * use (repos, runtimeManager, providerRegistry, and the shared helper cores
 * extracted from ipc/{files,skills,piModels}.ts) — so the behavior is
 * identical, only the transport differs (HTTP vs ipcMain).
 *
 * ## Security
 * The whitelist is explicit and minimal. Anything NOT in {@link HANDLERS}
 * returns a 404 — there is no fallthrough. Dangerous operations (file write/
 * delete/rename, terminal, browser, lsp, shell, dialog, clipboard, custom-
 * model save/getToken, piModels save/getApiKey, endpoint presets, app
 * updates) are simply absent. The per-request {@link DeviceContext} is
 * available to handlers for future audit logging, but authorization is "any
 * paired device may call any whitelisted method" — same trust level as the
 * desktop renderer.
 *
 * Git operations are wired in `mobileGitRpc.ts` and merged in here via
 * {@link registerMobileRpcHandlers}.
 */
import { z } from "zod";
import {
  StartSessionSchema,
  InterruptSchema,
  StopTaskSchema,
  ClearSettledTasksSchema,
  StopServiceSchema,
  ReviseConversationSchema,
  ProjectSessionsSchema,
  SessionSearchSchema,
  BookmarkSearchSchema,
  SessionGetSchema,
  SessionListAllSchema,
  ForkSessionSchema,
  SessionContextPreviewSchema,
  SessionMessagesSchema,
  SessionTurnFileBeforeSchema,
  SaveMessagesSchema,
  UpsertMessagesSchema,
  TruncateAndInsertMessagesSchema,
  RenameSessionSchema,
  PinSessionSchema,
  UpdateBookmarksSchema,
  ArchiveSessionSchema,
  DeleteSessionSchema,
  ArchiveProjectSchema,
  DeleteProjectSchema,
  SetProjectGroupSchema,
  ReorderProjectsSchema,
  PinProjectSchema,
  RenameProjectSchema,
  SkillsListSchema,
  SkillsReadSchema,
  FileListDirSchema,
  FileReadSchema,
  FileReadBinarySchema,
  FileIsViewableSchema,
  FileResolveExternalSchema,
  FileSearchSchema,
  GetSettingSchema,
  SetSettingSchema,
  GetManySettingsSchema,
  OpenCodeListModelsSchema,
  RuntimesClaudeCliSchema,
  RuntimesCodexCliSchema,
  RuntimesPiCliSchema,
  type AntigravityCliStatus,
  type ClaudeCliStatus,
  type CodexCliStatus,
  type PiCliStatus,
} from "@contracts/ipc";
import type {
  SaveMessagesInput,
  UpsertMessagesInput,
  TruncateAndInsertMessagesInput,
} from "@contracts/ipc";
import type { PairedDevice, MobileRpcRequest } from "@contracts/mobile";
import { formatAutomationSessionProtectedError } from "@contracts/automation";
import { AutomationRepo, SessionRepo, ProjectRepo, MessageRepo, SettingRepo } from "@main/store/repositories.js";
import { toSlimSession } from "@main/lib/sessionSync.js";
import { providerRegistry } from "@main/providers/registry.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import {
  SessionActionError,
  executeApprove,
  executeRespondPlanApproval,
  executeRespondQuestion,
  executeRewindTurn,
  executeSendTurn,
  executeUpdateSessionSettings,
} from "@main/claude/sessionActions.js";
import { log } from "@main/lib/logger.js";
import { broadcastSessionChanged, broadcastSessionDeleted } from "@main/lib/sessionSync.js";
import { createOrReuseSession } from "@main/lib/sessionStart.js";
import { forkSession } from "@main/lib/sessionFork.js";
import { buildSessionContextPreview } from "@main/lib/sessionContextPreview.js";
import { CustomModelStore } from "@main/lib/secretStore.js";
import { detectClaudeCliModelConfig } from "@main/lib/claudeCliModels.js";
import { CodexModelsStore } from "@main/lib/codexModelsStore.js";
import { listAvailablePiModels } from "@main/ipc/piModels.js";
import { listOpenCodeModels, openCodeAuthStatus } from "@main/providers/opencode-sdk/opencodeModels.js";
import {
  getAllCachedAntigravityModels,
  listAntigravityModels,
} from "@main/providers/antigravity-acp/antigravityModels.js";
import { getAntigravityUsage } from "@main/providers/antigravity-acp/antigravityUsage.js";
import {
  listAntigravityAccounts,
  selectAntigravityAccount,
} from "@main/providers/antigravity-acp/antigravityAccounts.js";
import {
  MIN_ANTIGRAVITY_CLI_VERSION,
  probeAntigravityCliVersion,
  resolveAntigravityExecutable,
} from "@main/lib/antigravityExecutable.js";
import {
  MIN_CLAUDE_CLI_VERSION,
  compareVersions,
  invalidateClaudeExecutableCache,
  probeClaudeCliVersion,
  resolveClaudeExecutable,
} from "@main/lib/claudeExecutable.js";
import { getPiCliStatus } from "@main/lib/piExecutable.js";
import { getCodexCliStatus } from "@main/lib/codexExecutable.js";
import { listSkillsForProject, readSkillForProject } from "@main/ipc/skills.js";
import { readFileGuarded, readBinaryGuarded, listDirGuarded, searchFilesGuarded } from "@main/ipc/files.js";
import { isViewablePath, resolveExternalArtifact } from "@main/lib/externalArtifacts.js";

const SelectAntigravityAccountSchema = z.object({
  accountId: z.string().min(1),
  sessionId: z.string().min(1).optional(),
});

/** Identity of the calling device, made available to every handler. */
export interface DeviceContext {
  device: PairedDevice;
}

/** A whitelisted RPC handler. Mirrors the shape of an ipcMain.handle callback
 *  minus the Electron event: validate input, do the work, return JSON-able. */
export type RpcHandler = (input: unknown, ctx: DeviceContext) => unknown | Promise<unknown>;

/** Error thrown to produce a non-200 response with a specific status. */
export class RpcError extends Error {
  constructor(
    message: string,
    /** HTTP-ish status (400 / 403 / 404 / 409 / 500). */
    readonly status: number,
  ) {
    super(message);
  }
}

/** Default page size for the mobile archived bin (project:sessions with
 * archived:true). The desktop handler lists the archived bin unpaginated —
 * that is fine over IPC, but a full archived page crossing a slow network
 * is exactly the boot-latency this split exists to avoid. */
const MOBILE_ARCHIVED_PAGE_SIZE = 30;

const HANDLERS: Record<string, RpcHandler> = {
  // ── Reads ───────────────────────────────────────────────────────────────
  "project:list": () => ({ projects: ProjectRepo.list() }),

  "project:sessions": (raw) => {
    const input = ProjectSessionsSchema.parse(raw);
    const archived = input.archived;
    // Diverges from the desktop handler on TWO axes, both about wire size —
    // this response crosses the network (often an off-LAN tunnel), while the
    // desktop IPC hop is free:
    //  1. Rows are SLIMMED (toSlimSession): heavy per-session payloads
    //     (turnFiles.before can hold whole file contents) never ride a list
    //     page; the phone re-fetches the full row via session:get on open.
    //  2. The archived bin paginates too (default 30) instead of listing
    //     everything — the renderer's archived drawer loads more on demand.
    const limit = input.limit ?? (archived ? MOBILE_ARCHIVED_PAGE_SIZE : 5);
    const offset = input.offset ?? 0;
    // `worktree` narrows both the page and the count — the count MUST mirror
    // the list's filter or hasMore counts rows the list never returns. The
    // store fetches the paginated LOCAL section (worktree:"exclude") and the
    // full worktree section (worktree:"only") separately; dropping the filter
    // mixed worktree rows into the local page and duplicated them in the
    // "only" fetch.
    const sessions = SessionRepo.listByProjectSlim(input.projectId, {
      limit,
      offset,
      archived,
      worktree: input.worktree,
    });
    const total = SessionRepo.countByProject(input.projectId, archived, input.worktree);
    const hasMore = limit !== undefined ? offset + sessions.length < total : false;
    return { sessions, hasMore, total };
  },

  "session:search": (raw) => {
    const input = SessionSearchSchema.parse(raw);
    // Slimmed like project:sessions — search results are list rows.
    const sessions = SessionRepo.searchByTitle(input.query, {
      limit: input.limit,
      projectIds: input.projectIds,
      chatOnly: input.chatOnly,
    }).map(toSlimSession);
    return { sessions };
  },

  "session:searchBookmarks": (raw) => {
    const input = BookmarkSearchSchema.parse(raw);
    const results = SessionRepo.searchBookmarks(input.query, { limit: input.limit });
    return { results };
  },

  "session:get": (raw) => {
    const input = SessionGetSchema.parse(raw);
    // NOT slimmed — this is the on-demand detail fetch that pairs with the
    // slimmed list endpoints (see project:sessions above).
    return { session: SessionRepo.get(input.sessionId) ?? null };
  },

  "session:fork": async (raw) => {
    const input = ForkSessionSchema.parse(raw);
    return forkSession(input);
  },

  "session:contextPreview": (raw) => {
    const input = SessionContextPreviewSchema.parse(raw);
    return buildSessionContextPreview(input);
  },

  "session:listAll": (raw) => {
    const input = SessionListAllSchema.parse(raw);
    const limit = input.limit ?? 10;
    const offset = input.offset ?? 0;
    const scope = {
      projectIds: input.projectIds,
      worktreeKey: input.worktreeKey,
      chatOnly: input.chatOnly,
    };
    const sessions = SessionRepo.listAllSlim({ limit, offset, ...scope });
    const total = SessionRepo.countAll(scope);
    const hasMore = offset + sessions.length < total;
    return { sessions, hasMore, total };
  },

  "session:messages": (raw) => {
    const input = SessionMessagesSchema.parse(raw);
    const res = MessageRepo.listBySession(input.sessionId, {
      limit: input.limit,
      beforeCreatedAt: input.beforeCreatedAt,
      beforeId: input.beforeId,
      stripTurnFileBefore: input.stripTurnFileBefore,
    });
    return { messages: res.messages, hasMore: res.hasMore };
  },

  "session:turnFileBefore": (raw) => {
    const input = SessionTurnFileBeforeSchema.parse(raw);
    return {
      before: MessageRepo.getTurnFileBefore(
        input.sessionId,
        input.messageId,
        input.filePath,
      ),
    };
  },

  "provider:list": () => ({
    providers: providerRegistry.list().map((p) => ({
      id: p.id,
      displayName: p.displayName,
      capabilities: p.capabilities,
    })),
  }),

  // ── Composer config data (read-only, mirrors the desktop IPC handlers) ──
  "customModel:list": () => ({ models: CustomModelStore.listPublic() }),
  "customModel:claudeCli": () => ({ config: detectClaudeCliModelConfig() }),

  "piModels:listAvailable": async () => {
    const models = await listAvailablePiModels();
    return { models };
  },

  // The Codex model picker's surface (same public shape as the desktop IPC —
  // hasApiKey flag only, never cleartext). Without it the phone's composer
  // shows a Codex thread as "未配置"/选择模型 and the send guard blocks every
  // turn. Save/delete/getApiKey stay desktop-only (secrets management).
  "codexModels:list": async () => ({
    providers: await CodexModelsStore.listPublic(),
  }),

  "opencode:listModels": async (raw) => {
    const input = OpenCodeListModelsSchema.parse(raw ?? {});
    return listOpenCodeModels(input.directory);
  },

  "opencode:authStatus": async () => {
    return openCodeAuthStatus();
  },

  "antigravity:listModels": async (raw) => {
    const force = Boolean(raw && typeof raw === "object" && (raw as { force?: unknown }).force === true);
    const accountId =
      raw && typeof raw === "object" && typeof (raw as { accountId?: unknown }).accountId === "string"
        ? (raw as { accountId: string }).accountId
        : undefined;
    return listAntigravityModels(force, accountId);
  },

  "antigravity:usage": async (raw) => {
    const force = Boolean(raw && typeof raw === "object" && (raw as { force?: unknown }).force === true);
    const accountId =
      raw && typeof raw === "object" && typeof (raw as { accountId?: unknown }).accountId === "string"
        ? (raw as { accountId: string }).accountId
        : undefined;
    return getAntigravityUsage(force, accountId);
  },

  "antigravity:listAccounts": () => {
    const res = listAntigravityAccounts();
    return {
      ...res,
      cachedModelsByAccount: getAllCachedAntigravityModels(res.accounts.map((a) => a.id)),
    };
  },

  "antigravity:selectAccount": async (raw) => {
    const { accountId, sessionId } = SelectAntigravityAccountSchema.parse(raw);
    return selectAntigravityAccount(accountId, sessionId);
  },

  "antigravity:cliStatus": async (raw): Promise<AntigravityCliStatus> => {
    const { force } = RuntimesClaudeCliSchema.parse(raw ?? {});
    const exePath = resolveAntigravityExecutable();
    if (!exePath) {
      return {
        installed: false,
        minVersion: MIN_ANTIGRAVITY_CLI_VERSION,
        usable: false,
        reason: "not-installed",
      };
    }
    const version = await probeAntigravityCliVersion(exePath, 8_000, force ?? false);
    const tooOld = Boolean(version && compareVersions(version, MIN_ANTIGRAVITY_CLI_VERSION) < 0);
    return {
      installed: true,
      path: exePath,
      ...(version ? { version } : {}),
      minVersion: MIN_ANTIGRAVITY_CLI_VERSION,
      usable: !tooOld,
      ...(tooOld ? { reason: "too-old" as const } : {}),
    };
  },

  "runtimes:claudeCli": async (raw): Promise<ClaudeCliStatus> => {
    const { force } = RuntimesClaudeCliSchema.parse(raw ?? {});
    if (force) invalidateClaudeExecutableCache();
    const executable = resolveClaudeExecutable();
    if (!executable) {
      return {
        installed: false,
        minVersion: MIN_CLAUDE_CLI_VERSION,
        usable: false,
        reason: "not-installed",
      };
    }
    const version = await probeClaudeCliVersion(executable, 8_000, force).catch(() => null);
    const tooOld = version !== null && compareVersions(version, MIN_CLAUDE_CLI_VERSION) < 0;
    return {
      installed: true,
      path: executable.path,
      ...(version ? { version } : {}),
      minVersion: MIN_CLAUDE_CLI_VERSION,
      usable: !tooOld,
      ...(tooOld ? { reason: "too-old" as const } : {}),
    };
  },

  "runtimes:piCli": async (raw): Promise<PiCliStatus> => {
    const { force } = RuntimesPiCliSchema.parse(raw ?? {});
    return await getPiCliStatus(force ?? false);
  },

  "runtimes:codexCli": async (raw): Promise<CodexCliStatus> => {
    const { force } = RuntimesCodexCliSchema.parse(raw ?? {});
    return await getCodexCliStatus(force ?? false);
  },

  "skills:list": (raw) => {
    const input = SkillsListSchema.parse(raw);
    return listSkillsForProject(input.projectPath).then((skills) => ({ skills }));
  },

  "skills:read": async (raw) => {
    const input = SkillsReadSchema.parse(raw);
    const content = await readSkillForProject(input.projectPath, input.source, input.name);
    return { content };
  },

  // ── Read-only file access (shared guards from ipc/files.ts) ──
  "file:listDir": (raw) => {
    const input = FileListDirSchema.parse(raw);
    return listDirGuarded(input.projectPath, input.dirPath);
  },

  "file:readFile": (raw) => {
    const input = FileReadSchema.parse(raw);
    return readFileGuarded(input.filePath);
  },

  "file:readBinary": (raw) => {
    const input = FileReadBinarySchema.parse(raw);
    return readBinaryGuarded(input.filePath);
  },

  "file:isViewable": (raw) => {
    const input = FileIsViewableSchema.parse(raw);
    return { viewable: isViewablePath(input.filePath) };
  },

  "file:resolveExternal": (raw) => {
    const input = FileResolveExternalSchema.parse(raw);
    return resolveExternalArtifact(input.token, input.sessionId);
  },

  "file:search": (raw) => {
    const input = FileSearchSchema.parse(raw);
    return searchFilesGuarded(input);
  },

  // ── Settings (app-level prefs shared with the desktop DB) ──
  "setting:get": (raw) => {
    const input = GetSettingSchema.parse(raw);
    return { value: SettingRepo.get(input.key) };
  },

  "setting:set": (raw) => {
    const input = SetSettingSchema.parse(raw);
    SettingRepo.set(input.key, input.value);
  },

  "setting:getMany": (raw) => {
    const input = GetManySettingsSchema.parse(raw);
    return SettingRepo.getMany(input.keys);
  },

  "claude:healthCheck": async () => {
    const provider = providerRegistry.default;
    if (provider.healthCheck) {
      const result = await provider.healthCheck();
      return {
        installed: result.ok,
        source: result.ok ? `Agent SDK v${result.version ?? "?"}` : null,
        command: result.error ?? null,
      };
    }
    return { installed: true, source: "Agent SDK", command: null };
  },

  // ── Session lifecycle / turns ───────────────────────────────────────────
  "claude:startSession": (raw) => {
    const input = StartSessionSchema.parse(raw);
    // Same create-or-reuse semantics as the desktop IPC — the phone's "new
    // session" tap also floats the project's fresh row instead of stacking
    // empty ones.
    const { session } = createOrReuseSession(input, "mobile");
    return { session };
  },

  "claude:sendTurn": async (raw, ctx) => {
    try {
      const result = await executeSendTurn(raw, "mobile");
      log.info(`mobile: turn sent (${result.session.id}) by ${ctx.device.name}`);
      return result;
    } catch (err) {
      if (err instanceof SessionActionError) throw new RpcError(err.message, err.status);
      throw err;
    }
  },

  "claude:interrupt": (raw) => {
    const input = InterruptSchema.parse(raw);
    runtimeManager.interrupt(input.sessionId);
    SessionRepo.updateStatus(input.sessionId, "interrupted");
    return { ok: true };
  },

  // Stop ONE running CLI task (long-running agent command) without aborting
  // the turn — mirrors the desktop claude:stopTask IPC handler.
  "claude:stopTask": async (raw) => {
    const input = StopTaskSchema.parse(raw);
    const stopped = await runtimeManager.stopTask(input.sessionId, input.taskId);
    if (!stopped) throw new Error("no live turn for this session");
    return { ok: true };
  },

  "claude:clearSettledTasks": async (raw) => {
    const input = ClearSettledTasksSchema.parse(raw);
    runtimeManager.clearSettledTasks(input.sessionId, input.kind);
    return { ok: true };
  },

  "claude:rewindTurn": async (raw) => {
    return executeRewindTurn(raw);
  },

  // Conversation-level revision (edit / retract) — same entry point as the
  // desktop handler. The phone's shared store actions (editAndResendMessage /
  // retractMessage) call through here; the desktop-only confirm UI simply
  // isn't rendered on the phone shell.
  "claude:reviseConversation": async (raw) => {
    const input = ReviseConversationSchema.parse(raw);
    return runtimeManager.reviseConversation(input.sessionId, input.messageId);
  },

  "session:updateSettings": (raw) => {
    try {
      executeUpdateSessionSettings(raw);
      return { ok: true };
    } catch (err) {
      if (err instanceof SessionActionError) throw new RpcError(err.message, err.status);
      throw err;
    }
  },

  // ── Message persistence (the shared renderer store writes these at turn
  //    boundaries, exactly like the desktop renderer) ──
  "session:saveMessages": (raw) => {
    const input = SaveMessagesSchema.parse(raw) as SaveMessagesInput;
    MessageRepo.replaceAll(input.sessionId, input.messages);
  },

  "session:upsertMessages": (raw) => {
    const input = UpsertMessagesSchema.parse(raw) as UpsertMessagesInput;
    MessageRepo.upsertMany(input.messages);
  },

  "session:truncateAndInsertMessages": (raw) => {
    const input = TruncateAndInsertMessagesSchema.parse(raw) as TruncateAndInsertMessagesInput;
    MessageRepo.truncateFromAndInsert(
      input.sessionId,
      { createdAt: input.cursorCreatedAt, id: input.cursorId },
      input.messages,
    );
  },

  // ── Session row mutations (LeftBar features) + cross-client broadcast ──
  "session:rename": (raw) => {
    const input = RenameSessionSchema.parse(raw);
    SessionRepo.updateTitle(input.id, input.title);
    const session = SessionRepo.get(input.id);
    if (!session) throw new RpcError(`session not found after rename: ${input.id}`, 500);
    broadcastSessionChanged(session);
    return { session };
  },

  "session:pin": (raw) => {
    const input = PinSessionSchema.parse(raw);
    SessionRepo.setPinned(input.id, input.pinned);
    const session = SessionRepo.get(input.id);
    if (!session) throw new RpcError(`session not found after pin: ${input.id}`, 500);
    broadcastSessionChanged(session);
    return { session };
  },

  // Replace a session's bookmark list (the mobile activity sheet can delete
  // stale entries even though it has no selection-based add affordance).
  "session:updateBookmarks": (raw) => {
    const input = UpdateBookmarksSchema.parse(raw);
    // Absent title (pre-rename rows) → null; see the desktop handler.
    const bookmarks = input.bookmarks.map((b) => ({ ...b, title: b.title ?? null }));
    SessionRepo.updateBookmarks(input.id, bookmarks);
    const session = SessionRepo.get(input.id);
    if (!session) throw new RpcError(`session not found after updateBookmarks: ${input.id}`, 500);
    broadcastSessionChanged(session);
    return { session };
  },

  "session:listPinned": () => ({ sessions: SessionRepo.listPinnedSlim() }),

  "session:archive": (raw) => {
    const input = ArchiveSessionSchema.parse(raw);
    SessionRepo.setArchived(input.id, input.archived);
    // Archiving puts the thread away: release its runtime too (same leak as
    // delete). Restoring re-binds lazily — the next send calls bindSession
    // with the fresh row. Mirrors the desktop SESSION_ARCHIVE handler.
    if (input.archived) runtimeManager.dispose(input.id);
    const session = SessionRepo.get(input.id);
    if (!session) throw new RpcError(`session not found after archive: ${input.id}`, 500);
    broadcastSessionChanged(session);
    return { session };
  },

  "session:delete": (raw) => {
    const input = DeleteSessionSchema.parse(raw);
    const linked = AutomationRepo.findActiveByTaskSessionId(input.id);
    if (linked) {
      throw new RpcError(formatAutomationSessionProtectedError(linked.title, linked.id), 409);
    }
    // Release the runtime (interrupt + approval/bridge/snapshot cleanup)
    // BEFORE the row goes — mirrors the desktop SESSION_DELETE handler.
    runtimeManager.dispose(input.id);
    SessionRepo.delete(input.id);
    broadcastSessionDeleted(input.id);
    return { ok: true };
  },

  // ── Project row mutations (DB-only). Note: cross-client PROJECT-row sync
  //    (a phone archiving a project while the desktop has it open) is not yet
  //    broadcast — the desktop refreshes its list on next launch. Session-row
  //    sync is covered by session.changed/session.deleted above. ──
  "project:archive": (raw) => {
    const input = ArchiveProjectSchema.parse(raw);
    ProjectRepo.setArchived(input.id, input.archived);
    const project = ProjectRepo.get(input.id);
    if (!project) throw new RpcError(`project not found after archive: ${input.id}`, 500);
    return { project };
  },

  "project:delete": (raw) => {
    const input = DeleteProjectSchema.parse(raw);
    // Release every session runtime BEFORE the SQL cascade removes the rows —
    // mirrors the desktop PROJECT_DELETE handler.
    runtimeManager.disposeProject(input.id);
    ProjectRepo.delete(input.id);
    return { ok: true };
  },

  "project:setGroup": (raw) => {
    const input = SetProjectGroupSchema.parse(raw);
    ProjectRepo.setGroup(input.id, input.group);
    const project = ProjectRepo.get(input.id);
    if (!project) throw new RpcError(`project not found after setGroup: ${input.id}`, 500);
    return { project };
  },

  "project:pin": (raw) => {
    const input = PinProjectSchema.parse(raw);
    ProjectRepo.setPinned(input.id, input.pinned);
    const project = ProjectRepo.get(input.id);
    if (!project) throw new RpcError(`project not found after pin: ${input.id}`, 500);
    return { project };
  },

  "project:rename": (raw) => {
    const input = RenameProjectSchema.parse(raw);
    ProjectRepo.rename(input.id, input.name);
    const project = ProjectRepo.get(input.id);
    if (!project) throw new RpcError(`project not found after rename: ${input.id}`, 500);
    return { project };
  },

  "project:reorder": (raw) => {
    const input = ReorderProjectsSchema.parse(raw);
    ProjectRepo.reorder(input.orderedIds);
    return { ok: true };
  },

  "claude:approve": (raw) => {
    const resolved = executeApprove(raw);
    if (!resolved) throw new RpcError("no pending approval for request", 409);
    return { ok: true };
  },

  "claude:respondQuestion": async (raw) => {
    try {
      const resolved = await executeRespondQuestion(raw);
      if (!resolved) throw new RpcError("no pending question for request", 409);
      return { ok: true };
    } catch (err) {
      if (err instanceof SessionActionError) throw new RpcError(err.message, err.status);
      throw err;
    }
  },

  "claude:respondPlanApproval": (raw) => {
    const resolved = executeRespondPlanApproval(raw);
    if (!resolved) throw new RpcError("no pending plan approval for request", 409);
    return { ok: true };
  },
};

/** Register additional handlers (used by mobileGitRpc). */
export function registerMobileRpcHandlers(extra: Record<string, RpcHandler>): void {
  for (const [k, v] of Object.entries(extra)) {
    if (HANDLERS[k]) log.warn(`mobile: duplicate RPC handler override for "${k}"`);
    HANDLERS[k] = v;
  }
}

/** Dispatch a mobile RPC request. Validates the method is whitelisted, runs the
 *  handler, and returns its JSON-able result. Throws {@link RpcError} for
 *  handled failures (not-found, validation, conflict) — the HTTP layer maps
 *  those to status codes. */
export async function dispatchMobileRpc(
  req: MobileRpcRequest,
  ctx: DeviceContext,
): Promise<unknown> {
  const handler = HANDLERS[req.method];
  if (!handler) throw new RpcError(`unknown method: ${req.method}`, 404);
  return handler(req.input, ctx);
}
