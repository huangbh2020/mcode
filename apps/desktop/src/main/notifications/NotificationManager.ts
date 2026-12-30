/**
 * NotificationManager - OS-level desktop notifications + outbound Webhook
 * notifications for live session activity.
 *
 * Subscribes to the RuntimeManager's event observer and handles:
 *  1. OS-level desktop notifications (when window is unfocused and `osEnabled`).
 *  2. Outbound Webhook notifications (when `webhookEnabled` or per-session
 *     one-shot `notifyOnce` is armed), respecting `webhookOnlyWhenUnfocused`,
 *     `webhookMinTurnDurationSec`, channel selection, and anti-flood cooldowns.
 *
 * Automation run sessions (`session.kind === "automation"`) and Bot routine
 * sessions (`session.kind === "bot"` with `botRole` in `routine`/`look-around`/`tidy`)
 * are skipped for webhook notifications here because `AutomationScheduler`
 * dispatches rich `automation_run` webhooks with per-task rules.
 */
import { Notification } from "electron";
import { join } from "node:path";
import type { RuntimeEvent } from "@contracts/runtime";
import {
  IPC,
  DEFAULT_NOTIFICATION_PREFS,
  NOTIFICATION_PREFS_SETTING_KEY,
  type NotificationPrefs,
} from "@contracts/ipc";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import { getMainWindow, sendToRenderer } from "@main/window.js";
import type { BotNeedsYouSummary } from "@contracts/bot";
import { ProjectRepo, SessionRepo, SettingRepo } from "@main/store/repositories.js";
import { BotRepo } from "@main/store/botRepositories.js";
import { registerNeedsYouCreatedListener } from "@main/bots/botItemService.js";
import { log } from "@main/lib/logger.js";
import { dispatchSessionWebhook } from "./webhooks/registry.js";

const NOTIFICATION_ICON = join(__dirname, "../../build/icon.png");

/** Max characters buffered per session for `session_turn_done` preview. */
const MAX_PREVIEW_CHARS = 1_200;
/** Per-(sessionId, eventKey) cooldown for session webhook notifications to prevent bursts. */
const WEBHOOK_COOLDOWN_MS = 10_000;

/** JSON-parse with a typed fallback. Returns defaults on any parse error. */
function parsePrefs(raw: string | null): NotificationPrefs {
  if (!raw) return { ...DEFAULT_NOTIFICATION_PREFS };
  try {
    const obj = JSON.parse(raw) as Partial<NotificationPrefs>;
    return {
      ...DEFAULT_NOTIFICATION_PREFS,
      ...obj,
      webhookChannelIds: Array.isArray(obj.webhookChannelIds)
        ? obj.webhookChannelIds.filter((s): s is string => typeof s === "string" && s.length > 0)
        : [],
      webhookMinTurnDurationSec:
        typeof obj.webhookMinTurnDurationSec === "number" && Number.isFinite(obj.webhookMinTurnDurationSec)
          ? Math.max(0, Math.min(86_400, Math.round(obj.webhookMinTurnDurationSec)))
          : DEFAULT_NOTIFICATION_PREFS.webhookMinTurnDurationSec,
    };
  } catch {
    return { ...DEFAULT_NOTIFICATION_PREFS };
  }
}

class NotificationManager {
  private prefs: NotificationPrefs = { ...DEFAULT_NOTIFICATION_PREFS };
  private started = false;
  /** Tracks the previous subagent roster per session so we can detect
   *  running -> completed/failed transitions (background task finished). */
  private prevSubagents = new Map<string, Map<string, "running" | "completed" | "failed" | "killed">>();
  /** Wall-clock start time of the current running turn per session. */
  private turnStartAt = new Map<string, number>();
  /** Rolling text preview buffer for the current running turn per session. */
  private turnPreview = new Map<string, string>();
  /** Sessions where the user armed one-shot "notify me via webhook when done".
   *  Value = explicit channel ids (empty = use global prefs / all enabled channels). */
  private sessionNotifyOnce = new Map<string, string[]>();
  /** Anti-flood cooldown map: `${sessionId}:${kind}` -> last sent ms. */
  private lastWebhookSentAt = new Map<string, number>();

