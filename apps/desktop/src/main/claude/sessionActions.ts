/**
 * sessionActions — single source of truth for core session/turn mutations
 * shared between the desktop Electron IPC (`ipc/claude.ts`) and the mobile
 * HTTP RPC (`mobile/mobileRpc.ts`).
 *
 * Keeping one implementation eliminates behavioral drift between desktop and
 * phone (worktree cwd materialization, `grantDomain` forwarding, `latest`
 * rewind flag, `envMode`/`wtStyle`/`projectId` session settings, etc.).
 */
import {
  SendTurnSchema,
  ApproveSchema,
  RespondQuestionSchema,
  RespondPlanApprovalSchema,
  RewindTurnSchema,
  UpdateSessionSettingsSchema,
} from "@contracts/ipc";
import type { BotWorkerCapability } from "@contracts/bot";
import type { Session } from "@contracts/session";
import type { TurnReplyQuote } from "@contracts/runtime";
import type { PluginMentionRef } from "@contracts/pluginApp";
import type { UserInputAnswers } from "@contracts/provider";
import { SessionRepo, ProjectRepo, MessageRepo } from "@main/store/repositories.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import { broadcastSessionChanged } from "@main/lib/sessionSync.js";
import { invalidateUsageStats } from "@main/lib/usageStats.js";
import { resolveSessionCwd } from "@main/lib/sessionCwd.js";
import { generateSessionTitle } from "@main/ipc/titleGen.js";
import { log } from "@main/lib/logger.js";

export class SessionActionError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function executeSendTurn(
  raw: unknown,
  sourceLabel?: string,
  extras?: {
    replyTo?: TurnReplyQuote[];
    activePluginToolKeys?: string[];
    pluginMentions?: PluginMentionRef[];
    preserveLastTurnPluginMentions?: boolean;
    workerCapabilities?: readonly BotWorkerCapability[];
  },
): Promise<{ session: Session }> {
  const input = SendTurnSchema.parse(raw);
  const session = SessionRepo.get(input.sessionId);
  if (!session) throw new SessionActionError(`session not found: ${input.sessionId}`, 404);
  const project = ProjectRepo.get(session.projectId);
  if (!project) {
    throw new SessionActionError(`project not found for session ${input.sessionId}`, 500);
  }

  let updated = session;
  const titlePlaceholder = session.kind === "side" ? "Quick ask" : "New session";
  // Bot home/delegated/channel contacts keep their contact name as the permanent
  // conversation title; secondary user-opened Bot chat tabs ("chat") auto-title
  // like regular sessions on the first message.
  const isAutoTitleable = session.kind !== "bot" || session.botRole === "chat";
  const isFirstMessage =
    isAutoTitleable &&
    session.title === titlePlaceholder &&
    input.prompt.trim().length > 0;
  if (isFirstMessage) {
    const trimmed = input.prompt.trim();
    const title = trimmed.slice(0, 40) + (trimmed.length > 40 ? "…" : "");
    SessionRepo.updateTitle(session.id, title);
    updated = { ...session, title };
    if (session.kind !== "side") {
      broadcastSessionChanged(updated);
    }
  }

  if (input.model !== undefined) updated = { ...updated, model: input.model };
  if (input.effort !== undefined) updated = { ...updated, effort: input.effort };
  if (input.permissionMode !== undefined) updated = { ...updated, permissionMode: input.permissionMode };
  if (input.customModelId !== undefined) updated = { ...updated, customModelId: input.customModelId };
  if (input.antigravityAccountId !== undefined) updated = { ...updated, antigravityAccountId: input.antigravityAccountId };
  if (input.providerId !== undefined) updated = { ...updated, providerId: input.providerId };

  SessionRepo.updateStatus(session.id, "running");
  const cwd = await resolveSessionCwd(updated, project);
  if (updated.envMode === "worktree" && !updated.worktreePath) {
    const fresh = SessionRepo.get(session.id);
    if (fresh?.worktreePath) {
      updated = { ...updated, worktreePath: fresh.worktreePath };
    }
  }
  runtimeManager.bindSession(updated);
  const pluginMentions = extras?.pluginMentions ?? input.pluginMentions;
  const preserveLastTurnPluginMentions =
    extras?.preserveLastTurnPluginMentions ?? (sourceLabel === "bot-wakeup" ? true : undefined);
  await runtimeManager.sendTurn(updated, {
    prompt: input.prompt,
    cwd,
    skills: input.skills,
    images: input.images,
    referencedSessions: input.referencedSessions,
    pluginMentions,
    ...(extras?.activePluginToolKeys && extras.activePluginToolKeys.length > 0
      ? { activePluginToolKeys: extras.activePluginToolKeys }
      : {}),
    ...(preserveLastTurnPluginMentions ? { preserveLastTurnPluginMentions } : {}),
    ...(extras?.workerCapabilities && extras.workerCapabilities.length > 0
      ? { workerCapabilities: extras.workerCapabilities }
      : {}),
    userMessage: input.userMessage,
    ...(extras?.replyTo && extras.replyTo.length > 0 ? { replyTo: extras.replyTo } : {}),
  });

  if (isFirstMessage) {
    void generateSessionTitle(updated, input.prompt).catch((err) =>
      log.warn(
        `${sourceLabel ? `${sourceLabel}: ` : ""}title generation failed for ${session.id}: ${(err as Error).message}`,
      ),
    );
  }

  return { session: updated };
}

