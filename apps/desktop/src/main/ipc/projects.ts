import type { IpcMain } from "electron";
import { logSlowIpcSync } from "@main/lib/perfLog.js";
import {
  IPC,
  CreateProjectSchema,
  DeleteProjectSchema,
  ArchiveProjectSchema,
  SetProjectGroupSchema,
  ReorderProjectsSchema,
  PinProjectSchema,
  RenameProjectSchema,
  DeleteSessionSchema,
  ArchiveSessionSchema,
  PinSessionSchema,
  ProjectSessionsSchema,
  SessionListAllSchema,
  RenameSessionSchema,
  SessionSearchSchema,
  BookmarkSearchSchema,
  UpdateBookmarksSchema,
  SessionGetSchema,
  ForkSessionSchema,
  SessionContextPreviewSchema,
} from "@contracts/ipc";
import type { Project } from "@contracts/session";
import { uid } from "@main/utils.js";
import { broadcastPluginHostEvent } from "@main/pluginApp/hostApi/events.js";
import { formatAutomationSessionProtectedError } from "@contracts/automation";
import { AutomationRepo, ProjectRepo, SessionRepo } from "@main/store/repositories.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import { broadcastSessionChanged, broadcastSessionDeleted } from "@main/lib/sessionSync.js";
import { scheduleScan } from "@main/lib/piSessionImport.js";
import { forkSession } from "@main/lib/sessionFork.js";
import { buildSessionContextPreview } from "@main/lib/sessionContextPreview.js";
import { log } from "@main/lib/logger.js";

