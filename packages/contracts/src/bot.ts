/**
 * Bot domain contracts — shared across main, preload, and renderer.
 *
 * A Bot is a persistent local AI coordinator living in `~/.mcode/bots/<slug>/`
 * with its own persona (`SOUL.md`), durable memory (`MEMORY.md` + `memory/`),
 * skills (`skills/`), project bindings, structured work items (`bot_items`),
 * and optional bidirectional IM connectors (DingTalk Stream first).
 */
import { z } from "zod";
import type { EffortLevel, PermissionMode } from "./runtime.js";

/** Hidden system project row id satisfying `sessions.project_id` FK for `kind="bot"` sessions. */
export const BOT_HOME_PROJECT_ID = "__mcode_bots_home__";

/** Safe folder slug regex — never contains path separators or dot-segments. */
export const BOT_SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const BotProjectScopeSchema = z.enum(["bound", "selected", "all"]);
export type BotProjectScope = z.infer<typeof BotProjectScopeSchema>;

export const BotChannelKindSchema = z.enum(["dingtalk", "feishu", "telegram"]);
export type BotChannelKind = z.infer<typeof BotChannelKindSchema>;

export const BotAllowedMemberSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().max(120),
  source: BotChannelKindSchema,
  kind: z.enum(["user", "group"]).default("user"),
  addedAt: z.number().int().nonnegative(),
});
export type BotAllowedMember = z.infer<typeof BotAllowedMemberSchema>;

/** Public channel binding metadata persisted on `bots.channels_json` (NEVER contains secrets). */
export const BotChannelBindingSchema = z.object({
  id: z.string().min(1).max(120),
  kind: BotChannelKindSchema,
  name: z.string().min(1).max(80),
  enabled: z.boolean().default(true),
  /** Non-secret identifiers (e.g. DingTalk clientId / robotCode). Secrets live in safeStorage. */
  config: z.record(z.string(), z.string()).default({}),
  ownerExternalId: z.string().max(200).optional(),
  ownerName: z.string().max(120).optional(),
  status: z.enum(["disconnected", "connecting", "connected", "error"]).optional(),
  lastError: z.string().max(500).optional(),
  connectedAt: z.number().int().nonnegative().optional(),
});
export type BotChannelBinding = z.infer<typeof BotChannelBindingSchema>;

export const BotWorkerCapabilitySchema = z.enum([
  "browser",
  "desktop",
  "automation",
  "notify",
]);
export type BotWorkerCapability = z.infer<typeof BotWorkerCapabilitySchema>;

export const BotPrefsSchema = z.object({
  lookAroundEnabled: z.boolean().optional(),
  tidyUpEnabled: z.boolean().optional(),
  itemsStaleDays: z.number().int().min(1).max(60).optional(),
  /** Optional lightweight model override for Coordinator (`kind="bot"`) turns
   *  while Workers keep the Bot's primary `model`. */
  coordinatorModel: z.string().trim().min(1).max(200).optional(),
  /** Optional effort override for Coordinator turns (defaults to `"low"` when
   *  unspecified so intent routing avoids heavy thinking overhead). */
  coordinatorEffort: z.string().trim().min(1).max(32).optional(),
  /** When true (default), a single completed Worker with no linked Item /
   *  delegation / channel requirement relays its final answer directly into the
   *  chat stream without waking a second Coordinator LLM turn. */
  zeroWakeupRelay: z.boolean().optional(),
  /** Auto context-divider threshold (in `usedTokens`) for `bot:home` once idle.
   *  Defaults to 70,000 tokens; set to `0` to disable automatic rollover. */
  autoRolloverTokens: z.number().int().min(0).max(500_000).optional(),
});
export type BotPrefs = z.infer<typeof BotPrefsSchema>;

export const BotAvatarSchema = z.object({
  icon: z.string().min(1).max(40).default("robot"),
  color: z.string().min(1).max(32).default("#6366f1"),
  imageUrl: z
    .string()
    .max(400_000)
    .refine(
      (v) => v.length === 0 || /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(v),
      "Avatar image must be a base64 PNG/JPEG/WebP/GIF data URL",
    )
    .nullable()
    .optional(),
});
export type BotAvatar = z.infer<typeof BotAvatarSchema>;