export function executeApprove(raw: unknown): boolean {
  const input = ApproveSchema.parse(raw);
  const resolved = runtimeManager.resolveApproval(
    input.requestId,
    input.granted,
    input.granted ? undefined : "Denied by user",
    input.always,
    input.alwaysScope,
    input.grantDomain,
    input.grantDesktopApp,
  );
  if (!resolved) {
    log.warn(`approval: no pending request for id ${input.requestId}`);
  }
  return resolved;
}

export async function executeRespondQuestion(raw: unknown): Promise<boolean> {
  const input = RespondQuestionSchema.parse(raw);

  if (input.dismissed) {
    if (input.requestId.startsWith("sentinel_")) {
      runtimeManager.notifyRequestResolved(input.sessionId, input.requestId, "question");
      return true;
    }
    const resolved = runtimeManager.dismissUserInput(input.requestId);
    if (!resolved) {
      log.warn(`respondQuestion(dismiss): no pending request for id ${input.requestId}`);
    }
    return resolved;
  }

  if (input.requestId.startsWith("sentinel_")) {
    runtimeManager.notifyRequestResolved(input.sessionId, input.requestId, "question");
    const session = SessionRepo.get(input.sessionId);
    if (!session) {
      log.warn(`respondQuestion(sentinel): session not found ${input.sessionId}`);
      throw new SessionActionError(`session not found: ${input.sessionId}`, 404);
    }
    const project = ProjectRepo.get(session.projectId);
    if (!project) {
      log.warn(`respondQuestion(sentinel): project not found for session ${input.sessionId}`);
      throw new SessionActionError(`project not found for session ${input.sessionId}`, 500);
    }
    const prompt = composeSentinelAnswerPrompt(input.answers);
    if (prompt) {
      SessionRepo.updateStatus(session.id, "running");
      runtimeManager.bindSession(session);
      await runtimeManager.sendTurn(session, {
        prompt,
        cwd: session.worktreePath ?? project.path,
      });
    }
    return true;
  }

  const resolved = runtimeManager.resolveUserInput(input.requestId, input.answers);
  if (!resolved) {
    log.warn(`respondQuestion: no pending request for id ${input.requestId}`);
  }
  return resolved;
}

export function executeRespondPlanApproval(raw: unknown): boolean {
  const input = RespondPlanApprovalSchema.parse(raw);
  const resolved = runtimeManager.resolvePlanApproval(input.requestId, {
    approved: input.approved,
    editedPlan: input.editedPlan,
    reason: input.reason,
    feedback: input.feedback,
  });
  if (!resolved) {
    log.warn(`respondPlanApproval: no pending request for id ${input.requestId}`);
  }
  return resolved;
}

export async function executeRewindTurn(raw: unknown): Promise<{ restored: string[] }> {
  const input = RewindTurnSchema.parse(raw);
  const restored = await runtimeManager.rewindTurn(
    input.sessionId,
    input.files,
    input.targetFiles,
    input.latest ?? false,
  );
  return { restored };
}

export function executeUpdateSessionSettings(raw: unknown): void {
  const input = UpdateSessionSettingsSchema.parse(raw);
  if (input.projectId !== undefined) {
    const sess = SessionRepo.get(input.sessionId);
    if (!sess) throw new SessionActionError(`updateSettings: unknown session ${input.sessionId}`, 404);
    const target = ProjectRepo.get(input.projectId);
    if (!target || target.archived) {
      throw new SessionActionError("updateSettings: move target project missing or archived", 400);
    }
    if (sess.worktreePath) {
      throw new SessionActionError("updateSettings: session already materialized in a worktree", 409);
    }
    if (MessageRepo.hasAny(input.sessionId)) {
      throw new SessionActionError("updateSettings: session already has messages", 409);
    }
    if (sess.projectId !== input.projectId) {
      SessionRepo.updateSettings(input.sessionId, { projectId: input.projectId });
    }
  }
  const prevSess = input.providerId !== undefined ? SessionRepo.get(input.sessionId) : null;
  if (prevSess && prevSess.providerId !== input.providerId) {
    // Dispose while SQLite still holds the OLD providerId so the old transport
    // closes cleanly, then clear the foreign provider's session id and snapshot.
    runtimeManager.dispose(input.sessionId);
    SessionRepo.updateClaudeSessionId(input.sessionId, null);
    SessionRepo.updateSnapshot(input.sessionId, null);
  }
  SessionRepo.updateSettings(input.sessionId, {
    model: input.model,
    effort: input.effort,
    permissionMode: input.permissionMode,
    customModelId: input.customModelId,
    antigravityAccountId: input.antigravityAccountId,
    providerId: input.providerId,
    envMode: input.envMode,
    wtStyle: input.wtStyle,
  });
  if (
    input.antigravityAccountId !== undefined ||
    input.customModelId !== undefined ||
    input.providerId !== undefined
  ) {
    invalidateUsageStats();
  }
  if (input.permissionMode) {
    runtimeManager.setPermissionMode(input.sessionId, input.permissionMode);
  }
  const updated = SessionRepo.get(input.sessionId);
  if (updated) broadcastSessionChanged(updated);
}

function composeSentinelAnswerPrompt(answers: UserInputAnswers): string {
  const lines: string[] = ["(Answers to your previous question:)"];
  for (const [question, answer] of Object.entries(answers)) {
    if (answer == null) continue;
    const value = Array.isArray(answer) ? answer.join(", ") : answer;
    lines.push(`${question}\n→ ${value}`);
  }
  return lines.join("\n\n");
}