  /** Load prefs from the DB and attach the event observer. Called once at
   *  boot (after DB init). Safe to call multiple times - only starts once. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.reloadPrefs();
    runtimeManager.setObserver((e) => this.onEvent(e));
    registerNeedsYouCreatedListener((summary) => this.onBotNeedsYou(summary));
    log.info("NotificationManager started");
  }

  /** OS notification for newly entered Bot `needs-you` work items when the window is unfocused.
   *  Reuses the existing `osEnabled && blocking` gate so no extra setting is needed. */
  private onBotNeedsYou(summary: BotNeedsYouSummary): void {
    if (!this.prefs.osEnabled || !this.prefs.blocking) return;
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return;
    const windowFocused = Boolean(win.isFocused() && !win.isMinimized());
    if (windowFocused) return;
    if (!this.checkWebhookCooldown(summary.id, "bot_needs_you")) return;

    let botName = "Bot";
    try {
      botName = BotRepo.get(summary.botId)?.name || "Bot";
    } catch {
      // keep fallback
    }
    const title = `${botName} 需要你确认`;
    const body = `#${summary.number} ${summary.title}${summary.firstQuestion ? `: ${summary.firstQuestion}` : ""}`;
    this.showNotification(title, body, summary.sourceSessionId, {
      botId: summary.botId,
      itemId: summary.id,
    });
  }

  /** Reload prefs from the settings table. Called on boot and after the user
   *  changes notification settings in the panel. */
  reloadPrefs(): void {
    try {
      const raw = SettingRepo.get(NOTIFICATION_PREFS_SETTING_KEY);
      this.prefs = parsePrefs(raw);
    } catch (err) {
      log.error(`NotificationManager: failed to load prefs: ${(err as Error).message}`);
    }
  }

  getPrefs(): NotificationPrefs {
    return {
      ...this.prefs,
      webhookChannelIds: [...this.prefs.webhookChannelIds],
    };
  }

  setPrefs(prefs: NotificationPrefs): void {
    this.prefs = {
      ...DEFAULT_NOTIFICATION_PREFS,
      ...prefs,
      webhookChannelIds: [...(prefs.webhookChannelIds ?? [])],
    };
  }

  /** Arm or disarm one-shot webhook notification for a specific session. */
  setSessionNotifyOnce(sessionId: string, enabled: boolean, channelIds?: string[]): boolean {
    if (enabled) {
      const normalized = Array.isArray(channelIds)
        ? Array.from(new Set(channelIds.filter((id) => typeof id === "string" && id.length > 0)))
        : [];
      this.sessionNotifyOnce.set(sessionId, normalized);
    } else {
      this.sessionNotifyOnce.delete(sessionId);
    }
    return this.sessionNotifyOnce.has(sessionId);
  }

  isSessionNotifyOnce(sessionId: string): boolean {
    return this.sessionNotifyOnce.has(sessionId);
  }

  /** The main event observer. Decides whether OS and/or Webhook notifications fire. */
  private onEvent(e: RuntimeEvent): void {
    // Track turn start & assistant output preview across all events (regardless of focus).
    this.trackTurnState(e);

    // Track subagent roster transitions unconditionally so toggling prefs later stays accurate.
    let subagentJustFinishedSummary: string | null = null;
    if (e.type === "subagent.update") {
      const prev = this.prevSubagents.get(e.sessionId) ?? new Map();
      const finishedNames: string[] = [];
      for (const a of e.agents) {
        const was = prev.get(a.taskId);
        prev.set(a.taskId, a.status);
        if (was === "running" && (a.status === "completed" || a.status === "failed")) {
          const label = a.description?.trim() || a.subagentType || a.taskId;
          finishedNames.push(`${label} (${a.status === "completed" ? "完成" : "失败"})`);
        }
      }
      this.prevSubagents.set(e.sessionId, prev);
      if (finishedNames.length > 0) {
        subagentJustFinishedSummary = finishedNames.join("、");
      }
    }

    const win = getMainWindow();
    const windowFocused = Boolean(win && !win.isDestroyed() && win.isFocused() && !win.isMinimized());

    // 1. OS desktop notification (only when window is unfocused).
    if (!windowFocused && win && !win.isDestroyed()) {
      const osNotif = this.evaluateOsNotification(e, subagentJustFinishedSummary);
      if (osNotif) {
        this.showNotification(osNotif.title, osNotif.body, e.sessionId);
      }
    }

    // 2. Outbound Webhook notification (supports global prefs + per-session notifyOnce).
    this.maybeDispatchSessionWebhook(e, windowFocused, subagentJustFinishedSummary);
  }