export interface Bot {
  id: string;
  /** Safe folder name under `~/.mcode/bots/<slug>`. Immutable once created. */
  slug: string;
  name: string;
  avatar: BotAvatar;
  description: string;
  providerId: string;
  model: string;
  customModelId: string | null;
  antigravityAccountId: string | null;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  /** Primary bound Mcode project (optional). */
  defaultProjectId: string | null;
  /** Explicit allowlist of project ids when `projectScope === "selected"`. */
  allowedProjectIds: string[];
  /** Which projects this Bot may inspect or dispatch Worktree workers into. */
  projectScope: BotProjectScope;
  /** Persistent Home Chat session id (`kind = "bot", botRole = "home"`). */
  homeSessionId: string | null;
  paused: boolean;
  sortOrder: number;
  pinnedAt: number | null;
  folderGroup: string | null;
  firstRunCompleted: boolean;
  members: BotAllowedMember[];
  channels: BotChannelBinding[];
  prefs: BotPrefs;
  createdAt: number;
  updatedAt: number;
}

/* ── Bot Items (Phase 2 work-item tracker & Needs You) ── */

export const BotItemStatusSchema = z.enum([
  "planned",
  "in_progress",
  "waiting",
  "needs-you",
  "stale",
  "done",
  "cancelled",
]);
export type BotItemStatus = z.infer<typeof BotItemStatusSchema>;

export const BotItemAskSchema = z.object({
  question: z.string().min(1).max(500),
  options: z.array(z.string().min(1).max(160)).max(8).default([]),
  recommended: z.number().int().min(1).max(8).optional(),
  multi: z.boolean().optional(),
});
export type BotItemAsk = z.infer<typeof BotItemAskSchema>;

export const BotItemQuestionSchema = z.object({
  asks: z.array(BotItemAskSchema).min(1).max(6),
  askedAt: z.number().int().nonnegative(),
});
export type BotItemQuestion = z.infer<typeof BotItemQuestionSchema>;

/** Lightweight projection of a `needs-you` BotItem for sidebar/header/banner/toast reminders. */
export const BotNeedsYouSummarySchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  number: z.number().int().positive(),
  title: z.string(),
  sourceSessionId: z.string().min(1),
  firstQuestion: z.string().nullable(),
  askCount: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type BotNeedsYouSummary = z.infer<typeof BotNeedsYouSummarySchema>;

