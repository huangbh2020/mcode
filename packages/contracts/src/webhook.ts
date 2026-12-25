/**
 * Webhook notification contracts — provider-agnostic channel definitions,
 * per-automation delivery policy, manual share, and delivery log entries.
 *
 * Architecture note:
 *  - Channel definitions use a discriminated union keyed on `kind`:
 *    `"dingtalk" | "feishu" | "wecom" | "generic"`.
 *  - Adding a new provider only requires a union member here + a matching
 *    main-process `WebhookSender` registered in `registry.ts`.
 */
import { z } from "zod";

/** Setting keys used by the main-process webhook store (safeStorage-encrypted
 *  primary blob + plaintext fallback, matching chromeRelay / cookie vault). */
export const WEBHOOK_CHANNELS_ENC_SETTING_KEY = "notifications.webhooks.enc";
export const WEBHOOK_CHANNELS_SETTING_KEY = "notifications.webhooks";

/** Supported webhook channel kinds. Extend this union as new senders land. */
export const WEBHOOK_CHANNEL_KINDS = ["dingtalk", "feishu", "wecom", "generic"] as const;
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

/** Feishu / Lark custom group bot webhook configuration. */
export const FeishuWebhookConfigSchema = z.object({
  /** Full robot webhook URL (e.g. https://open.feishu.cn/open-apis/bot/v2/hook/...). */
  url: HttpUrlSchema,
  /** Optional signing secret configured in Feishu custom bot security settings. */
  secret: z.string().trim().max(512).default(""),
  /** Optional custom keyword; auto-prefixed into card title if absent. */
  keyword: z.string().trim().max(120).default(""),
  /** Whether to @-mention everyone (`<at id=all></at>`) in the card. */
  isAtAll: z.boolean().default(false),
});
export type FeishuWebhookConfig = z.infer<typeof FeishuWebhookConfigSchema>;

/** WeCom (企业微信) group robot webhook configuration. */
export const WeComWebhookConfigSchema = z.object({
  /** Full robot webhook URL (e.g. https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...). */
  url: HttpUrlSchema,
  /** Optional mobile numbers to @-mention (sent via follow-up mention hint if set). */
  atMobiles: z.array(z.string().trim().min(1).max(32)).max(20).default([]),
  /** Whether to @-mention everyone (`@all`). */
  isAtAll: z.boolean().default(false),
});
export type WeComWebhookConfig = z.infer<typeof WeComWebhookConfigSchema>;

/** Generic HTTP JSON webhook (for n8n, Dify, Zapier, GitHub Actions, custom backends). */
export const GenericWebhookConfigSchema = z.object({
  /** Target HTTP(S) endpoint URL. */
  url: HttpUrlSchema,
  /** HTTP method. Defaults to POST. */
  method: z.enum(["POST", "PUT"]).default("POST"),
  /** Optional custom request headers (e.g. Authorization, X-API-Key). */
  headers: z.record(z.string().trim().min(1).max(128), z.string().max(2048)).default({}),
  /** Optional HMAC-SHA256 secret; when set, `X-Mcode-Signature: sha256=<hex>` is attached. */
  secret: z.string().trim().max(512).default(""),
});
export type GenericWebhookConfig = z.infer<typeof GenericWebhookConfigSchema>;

const WebhookChannelBaseFields = {
  id: z.string().min(1).max(120),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  /** Whether the built-in `mcode-notify` AI MCP tool may send to this channel
   *  without interactive per-call approval. Defaults to false (ask user first). */
  allowAiAutoSend: z.boolean().default(false),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
};

export const DingTalkWebhookChannelSchema = z.object({
  ...WebhookChannelBaseFields,
  kind: z.literal("dingtalk"),
  config: DingTalkWebhookConfigSchema,
});
export type DingTalkWebhookChannel = z.infer<typeof DingTalkWebhookChannelSchema>;

export const FeishuWebhookChannelSchema = z.object({
  ...WebhookChannelBaseFields,
  kind: z.literal("feishu"),
  config: FeishuWebhookConfigSchema,
});
export type FeishuWebhookChannel = z.infer<typeof FeishuWebhookChannelSchema>;

export const WeComWebhookChannelSchema = z.object({
  ...WebhookChannelBaseFields,
  kind: z.literal("wecom"),
  config: WeComWebhookConfigSchema,
});
export type WeComWebhookChannel = z.infer<typeof WeComWebhookChannelSchema>;