  private trackTurnState(e: RuntimeEvent): void {
    if (e.type === "user.message") {
      this.turnStartAt.set(e.sessionId, Date.now());
      this.turnPreview.set(e.sessionId, "");
      return;
    }
    if (e.type === "session.changed") {
      if (e.session.status === "running" && !this.turnStartAt.has(e.session.id)) {
        this.turnStartAt.set(e.session.id, Date.now());
        this.turnPreview.set(e.session.id, "");
      }
      return;
    }
    if (e.type === "text.delta") {
      if (!this.turnStartAt.has(e.sessionId)) {
        this.turnStartAt.set(e.sessionId, Date.now());
      }
      const cur = this.turnPreview.get(e.sessionId) ?? "";
      if (cur.length < MAX_PREVIEW_CHARS) {
        this.turnPreview.set(e.sessionId, (cur + e.text).slice(0, MAX_PREVIEW_CHARS));
      }
    }
  }

  /** Map a RuntimeEvent to an OS notification {title, body} or null. */
  private evaluateOsNotification(
    e: RuntimeEvent,
    subagentSummary: string | null,
  ): { title: string; body: string } | null {
    if (e.type === "approval.request") {
      if (!this.prefs.blocking) return null;
      return {
        title: "需要审批工具调用",
        body: `${this.sessionMeta(e.sessionId).sessionTitle}: ${e.toolName}`,
      };
    }
    if (e.type === "question.ask") {
      if (!this.prefs.blocking) return null;
      const firstQ = e.questions[0];
      return {
        title: "Agent 有问题要问你",
        body: `${this.sessionMeta(e.sessionId).sessionTitle}${firstQ ? `: ${firstQ.question}` : ""}`,
      };
    }
    if (e.type === "plan.approval_request") {
      if (!this.prefs.blocking) return null;
      return {
        title: "计划待审批",
        body: `${this.sessionMeta(e.sessionId).sessionTitle}: 查看并批准执行计划`,
      };
    }
    if (e.type === "turn.done") {
      if (!this.prefs.turnComplete) return null;
      if (e.reason === "interrupted" || e.reason === "tool_use") return null;
      return {
        title: "回合完成",
        body: `${this.sessionMeta(e.sessionId).sessionTitle}: Agent 已完成本轮任务`,
      };
    }
    if (e.type === "error") {
      if (!this.prefs.errors) return null;
      return {
        title: "发生错误",
        body: `${this.sessionMeta(e.sessionId).sessionTitle}: ${e.message}`,
      };
    }
    if (e.type === "subagent.update") {
      if (!this.prefs.backgroundTasks || !subagentSummary) return null;
      return {
        title: "后台任务完成",
        body: `${this.sessionMeta(e.sessionId).sessionTitle}: ${subagentSummary}`,
      };
    }
    return null;
  }

  private checkWebhookCooldown(sessionId: string, kind: string): boolean {
    const key = `${sessionId}:${kind}`;
    const now = Date.now();
    const prev = this.lastWebhookSentAt.get(key) ?? 0;
    if (now - prev < WEBHOOK_COOLDOWN_MS) return false;
    this.lastWebhookSentAt.set(key, now);
    return true;
  }