export const BotItemLinkSchema = z.object({
  kind: z.enum(["worker", "delegation", "pr", "url", "file", "automation"]),
  ref: z.string().min(1).max(500),
  label: z.string().max(200).optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type BotItemLink = z.infer<typeof BotItemLinkSchema>;

export const BotItemCommentSchema = z.object({
  id: z.string().min(1),
  actor: z.enum(["bot", "owner", "system"]),
  text: z.string().max(20_000),
  createdAt: z.number().int().nonnegative(),
});
export type BotItemComment = z.infer<typeof BotItemCommentSchema>;

export interface BotItem {
  id: string;
  botId: string;
  number: number;
  title: string;
  description: string | null;
  doneMeans: string | null;
  status: BotItemStatus;
  sourceSessionId: string;
  question: BotItemQuestion | null;
  waitNote: string | null;
  closeNote: string | null;
  links: BotItemLink[];
  comments: BotItemComment[];
  version: number;
  snoozedUntil: number | null;
  lastActivityAt: number;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
}

/* ── External Channel Link (Phase 3 seam) ── */

export interface BotChannelLink {
  id: string;
  botId: string;
  channelId: string;
  source: BotChannelKind;
  externalId: string;
  sessionId: string;
  placeLabel: string | null;
  meta: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

/* ── Bot Home Files & Memory Snapshots ── */

export interface BotMemoryHistoryEntry {
  id: string;
  createdAt: number;
  reason: string;
  preview: string;
}

export interface BotMemorySnapshotDetail extends BotMemoryHistoryEntry {
  content: string;
}

export interface BotForgottenFact {
  hash: string;
  normalized: string;
  excerpt: string;
  forgottenAt: number;
}

export interface BotSkillSummary {
  name: string;
  relativePath: string;
  excerpt: string;
}

export type BotGuardAuditKind =
  | "tool-blocked"
  | "memory-readd-stripped"
  | "memory-bot-snapshot"
  | "memory-tidy-reverted"
  | "soul-bot-snapshot"
  | "soul-never-restored";

export interface BotGuardAuditEntry {
  id: string;
  timestamp: number;
  kind: BotGuardAuditKind;
  sessionId?: string;
  toolName?: string;
  target?: string;
  detail: string;
}

export interface BotContextPreviewSection {
  title: string;
  chars: number;
  estTokens: number;
}

export interface BotContextPreview {
  assembled: string;
  totalChars: number;
  estTokens: number;
  sections: BotContextPreviewSection[];
}

export interface BotDelegationSummaryItem {
  delegationSessionId: string;
  direction: "outgoing" | "incoming";
  callerBotId?: string;
  callerBotName?: string;
  targetBotId: string;
  targetBotName: string;
  targetBotSlug: string;
  title: string;
  status: string;
  running: boolean;
  parentSessionId: string | null;
  updatedAt: number;
}

export interface BotHomeFiles {
  homeDir: string;
  soul: string;
  memory: string;
  memoryFiles: string[];
  history: BotMemoryHistoryEntry[];
}

export interface BotTemplateInfo {
  id: string;
  nameKey: string;
  descriptionKey: string;
  defaultName: string;
  avatar: BotAvatar;
  soulSeed: string;
}

/* ── IPC Zod Schemas ── */

const BotNameField = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((v) => !/\p{Cc}/u.test(v), "Bot name cannot contain control characters");

export const BotCreateSchema = z.object({
  name: BotNameField,
  description: z.string().trim().max(8000).optional(),
  avatar: BotAvatarSchema.optional(),
  providerId: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(160).optional(),
  customModelId: z.string().nullable().optional(),
  antigravityAccountId: z.string().nullable().optional(),
  effort: z.string().min(1).max(32).optional(),
  permissionMode: z.string().min(1).max(64).optional(),
  defaultProjectId: z.string().min(1).nullable().optional(),
  allowedProjectIds: z.array(z.string().min(1)).max(100).optional(),
  projectScope: BotProjectScopeSchema.optional(),
  folderGroup: z.string().trim().max(64).nullable().optional(),
  templateId: z.string().min(1).max(64).optional(),
  soulSeed: z.string().max(32_000).optional(),
});
export type BotCreateInput = z.infer<typeof BotCreateSchema>;

export const BotUpdateSchema = z.object({
  id: z.string().min(1),
  name: BotNameField.optional(),
  description: z.string().trim().max(8000).optional(),
  avatar: BotAvatarSchema.optional(),
  providerId: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(160).optional(),
  customModelId: z.string().nullable().optional(),
  antigravityAccountId: z.string().nullable().optional(),
  effort: z.string().min(1).max(32).optional(),
  permissionMode: z.string().min(1).max(64).optional(),
  defaultProjectId: z.string().min(1).nullable().optional(),
  allowedProjectIds: z.array(z.string().min(1)).max(100).optional(),
  projectScope: BotProjectScopeSchema.optional(),
  paused: z.boolean().optional(),
  folderGroup: z.string().trim().max(64).nullable().optional(),
  prefs: BotPrefsSchema.optional(),
});
export type BotUpdateInput = z.infer<typeof BotUpdateSchema>;

export const BotIdSchema = z.object({
  id: z.string().min(1),
});
export type BotIdInput = z.infer<typeof BotIdSchema>;

export const BotDeleteSchema = z.object({
  id: z.string().min(1),
  deleteFolder: z.boolean().optional(),
});
export type BotDeleteInput = z.infer<typeof BotDeleteSchema>;

export const BotPinSchema = z.object({
  id: z.string().min(1),
  pinned: z.boolean(),
});
export type BotPinInput = z.infer<typeof BotPinSchema>;

export const BotReorderSchema = z.object({
  orderedIds: z.array(z.string().min(1)).max(500),
});
export type BotReorderInput = z.infer<typeof BotReorderSchema>;

export const BotSaveHomeFileSchema = z.object({
  id: z.string().min(1),
  file: z.enum(["soul", "memory"]),
  content: z.string().max(200_000),
});
export type BotSaveHomeFileInput = z.infer<typeof BotSaveHomeFileSchema>;

export const BotRestoreMemorySchema = z.object({
  id: z.string().min(1),
  snapshotId: z.string().min(1).max(120),
});
export type BotRestoreMemoryInput = z.infer<typeof BotRestoreMemorySchema>;

export const BotStartChatSchema = z.object({
  id: z.string().min(1),
  title: z.string().trim().max(120).optional(),
});
export type BotStartChatInput = z.infer<typeof BotStartChatSchema>;

export const BotListSessionsSchema = z.object({
  id: z.string().min(1),
  includeWorkers: z.boolean().optional(),
  includeArchived: z.boolean().optional(),
});
export type BotListSessionsInput = z.infer<typeof BotListSessionsSchema>;

export const BotItemsListSchema = z.object({
  botId: z.string().min(1),
});
export type BotItemsListInput = z.infer<typeof BotItemsListSchema>;

export const BotItemAnswerSchema = z.object({
  botId: z.string().min(1),
  itemId: z.string().min(1),
  answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).default({}),
  comment: z.string().max(10_000).optional(),
});
export type BotItemAnswerInput = z.infer<typeof BotItemAnswerSchema>;

export const BotItemSetStatusSchema = z.object({
  botId: z.string().min(1),
  itemId: z.string().min(1),
  status: BotItemStatusSchema,
  note: z.string().max(4_000).optional(),
});
export type BotItemSetStatusInput = z.infer<typeof BotItemSetStatusSchema>;

export const BotItemDeleteSchema = z.object({
  botId: z.string().min(1),
  itemId: z.string().min(1),
});
export type BotItemDeleteInput = z.infer<typeof BotItemDeleteSchema>;

export const BotWorkerStopSchema = z.object({
  botId: z.string().min(1),
  workerSessionId: z.string().min(1),
});
export type BotWorkerStopInput = z.infer<typeof BotWorkerStopSchema>;

export const BotDelegationStopSchema = z.object({
  botId: z.string().min(1),
  delegationSessionId: z.string().min(1),
});
export type BotDelegationStopInput = z.infer<typeof BotDelegationStopSchema>;

export const BotResetContextSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  reason: z.enum(["manual", "auto"]).optional(),
});
export type BotResetContextInput = z.infer<typeof BotResetContextSchema>;

export const BotSwitchSessionProviderSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  providerId: z.string().min(1).max(64),
  model: z.string().min(1).max(160).optional(),
  customModelId: z.string().nullable().optional(),
  antigravityAccountId: z.string().nullable().optional(),
  effort: z.string().min(1).max(32).optional(),
  permissionMode: z.string().min(1).max(64).optional(),
});
export type BotSwitchSessionProviderInput = z.infer<typeof BotSwitchSessionProviderSchema>;

/* ── P1 Transparency & Governance Schemas ── */

export const BotMemorySnapshotGetSchema = z.object({
  id: z.string().min(1),
  snapshotId: z.string().min(1).max(120),
});

export const BotMemoryTopicReadSchema = z.object({
  id: z.string().min(1),
  fileName: z.string().min(1).max(160),
});

export const BotMemoryTopicSaveSchema = z.object({
  id: z.string().min(1),
  fileName: z.string().min(1).max(160),
  content: z.string().max(200_000),
});

export const BotBlocklistRemoveSchema = z.object({
  id: z.string().min(1),
  hash: z.string().min(1).max(80),
});

export const BotContextPreviewSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1).optional(),
});

/* ── Phase 3: External IM Channel Contracts ── */

export const BotChannelSaveSchema = z.object({
  botId: z.string().min(1),
  id: z.string().min(1).max(120).optional(),
  kind: BotChannelKindSchema,
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  /** Non-secret identifiers (e.g. DingTalk clientId / robotCode). */
  config: z.record(z.string(), z.string().max(400)).default({}),
  /** Secret (e.g. DingTalk clientSecret / AppSecret). Empty or omitted when editing keeps the saved secret. */
  secret: z.string().max(500).optional(),
  ownerExternalId: z.string().trim().max(200).optional(),
  ownerName: z.string().trim().max(120).optional(),
});
export type BotChannelSaveInput = z.infer<typeof BotChannelSaveSchema>;

export const BotChannelDeleteSchema = z.object({
  botId: z.string().min(1),
  channelId: z.string().min(1).max(120),
});
export type BotChannelDeleteInput = z.infer<typeof BotChannelDeleteSchema>;

export const BotChannelToggleSchema = z.object({
  botId: z.string().min(1),
  channelId: z.string().min(1).max(120),
  enabled: z.boolean(),
});
export type BotChannelToggleInput = z.infer<typeof BotChannelToggleSchema>;

export const BotChannelActionSchema = z.object({
  botId: z.string().min(1),
  channelId: z.string().min(1).max(120),
});
export type BotChannelActionInput = z.infer<typeof BotChannelActionSchema>;