export const GenericWebhookChannelSchema = z.object({
  ...WebhookChannelBaseFields,
  kind: z.literal("generic"),
  config: GenericWebhookConfigSchema,
});
export type GenericWebhookChannel = z.infer<typeof GenericWebhookChannelSchema>;

/** Discriminated union of persisted webhook channels (extensible by `kind`). */
export const WebhookChannelSchema = z.discriminatedUnion("kind", [
  DingTalkWebhookChannelSchema,
  FeishuWebhookChannelSchema,
  WeComWebhookChannelSchema,
  GenericWebhookChannelSchema,
]);
export type WebhookChannel = z.infer<typeof WebhookChannelSchema>;

const WebhookChannelSaveBaseFields = {
  id: z.string().min(1).max(120).optional(),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  allowAiAutoSend: z.boolean().default(false),
};

/** Input for creating or updating a webhook channel (`id` omitted = create). */
export const WebhookChannelSaveSchema = z.discriminatedUnion("kind", [
  z.object({
    ...WebhookChannelSaveBaseFields,
    kind: z.literal("dingtalk"),
    config: DingTalkWebhookConfigSchema,
  }),
  z.object({
    ...WebhookChannelSaveBaseFields,
    kind: z.literal("feishu"),
    config: FeishuWebhookConfigSchema,
  }),
  z.object({
    ...WebhookChannelSaveBaseFields,
    kind: z.literal("wecom"),
    config: WeComWebhookConfigSchema,
  }),
  z.object({
    ...WebhookChannelSaveBaseFields,
    kind: z.literal("generic"),
    config: GenericWebhookConfigSchema,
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
  z.object({
    name: z.string().trim().min(1).max(80).default("Test"),
    kind: z.literal("feishu"),
    config: FeishuWebhookConfigSchema,
  }),
  z.object({
    name: z.string().trim().min(1).max(80).default("Test"),
    kind: z.literal("wecom"),
    config: WeComWebhookConfigSchema,
  }),
  z.object({
    name: z.string().trim().min(1).max(80).default("Test"),
    kind: z.literal("generic"),
    config: GenericWebhookConfigSchema,
  }),
]);
export type WebhookChannelTestInput = z.infer<typeof WebhookChannelTestSchema>;

export interface WebhookSendResult {
  ok: boolean;
  error?: string;
  latencyMs?: number;
}

/** Manual one-click push from chat UI (e.g., assistant reply card). */
export const WebhookManualSendSchema = z.object({
  /** Specific channel IDs; empty = all enabled channels. */
  channelIds: z.array(z.string().min(1)).max(20).default([]),
  title: z.string().trim().min(1).max(200),
  markdown: z.string().trim().min(1).max(30_000),
  sessionTitle: z.string().trim().max(200).optional(),
  projectName: z.string().trim().max(200).optional(),
});
export type WebhookManualSendInput = z.infer<typeof WebhookManualSendSchema>;

export interface WebhookManualSendResult {
  sent: number;
  failed: number;
  results: Array<{
    channelId: string;
    channelName: string;
    channelKind: WebhookChannelKind;
    ok: boolean;
    error?: string;
    latencyMs?: number;
  }>;
}

/** Per-session one-shot "notify me via webhook when this turn completes" toggle. */
export const SessionNotifyOnceSchema = z.object({
  sessionId: z.string().min(1).max(120),
  enabled: z.boolean(),
  /** Optional specific webhook channel ids to notify (empty/omitted = global prefs / all enabled). */
  channelIds: z.array(z.string().min(1).max(120)).max(20).optional(),
});
export type SessionNotifyOnceInput = z.infer<typeof SessionNotifyOnceSchema>;

export const GetSessionNotifyOnceSchema = z.object({
  sessionId: z.string().min(1).max(120),
});
export type GetSessionNotifyOnceInput = z.infer<typeof GetSessionNotifyOnceSchema>;

/** Recent outbound webhook delivery record (in-memory ring buffer for Settings observability). */
export interface WebhookDeliveryLogEntry {
  id: string;
  channelId: string;
  channelName: string;
  channelKind: WebhookChannelKind;
  event: string;
  summary: string;
  ok: boolean;
  error?: string;
  latencyMs?: number;
  sentAt: number;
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