export function registerProjectHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(IPC.PROJECT_CREATE, (_evt, raw) => {
    const input = CreateProjectSchema.parse(raw);
    const now = Date.now();
    const project: Project = {
      id: uid("proj_"),
      name: input.name,
      path: input.path,
      archived: false,
      pinnedAt: null,
      // Placeholder — ProjectRepo.create overwrites this with MAX+1; the
      // re-read below returns the authoritative row (with the real sort_order).
      sortOrder: 0,
      createdAt: now,
      updatedAt: now,
    };
    ProjectRepo.create(project);
    broadcastPluginHostEvent("project.changed", {
      projects: ProjectRepo.list().map((p) => ({ id: p.id, name: p.name, path: p.path })),
    });
    const created = ProjectRepo.get(project.id);
    if (!created) throw new Error(`project not found after create: ${project.id}`);
    log.info(`project created: ${created.name} (${created.path})`);
    return { project: created };
  });

  ipcMain.handle(IPC.PROJECT_LIST, () => {
    return { projects: ProjectRepo.list() };
  });

  ipcMain.handle(IPC.PROJECT_SESSIONS, (_evt, raw) => {
    const input = ProjectSessionsSchema.parse(raw);
    const archived = input.archived;
    // The archived bin lists every archived item (no pagination); the active
    // thread list paginates with a default page size of 5.
    const limit = input.limit ?? (archived ? undefined : 5);
    const offset = input.offset ?? 0;
    // `worktree` narrows both the page and the count — the count MUST mirror
    // the list's filter or hasMore counts rows the list never returns.
    const sessions = SessionRepo.listByProjectSlim(input.projectId, {
      limit,
      offset,
      archived,
      worktree: input.worktree,
    });
    const total = SessionRepo.countByProject(input.projectId, archived, input.worktree);
    const hasMore = limit !== undefined ? offset + sessions.length < total : false;
    // Piggyback: every project list load re-checks ~/.pi/agent/sessions for
    // new (or grown) terminal Pi sessions. Fire-and-forget, internally
    // debounced — the served reply never waits on it.
    scheduleScan(input.projectId);
    return { sessions, hasMore, total };
  });

  // Cross-project session title search (Ctrl+K unified search palette & session-ref picker).
  ipcMain.handle(IPC.SESSION_SEARCH, (_evt, raw) => {
    const input = SessionSearchSchema.parse(raw);
    const sessions = SessionRepo.searchByTitle(input.query, {
      limit: input.limit,
      projectIds: input.projectIds,
      chatOnly: input.chatOnly,
    });
    return { sessions };
  });

  // Cross-session bookmark search (Ctrl+K unified search palette).
  ipcMain.handle(IPC.SESSION_SEARCH_BOOKMARKS, (_evt, raw) => {
    const input = BookmarkSearchSchema.parse(raw);
    const results = SessionRepo.searchBookmarks(input.query, { limit: input.limit });
    return { results };
  });

  // Hard-delete a project (cascades to its sessions + messages via DB FKs).
  ipcMain.handle(IPC.PROJECT_DELETE, (_evt, raw) => {
    const input = DeleteProjectSchema.parse(raw);
    // Release every session runtime BEFORE the SQL cascade removes the rows
    // (disposeProject reads them to know what to dispose). Also interrupts a
    // running turn instead of letting it stream into a deleted project.
    runtimeManager.disposeProject(input.id);
    ProjectRepo.delete(input.id);
    broadcastPluginHostEvent("project.changed", {
      projects: ProjectRepo.list().map((p) => ({ id: p.id, name: p.name, path: p.path })),
    });
    log.info(`project deleted: ${input.id}`);
  });

  // Set a project's archived flag (soft-delete; restorable).
  ipcMain.handle(IPC.PROJECT_ARCHIVE, (_evt, raw) => {
    const input = ArchiveProjectSchema.parse(raw);
    ProjectRepo.setArchived(input.id, input.archived);
    const project = ProjectRepo.get(input.id);
    if (!project) throw new Error(`project not found after archive: ${input.id}`);
    log.info(`project ${input.archived ? "archived" : "restored"}: ${input.id}`);
    return { project };
  });

  // Assign a project to a group (left-bar "grouped" view). null removes it.
  ipcMain.handle(IPC.PROJECT_SET_GROUP, (_evt, raw) => {
    const input = SetProjectGroupSchema.parse(raw);
    ProjectRepo.setGroup(input.id, input.group);
    const project = ProjectRepo.get(input.id);
    if (!project) throw new Error(`project not found after setGroup: ${input.id}`);
    log.info(`project group set: ${input.id} -> ${input.group ?? "(none)"}`);
    return { project };
  });

  // Persist a drag-to-reorder: writes sort_order = index for each id.
  ipcMain.handle(IPC.PROJECT_REORDER, (_evt, raw) => {
    const input = ReorderProjectsSchema.parse(raw);
    ProjectRepo.reorder(input.orderedIds);
    log.info(`projects reordered: ${input.orderedIds.length} items`);
  });

  // Pin/unpin a project. Pinned projects leave the flat list / their group
  // and render in the left bar's pinned section above the project tree
  // (most recent pin first). Mirrors the session pin handler's shape.
  ipcMain.handle(IPC.PROJECT_PIN, (_evt, raw) => {
    const input = PinProjectSchema.parse(raw);
    ProjectRepo.setPinned(input.id, input.pinned);
    const project = ProjectRepo.get(input.id);
    if (!project) throw new Error(`project not found after pin: ${input.id}`);
    log.info(`project ${input.pinned ? "pinned" : "unpinned"}: ${input.id}`);
    return { project };
  });

  // Rename a project (display-only; the path — the functional key for cwd /
  // path guards — is never touched).
  ipcMain.handle(IPC.PROJECT_RENAME, (_evt, raw) => {
    const input = RenameProjectSchema.parse(raw);
    ProjectRepo.rename(input.id, input.name);
    broadcastPluginHostEvent("project.changed", {
      projects: ProjectRepo.list().map((p) => ({ id: p.id, name: p.name, path: p.path })),
    });
    const project = ProjectRepo.get(input.id);
    if (!project) throw new Error(`project not found after rename: ${input.id}`);
    log.info(`project renamed: ${input.id} -> "${input.name}"`);
    return { project };
  });

  // Hard-delete a session (cascades to its messages via DB FK).
  ipcMain.handle(IPC.SESSION_DELETE, (_evt, raw) => {
    const input = DeleteSessionSchema.parse(raw);
    // Refuse hard-deleting a session still bound to an active (non-soft-deleted)
    // automation/routine; deleting the task itself cleans up its session directly.
    const linked = AutomationRepo.findActiveByTaskSessionId(input.id);
    if (linked) {
      log.warn(`session delete blocked: ${input.id} is bound to active automation ${linked.id}`);
      throw new Error(formatAutomationSessionProtectedError(linked.title, linked.id));
    }
    // Release the runtime (interrupt + approval/bridge/snapshot cleanup)
    // BEFORE the row goes. Without this the runtime entry leaked for the
    // app's lifetime, and a running turn kept streaming into the dead
    // session, re-inserting orphaned message rows. bindSession re-binds from
    // the fresh row on any future send, so this is safe at any point.
    runtimeManager.dispose(input.id);
    SessionRepo.delete(input.id);
    // Keep connected mobile clients' session lists in sync.
    broadcastSessionDeleted(input.id);
    log.info(`session deleted: ${input.id}`);
  });

  // Set a session's archived flag (soft-delete; restorable).
  ipcMain.handle(IPC.SESSION_ARCHIVE, (_evt, raw) => {
    const input = ArchiveSessionSchema.parse(raw);
    SessionRepo.setArchived(input.id, input.archived);
    // Archiving puts the thread away: release its runtime too (same leak as
    // delete). Restoring re-binds lazily — the next send calls bindSession
    // with the fresh row, and bind rehydrates the persisted subagent state,
    // so unarchive → reopen → send just works.
    if (input.archived) runtimeManager.dispose(input.id);
    const session = SessionRepo.get(input.id);
    if (!session) throw new Error(`session not found after archive: ${input.id}`);
    broadcastSessionChanged(session);
    log.info(`session ${input.archived ? "archived" : "restored"}: ${input.id}`);
    return { session };
  });

  // Rename a session (persist a user-edited title).
  ipcMain.handle(IPC.SESSION_RENAME, (_evt, raw) => {
    const input = RenameSessionSchema.parse(raw);
    SessionRepo.updateTitle(input.id, input.title);
    const session = SessionRepo.get(input.id);
    if (!session) throw new Error(`session not found after rename: ${input.id}`);
    broadcastSessionChanged(session);
    log.info(`session renamed: ${input.id} -> "${input.title}"`);
    return { session };
  });

  // Pin/unpin a session. Pinned sessions LEAVE their project's active list
  // and render in the left bar's global pinned section above the project
  // tree (cross-project, most recent pin first). Mirrors the archive
  // handler's shape.
  ipcMain.handle(IPC.SESSION_PIN, (_evt, raw) => {
    const input = PinSessionSchema.parse(raw);
    SessionRepo.setPinned(input.id, input.pinned);
    const session = SessionRepo.get(input.id);
    if (!session) throw new Error(`session not found after pin: ${input.id}`);
    broadcastSessionChanged(session);
    log.info(`session ${input.pinned ? "pinned" : "unpinned"}: ${input.id}`);
    return { session };
  });

  // Replace a session's bookmark list (full-array write from the renderer).
  // The mutating renderer patches its cached row from the returned full
  // session; other clients only get the slim session.changed broadcast (the
  // desktop is single-window, so no other renderer holds the bookmark bucket).
  ipcMain.handle(IPC.SESSION_UPDATE_BOOKMARKS, (_evt, raw) => {
    const input = UpdateBookmarksSchema.parse(raw);
    // `title` is optional in the schema (pre-rename rows parse unchanged);
    // normalize absent → null so the stored domain type stays strict.
    const bookmarks = input.bookmarks.map((b) => ({ ...b, title: b.title ?? null }));
    SessionRepo.updateBookmarks(input.id, bookmarks);
    const session = SessionRepo.get(input.id);
    if (!session) throw new Error(`session not found after updateBookmarks: ${input.id}`);
    broadcastSessionChanged(session);
    return { session };
  });

  // All pinned sessions across projects — feeds the left bar's pinned section.
  ipcMain.handle(IPC.SESSION_LIST_PINNED, () => {
    return { sessions: SessionRepo.listPinnedSlim() };
  });

  // Full session row by id (heavy payloads included). Desktop rows already
  // carry the full payload everywhere; this channel exists for Api-shape
  // parity with the mobile RPC whitelist, where list responses are slimmed
  // (see toSlimSession in lib/sessionSync.ts) and the phone re-fetches the
  // full row on demand when a session is opened.
  ipcMain.handle(IPC.SESSION_GET, (_evt, raw) => {
    const input = SessionGetSchema.parse(raw);
    return logSlowIpcSync(
      IPC.SESSION_GET,
      () => ({ session: SessionRepo.get(input.sessionId) ?? null }),
      (out) => `found=${out.session ? 1 : 0}`,
    );
  });

  ipcMain.handle(IPC.SESSION_FORK, async (_evt, raw) => {
    const input = ForkSessionSchema.parse(raw);
    return forkSession(input);
  });

  ipcMain.handle(IPC.SESSION_CONTEXT_PREVIEW, (_evt, raw) => {
    const input = SessionContextPreviewSchema.parse(raw);
    return buildSessionContextPreview(input);
  });

  // Cross-project aggregate (stream sidebar's flat "全部项目" list). Same
  // paging contract as PROJECT_SESSIONS: default page 5, hasMore/total. The
  // optional scope filters make a scoped view's hasMore/total count ITS set
  // — without them the bottom "显示更多" button keeps the unfiltered
  // aggregate's count after a project switch.
  ipcMain.handle(IPC.SESSION_LIST_ALL, (_evt, raw) => {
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
    // Same piggyback as PROJECT_SESSIONS (stream sidebar loads).
    scheduleScan();
    return { sessions, hasMore, total };
  });
}
