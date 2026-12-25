/**
 * Provider-agnostic webhook notification engine types.
 *
 * Adding a new outbound notification channel (e.g. Slack, Discord, Bark)
 * only requires:
 *  1. Adding a discriminated-union branch in `@contracts/webhook`.
 *  2. Implementing `WebhookSender<YourChannel>` in this directory.
 *  3. Registering it in `registry.ts`.
 */
import type { WebhookChannel, WebhookChannelKind, WebhookSendResult } from "@contracts/webhook";

export interface AutomationRunWebhookPayload {
  event: "automation_run";
  automationId: string;
  taskTitle: string;
  projectName: string;
  status: "success" | "failed";
  /** True when triggered via "Run now"; false for scheduled triggers. */
  manual: boolean;
  firedAt: number;
  finishedAt: number;
  durationMs: number;
  /** Final AI assistant response text (trimmed, may be empty on early error). */
  resultText: string;
  /** Error summary when status === "failed". */
  errorMessage?: string;
}

export interface TestWebhookPayload {
  event: "test";
  channelName: string;
  sentAt: number;
}

export interface SessionBlockingWebhookPayload {
  event: "session_blocking";
  sessionId: string;
  sessionTitle: string;
  projectName: string;
  blockingKind: "approval" | "question" | "plan_approval";
  summary: string;
  detail?: string;
  sentAt: number;
}

export interface SessionTurnDoneWebhookPayload {
  event: "session_turn_done";
  sessionId: string;
  sessionTitle: string;
  projectName: string;
  durationMs: number;
  resultPreview?: string;
  sentAt: number;
}

export interface SessionErrorWebhookPayload {
  event: "session_error";
  sessionId: string;
  sessionTitle: string;
  projectName: string;
  errorMessage: string;
  sentAt: number;
}

export interface SessionBackgroundDoneWebhookPayload {
  event: "session_background_done";
  sessionId: string;
  sessionTitle: string;
  projectName: string;
  summary: string;
  sentAt: number;
}

export interface ManualShareWebhookPayload {
  event: "manual_share";
  title: string;
  markdown: string;
  sessionTitle?: string;
  projectName?: string;
  sentAt: number;
}

export interface AgentMessageWebhookPayload {
  event: "agent_message";
  title: string;
  markdown: string;
  atAll?: boolean;
  sentAt: number;
}

export interface PluginNotifyWebhookPayload {
  event: "plugin_notify";
  pluginKey: string;
  pluginName: string;
  title: string;
  markdown: string;
  sentAt: number;
}

export type WebhookPayload =
  | AutomationRunWebhookPayload
  | TestWebhookPayload
  | SessionBlockingWebhookPayload
  | SessionTurnDoneWebhookPayload
  | SessionErrorWebhookPayload
  | SessionBackgroundDoneWebhookPayload
  | ManualShareWebhookPayload
  | AgentMessageWebhookPayload
  | PluginNotifyWebhookPayload;

/** Outbound transport implementation for one webhook channel kind. */
export interface WebhookSender<T extends WebhookChannel = WebhookChannel> {
  readonly kind: T["kind"];
  send(channel: T, payload: WebhookPayload): Promise<WebhookSendResult>;
}

export type WebhookSenderMap = {
  [K in WebhookChannelKind]?: WebhookSender<Extract<WebhookChannel, { kind: K }>>;
};
