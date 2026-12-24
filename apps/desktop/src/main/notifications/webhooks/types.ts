/**
 * Provider-agnostic webhook notification engine types.
 *
 * Adding a new outbound notification channel (e.g. Feishu, WeCom, Slack,
 * Discord, generic HTTP) only requires:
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

export type WebhookPayload = AutomationRunWebhookPayload | TestWebhookPayload;

/** Outbound transport implementation for one webhook channel kind. */
export interface WebhookSender<T extends WebhookChannel = WebhookChannel> {
  readonly kind: T["kind"];
  send(channel: T, payload: WebhookPayload): Promise<WebhookSendResult>;
}

export type WebhookSenderMap = {
  [K in WebhookChannelKind]?: WebhookSender<Extract<WebhookChannel, { kind: K }>>;
};