export const BotChannelPairCodeCreateSchema = z.object({
  botId: z.string().min(1),
  channelId: z.string().min(1).max(120),
});
export type BotChannelPairCodeCreateInput = z.infer<typeof BotChannelPairCodeCreateSchema>;

export const BotMemberAddSchema = z.object({
  botId: z.string().min(1),
  source: BotChannelKindSchema,
  id: z.string().trim().min(1).max(200),
  name: z.string().trim().max(120).default(""),
  kind: z.enum(["user", "group"]).default("user"),
});
export type BotMemberAddInput = z.infer<typeof BotMemberAddSchema>;

export const BotMemberRemoveSchema = z.object({
  botId: z.string().min(1),
  source: BotChannelKindSchema,
  id: z.string().min(1).max(200),
});
export type BotMemberRemoveInput = z.infer<typeof BotMemberRemoveSchema>;

export interface BotChannelStatusView {
  id: string;
  kind: BotChannelKind;
  name: string;
  enabled: boolean;
  config: Record<string, string>;
  hasSecret: boolean;
  ownerExternalId?: string;
  ownerName?: string;
  status: "disconnected" | "connecting" | "connected" | "error";
  lastError?: string;
  connectedAt?: number;
  pairingCode?: string | null;
  pairingExpiresAt?: number | null;
}

export interface BotChannelTestResult {
  ok: boolean;
  error?: string;
  latencyMs?: number;
}

/* ── Phase 4: Proactive Bot Routines & Loops ── */

export const BotRoutineTriggerKindSchema = z.enum(["schedule", "look-around", "tidy"]);
export type BotRoutineTriggerKind = z.infer<typeof BotRoutineTriggerKindSchema>;

export const BotRoutineSchedulePresetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("once"), at: z.number().int().positive() }),
  z.object({ type: z.literal("interval"), everyMinutes: z.number().int().min(5).max(525600) }),
  z.object({ type: z.literal("daily"), time: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/) }),
  z.object({
    type: z.literal("weekly"),
    weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    time: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/),
  }),
  z.object({
    type: z.literal("monthly"),
    day: z.number().int().min(1).max(31),
    time: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/),
  }),
  z.object({ type: z.literal("cron"), expr: z.string().min(1).max(200) }),
]);

export const BotRoutineUpsertSchema = z.object({
  botId: z.string().min(1),
  id: z.string().min(1).optional(),
  title: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(10_000),
  schedule: BotRoutineSchedulePresetSchema,
  enabled: z.boolean().default(true),
  triggerKind: BotRoutineTriggerKindSchema.optional(),
  keepRuns: z.number().int().min(1).max(100).optional(),
});
export type BotRoutineUpsertInput = z.infer<typeof BotRoutineUpsertSchema>;

export const BotRoutineToggleSchema = z.object({
  botId: z.string().min(1),
  routineId: z.string().min(1),
  enabled: z.boolean(),
});
export type BotRoutineToggleInput = z.infer<typeof BotRoutineToggleSchema>;

export const BotRoutineActionSchema = z.object({
  botId: z.string().min(1),
  routineId: z.string().min(1),
});
export type BotRoutineActionInput = z.infer<typeof BotRoutineActionSchema>;

export const BotBuiltinLoopConfigureSchema = z.object({
  botId: z.string().min(1),
  kind: z.enum(["look-around", "tidy"]),
  enabled: z.boolean(),
  schedule: BotRoutineSchedulePresetSchema.optional(),
});
export type BotBuiltinLoopConfigureInput = z.infer<typeof BotBuiltinLoopConfigureSchema>;

export const BotBuiltinLoopRunNowSchema = z.object({
  botId: z.string().min(1),
  kind: z.enum(["look-around", "tidy"]),
});
export type BotBuiltinLoopRunNowInput = z.infer<typeof BotBuiltinLoopRunNowSchema>;

export interface BotRoutineSummary {
  id: string;
  botId: string;
  triggerKind: BotRoutineTriggerKind;
  title: string;
  prompt: string;
  taskSessionId: string;
  schedule: z.infer<typeof BotRoutineSchedulePresetSchema>;
  enabled: boolean;
  lastRunAt: number | null;
  nextRunAt: number | null;
  lastStatus: "running" | "waiting-approval" | "success" | "failed" | null;
  keepRuns: number;
  updatedAt: number;
}
