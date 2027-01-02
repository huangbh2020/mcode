/**
 * mobileBotRpc — complete Bot RPC whitelist for remote/mobile clients (`bot:*`).
 *
 * Mirrors `apps/desktop/src/main/ipc/bots.ts` 1:1: every channel validates its
 * payload against the same `@contracts/bot` zod schema and invokes the exact
 * same main-process Bot services (`botManager`, `botItemService`,
 * `botChannelManager`, `botRoutineService`, `botWorkerDispatcher`,
 * `botDelegationDispatcher`).
 *
 * Registered into the mobile RPC table via {@link registerMobileBotRpc} during
 * `startMobileServer()` so both paired phone browsers and independent remote
 * desktop windows share identical Bot capabilities.
 */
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
import { registerMobileRpcHandlers, type RpcHandler } from "@main/mobile/mobileRpc.js";

/** Every `bot:*` RPC channel exposed over Remote HTTP RPC (excludes push `bot:event`). */
export const MOBILE_BOT_RPC_HANDLERS: Record<string, RpcHandler> = {
  [IPC.BOT_LIST]: () => botManager.list(),

  [IPC.BOT_GET]: (raw) => {
    const { id } = BotIdSchema.parse(raw);
    return { bot: botManager.get(id) };
  },

  [IPC.BOT_TEMPLATES]: () => ({ templates: botManager.templates() }),

  [IPC.BOT_CREATE]: async (raw) => {
    const input = BotCreateSchema.parse(raw);
    return botManager.create(input);
  },

  [IPC.BOT_UPDATE]: async (raw) => {
    const input = BotUpdateSchema.parse(raw);
    const bot = await botManager.update(input, {
      isRunning: (sessionId) => runtimeManager.runningSessionIds().includes(sessionId),
      disposeSession: (sessionId) => runtimeManager.dispose(sessionId),
    });
    return { bot };
  },

  [IPC.BOT_DELETE]: async (raw) => {
    const input = BotDeleteSchema.parse(raw);
    return botManager.delete(input, (sessionId) => runtimeManager.dispose(sessionId));
  },

  [IPC.BOT_PIN]: (raw) => {
    const { id, pinned } = BotPinSchema.parse(raw);
    return { bot: botManager.setPinned(id, pinned) };
  },

  [IPC.BOT_REORDER]: (raw) => {
    const { orderedIds } = BotReorderSchema.parse(raw);
    botManager.reorder(orderedIds);
    return { ok: true as const };
  },

  [IPC.BOT_READ_HOME_FILES]: async (raw) => {
    const { id } = BotIdSchema.parse(raw);
    return botManager.readHomeFiles(id);
  },

  [IPC.BOT_SAVE_HOME_FILE]: async (raw) => {
    const { id, file, content } = BotSaveHomeFileSchema.parse(raw);
    return botManager.saveHomeFile(id, file, content);
  },

  [IPC.BOT_RESTORE_MEMORY]: async (raw) => {
    const { id, snapshotId } = BotRestoreMemorySchema.parse(raw);
    return botManager.restoreMemory(id, snapshotId);
  },

  [IPC.BOT_OPEN_HOME_CHAT]: async (raw) => {
    const { id } = BotIdSchema.parse(raw);
    return botManager.openHomeChat(id);
  },

  [IPC.BOT_BOOTSTRAP_SOUL]: async (raw) => {
    const { id } = BotIdSchema.parse(raw);
    return botManager.bootstrapSoul(id, {
      isRunning: (sessionId) => runtimeManager.runningSessionIds().includes(sessionId),
      startInitSession: (bot, homeSession, homeDir) =>
        startSoulBootstrapSession(bot, homeSession, homeDir),
    });
  },

  [IPC.BOT_START_CHAT]: async (raw) => {
    const { id, title } = BotStartChatSchema.parse(raw);
    return botManager.startChat(id, title);
  },

  [IPC.BOT_LIST_SESSIONS]: (raw) => {
    const { id, includeWorkers, includeArchived } = BotListSessionsSchema.parse(raw);
    return { sessions: botManager.listSessions(id, includeWorkers ?? true, includeArchived ?? false) };
  },

  [IPC.BOT_ITEMS_LIST]: (raw) => {
    const { botId } = BotItemsListSchema.parse(raw);
    botItemService.markStaleItems(botId);
    return { items: botItemService.list(botId) };
  },

  [IPC.BOT_ITEMS_COUNTS]: () => ({
    counts: botItemService.needsYouCounts(),
  }),

  [IPC.BOT_ITEMS_SUMMARIES]: () => botItemService.needsYouSummaries(),

  [IPC.BOT_ITEM_ANSWER]: async (raw) => {
    const input = BotItemAnswerSchema.parse(raw);
    const { item, wakePrompt } = botItemService.recordOwnerAnswer(
      input.botId,
      input.itemId,
      input.answers,
      input.comment,
    );
    void wakeBotSession(item.sourceSessionId, wakePrompt);
    return { item };
  },

  [IPC.BOT_ITEM_SET_STATUS]: (raw) => {
    const input = BotItemSetStatusSchema.parse(raw);
    const item = botItemService.setStatus(input.botId, input.itemId, input.status, input.note);
    return { item };
  },

  [IPC.BOT_ITEM_DELETE]: (raw) => {
    const input = BotItemDeleteSchema.parse(raw);
    botItemService.delete(input.botId, input.itemId);
    return { ok: true as const };
  },

  [IPC.BOT_WORKER_STOP]: (raw) => {
    const input = BotWorkerStopSchema.parse(raw);
    stopBotWorker(input.botId, input.workerSessionId);
    return { ok: true as const };
  },

  [IPC.BOT_DELEGATION_STOP]: (raw) => {
    const input = BotDelegationStopSchema.parse(raw);
    stopBotDelegation(input.botId, input.delegationSessionId);
    return { ok: true as const };
  },

  [IPC.BOT_RESET_CONTEXT]: async (raw) => {
    const input = BotResetContextSchema.parse(raw);
    return botManager.resetContext(input, {
      isRunning: (sessionId) => runtimeManager.runningSessionIds().includes(sessionId),
      disposeSession: (sessionId) => runtimeManager.dispose(sessionId),
    });
  },

  [IPC.BOT_SWITCH_SESSION_PROVIDER]: async (raw) => {
    const input = BotSwitchSessionProviderSchema.parse(raw);
    return botManager.switchSessionProvider(input, {
      isRunning: (sessionId) => runtimeManager.runningSessionIds().includes(sessionId),
      disposeSession: (sessionId) => runtimeManager.dispose(sessionId),
    });
  },

  [IPC.BOT_GET_MEMORY_SNAPSHOT]: async (raw) => {
    const { id, snapshotId } = BotMemorySnapshotGetSchema.parse(raw);
    return botManager.getMemorySnapshotDetail(id, snapshotId);
  },

  [IPC.BOT_READ_MEMORY_TOPIC]: async (raw) => {
    const { id, fileName } = BotMemoryTopicReadSchema.parse(raw);
    return botManager.readMemoryTopic(id, fileName);
  },

  [IPC.BOT_SAVE_MEMORY_TOPIC]: async (raw) => {
    const { id, fileName, content } = BotMemoryTopicSaveSchema.parse(raw);
    return botManager.saveMemoryTopic(id, fileName, content);
  },

  [IPC.BOT_LIST_BLOCKLIST]: async (raw) => {
    const { id } = BotIdSchema.parse(raw);
    return { facts: await botManager.listForgottenFacts(id) };
  },

  [IPC.BOT_REMOVE_BLOCKLIST]: async (raw) => {
    const { id, hash } = BotBlocklistRemoveSchema.parse(raw);
    return botManager.removeForgottenFact(id, hash);
  },

  [IPC.BOT_LIST_SKILLS]: async (raw) => {
    const { id } = BotIdSchema.parse(raw);
    return { skills: await botManager.listSkills(id) };
  },

  [IPC.BOT_LIST_GUARD_AUDIT]: async (raw) => {
    const { id } = BotIdSchema.parse(raw);
    return { entries: await botManager.listGuardAudit(id) };
  },

  [IPC.BOT_PREVIEW_CONTEXT]: async (raw) => {
    const { id } = BotContextPreviewSchema.parse(raw);
    return botManager.previewContext(id);
  },

  [IPC.BOT_LIST_DELEGATIONS]: (raw) => {
    const { id } = BotIdSchema.parse(raw);
    return { delegations: listAllDelegationsForBot(id) };
  },

  // Phase 3: External IM Channels & Allowlist
  [IPC.BOT_LIST_CHANNELS]: (raw) => {
    const { id } = BotIdSchema.parse(raw);
    return botChannelManager.listChannels(id);
  },

  [IPC.BOT_SAVE_CHANNEL]: (raw) => {
    const input = BotChannelSaveSchema.parse(raw);
    return botChannelManager.saveChannel(input);
  },

  [IPC.BOT_DELETE_CHANNEL]: (raw) => {
    const { botId, channelId } = BotChannelDeleteSchema.parse(raw);
    return botChannelManager.deleteChannel(botId, channelId);
  },

  [IPC.BOT_TOGGLE_CHANNEL]: (raw) => {
    const { botId, channelId, enabled } = BotChannelToggleSchema.parse(raw);
    return botChannelManager.toggleChannel(botId, channelId, enabled);
  },

  [IPC.BOT_RECONNECT_CHANNEL]: (raw) => {
    const { botId, channelId } = BotChannelActionSchema.parse(raw);
    return botChannelManager.reconnectChannel(botId, channelId);
  },

  [IPC.BOT_TEST_CHANNEL]: async (raw) => {
    const { botId, channelId } = BotChannelActionSchema.parse(raw);
    return botChannelManager.testChannel(botId, channelId);
  },

  [IPC.BOT_CREATE_CHANNEL_PAIR_CODE]: (raw) => {
    const { botId, channelId } = BotChannelPairCodeCreateSchema.parse(raw);
    return botChannelManager.createPairingCode(botId, channelId);
  },

  [IPC.BOT_ADD_MEMBER]: (raw) => {
    const input = BotMemberAddSchema.parse(raw);
    return botChannelManager.addMember(input);
  },

  [IPC.BOT_REMOVE_MEMBER]: (raw) => {
    const input = BotMemberRemoveSchema.parse(raw);
    return botChannelManager.removeMember(input);
  },

  // Phase 4: Proactive Bot Routines & Built-in Loops
  [IPC.BOT_LIST_ROUTINES]: (raw) => {
    const { id } = BotIdSchema.parse(raw);
    return { routines: listBotRoutines(id) };
  },

  [IPC.BOT_UPSERT_ROUTINE]: (raw) => {
    const input = BotRoutineUpsertSchema.parse(raw);
    return { routine: upsertBotRoutine(input) };
  },

  [IPC.BOT_TOGGLE_ROUTINE]: (raw) => {
    const { botId, routineId, enabled } = BotRoutineToggleSchema.parse(raw);
    return { routine: toggleBotRoutine(botId, routineId, enabled) };
  },

  [IPC.BOT_RUN_ROUTINE_NOW]: async (raw) => {
    const { botId, routineId } = BotRoutineActionSchema.parse(raw);
    return runBotRoutineNow(botId, routineId);
  },

  [IPC.BOT_DELETE_ROUTINE]: (raw) => {
    const { botId, routineId } = BotRoutineActionSchema.parse(raw);
    return deleteBotRoutine(botId, routineId);
  },

  [IPC.BOT_CONFIGURE_BUILTIN_LOOP]: (raw) => {
    const input = BotBuiltinLoopConfigureSchema.parse(raw);
    return configureBuiltinBotLoop(input);
  },

  [IPC.BOT_RUN_BUILTIN_LOOP_NOW]: async (raw) => {
    const { botId, kind } = BotBuiltinLoopRunNowSchema.parse(raw);
    return runBuiltinBotLoopNow(botId, kind);
  },
};

let registered = false;

/** Register all `bot:*` handlers into the mobile RPC dispatch table (idempotent). */
export function registerMobileBotRpc(): void {
  if (registered) return;
  registered = true;
  registerMobileRpcHandlers(MOBILE_BOT_RPC_HANDLERS);
}
