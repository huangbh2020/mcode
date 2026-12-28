import type { IpcMain } from "electron";
import { logSlowIpcSync } from "@main/lib/perfLog.js";
import {
  IPC,
  StartSessionSchema,
  ListSideChatsSchema,
  InterruptSchema,
  StopTaskSchema,
  ClearSettledTasksSchema,
  StopServiceSchema,
  SaveGlobalAllowedToolsSchema,
  SaveTrustedBrowserDomainsSchema,
  ReviseConversationSchema,
  SessionMessagesSchema,
  SessionTurnFileBeforeSchema,
  SaveMessagesSchema,
  UpsertMessagesSchema,
  TruncateAndInsertMessagesSchema,
  GetSettingSchema,
  SetSettingSchema,
  GetManySettingsSchema,
  THEME_STYLE_SETTING_KEY,
  SKETCH_PALETTE_SETTING_KEY,
} from "@contracts/ipc";
import type {
  SaveMessagesInput,
  UpsertMessagesInput,
  TruncateAndInsertMessagesInput,
} from "@contracts/ipc";
import { SessionRepo, MessageRepo, SettingRepo } from "@main/store/repositories.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import {
  executeApprove,
  executeRespondPlanApproval,
  executeRespondQuestion,
  executeRewindTurn,
  executeSendTurn,
  executeUpdateSessionSettings,
} from "@main/claude/sessionActions.js";
import {
  getTrustedBrowserDomains,
  setTrustedBrowserDomains,
} from "@main/browser/domainGate.js";
import { providerRegistry } from "@main/providers/registry.js";
import { updateTitleBarOverlay } from "@main/window.js";
import { createOrReuseSession } from "@main/lib/sessionStart.js";

