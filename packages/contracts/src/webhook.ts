/**
 * Webhook notification contracts — provider-agnostic channel definitions and
 * per-automation delivery policy.
 *
 * Architecture note:
 *  - Channel definitions use a discriminated union keyed on `kind` so future
 *    providers (Feishu / WeCom / Slack / Discord / generic HTTP) can be added
 *    as new union members + a matching main-process `WebhookSender` without
 *    reshaping storage, IPC, or the automation scheduler.
 *  - Only `"dingtalk"` is registered in v1.
 */
import { z } from "zod";

/** Setting keys used by the main-process webhook store (safeStorage-encrypted
 *  primary blob + plaintext fallback, matching chromeRelay / cookie vault). */
export const WEBHOOK_CHANNELS_ENC_SETTING_KEY = "notifications.webhooks.enc";
export const WEBHOOK_CHANNELS_SETTING_KEY = "notifications.webhooks";

/** Supported webhook channel kinds. Extend this union as new senders land. */
export const WEBHOOK_CHANNEL_KINDS = ["dingtalk"] as const;
export type WebhookChannelKind = (typeof WEBHOOK_CHANNEL_KINDS)[number];

const HttpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .url({ message: "Invalid webhook URL" })
  .refine((v) => /^https?:\/\//i.test(v), {
    message: "URL must start with http:// or https://",
  });

/** DingTalk custom group robot webhook configuration.
 *  Security settings on DingTalk are pick-one-of-three (sign secret, custom
 *  keyword, or IP allowlist); desktop users should prefer `secret` (HMAC-SHA256)
 *  or `keyword` because local outbound IPs change. */
export const DingTalkWebhookConfigSchema = z.object({
  /** Full robot webhook URL (e.g. https://oapi.dingtalk.com/robot/send?access_token=...). */
  url: HttpUrlSchema,
  /** Optional HMAC-SHA256 signing secret (`SEC...`). Empty = unsigned. */
  secret: z.string().trim().max(512).default(""),
  /** Optional custom keyword configured on DingTalk; auto-prefixed if absent from content. */
  keyword: z.string().trim().max(120).default(""),
  /** Optional mobile numbers to @-mention in the group. */
  atMobiles: z.array(z.string().trim().min(1).max(32)).max(20).default([]),
  /** Whether to @-mention everyone in the group. */
  isAtAll: z.boolean().default(false),
});
export type DingTalkWebhookConfig = z.infer<typeof DingTalkWebhookConfigSchema>;

const WebhookChannelBaseFields = {
  id: z.string().min(1).max(120),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
};

export const DingTalkWebhookChannelSchema = z.object({
  ...WebhookChannelBaseFields,
  kind: z.literal("dingtalk"),
  config: DingTalkWebhookConfigSchema,
});
export type DingTalkWebhookChannel = z.infer<typeof DingTalkWebhookChannelSchema>;

/** Discriminated union of persisted webhook channels (extensible by `kind`). */
export const WebhookChannelSchema = z.discriminatedUnion("kind", [
  DingTalkWebhookChannelSchema,
]);
export type WebhookChannel = z.infer<typeof WebhookChannelSchema>;

/** Input for creating or updating a webhook channel (`id` omitted = create). */
export const WebhookChannelSaveSchema = z.discriminatedUnion("kind", [
  z.object({
    id: z.string().min(1).max(120).optional(),
    name: z.string().trim().min(1).max(80),
    kind: z.literal("dingtalk"),
    enabled: z.boolean().default(true),
    config: DingTalkWebhookConfigSchema,
  }),
]);
export type WebhookChannelSaveInput = z.infer<typeof WebhookChannelSaveSchema>;

export const WebhookChannelDeleteSchema = z.object({
  id: z.string().min(1).max(120),
});
export type WebhookChannelDeleteInput = z.infer<typeof WebhookChannelDeleteSchema>;

/** Test a saved channel by `id`, or an unsaved draft directly from the form. */
export const WebhookChannelTestSchema = z.union([
  z.object({ id: z.string().min(1).max(120) }),
  z.object({
    name: z.string().trim().min(1).max(80).default("Test"),
    kind: z.literal("dingtalk"),
    config: DingTalkWebhookConfigSchema,
  }),
]);
export type WebhookChannelTestInput = z.infer<typeof WebhookChannelTestSchema>;

export interface WebhookSendResult {
  ok: boolean;
  error?: string;
  latencyMs?: number;
}

/** Which terminal run states trigger webhook notification for a scheduled task. */
export const AutomationWebhookStatusSchema = z.enum(["all", "success", "failure"]);
export type AutomationWebhookStatus = z.infer<typeof AutomationWebhookStatusSchema>;

/** Per-automation webhook notification settings. Stored as JSON on the
 *  `automations.webhook_config` column; null/undefined means disabled. */
export const AutomationWebhookConfigSchema = z.object({
  enabled: z.boolean().default(false),
  onStatus: AutomationWebhookStatusSchema.default("all"),
  /** Specific channel IDs to notify; empty = all currently enabled global channels. */
  channelIds: z.array(z.string().min(1)).max(20).default([]),
});
export type AutomationWebhookConfig = z.infer<typeof AutomationWebhookConfigSchema>;

export const DEFAULT_AUTOMATION_WEBHOOK_CONFIG: AutomationWebhookConfig = {
  enabled: false,
  onStatus: "all",
  channelIds: [],
};
