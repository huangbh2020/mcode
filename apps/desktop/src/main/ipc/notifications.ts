import type { IpcMain } from "electron";
import {
  IPC,
  NOTIFICATION_PREFS_SETTING_KEY,
  FocusSessionSchema,
  GetSessionNotifyOnceSchema,
  NotificationPrefsSchema,
  SessionNotifyOnceSchema,
  WebhookChannelDeleteSchema,
  WebhookChannelSaveSchema,
  WebhookChannelTestSchema,
  WebhookManualSendSchema,
  type NotificationPrefs,
} from "@contracts/ipc";
import { notificationManager } from "@main/notifications/NotificationManager.js";
import {
  deleteWebhookChannel,
  listWebhookChannels,
  saveWebhookChannel,
} from "@main/notifications/webhooks/store.js";
import {
  dispatchManualShareWebhook,
  listWebhookDeliveryLogs,
  testWebhookChannel,
} from "@main/notifications/webhooks/registry.js";
import { SettingRepo } from "@main/store/repositories.js";
import { sendToRenderer } from "@main/window.js";

/** Register notification-related IPC handlers (prefs, OS focus, webhooks, notify-once). */
export function registerNotificationHandlers(ipc: IpcMain): void {
  ipc.handle(IPC.NOTIFICATION_GET_PREFS, async () => {
    return { prefs: notificationManager.getPrefs() };
  });

  ipc.handle(IPC.NOTIFICATION_SET_PREFS, async (_event, raw) => {
    const parsed = NotificationPrefsSchema.parse(raw);
    const prefs: NotificationPrefs = {
      osEnabled: parsed.osEnabled,
      turnComplete: parsed.turnComplete,
      errors: parsed.errors,
      blocking: parsed.blocking,
      backgroundTasks: parsed.backgroundTasks,
      webhookEnabled: parsed.webhookEnabled,
      webhookChannelIds: parsed.webhookChannelIds,
      webhookBlocking: parsed.webhookBlocking,
      webhookTurnComplete: parsed.webhookTurnComplete,
      webhookErrors: parsed.webhookErrors,
      webhookBackgroundTasks: parsed.webhookBackgroundTasks,
      webhookOnlyWhenUnfocused: parsed.webhookOnlyWhenUnfocused,
      webhookMinTurnDurationSec: parsed.webhookMinTurnDurationSec,
    };
    SettingRepo.set(NOTIFICATION_PREFS_SETTING_KEY, JSON.stringify(prefs));
    notificationManager.setPrefs(prefs);
    return { prefs };
  });

  ipc.handle(IPC.NOTIFICATION_FOCUS_SESSION, async (_event, raw) => {
    const input = FocusSessionSchema.parse(raw);
    const { getMainWindow } = await import("@main/window.js");
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    sendToRenderer(IPC.NOTIFICATION_FOCUS_SESSION, {
      channel: IPC.NOTIFICATION_FOCUS_SESSION,
      sessionId: input.sessionId,
      ...(input.botId ? { botId: input.botId } : {}),
      ...(input.itemId ? { itemId: input.itemId } : {}),
    });
  });

  // Outbound webhook channels (settings → Notifications + per-task picker + chat push).
  ipc.handle(IPC.NOTIFICATION_WEBHOOK_LIST, async () => {
    return { channels: listWebhookChannels() };
  });

  ipc.handle(IPC.NOTIFICATION_WEBHOOK_SAVE, async (_event, raw) => {
    const input = WebhookChannelSaveSchema.parse(raw);
    return saveWebhookChannel(input);
  });

  ipc.handle(IPC.NOTIFICATION_WEBHOOK_DELETE, async (_event, raw) => {
    const input = WebhookChannelDeleteSchema.parse(raw);
    return { channels: deleteWebhookChannel(input.id) };
  });

  ipc.handle(IPC.NOTIFICATION_WEBHOOK_TEST, async (_event, raw) => {
    const input = WebhookChannelTestSchema.parse(raw);
    return testWebhookChannel(input);
  });

  ipc.handle(IPC.NOTIFICATION_WEBHOOK_SEND, async (_event, raw) => {
    const input = WebhookManualSendSchema.parse(raw);
    return dispatchManualShareWebhook(input);
  });

  ipc.handle(IPC.NOTIFICATION_WEBHOOK_LOGS, async () => {
    return { logs: listWebhookDeliveryLogs() };
  });

  ipc.handle(IPC.NOTIFICATION_SET_SESSION_NOTIFY_ONCE, async (_event, raw) => {
    const input = SessionNotifyOnceSchema.parse(raw);
    const enabled = notificationManager.setSessionNotifyOnce(
      input.sessionId,
      input.enabled,
      input.channelIds,
    );
    return { enabled };
  });

  ipc.handle(IPC.NOTIFICATION_GET_SESSION_NOTIFY_ONCE, async (_event, raw) => {
    const input = GetSessionNotifyOnceSchema.parse(raw);
    return { enabled: notificationManager.isSessionNotifyOnce(input.sessionId) };
  });
}