export function registerClaudeHandlers(ipcMain: IpcMain): void {
  // ── health check: is the default provider's binary functional? ──
  ipcMain.handle("claude:healthCheck", async () => {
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
  });

  ipcMain.handle(IPC.CLAUDE_START_SESSION, (_evt, raw) => {
    const input = StartSessionSchema.parse(raw);
    // Reuses the project's still-fresh "New session" row when one exists —
    // only creates a new row otherwise (see createOrReuseSession).
    const { session } = createOrReuseSession(input, "desktop");
    return { session };
  });

  // Hydrate the right-panel ask tab's list view: a main session's side
  // chats, newest first. Read-only, no schema beyond the parent id.
  ipcMain.handle(IPC.CLAUDE_LIST_SIDE_CHATS, (_evt, raw) => {
    const input = ListSideChatsSchema.parse(raw);
    return { sessions: SessionRepo.listSideByParent(input.parentSessionId) };
  });

  ipcMain.handle(IPC.CLAUDE_SEND_TURN, async (_evt, raw) => {
    return executeSendTurn(raw);
  });

  ipcMain.handle(IPC.CLAUDE_INTERRUPT, async (_evt, raw) => {
    const input = InterruptSchema.parse(raw);
    runtimeManager.interrupt(input.sessionId);
    SessionRepo.updateStatus(input.sessionId, "interrupted");
  });

  // ── Stop ONE running CLI task (a long-running bash command the agent
  //    started, listed in the bash-tasks roster) without aborting the turn.
  //    Backed by the SDK's `stop_task` control request; the roster update
  //    arrives via the bash-tasks.update event stream. ──
  ipcMain.handle(IPC.CLAUDE_STOP_TASK, async (_evt, raw) => {
    const input = StopTaskSchema.parse(raw);
    const stopped = await runtimeManager.stopTask(input.sessionId, input.taskId);
    if (!stopped) {
      throw new Error("没有正在运行的回合可承载该停止请求(no live turn for this session)");
    }
  });

  ipcMain.handle(IPC.CLAUDE_CLEAR_SETTLED_TASKS, async (_evt, raw) => {
    const input = ClearSettledTasksSchema.parse(raw);
    runtimeManager.clearSettledTasks(input.sessionId, input.kind);
  });

  ipcMain.handle(IPC.CLAUDE_APPROVE, async (_evt, raw) => {
    executeApprove(raw);
  });

  // ── Global always-allow tool list (settings editor「通用 → 工具自动允许」).
  //    Whole-list read/replace against the persisted allowlist; the
  //    ApprovalBridge is the single writer so approval-card "global" grants
  //    and manual edits can't clobber each other's in-memory state. ──
  ipcMain.handle(IPC.CLAUDE_LIST_GLOBAL_ALLOWED_TOOLS, async () => {
    return { tools: runtimeManager.getGlobalAllowedTools() };
  });

  ipcMain.handle(IPC.CLAUDE_SAVE_GLOBAL_ALLOWED_TOOLS, async (_evt, raw) => {
    const input = SaveGlobalAllowedToolsSchema.parse(raw);
    runtimeManager.setGlobalAllowedTools(input.tools);
  });

  // ── Browser trusted-domain list (settings editor「浏览器 → 受信任域名」).
  //    Same whole-list semantics as the tool allowlist above; the domain
  //    gate's store (main/browser/domainGate.ts) is the single writer. ──
  ipcMain.handle(IPC.CLAUDE_LIST_TRUSTED_BROWSER_DOMAINS, async () => {
    return { domains: getTrustedBrowserDomains() };
  });

  ipcMain.handle(IPC.CLAUDE_SAVE_TRUSTED_BROWSER_DOMAINS, async (_evt, raw) => {
    const input = SaveTrustedBrowserDomainsSchema.parse(raw);
    setTrustedBrowserDomains(input.domains);
  });

  ipcMain.handle(IPC.CLAUDE_RESPOND_QUESTION, async (_evt, raw) => {
    try {
      await executeRespondQuestion(raw);
    } catch {
      // Sentinel session/project missing already logged inside executeRespondQuestion.
    }
  });

  ipcMain.handle(IPC.CLAUDE_RESPOND_PLAN_APPROVAL, async (_evt, raw) => {
    executeRespondPlanApproval(raw);
  });

  ipcMain.handle(IPC.CLAUDE_REWIND_TURN, async (_evt, raw) => {
    return executeRewindTurn(raw);
  });

  // ── Conversation-level revision (edit / retract at a sent user message):
  //    transcript surgery + DB row surgery + session.revised broadcast, all
  //    in RuntimeManager. Throws (→ renderer toast) when the session is
  //    running, the provider lacks the capability, or the message's prompt
  //    row can't be located in the CLI transcript. ──
  ipcMain.handle(IPC.CLAUDE_REVISE_CONVERSATION, async (_evt, raw) => {
    const input = ReviseConversationSchema.parse(raw);
    return runtimeManager.reviseConversation(input.sessionId, input.messageId);
  });

  // ── Provider listing ──
  ipcMain.handle(IPC.PROVIDER_LIST, () => {
    const providers = providerRegistry.list().map((p) => ({
      id: p.id,
      displayName: p.displayName,
      capabilities: p.capabilities,
    }));
    return { providers };
  });

  // ── P2: message persistence ──
  ipcMain.handle(IPC.SESSION_SAVE_MESSAGES, (_evt, raw) => {
    const input = SaveMessagesSchema.parse(raw) as SaveMessagesInput;
    MessageRepo.replaceAll(input.sessionId, input.messages);
  });

  ipcMain.handle(IPC.SESSION_UPSERT_MESSAGES, (_evt, raw) => {
    const input = UpsertMessagesSchema.parse(raw) as UpsertMessagesInput;
    MessageRepo.upsertMany(input.messages);
  });

  ipcMain.handle(IPC.SESSION_TRUNCATE_AND_INSERT_MESSAGES, (_evt, raw) => {
    const input = TruncateAndInsertMessagesSchema.parse(raw) as TruncateAndInsertMessagesInput;
    MessageRepo.truncateFromAndInsert(
      input.sessionId,
      { createdAt: input.cursorCreatedAt, id: input.cursorId },
      input.messages,
    );
  });

  ipcMain.handle(IPC.SESSION_MESSAGES, (_evt, raw) => {
    const input = SessionMessagesSchema.parse(raw);
    return logSlowIpcSync(
      IPC.SESSION_MESSAGES,
      () => {
        const res = MessageRepo.listBySession(input.sessionId, {
          limit: input.limit,
          beforeCreatedAt: input.beforeCreatedAt,
          beforeId: input.beforeId,
          stripTurnFileBefore: input.stripTurnFileBefore,
        });
        return { messages: res.messages, hasMore: res.hasMore };
      },
      (out) => `rows=${out.messages.length} hasMore=${out.hasMore ? 1 : 0}`,
    );
  });

  ipcMain.handle(IPC.SESSION_TURN_FILE_BEFORE, (_evt, raw) => {
    const input = SessionTurnFileBeforeSchema.parse(raw);
    return logSlowIpcSync(
      IPC.SESSION_TURN_FILE_BEFORE,
      () => ({
        before: MessageRepo.getTurnFileBefore(
          input.sessionId,
          input.messageId,
          input.filePath,
        ),
      }),
      (out) => `hit=${out.before !== null ? 1 : 0}`,
    );
  });

  // ── Settings ──
  ipcMain.handle(IPC.SETTING_GET, (_evt, raw) => {
    const input = GetSettingSchema.parse(raw);
    return { value: SettingRepo.get(input.key) };
  });

  ipcMain.handle(IPC.SETTING_SET, (_evt, raw) => {
    const input = SetSettingSchema.parse(raw);
    SettingRepo.set(input.key, input.value);
    // The theme STYLE repaints native chrome accents (win/linux title-bar
    // overlay) that only main can reach — the renderer's .sketch class does
    // nothing for them. Refresh on flip; every other key has no main-side
    // visual. Best-effort: before the window exists (or on macOS, where
    // updateTitleBarOverlay no-ops) this is a harmless no-op.
    if (input.key === THEME_STYLE_SETTING_KEY || input.key === SKETCH_PALETTE_SETTING_KEY) {
      try {
        updateTitleBarOverlay();
      } catch {
        // Window not created yet — initTheme's startup sync covers it.
      }
    }
  });

  ipcMain.handle(IPC.SETTING_GET_MANY, (_evt, raw) => {
    const input = GetManySettingsSchema.parse(raw);
    return SettingRepo.getMany(input.keys);
  });

  ipcMain.handle(IPC.SESSION_UPDATE_SETTINGS, (_evt, raw) => {
    executeUpdateSessionSettings(raw);
  });
}