  private maybeDispatchSessionWebhook(
    e: RuntimeEvent,
    windowFocused: boolean,
    subagentSummary: string | null,
  ): void {
    const isRelevantEvent =
      e.type === "approval.request" ||
      e.type === "question.ask" ||
      e.type === "plan.approval_request" ||
      e.type === "turn.done" ||
      e.type === "error" ||
      (e.type === "subagent.update" && Boolean(subagentSummary));
    if (!isRelevantEvent) return;

    // Clean up per-turn trackers on terminal events even if we don't send.
    const startedAt = this.turnStartAt.get(e.sessionId);
    const durationMs = startedAt ? Math.max(0, Date.now() - startedAt) : 0;
    const preview = this.turnPreview.get(e.sessionId) ?? "";

    const isTerminalTurn =
      (e.type === "turn.done" && e.reason !== "tool_use") || e.type === "error";
    if (isTerminalTurn) {
      this.turnStartAt.delete(e.sessionId);
      this.turnPreview.delete(e.sessionId);
    }

    const notifyOnceChannels = this.sessionNotifyOnce.get(e.sessionId);
    const notifyOnceArmed = notifyOnceChannels !== undefined;
    const globalEnabled = this.prefs.webhookEnabled;
    if (!globalEnabled && !notifyOnceArmed) return;

    // Skip automation & Bot routine sessions — AutomationScheduler handles those with per-task rules.
    const meta = this.sessionMeta(e.sessionId);
    if (
      meta.kind === "automation" ||
      (meta.kind === "bot" &&
        (meta.botRole === "routine" ||
          meta.botRole === "look-around" ||
          meta.botRole === "tidy"))
    ) {
      return;
    }

    // Focus gate applies to global rules; an explicit one-shot arm notifies regardless of focus.
    if (!notifyOnceArmed && this.prefs.webhookOnlyWhenUnfocused && windowFocused) {
      return;
    }

    const channelIds =
      notifyOnceArmed && notifyOnceChannels.length > 0
        ? notifyOnceChannels
        : this.prefs.webhookChannelIds;
    const now = Date.now();

    if (e.type === "approval.request") {
      if (!notifyOnceArmed && !this.prefs.webhookBlocking) return;
      if (!this.checkWebhookCooldown(e.sessionId, "blocking")) return;
      void dispatchSessionWebhook(
        {
          event: "session_blocking",
          sessionId: e.sessionId,
          sessionTitle: meta.sessionTitle,
          projectName: meta.projectName,
          blockingKind: "approval",
          summary: `请求执行工具：${e.toolName}`,
          sentAt: now,
        },
        channelIds,
      );
      return;
    }

    if (e.type === "question.ask") {
      if (!notifyOnceArmed && !this.prefs.webhookBlocking) return;
      if (!this.checkWebhookCooldown(e.sessionId, "blocking")) return;
      const firstQ = e.questions[0]?.question;
      void dispatchSessionWebhook(
        {
          event: "session_blocking",
          sessionId: e.sessionId,
          sessionTitle: meta.sessionTitle,
          projectName: meta.projectName,
          blockingKind: "question",
          summary: firstQ ? firstQ.slice(0, 160) : "Agent 提出了需要确认的问题",
          sentAt: now,
        },
        channelIds,
      );
      return;
    }

    if (e.type === "plan.approval_request") {
      if (!notifyOnceArmed && !this.prefs.webhookBlocking) return;
      if (!this.checkWebhookCooldown(e.sessionId, "blocking")) return;
      void dispatchSessionWebhook(
        {
          event: "session_blocking",
          sessionId: e.sessionId,
          sessionTitle: meta.sessionTitle,
          projectName: meta.projectName,
          blockingKind: "plan_approval",
          summary: "已生成执行计划，等待审查并批准",
          sentAt: now,
        },
        channelIds,
      );
      return;
    }

    if (e.type === "turn.done") {
      if (e.reason === "tool_use") return;
      if (e.reason === "interrupted") {
        // User interrupted — disarm one-shot without pinging.
        this.sessionNotifyOnce.delete(e.sessionId);
        return;
      }
      const minMs = Math.max(0, this.prefs.webhookMinTurnDurationSec) * 1000;
      const allowedByGlobal =
        globalEnabled && this.prefs.webhookTurnComplete && (minMs === 0 || durationMs >= minMs);
      if (!notifyOnceArmed && !allowedByGlobal) return;
      if (notifyOnceArmed) {
        this.sessionNotifyOnce.delete(e.sessionId);
      }
      if (!this.checkWebhookCooldown(e.sessionId, "turn_done")) return;
      void dispatchSessionWebhook(
        {
          event: "session_turn_done",
          sessionId: e.sessionId,
          sessionTitle: meta.sessionTitle,
          projectName: meta.projectName,
          durationMs,
          resultPreview: preview.trim() || undefined,
          sentAt: now,
        },
        channelIds,
      );
      return;
    }

    if (e.type === "error") {
      const allowedByGlobal = globalEnabled && this.prefs.webhookErrors;
      if (!notifyOnceArmed && !allowedByGlobal) return;
      if (notifyOnceArmed) {
        this.sessionNotifyOnce.delete(e.sessionId);
      }
      if (!this.checkWebhookCooldown(e.sessionId, "error")) return;
      void dispatchSessionWebhook(
        {
          event: "session_error",
          sessionId: e.sessionId,
          sessionTitle: meta.sessionTitle,
          projectName: meta.projectName,
          errorMessage: e.message,
          sentAt: now,
        },
        channelIds,
      );
      return;
    }

    if (e.type === "subagent.update" && subagentSummary) {
      if (!globalEnabled || !this.prefs.webhookBackgroundTasks) return;
      if (!this.checkWebhookCooldown(e.sessionId, "background")) return;
      void dispatchSessionWebhook(
        {
          event: "session_background_done",
          sessionId: e.sessionId,
          sessionTitle: meta.sessionTitle,
          projectName: meta.projectName,
          summary: subagentSummary,
          sentAt: now,
        },
        channelIds,
      );
    }
  }

