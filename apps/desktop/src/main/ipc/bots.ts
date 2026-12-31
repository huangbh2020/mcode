/**
 * IPC handlers for Bot management (`bot:*` channels).
 * Every input is validated against its `@contracts/bot` zod schema before acting.
 */
import type { IpcMain } from "electron";
import { IPC } from "@contracts/ipc";
import {
  BotBlocklistRemoveSchema,
  BotBuiltinLoopConfigureSchema,
  BotBuiltinLoopRunNowSchema,
  BotChannelActionSchema,
  BotChannelDeleteSchema,
  BotChannelPairCodeCreateSchema,
  BotChannelSaveSchema,
  BotChannelToggleSchema,
  BotContextPreviewSchema,
  BotCreateSchema,
  BotDelegationStopSchema,
  BotDeleteSchema,
  BotIdSchema,
  BotItemAnswerSchema,
  BotItemDeleteSchema,
  BotItemSetStatusSchema,
  BotItemsListSchema,
  BotListSessionsSchema,
  BotMemberAddSchema,
  BotMemberRemoveSchema,
  BotMemorySnapshotGetSchema,
  BotMemoryTopicReadSchema,
  BotMemoryTopicSaveSchema,
  BotPinSchema,
  BotReorderSchema,
  BotRestoreMemorySchema,
  BotResetContextSchema,
  BotRoutineActionSchema,
  BotRoutineToggleSchema,
  BotRoutineUpsertSchema,
  BotSaveHomeFileSchema,
  BotStartChatSchema,
  BotSwitchSessionProviderSchema,
  BotUpdateSchema,
  BotWorkerStopSchema,
} from "@contracts/bot";
import { botManager } from "@main/bots/BotManager.js";
import { botItemService } from "@main/bots/botItemService.js";
import { botChannelManager } from "@main/bots/channels/BotChannelManager.js";
import {
  configureBuiltinBotLoop,
  deleteBotRoutine,
  listBotRoutines,
  runBotRoutineNow,
  runBuiltinBotLoopNow,
  toggleBotRoutine,
  upsertBotRoutine,
} from "@main/bots/botRoutineService.js";
import {
  startSoulBootstrapSession,
  stopBotWorker,
  wakeBotSession,
} from "@main/bots/botWorkerDispatcher.js";
import {
  listAllDelegationsForBot,
  stopBotDelegation,
} from "@main/bots/botDelegationDispatcher.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import { log } from "@main/lib/logger.js";

export function registerBotsHandlers(ipcMain: IpcMain): void {
  // Wrap every `bot:*` handler with lightweight >20ms timing logs without
  // serializing payloads.
  const registerPerf = (
    channel: string,
    fn: (e: Electron.IpcMainInvokeEvent, raw: unknown) => unknown,
  ) => {
    ipcMain.handle(channel, (e, raw) => {
      const t0 = performance.now();
      const result = fn(e, raw);
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        return (result as Promise<unknown>).then(
          (val) => {
            const dt = performance.now() - t0;
            if (dt >= 20) log.info(`perf: ipc ${channel} ${dt.toFixed(1)}ms`);
            return val;
          },
          (err) => {
            const dt = performance.now() - t0;
            if (dt >= 20) log.info(`perf: ipc ${channel} ${dt.toFixed(1)}ms err`);
            throw err;
          },
        );
      }
      const dt = performance.now() - t0;
      if (dt >= 20) log.info(`perf: ipc ${channel} ${dt.toFixed(1)}ms`);
      return result;
    });
  };
  registerPerf(IPC.BOT_LIST, () => botManager.list());

  ipcMain.handle(IPC.BOT_GET, (_e, raw: unknown) => {
    const { id } = BotIdSchema.parse(raw);
    return { bot: botManager.get(id) };
  });

  ipcMain.handle(IPC.BOT_TEMPLATES, () => ({ templates: botManager.templates() }));

  ipcMain.handle(IPC.BOT_CREATE, async (_e, raw: unknown) => {
    const input = BotCreateSchema.parse(raw);
    return botManager.create(input);
  });

  ipcMain.handle(IPC.BOT_UPDATE, async (_e, raw: unknown) => {
    const input = BotUpdateSchema.parse(raw);
    const bot = await botManager.update(input, {
      isRunning: (sessionId) => runtimeManager.runningSessionIds().includes(sessionId),
      disposeSession: (sessionId) => runtimeManager.dispose(sessionId),
    });
    return { bot };
  });

  ipcMain.handle(IPC.BOT_DELETE, async (_e, raw: unknown) => {
    const input = BotDeleteSchema.parse(raw);
    return botManager.delete(input, (sessionId) => runtimeManager.dispose(sessionId));
  });

  ipcMain.handle(IPC.BOT_PIN, (_e, raw: unknown) => {
    const { id, pinned } = BotPinSchema.parse(raw);
    return { bot: botManager.setPinned(id, pinned) };
  });

  ipcMain.handle(IPC.BOT_REORDER, (_e, raw: unknown) => {
    const { orderedIds } = BotReorderSchema.parse(raw);
    botManager.reorder(orderedIds);
    return { ok: true as const };
  });

  registerPerf(IPC.BOT_READ_HOME_FILES, async (_e, raw: unknown) => {
    const { id } = BotIdSchema.parse(raw);
    return botManager.readHomeFiles(id);
  });

  registerPerf(IPC.BOT_SAVE_HOME_FILE, async (_e, raw: unknown) => {
    const { id, file, content } = BotSaveHomeFileSchema.parse(raw);
    return botManager.saveHomeFile(id, file, content);
  });

  registerPerf(IPC.BOT_RESTORE_MEMORY, async (_e, raw: unknown) => {
    const { id, snapshotId } = BotRestoreMemorySchema.parse(raw);
    return botManager.restoreMemory(id, snapshotId);
  });

  registerPerf(IPC.BOT_OPEN_HOME_CHAT, async (_e, raw: unknown) => {
    const { id } = BotIdSchema.parse(raw);
    return botManager.openHomeChat(id);
  });

  registerPerf(IPC.BOT_BOOTSTRAP_SOUL, async (_e, raw: unknown) => {
    const { id } = BotIdSchema.parse(raw);
    return botManager.bootstrapSoul(id, {
      isRunning: (sessionId) => runtimeManager.runningSessionIds().includes(sessionId),
      startInitSession: (bot, homeSession, homeDir) =>
        startSoulBootstrapSession(bot, homeSession, homeDir),
    });
  });

  registerPerf(IPC.BOT_START_CHAT, async (_e, raw: unknown) => {
    const { id, title } = BotStartChatSchema.parse(raw);
    return botManager.startChat(id, title);
  });

  registerPerf(IPC.BOT_LIST_SESSIONS, (_e, raw: unknown) => {
    const { id, includeWorkers, includeArchived } = BotListSessionsSchema.parse(raw);
    return { sessions: botManager.listSessions(id, includeWorkers ?? true, includeArchived ?? false) };
  });

  registerPerf(IPC.BOT_ITEMS_LIST, (_e, raw: unknown) => {
    const { botId } = BotItemsListSchema.parse(raw);
    botItemService.markStaleItems(botId);
    return { items: botItemService.list(botId) };
  });

  registerPerf(IPC.BOT_ITEMS_COUNTS, () => ({
    counts: botItemService.needsYouCounts(),
  }));

  registerPerf(IPC.BOT_ITEMS_SUMMARIES, () => botItemService.needsYouSummaries());

  ipcMain.handle(IPC.BOT_ITEM_ANSWER, async (_e, raw: unknown) => {
    const input = BotItemAnswerSchema.parse(raw);
    const { item, wakePrompt } = botItemService.recordOwnerAnswer(
      input.botId,
      input.itemId,
      input.answers,
      input.comment,
    );
    void wakeBotSession(item.sourceSessionId, wakePrompt);
    return { item };
  });

  ipcMain.handle(IPC.BOT_ITEM_SET_STATUS, (_e, raw: unknown) => {
    const input = BotItemSetStatusSchema.parse(raw);
    const item = botItemService.setStatus(input.botId, input.itemId, input.status, input.note);
    return { item };
  });

  ipcMain.handle(IPC.BOT_ITEM_DELETE, (_e, raw: unknown) => {
    const input = BotItemDeleteSchema.parse(raw);
    botItemService.delete(input.botId, input.itemId);
    return { ok: true as const };
  });

  ipcMain.handle(IPC.BOT_WORKER_STOP, (_e, raw: unknown) => {
    const input = BotWorkerStopSchema.parse(raw);
    stopBotWorker(input.botId, input.workerSessionId);
    return { ok: true as const };
  });

  ipcMain.handle(IPC.BOT_DELEGATION_STOP, (_e, raw: unknown) => {
    const input = BotDelegationStopSchema.parse(raw);
    stopBotDelegation(input.botId, input.delegationSessionId);
    return { ok: true as const };
  });

  ipcMain.handle(IPC.BOT_RESET_CONTEXT, async (_e, raw: unknown) => {
    const input = BotResetContextSchema.parse(raw);
    return botManager.resetContext(input, {
      isRunning: (sessionId) => runtimeManager.runningSessionIds().includes(sessionId),
      disposeSession: (sessionId) => runtimeManager.dispose(sessionId),
    });
  });

  ipcMain.handle(IPC.BOT_SWITCH_SESSION_PROVIDER, async (_e, raw: unknown) => {
    const input = BotSwitchSessionProviderSchema.parse(raw);
    return botManager.switchSessionProvider(input, {
      isRunning: (sessionId) => runtimeManager.runningSessionIds().includes(sessionId),
      disposeSession: (sessionId) => runtimeManager.dispose(sessionId),
    });
  });

  ipcMain.handle(IPC.BOT_GET_MEMORY_SNAPSHOT, async (_e, raw: unknown) => {
    const { id, snapshotId } = BotMemorySnapshotGetSchema.parse(raw);
    return botManager.getMemorySnapshotDetail(id, snapshotId);
  });

  ipcMain.handle(IPC.BOT_READ_MEMORY_TOPIC, async (_e, raw: unknown) => {
    const { id, fileName } = BotMemoryTopicReadSchema.parse(raw);
    return botManager.readMemoryTopic(id, fileName);
  });

  ipcMain.handle(IPC.BOT_SAVE_MEMORY_TOPIC, async (_e, raw: unknown) => {
    const { id, fileName, content } = BotMemoryTopicSaveSchema.parse(raw);
    return botManager.saveMemoryTopic(id, fileName, content);
  });

  ipcMain.handle(IPC.BOT_LIST_BLOCKLIST, async (_e, raw: unknown) => {
    const { id } = BotIdSchema.parse(raw);
    return { facts: await botManager.listForgottenFacts(id) };
  });

  ipcMain.handle(IPC.BOT_REMOVE_BLOCKLIST, async (_e, raw: unknown) => {
    const { id, hash } = BotBlocklistRemoveSchema.parse(raw);
    return botManager.removeForgottenFact(id, hash);
  });

  registerPerf(IPC.BOT_LIST_SKILLS, async (_e, raw: unknown) => {
    const { id } = BotIdSchema.parse(raw);
    return { skills: await botManager.listSkills(id) };
  });

  registerPerf(IPC.BOT_LIST_GUARD_AUDIT, async (_e, raw: unknown) => {
    const { id } = BotIdSchema.parse(raw);
    return { entries: await botManager.listGuardAudit(id) };
  });

  registerPerf(IPC.BOT_PREVIEW_CONTEXT, async (_e, raw: unknown) => {
    const { id } = BotContextPreviewSchema.parse(raw);
    return botManager.previewContext(id);
  });

  registerPerf(IPC.BOT_LIST_DELEGATIONS, (_e, raw: unknown) => {
    const { id } = BotIdSchema.parse(raw);
    return { delegations: listAllDelegationsForBot(id) };
  });

  // Phase 3: External IM Channels & Allowlist
  ipcMain.handle(IPC.BOT_LIST_CHANNELS, (_e, raw: unknown) => {
    const { id } = BotIdSchema.parse(raw);
    return botChannelManager.listChannels(id);
  });

  ipcMain.handle(IPC.BOT_SAVE_CHANNEL, (_e, raw: unknown) => {
    const input = BotChannelSaveSchema.parse(raw);
    return botChannelManager.saveChannel(input);
  });

  ipcMain.handle(IPC.BOT_DELETE_CHANNEL, (_e, raw: unknown) => {
    const { botId, channelId } = BotChannelDeleteSchema.parse(raw);
    return botChannelManager.deleteChannel(botId, channelId);
  });

  ipcMain.handle(IPC.BOT_TOGGLE_CHANNEL, (_e, raw: unknown) => {
    const { botId, channelId, enabled } = BotChannelToggleSchema.parse(raw);
    return botChannelManager.toggleChannel(botId, channelId, enabled);
  });

  ipcMain.handle(IPC.BOT_RECONNECT_CHANNEL, (_e, raw: unknown) => {
    const { botId, channelId } = BotChannelActionSchema.parse(raw);
    return botChannelManager.reconnectChannel(botId, channelId);
  });

  ipcMain.handle(IPC.BOT_TEST_CHANNEL, async (_e, raw: unknown) => {
    const { botId, channelId } = BotChannelActionSchema.parse(raw);
    return botChannelManager.testChannel(botId, channelId);
  });

  ipcMain.handle(IPC.BOT_CREATE_CHANNEL_PAIR_CODE, (_e, raw: unknown) => {
    const { botId, channelId } = BotChannelPairCodeCreateSchema.parse(raw);
    return botChannelManager.createPairingCode(botId, channelId);
  });

  ipcMain.handle(IPC.BOT_ADD_MEMBER, (_e, raw: unknown) => {
    const input = BotMemberAddSchema.parse(raw);
    return botChannelManager.addMember(input);
  });

  ipcMain.handle(IPC.BOT_REMOVE_MEMBER, (_e, raw: unknown) => {
    const input = BotMemberRemoveSchema.parse(raw);
    return botChannelManager.removeMember(input);
  });

  // Phase 4: Proactive Bot Routines & Built-in Loops
  ipcMain.handle(IPC.BOT_LIST_ROUTINES, (_e, raw: unknown) => {
    const { id } = BotIdSchema.parse(raw);
    return { routines: listBotRoutines(id) };
  });

  ipcMain.handle(IPC.BOT_UPSERT_ROUTINE, (_e, raw: unknown) => {
    const input = BotRoutineUpsertSchema.parse(raw);
    return { routine: upsertBotRoutine(input) };
  });

  ipcMain.handle(IPC.BOT_TOGGLE_ROUTINE, (_e, raw: unknown) => {
    const { botId, routineId, enabled } = BotRoutineToggleSchema.parse(raw);
    return { routine: toggleBotRoutine(botId, routineId, enabled) };
  });

  ipcMain.handle(IPC.BOT_RUN_ROUTINE_NOW, async (_e, raw: unknown) => {
    const { botId, routineId } = BotRoutineActionSchema.parse(raw);
    return runBotRoutineNow(botId, routineId);
  });

  ipcMain.handle(IPC.BOT_DELETE_ROUTINE, (_e, raw: unknown) => {
    const { botId, routineId } = BotRoutineActionSchema.parse(raw);
    return deleteBotRoutine(botId, routineId);
  });

  ipcMain.handle(IPC.BOT_CONFIGURE_BUILTIN_LOOP, (_e, raw: unknown) => {
    const input = BotBuiltinLoopConfigureSchema.parse(raw);
    return configureBuiltinBotLoop(input);
  });

  ipcMain.handle(IPC.BOT_RUN_BUILTIN_LOOP_NOW, async (_e, raw: unknown) => {
    const { botId, kind } = BotBuiltinLoopRunNowSchema.parse(raw);
    return runBuiltinBotLoopNow(botId, kind);
  });
}