  /** Resolve session title, project name, kind, and botRole for notifications. */
  private sessionMeta(sessionId: string): {
    sessionTitle: string;
    projectName: string;
    kind: string;
    botRole: string | null;
  } {
    try {
      const s = SessionRepo.getSlim(sessionId);
      if (!s) return { sessionTitle: "会话", projectName: "未知项目", kind: "chat", botRole: null };
      const p = s.projectId ? ProjectRepo.get(s.projectId) : null;
      return {
        sessionTitle: s.title || "会话",
        projectName: p?.name || "未知项目",
        kind: s.kind || "chat",
        botRole: s.botRole ?? null,
      };
    } catch {
      return { sessionTitle: "会话", projectName: "未知项目", kind: "chat", botRole: null };
    }
  }

  /** Show an OS notification. Clicking it focuses the window + navigates the
   *  renderer to the session (or opens the Bot `needs-you` item directly). */
  private showNotification(
    title: string,
    body: string,
    sessionId: string,
    extra?: { botId?: string; itemId?: string },
  ): void {
    if (!this.prefs.osEnabled) return;
    if (!Notification.isSupported()) return;

    const notif = new Notification({ title, body, icon: NOTIFICATION_ICON, silent: false });
    notif.on("click", () => {
      const win = getMainWindow();
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      sendToRenderer(IPC.NOTIFICATION_FOCUS_SESSION, {
        channel: IPC.NOTIFICATION_FOCUS_SESSION,
        sessionId,
        ...(extra?.botId ? { botId: extra.botId } : {}),
        ...(extra?.itemId ? { itemId: extra.itemId } : {}),
      });
    });
    notif.show();
  }
}

/** Singleton. Started in index.ts after DB init. */
export const notificationManager = new NotificationManager();
