/**
 * IPC contract — validated messages crossing the Electron main↔renderer boundary.
 * Every channel is whitelisted in the preload and validated with zod before
 * the main process acts on it. This is the security boundary.
 */
import { z } from "zod";
import type { RuntimeEvent } from "./runtime.js";
import type { Project, Session, MessageRecord, TurnInput, ApprovalDecision, SessionBookmark } from "./session.js";
import type { ProviderCapabilities, UserInputAnswers, BuiltinModelOption } from "./provider.js";
import type {
  CustomModelPublic,
  CustomModelInput,
  TestCustomModelResult,
  FetchCustomModelsResult,
  ClaudeMenuRoleKey,
  ClaudeSettingsSyncTarget,
  ClaudeSettingsSyncState,
  ClaudeImportCandidate,
  ClaudeCliModelConfig,
} from "./customModel.js";
import type { PiProviderConfig, PiProviderPublic } from "./piModel.js";
import type { CodexProviderPublic } from "./codexModel.js";
import type { ThemeName, EffectiveTheme, ThemeChangedMessage } from "./theme.js";
import type { PairingStartResult, PairedDevice } from "./mobile.js";
import type { RelayStatus, RelayVpsConfig, RelayVpsConfigInput } from "./relay.js";
import { AutomationPluginRefSchema, AutomationScheduleSchema } from "./automation.js";
import type { Automation, AutomationPluginRef, AutomationSchedule } from "./automation.js";
import type {
  Bot,
  BotContextPreview,
  BotDelegationSummaryItem,
  BotForgottenFact,
  BotGuardAuditEntry,
  BotItem,
  BotMemorySnapshotDetail,
  BotSkillSummary,
  BotCreateInput,
  BotUpdateInput,
  BotIdInput,
  BotDeleteInput,
  BotPinInput,
  BotReorderInput,
  BotSaveHomeFileInput,
  BotRestoreMemoryInput,
  BotStartChatInput,
  BotListSessionsInput,
  BotItemsListInput,
  BotNeedsYouSummary,
  BotItemAnswerInput,
  BotItemSetStatusInput,
  BotItemDeleteInput,
  BotWorkerStopInput,
  BotDelegationStopInput,
  BotResetContextInput,
  BotSwitchSessionProviderInput,
  BotHomeFiles,
  BotTemplateInfo,
  BotChannelLink,
  BotChannelSaveInput,
  BotChannelDeleteInput,
  BotChannelToggleInput,
  BotChannelActionInput,
  BotChannelPairCodeCreateInput,
  BotChannelStatusView,
  BotChannelTestResult,
  BotMemberAddInput,
  BotMemberRemoveInput,
  BotRoutineSummary,
  BotRoutineUpsertInput,
  BotRoutineToggleInput,
  BotRoutineActionInput,
  BotBuiltinLoopConfigureInput,
  BotBuiltinLoopRunNowInput,
} from "./bot.js";
import {
  AutomationWebhookConfigSchema,
  WebhookChannelSaveSchema,
  WebhookChannelDeleteSchema,
  WebhookChannelTestSchema,
  WebhookManualSendSchema,
  SessionNotifyOnceSchema,
  GetSessionNotifyOnceSchema,
  WEBHOOK_CHANNELS_ENC_SETTING_KEY,
  WEBHOOK_CHANNELS_SETTING_KEY,
  WEBHOOK_CHANNEL_KINDS,
  DEFAULT_AUTOMATION_WEBHOOK_CONFIG,
} from "./webhook.js";
import type {
  AutomationWebhookConfig,
  AutomationWebhookStatus,
  DingTalkWebhookChannel,
  DingTalkWebhookConfig,
  FeishuWebhookChannel,
  FeishuWebhookConfig,
  WeComWebhookChannel,
  WeComWebhookConfig,
  GenericWebhookChannel,
  GenericWebhookConfig,
  WebhookChannel,
  WebhookChannelDeleteInput,
  WebhookChannelKind,
  WebhookChannelSaveInput,
  WebhookChannelTestInput,
  WebhookSendResult,
  WebhookManualSendInput,
  WebhookManualSendResult,
  WebhookDeliveryLogEntry,
  SessionNotifyOnceInput,
  GetSessionNotifyOnceInput,
} from "./webhook.js";
import type {
  GitHubContextResult,
  GitHubDeviceCodeInit,
  GitHubDevicePollResult,
  GitHubDevicePollStatus,
  GitHubGenerateIssueResult,
  GitHubIssueDetail,
  GitHubIssueKind,
  GitHubIssueSummary,
  GitHubPullDetail,
  GitHubPullSummary,
  GitHubCommentEntry,
  GitHubRepoCandidate,
  GitHubRepoInfo,
} from "./github.js";

// Re-export the GitHub contracts so consumers can import from "@contracts/ipc"
// (mirrors the relay.ts pattern).
export type {
  GitHubCommentEntry,
  GitHubContextResult,
  GitHubDeviceCodeInit,
  GitHubDevicePollResult,
  GitHubDevicePollStatus,
  GitHubGenerateIssueResult,
  GitHubIssueDetail,
  GitHubIssueKind,
  GitHubIssueSummary,
  GitHubLabelRef,
  GitHubLinkedIssue,
  GitHubLinkedPull,
  GitHubPullDetail,
  GitHubPullFileEntry,
  GitHubPullState,
  GitHubPullSummary,
  GitHubRepoCandidate,
  GitHubRepoInfo,
  GitHubTokenStatus,
  GitHubUserRef,
} from "./github.js";
export {
  GITHUB_MANUAL_REPOS_SETTING_KEY,
  GITHUB_TOKEN_SETTING_KEY,
} from "./github.js";
import type {
  PluginAppInfo,
  PluginAppDataContributions,
  PluginAppPushEvent,
  PluginAppsInstallLocalInput,
  PluginAppsInstallGitInput,
  PluginAppsInstallMarketplaceInput,
  PluginAppsApproveInput,
  PluginAppsSetEnabledInput,
  PluginAppsRemoveInput,
  PluginAppsDevAddInput,
  PluginAppsDevRemoveInput,
  PluginAppsDiscoverInProjectInput,
  PluginAppProjectCandidate,
  PluginAppCatalogEntry,
  PluginAppsCatalogListInput,
  PluginAppsCatalogInstallInput,
  PluginAppsGetSettingsInput,
  PluginAppsSetSettingsInput,
  PluginAppsRegisterFrameInput,
  PluginAppsEditorOpenInput,
  PluginAppsEditorCloseInput,
  PluginAppsEditorFlushInput,
  PluginAppsEditorSaveInput,
  PluginAppsEditorReloadInput,
  PluginAppsWorkerActionInput,
  PluginAppsResyncInput,
  PluginAppsUpdateInput,
  PluginAppsCheckUpdatesInput,
  PluginAppUpdateCheckResult,
  PluginEditorOpenResult,
  PluginMentionDescriptor,
  PluginMentionCandidate,
  PluginMentionResolveResult,
  PluginAppsSearchMentionInput,
  PluginAppsResolveMentionInput,
} from "./pluginApp.js";
import { PluginMentionRefSchema } from "./pluginApp.js";

export * from "./pluginApp.js";

// Re-export relay types so consumers can import from "@contracts/ipc".
export type {
  RelayState,
  RelayStatus,
  RelayVpsConfig,
  RelayVpsConfigInput,
  RelayForwarderChoice,
} from "./relay.js";
export {
  RelayVpsConfigSchema,
  RELAY_CONFIG_SETTING_KEY,
  RELAY_DEFAULT_PUBLIC_PORT,
} from "./relay.js";

// Re-export remote host types used by desktop remote-window IPC.
import type { GatewayHostSummary, MobileHostInfo, RemoteHost, StoredRemoteHost } from "./mobile.js";
export type { GatewayHostSummary, MobileHostInfo, RemoteHost, StoredRemoteHost };

/**
 * Default provider id — used when no provider is explicitly specified for a
 * new session. Currently "claude-sdk" (Claude Agent SDK).
 */
export const DEFAULT_PROVIDER_ID = "claude-sdk";

/**
 * Setting key under which the user's color-scheme preference is persisted.
 * Value is one of {@link ThemeName}: "dark" | "light" | "system". Shared
 * between main (theme module + IPC handler) and renderer (settings panel +
 * inline FOUC script) so the string never drifts.
 */
export const THEME_SETTING_KEY = "theme";

/** zod schema for the theme preference (used by SetThemeSchema). */
export const ThemeNameSchema = z.enum(["dark", "light", "system"]);

/**
 * Setting key under which the UI theme STYLE preference is persisted
 * (prototypes/theme-sketch-redesign.html). Orthogonal to THEME_SETTING_KEY
 * (light/dark): the renderer mirrors the value as a `.sketch` class on <html>
 * next to `.dark`, and nativeTheme never sees it. Rides the generic
 * setting.get/set IPC like the other ui.* keys (first-paint getMany →
 * sessionStore.themeStyle).
 */
export const THEME_STYLE_SETTING_KEY = "ui.themeStyle";

/** zod schema for the theme-style preference (type lives in theme.ts). */
export const ThemeStyleSchema = z.enum(["classic", "sketch"]);

/**
 * Setting key under which the color-palette preset for the `"sketch"` theme
 * style is persisted (`"cotton" | "washi" | "stone"`). Applied as
 * `data-sketch-palette` on <html> alongside `.sketch` and `.dark`.
 */
export const SKETCH_PALETTE_SETTING_KEY = "ui.sketchPalette";

/** zod schema for the sketch palette preference (type lives in theme.ts). */
export const SketchPaletteSchema = z.enum(["cotton", "washi", "stone"]);

/**
 * Setting key under which the custom UI font family is persisted (empty
 * string = follow the stylesheet default stack). Only meaningful under the
 * "classic" theme style — sketch always renders the bundled handwriting face
 * (--sk-font). The value is a single font family name; the renderer composes
 * it into a full CSS font-family stack with the system UI stack as fallback
 * (see applyUiFontFamily in renderer lib/theme.ts), so a font uninstalled
 * after the fact degrades gracefully instead of breaking the chrome. Rides
 * the generic setting.get/set IPC like the other ui.* keys (first-paint
 * getMany → sessionStore.uiFontFamily).
 */
export const UI_FONT_FAMILY_SETTING_KEY = "ui.uiFontFamily";

/**
 * Setting key under which the auto-update flow state is persisted, so reopening
 * the About panel (or restarting the app mid-download) restores the progress /
 * "ready to install" banner instead of dropping the user back to idle.
 *
 * Value is a JSON-encoded {@link PersistedUpdateState} string. The main process
 * writes it from the autoUpdater event callbacks; the renderer reads it on mount
 * via the generic `setting.get` IPC and clears it after install.
 */
export const UPDATE_STATE_SETTING_KEY = "update.state";

/**
 * Display mode for the center pane:
 *  - "single" (default): clicking a thread in the left bar replaces the
 *    center pane content (legacy behavior).
 *  - "tabs": threads accumulate as tabs along the top of the center pane.
 *    Closing a tab leaves any in-flight turn running in the background;
 *    re-opening the thread restores the live state.
 *
 * Persisted in the `settings` table under this key; the renderer reads it
 * at boot via the generic `setting.get` IPC and applies it to the
 * sessionStore's `displayMode` field.
 */
export const DISPLAY_MODE_SETTING_KEY = "ui.displayMode";

/**
 * Search-dialog file-type filter history. Persisted in the `settings` table
 * under this key as a JSON string array (most recent first, deduplicated,
 * capped) — the search dialog feeds it into a `<datalist>` so users can
 * re-pick file types they've typed before.
 */
export const SEARCH_FILE_TYPES_SETTING_KEY = "ui.search.fileTypes";

/** zod schema + TS union for the display-mode preference. The `single`
 *  (单会话) mode was removed on 2026-10-31 — the tab bar is the only center
 *  layout now, so the schema pins the single remaining value. A persisted
 *  `ui.displayMode = "single"` blob simply fails this schema and is ignored
 *  at hydration (sessionStore never reads the key anymore, either — the
 *  field is a constant). */
export const DisplayModeSchema = z.enum(["tabs"]);
export type DisplayMode = z.infer<typeof DisplayModeSchema>;

/**
 * Split-view membership for the `single` display mode: the ordered sessionIds
 * shown simultaneously in the center 2×2 grid (2 = side-by-side, 3 = top row
 * + bottom-left, 4 = full grid). Persisted in the `settings` table under this
 * key as a JSON string array. Length < 2 means "no split" (normal single
 * view); dead ids are dropped during hydration and a remainder below 2
 * collapses back to the plain single view.
 */
export const SPLIT_SESSIONS_SETTING_KEY = "ui.splitSessions";

/**
 * Controls where file previews/editor open:
 * - `"center"`: full-width in the center pane (mutually exclusive with chat)
 * - `"center-split"`: split side-by-side with chat inside the center pane (50/50 by default)
 * - `"sidebar"`: dual-column preview inside the right sidebar's Files panel
 */
export const TABS_FILE_PREVIEW_PLACEMENT_SETTING_KEY = "ui.tabsFilePreviewPlacement";
export const TabsFilePreviewPlacementSchema = z.enum(["center", "center-split", "sidebar"]);
export type TabsFilePreviewPlacement = z.infer<typeof TabsFilePreviewPlacementSchema>;

/**
 * Whether the right panel's Files tab hides the directory tree and renders
 * the editor/preview column full-width instead (toggled from the tree
 * header's sidebar button — the former center/sidebar placement toggle;
 * placement itself stays reachable from the editor's ⋯ menu and the unified
 * tab bar). Same hydration pattern as `ui.tabBarMultiRow`.
 */
export const FILE_TREE_HIDDEN_SETTING_KEY = "ui.fileTreeHidden";

/**
 * Tab-bar layout preference: when "true", the center tab strips (unified
 * bar in `tabs` displayMode, plus the session strip / editor file strip in
 * `single` mode) wrap their tabs onto multiple rows instead of scrolling
 * one horizontal row (capped at ~3 rows, then vertical scroll). Toggled
 * from the tab bars' "⋯" overflow menu. Same hydration pattern as
 * `ui.displayMode` (first-paint getMany → sessionStore.tabBarMultiRow).
 */
export const TAB_BAR_MULTI_ROW_SETTING_KEY = "ui.tabBarMultiRow";

/**
 * When "true", picking a file from the composer's @-mention picker keeps a
 * lightweight `@<basename>` token in the message body at the original
 * position (instead of deleting the trigger token), and the transcript
 * renders that token as an inline pill while hiding the stacked file card
 * at the top of the bubble (issue #22). The full `@path` reference still
 * goes to the model via the prompt tail; only the presentation changes.
 * Same hydration pattern as `ui.tabBarMultiRow`.
 */
export const INLINE_FILE_MENTION_SETTING_KEY = "ui.inlineFileMention";

/**
 * Left-bar view preference:
 *  - "stream" (default): the session-first activity view ("动态").
 *  - "tree": the classic project → session tree ("项目").
 *
 * Persisted in the `settings` table under this key, same hydration pattern
 * as `ui.displayMode` (first-paint getMany → sessionStore.leftBarMode).
 */
export const LEFTBAR_MODE_SETTING_KEY = "ui.leftBarMode";
export const LeftBarModeSchema = z.enum(["tree", "stream"]);
export type LeftBarMode = z.infer<typeof LeftBarModeSchema>;

/**
 * Setting keys persisting the left-bar tree's expand/collapse state (JSON
 * `Record<string, boolean>` maps + one boolean flag) so a restart restores
 * the exact view the user left behind:
 *
 *  - `leftbar.expandedProjects`: projectId → expanded. Absent key = the
 *    node-type default (collapsed until opened; the landing / active
 *    session's project still auto-expands transiently on boot).
 *  - `leftbar.expandedWorktrees`: normWorktreeKey(path) → expanded. Same
 *    absent-key-means-collapsed semantics as the in-memory map it mirrors.
 *  - `leftbar.archivedOpen`: "true"/"false" — the archived shelf, shared by
 *    the tree view's bin and the stream view's shelf (one data source).
 *  - `leftbar.collapsedGroups`: groupName → collapsed. Mirrored from the
 *    grouped view's group headers — INVERTED default vs. the maps above:
 *    absent key = expanded (groups render open until folded), so only the
 *    collapsed ones ever appear in the blob.
 *  - `leftbar.pinnedSessionsOpen` / `leftbar.pinnedProjectsOpen`:
 *    "true"/"false" — the pinned-sessions and pinned-projects section
 *    headers (both default open).
 *
 * Only EXPLICIT user toggles are written back; auto-expansions stay
 * transient (re-applied by the landing/activation chain on boot).
 */
export const LEFTBAR_EXPANDED_PROJECTS_SETTING_KEY = "leftbar.expandedProjects";
export const LEFTBAR_EXPANDED_WORKTREES_SETTING_KEY = "leftbar.expandedWorktrees";
export const LEFTBAR_ARCHIVED_OPEN_SETTING_KEY = "leftbar.archivedOpen";
export const LEFTBAR_COLLAPSED_GROUPS_SETTING_KEY = "leftbar.collapsedGroups";
export const LEFTBAR_PINNED_SESSIONS_OPEN_SETTING_KEY = "leftbar.pinnedSessionsOpen";
export const LEFTBAR_PINNED_PROJECTS_OPEN_SETTING_KEY = "leftbar.pinnedProjectsOpen";

/**
 * UI language preference:
 *  - "zh" (default): Simplified Chinese — the project's original UI language.
 *  - "en": English.
 *
 * Persisted in the `settings` table under this key; the renderer reads it at
 * boot (first-paint `setting.getMany` batch) into the sessionStore's `locale`
 * field. All translated components subscribe to `locale` via `useI18n()` and
 * re-render immediately when it flips — no restart needed.
 */
export const UI_LOCALE_SETTING_KEY = "ui.locale";

/**
 * Setting key under which the CONFIRMED 定时任务提案 cards are persisted (JSON
 * array of proposal fingerprints — FNV-1a hex of the card's raw JSON).
 *
 * Confirming a proposal card must be durable INDEPENDENT of the task row:
 * the card renders from message content, so after a restart its「已创建」
 * state can only come from this ledger. Deleting the scheduled task must NOT
 * re-open the proposal — the decision, once made, is what's persisted here.
 */
export const AUTOMATION_CONFIRMED_PROPOSALS_SETTING_KEY = "automation.confirmedProposals";

/**
 * Setting key persisting the stream-tail quick-reply bar preferences and
 * custom phrase list (JSON matching QuickRepliesConfigSchema).
 * `items: null` means "not customized yet → follow locale built-in defaults".
 */
export const UI_QUICK_REPLIES_SETTING_KEY = "ui.quickReplies";

export const QuickReplyActionSchema = z.enum(["send", "insert"]);
export type QuickReplyAction = z.infer<typeof QuickReplyActionSchema>;

export const QuickReplyItemSchema = z.object({
  id: z.string().min(1).max(64),
  /** Optional short label rendered on the pill; falls back to `text`. */
  label: z.string().max(60).optional(),
  /** Actual text sent or inserted into the composer. Supports `{cursor}` for insert mode. */
  text: z.string().min(1).max(500),
  /** "send" = immediate send when composer is empty & idle; "insert" = fill editor & focus. */
  action: QuickReplyActionSchema,
  /** Pinned items appear directly on the inline stream-tail quick-reply bar. */
  pinned: z.boolean(),
});
export type QuickReplyItem = z.infer<typeof QuickReplyItemSchema>;

export const QuickReplyDisplayModeSchema = z.enum(["collapsed", "inline"]);
export type QuickReplyDisplayMode = z.infer<typeof QuickReplyDisplayModeSchema>;

export const QuickRepliesConfigSchema = z.object({
  enabled: z.boolean(),
  items: z.array(QuickReplyItemSchema).max(50).nullable(),
  /** Optional display mode: "collapsed" (default, composer top-right pill) or
   *  "inline" (legacy stream-tail full row). Kept optional so existing SQLite
   *  rows storing only `{ enabled, items }` remain valid with zero migration. */
  displayMode: QuickReplyDisplayModeSchema.optional(),
});
export type QuickRepliesConfig = z.infer<typeof QuickRepliesConfigSchema>;

/** zod schema + TS union for the UI language preference. */
export const LocaleSchema = z.enum(["zh", "en"]);
export type Locale = z.infer<typeof LocaleSchema>;

/**
 * Setting key under which the session auto-archive rules are persisted (JSON).
 *
 * A session is auto-archived when its `updated_at` (bumped by every activity)
 * is older than the project's effective threshold: `overrides[projectId]`
 * when present, otherwise `defaultDays`. A threshold of `0` means "never
 * archive". Pinned and running sessions are always excluded. The main-process
 * AutoArchiver reads this key fresh on every tick, so a settings change takes
 * effect on the next tick without any push sync.
 */
export const AUTO_ARCHIVE_SETTING_KEY = "session.autoArchive";

/**
 * Setting key persisting the composer's default working environment for NEW
 * sessions ("true" = isolated worktree, "false"/absent = local project root).
 * Read at first paint into sessionStore's `worktreeMode` slot; written by
 * setWorktreeMode whenever the default (not a session-specific intent) flips.
 */
export const SESSION_WORKTREE_DEFAULT_SETTING_KEY = "session.worktreeDefault";

/**
 * Setting key persisting the managed ROOT directory for isolated-session
 * worktrees (absolute path; empty/absent = the default
 * <userData>/worktrees). Read fresh on every worktree creation, so a change
 * only affects FUTURE worktrees — materialized sessions keep their recorded
 * path regardless.
 */
export const WORKTREE_ROOT_SETTING_KEY = "worktree.root";

/**
 * Setting key persisting left-bar DISPLAY NAMES for worktree directories, as
 * a JSON map of normalized worktree path → name. Purely cosmetic — a session
 * never reads its worktree name; missing entries fall back to the directory
 * basename. Written by the left bar's "rename worktree" dialog.
 */
export const WORKTREE_NAMES_SETTING_KEY = "worktree.names";

/** Settings key for per-project avatar color overrides ("project.colors") —
 *  a JSON map of projectId → hex. Purely cosmetic; missing entries fall back
 *  to the deterministic name-hash color (see the renderer's
 *  lib/projectAvatar.ts). Written by the new-session panel's project manage
 *  menu; keeping colors out of the projects table avoids a DB migration for
 *  what is a display-only concern (same trade as worktree.names). */
export const PROJECT_COLORS_SETTING_KEY = "project.colors";

/** Settings key for per-project Antigravity account preference ("antigravity.projectAccounts") —
 *  a JSON map of projectId → accountId. */
export const ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY = "antigravity.projectAccounts";

/** zod schema for the auto-archive rules persisted under AUTO_ARCHIVE_SETTING_KEY. */
export const AutoArchiveConfigSchema = z.object({
  /** Master switch — when false, the AutoArchiver is a no-op. */
  enabled: z.boolean(),
  /** Global default inactivity threshold in days; applies to every project
   *  without an explicit override. */
  defaultDays: z.number().int().min(0),
  /** Per-project overrides: projectId -> threshold in days (`0` = never
   *  archive). Projects absent from this map inherit `defaultDays`. */
  overrides: z.record(z.string(), z.number().int().min(0)),
});
export type AutoArchiveConfig = z.infer<typeof AutoArchiveConfigSchema>;

export const DEFAULT_AUTO_ARCHIVE_CONFIG: AutoArchiveConfig = {
  enabled: false,
  defaultDays: 30,
  overrides: {},
};

/**
 * Parse the raw settings-table value into an AutoArchiveConfig. Any malformed
 * or missing value falls back to the disabled default — shared by the main
 * AutoArchiver and the renderer's settings hydration.
 */
export function parseAutoArchiveConfig(raw: string | null | undefined): AutoArchiveConfig {
  if (!raw) return { ...DEFAULT_AUTO_ARCHIVE_CONFIG, overrides: {} };
  try {
    const parsed = AutoArchiveConfigSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // fall through to the default
  }
  return { ...DEFAULT_AUTO_ARCHIVE_CONFIG, overrides: {} };
}


/**
 * Setting key under which the chat message-stream density is persisted.
 *  - "compact"    : tighter vertical rhythm — denser, more messages per fold.
 *  - "comfortable" (default): the historical look (assistant `mt-3` / user
 *    `mt-5`, block gap `space-y-2`).
 *  - "cozy"       : more breathing room between rows and blocks.
 *
 * Drives two CSS custom properties written on <html> by lib/appearance.ts:
 *   --chat-row-gap-assistant / --chat-row-gap-user (top margin of each row)
 *   --chat-block-gap (gap between blocks inside a single message)
 * with static fallbacks in styles.css so the uncustomized state matches the
 * old hardcoded values. Mirrors the displayMode pipeline.
 */
export const UI_CHAT_DENSITY_SETTING_KEY = "ui.chatDensity";

/** zod schema + TS union for the chat density preference. */
export const ChatDensitySchema = z.enum(["compact", "comfortable", "cozy"]);
export type ChatDensity = z.infer<typeof ChatDensitySchema>;

/**
 * Setting key under which the user's preferred left-bar project view is
 * persisted. `"flat"` (default) renders projects as a flat list; `"grouped"`
 * clusters them under collapsible headers keyed by `Project.group`. Mirrors
 * the displayMode pipeline (hydrated in sessionStore.init, written on toggle).
 */
export const UI_PROJECT_VIEW_SETTING_KEY = "ui.projectView";

/** zod schema + TS union for the left-bar project view preference. */
export const ProjectViewSchema = z.enum(["flat", "grouped"]);
export type ProjectView = z.infer<typeof ProjectViewSchema>;

/**
 * Setting key under which per-group metadata (color + display order) is
 * persisted as a JSON object keyed by group name. Groups are not a first-class
 * DB entity — they're derived from `Project.group` — so their metadata lives
 * here alongside the projects that reference them.
 *
 * Value shape: `Record<groupName, { color?: "R G B"|null, order?: number }>`.
 * `color` follows the same "R G B" triplet convention as userMessageColor /
 * accentColor (null = default theme color). `order` is ascending; groups
 * missing from the blob fall back to first-appearance order. Stale entries
 * for dissolved groups are harmless (filtered out on read by active groups).
 */
export const UI_PROJECT_GROUPS_SETTING_KEY = "ui.projectGroups";

/** Setting key under which the last-activated project id is persisted, so
 *  `init()` can restore the user's previous landing project on the next
 *  launch instead of always falling back to the first project. Written
 *  alongside {@link UI_LAST_SESSION_SETTING_KEY} whenever a session is
 *  activated (selectSession / openTab). Fire-and-forget: a failed write just
 *  means the next launch falls back to the default first-project selection. */
export const UI_LAST_PROJECT_SETTING_KEY = "ui.lastProjectId";

/** Setting key under which the last-activated session id is persisted.
 *  Paired with {@link UI_LAST_PROJECT_SETTING_KEY}; restored by `init()` to
 *  re-open the exact thread the user was on before quitting. */
export const UI_LAST_SESSION_SETTING_KEY = "ui.lastSessionId";

/**
 * Setting key persisting the stream sidebar's project scope filter
 * ("ui.leftBarMode" = "stream") so re-entering the view — remount or relaunch
 * — restores the last selected project / group / worktree instead of
 * resetting to the unfiltered view. Encoded exactly like the component's
 * scope state: "" = 全部项目, "g:<name>" = a group, "wt:<normWorktreeKey>" =
 * a worktree checkout, otherwise a projectId. A stale id (project deleted or
 * archived since) is degraded to the unfiltered view by the sidebar's
 * validation at render time, not here.
 */
export const UI_STREAM_SCOPE_SETTING_KEY = "ui.streamScope";

/**
 * Setting key persisting which project sections are collapsed in the stream
 * sidebar ("ui.leftBarMode" = "stream") as a JSON map `{ [projectId]: true }`.
 * Projects absent from the map default to expanded.
 */
export const UI_STREAM_COLLAPSED_PROJECTS_SETTING_KEY = "ui.streamCollapsedProjects";

/**
 * Setting key persisting the MRU order of project ids chosen in the stream
 * sidebar's "new session" project picker ("ui.leftBarMode" = "stream") as a
 * JSON string array (most recently selected project first). Stale ids
 * (deleted or archived projects) are ignored when ranking the picker list.
 */
export const UI_STREAM_RECENT_PROJECTS_SETTING_KEY = "ui.streamRecentProjects";

/** Metadata for a single project group. */
export const ProjectGroupMetaSchema = z.object({
  color: z.string().nullable().optional(),
  order: z.number().optional(),
});
export type ProjectGroupMeta = z.infer<typeof ProjectGroupMetaSchema>;

/** Per-group metadata map (groupName → { color, order }). */
export const ProjectGroupsMetaSchema = z.record(z.string(), ProjectGroupMetaSchema);
export type ProjectGroupsMeta = z.infer<typeof ProjectGroupsMetaSchema>;

/**
 * Setting key under which the user's keyboard-shortcut overrides are persisted
 * as a JSON object: `{ commandId: Accelerator }`. Only user-changed bindings
 * are stored — commands absent from this map fall back to the compiled-in
 * `DEFAULT_SHORTCUTS` table, so a version bump that adds new defaults takes
 * effect automatically while preserving older overrides.
 *
 * The Accelerator is platform-neutral: `cmd: true` means "the primary
 * modifier" (⌘ on macOS, Ctrl elsewhere). The renderer resolves it for
 * display and matching. Mirrors the displayMode pipeline.
 */
export const UI_SHORTCUTS_SETTING_KEY = "ui.shortcuts";

/** zod schema for a single accelerator. All three modifiers are always
 *  present (default false); `key` is the normalized main key, lowercase
 *  for letters ("k"), or a named key ("f1", "space", "escape"). */
export const AcceleratorSchema = z.object({
  key: z.string(),
  cmd: z.boolean().default(false),
  shift: z.boolean().default(false),
  alt: z.boolean().default(false),
});
export type Accelerator = z.infer<typeof AcceleratorSchema>;

/** zod schema for the whole override map: commandId → Accelerator. */
export const ShortcutBindingsSchema = z.record(z.string(), AcceleratorSchema);
export type ShortcutBindings = z.infer<typeof ShortcutBindingsSchema>;

/**
 * Setting key under which the mouse-gesture settings are persisted as one
 * JSON blob: `{ enabled, trigger, overrides }`. `overrides` follows the same
 * overrides-only rule as `ui.shortcuts`: only user-rebound bindings are
 * stored (commandId → direction sequence); every other command falls back to
 * the compiled-in `DEFAULT_GESTURES` table (see lib/gestures.ts), so a version
 * bump that adds new default gestures takes effect automatically while
 * preserving older overrides.
 */
export const UI_GESTURES_SETTING_KEY = "ui.gestures";

/** One mouse-gesture direction, screen coordinates (y grows downward). */
export const GestureDirectionSchema = z.enum([
  "L", "R", "U", "D", "UL", "UR", "DL", "DR",
]);
export type GestureDirection = z.infer<typeof GestureDirectionSchema>;

/** A complete gesture stroke: 1–8 quantized direction segments (e.g. ["D","R"]). */
export const GestureSequenceSchema = z.array(GestureDirectionSchema).min(1).max(8);
export type GestureSequence = z.infer<typeof GestureSequenceSchema>;

/** Whole-blob schema for `ui.gestures`. */
export const GestureSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  trigger: z.enum(["right", "middle"]).default("right"),
  overrides: z.record(z.string(), GestureSequenceSchema).default({}),
});
export type GestureSettings = z.infer<typeof GestureSettingsSchema>;

/**
 * Setting key under which the user's preferred chat content font size (px)
 * is persisted. Value is a numeric string like "14". Validated/clamped in
 * the renderer store action (12–20 px). Mirrors the displayMode pipeline.
 */
export const UI_CHAT_FONT_SIZE_SETTING_KEY = "ui.chatFontSize";

/**
 * Setting key under which the user's preferred right-panel (files / git /
 * terminal) font size (px) is persisted. Value is a numeric string like
 * "14". Validated/clamped in the renderer store action (10–22 px). Drives
 * the `--right-panel-font-size` CSS var (and its `--rp-fs-*` derived
 * variants) plus the xterm terminal fontSize. Mirrors the chatFontSize
 * pipeline.
 */
export const UI_RIGHT_PANEL_FONT_SIZE_SETTING_KEY = "ui.rightPanelFontSize";

/**
 * Setting key under which the paste-to-card promotion threshold (character
 * count) is persisted. Value is a numeric string like "200". When a paste
 * exceeds this many characters (or spans more than the hardcoded line
 * threshold of 3), it's promoted to a content-tag chip above the composer
 * instead of being inserted inline. Validated/clamped in the renderer store
 * action (50–5000).
 */
export const UI_PASTE_TAG_THRESHOLD_CHARS_SETTING_KEY = "ui.pasteTagThresholdChars";

/**
 * Setting key under which the "paste as plain text" preference is persisted
 * (issue #23). Value is "true"/"false" (default false). When true, pastes are
 * always inserted inline as plain text at the caret — the paste-to-card
 * promotion (and its threshold above) is bypassed entirely. Same hydration
 * pattern as `ui.inlineFileMention`.
 */
export const PASTE_PLAIN_TEXT_SETTING_KEY = "ui.pastePlainText";

/**
 * Setting key under which the default speech-recognition language is
 * persisted. Value is a BCP-47-ish tag like "zh-CN" or "en-US" (used to pick
 * the ASR model / decoder language). Hydrated into sessionStore.voiceLang.
 */
export const UI_VOICE_LANG_SETTING_KEY = "ui.voiceLang";

/**
 * Setting key under which the chosen voice engine is persisted: "zipformer"
 * (streaming Chinese Zipformer — live interim results) or "parakeet" (offline
 * NVIDIA Parakeet — higher accuracy, no interim). Falls back to "zipformer"
 * when the parakeet engine/model is unavailable. Hydrated into
 * sessionStore.voiceEngine.
 */
export const UI_VOICE_ENGINE_SETTING_KEY = "ui.voiceEngine";

/** zod schema + TS union for the voice ASR engine. */
export const VoiceEngineSchema = z.enum(["zipformer", "parakeet"]);
export type VoiceEngine = z.infer<typeof VoiceEngineSchema>;

/**
 * Setting key under which the user's mic permission grant is cached
 * ("granted" | "denied" | ""). The main window's permission handler lets the
 * renderer request the microphone; this caches the outcome so the composing
 * mic button can show a clear "grant access" state instead of silently
 * failing. Managed by the renderer voice store action.
 */
export const UI_VOICE_MIC_PERMISSION_SETTING_KEY = "ui.voiceMicPermission";

/**
 * Setting key under which the active voice model id is persisted (one of the
 * ids in {@link VOICE_MODEL_CATALOG}). Choosing a model in Settings →
 * 语音输入 → 下载模型 writes this, and the engine resolves the model's files
 * under the download dir at `voice.start`. Empty = no model selected.
 */
export const UI_VOICE_MODEL_SETTING_KEY = "ui.voiceModel";

/**
 * Setting key under which the list of downloaded voice models is persisted as
 * a JSON array of the model ids present on disk (from the catalog). Kept in
 * sync by main after each download completes/removes; the settings panel reads
 * it to render the "已下载" list.
 */
export const UI_VOICE_DOWNLOADED_MODELS_SETTING_KEY = "ui.voiceDownloadedModels";

/**
 * Setting key under the local directory that downloaded voice model files are
 * kept in (absolute path, or empty string for the default `userData/models/voice`).
 * Each catalog model lives in `<dir>/<model-id>/`. The engine validates the files
 * exist at `voice.start` time and surfaces a clear "模型未下载" error.
 */
export const UI_VOICE_MODEL_DIR_SETTING_KEY = "ui.voiceModelDir";

/**
 * Setting key under which the time of the last dictation (`voice.start`) is
 * persisted as a epoch-ms string. The ASR model is ~300 MB of resident native
 * memory, so it is NOT preloaded for everyone at boot: main warms it during
 * startup only when the user dictated recently (see `RECENT_USE_MS` in
 * speechRecognizer.ts); everyone else loads it on the first mic click.
 * Empty/absent = never dictated on this install.
 */
export const UI_VOICE_LAST_USED_SETTING_KEY = "ui.voiceLastUsedAt";

/** Get the current effective model root (the user-customized path when set,
 *  otherwise the default `userData/models/voice`). Returned to the settings
 *  panel so it can render the current value. */
export const GetVoiceModelDirSchema = z.object({});
export type GetVoiceModelDirInput = z.infer<typeof GetVoiceModelDirSchema>;
export const GetVoiceModelDirResultSchema = z.object({
  /** The active root (never empty — resolves the default). */
  modelDir: z.string(),
  /** True when the user has customized the path. */
  isCustom: z.boolean(),
});
export type GetVoiceModelDirResult = z.infer<typeof GetVoiceModelDirResultSchema>;

/** Change the model root directory. The new path must be an absolute, writable
 *  directory; the call validates and rejects bad input. An empty string resets
 *  to the default `userData/models/voice` root. The new root is then scanned
 *  for already-downloaded catalog models so the renderer can update the list
 *  in a single round-trip. */
export const SetVoiceModelDirSchema = z.object({
  /** Absolute path, or "" to reset to the default. */
  modelDir: z.string(),
});
export type SetVoiceModelDirInput = z.infer<typeof SetVoiceModelDirSchema>;
export const SetVoiceModelDirResultSchema = z.object({
  modelDir: z.string(),
  isCustom: z.boolean(),
  /** Catalog models found under the new root. */
  downloaded: z.array(z.string()),
});
export type SetVoiceModelDirResult = z.infer<typeof SetVoiceModelDirResultSchema>;

/**
 * Setting key under which the draggable panel widths are persisted as a JSON
 * object: `{ left, right, bottomTerminal, editor }`.
 *  - `left` / `right`: side-bar widths in px (clamped 180–500 / 240–640).
 *  - `bottomTerminal`: bottom terminal bar height in px (clamped 80–600).
 *  - `editor`: editor-column share of the center pane as a percentage 0–100
 *    (clamped 20–80); the chat column gets the remainder.
 * Hydrated + clamped in sessionStore.init(); written (debounced) on drag end.
 */
export const UI_PANE_WIDTHS_SETTING_KEY = "ui.paneWidths";

/**
 * Setting key under which the user's custom user-message background color
 * is persisted. Value is a space-separated "R G B" triplet (e.g.
 * "124 58 237") so it composes with Tailwind's <alpha-value> placeholder.
 * An empty string / null means "use the theme default" (the --user-bubble
 * CSS var defined in styles.css per :root/.dark).
 */
export const UI_USER_MSG_COLOR_SETTING_KEY = "ui.userMessageColor";

/**
 * Setting key under which the user's custom brand/accent color is persisted.
 * Value is a space-separated "R G B" triplet (e.g. "5 150 105") so it
 * composes with Tailwind's <alpha-value> placeholder via the `accent` color
 * token. An empty string / null means "use the theme default" (the --accent
 * CSS var defined in styles.css per :root/.dark — emerald-600 in light,
 * emerald-500 in dark). Unlike --user-bubble (chat-only), --accent is the
 * global emphasis color: buttons, links, selected states, focus rings, and
 * the accent highlights in the three prompt cards all follow it.
 */
export const UI_ACCENT_COLOR_SETTING_KEY = "ui.accentColor";

/**
 * Setting key under which the user's per-mode editor color-scheme choice is
 * persisted. Value is a JSON object `{ "dark": "<id>", "light": "<id>" }` with
 * one Monaco scheme id per app theme — the ids name themes registered by the
 * renderer's lib/editorThemes.ts (mcode-dark, mcode-one-dark, …), so the ids
 * are only meaningful renderer-side; the store validates them on hydrate and
 * falls back to the defaults on any unknown value. Missing/empty = defaults
 * (the "Mcode" pair: chrome mirroring the app tokens, stock token palettes).
 */
export const UI_EDITOR_THEME_SETTING_KEY = "ui.editorTheme";

/**
 * Setting key under which the active right-panel tab is persisted.
 * Value is one of "files" | "git" | "orch" (the global rail tabs). The right
 * panel reads it at boot and restores the last-used tab. The "turns" (turn
 * flow), "sidechat" (sub-sessions) and "browser" (embedded sidebar browser)
 * tabs are session-scoped: they are opened per session via the rail's "+"
 * menu and never persisted here; a legacy persisted value is ignored at boot.
 * (Terminal used to live here as a tab but moved to the bottom bar; a persisted
 * "terminal" value is rejected by the schema and falls back to "files".)
 */
export const UI_RIGHT_PANEL_TAB_SETTING_KEY = "ui.rightPanelTab";

/**
 * Setting key persisting the right-panel top rail customization (Plan A):
 * label display mode, semantic color tint, group divider, explicit pinned
 * order, hidden panel IDs (collapsed into the Panel Hub while staying active
 * in the background), and per-item custom color overrides.
 */
export const UI_RIGHT_PANEL_RAIL_CONFIG_SETTING_KEY = "ui.rightPanelRailConfig";

export const RightPanelRailLabelModeSchema = z.enum(["active", "all", "icon"]);
export type RightPanelRailLabelMode = z.infer<typeof RightPanelRailLabelModeSchema>;

export const RightPanelRailOrientationSchema = z.enum(["horizontal", "vertical"]);
export type RightPanelRailOrientation = z.infer<typeof RightPanelRailOrientationSchema>;

export const RightPanelRailVerticalPlacementSchema = z.enum(["standalone", "embedded"]);
export type RightPanelRailVerticalPlacement = z.infer<typeof RightPanelRailVerticalPlacementSchema>;

export const RightPanelRailVerticalWidthSchema = z.union([
  z.literal(36),
  z.literal(40),
  z.literal(44),
]);
export type RightPanelRailVerticalWidth = z.infer<typeof RightPanelRailVerticalWidthSchema>;

export const RightPanelRailConfigSchema = z.object({
  orientation: RightPanelRailOrientationSchema.default("horizontal"),
  verticalPlacement: RightPanelRailVerticalPlacementSchema.default("standalone"),
  verticalWidth: RightPanelRailVerticalWidthSchema.default(40),
  labelMode: RightPanelRailLabelModeSchema.default("active"),
  colorTint: z.boolean().default(true),
  groupDivider: z.boolean().default(true),
  pinnedOrder: z.array(z.string()).default([]),
  hiddenIds: z.array(z.string()).default([]),
  customColors: z.record(z.string(), z.string()).default({}),
});
export type RightPanelRailConfig = z.infer<typeof RightPanelRailConfigSchema>;

export const DEFAULT_RIGHT_PANEL_RAIL_CONFIG: RightPanelRailConfig = {
  orientation: "horizontal",
  verticalPlacement: "standalone",
  verticalWidth: 40,
  labelMode: "active",
  colorTint: true,
  groupDivider: true,
  pinnedOrder: [],
  hiddenIds: [],
  customColors: {},
};

/**
 * Setting key under which the settings page's last-viewed section is
 * persisted, so a plain re-open of the settings modal lands where the user
 * left off. Value is one of the SettingsPage nav ids ("general",
 * "custom-models", …). The ids are renderer-local (defined by the settings
 * nav table), so hydration keeps the raw string and the page validates it
 * against its nav table before use — an unknown/stale id from an older
 * build falls back to the first nav item. Explicit deep links
 * (setSettingsOpen(true, id)) still win for that open and update the value.
 */
export const UI_SETTINGS_SECTION_SETTING_KEY = "ui.settingsSection";

/** zod schema + TS union for the right-panel tab preference. The SESSION-
 *  scoped tabs — "turns" (turn flow), "sidechat" (sub-sessions) and "browser"
 *  (embedded sidebar browser) — are opened per session via the rail's "+"
 *  menu (each session remembers its own open set + active tab); they are
 *  never written to the persisted global tab anymore, the values stay in the
 *  schema only so old persisted values still parse (hydrate then ignores
 *  them, same as "browser"/"orch" always were). "orch" (the orchestration DAG
 *  panel) remains a global tab, session-only in the boot sense: hydrate
 *  ignores a persisted value so it never auto-opens at startup. (An "inbox"
 *  tab used to aggregate worker asks/gates; it was removed — a persisted
 *  "inbox" value is rejected by the schema and falls back to "files".) */
export const RightPanelTabSchema = z.enum([
  "files",
  "git",
  "terminal",
  "browser",
  "turns",
  "sidechat",
  "orch",
  "sched",
  "github",
  "plugins",
]);
export type RightPanelTab = z.infer<typeof RightPanelTabSchema>;
/** The globally-switchable right-panel tabs (fixed rail icons whose active
 *  state is a global user preference). The session-scoped "turns"/"sidechat"/
 *  "browser" tabs are excluded — they live in per-session state, not in this
 *  setting. */
export type RightPanelGlobalTab = Exclude<RightPanelTab, "turns" | "sidechat">;

/**
 * Setting key under which the IDE file editor's open-file list is persisted.
 * Value is a JSON-encoded `string[]` of absolute file paths (the tabs open in
 * the Monaco editor area). Empty/unset = no files open. Restored at boot so
 * the editor state survives restarts. Paths that no longer exist on disk are
 * dropped silently on first open.
 */
export const UI_IDE_OPEN_FILES_SETTING_KEY = "ui.ideOpenFiles";

/**
 * Setting key under which the IDE file editor's active file is persisted.
 * Value is an absolute file path, or empty/null for "none". Must be a member
 * of the open-files list to take effect.
 */
export const UI_IDE_ACTIVE_FILE_SETTING_KEY = "ui.ideActiveFile";

/**
 * Setting key under which the IDE file-tree's expanded directories are
 * persisted. Value is a JSON-encoded `string[]` of absolute directory paths.
 * Restored at boot so the tree re-opens to where the user left it.
 */
export const UI_IDE_EXPANDED_DIRS_SETTING_KEY = "ui.ideExpandedDirs";

/**
 * Setting key under which per-project Markdown preview review annotations are
 * persisted. Value is a JSON-encoded `Record<projectId, MdAnnotation[]>`.
 * Kept strictly in app settings so `.md` source files are never polluted.
 */
export const UI_IDE_MD_ANNOTATIONS_SETTING_KEY = "ui.ideMdAnnotations";

/**
 * Setting key under which the IDE editor's open-mode preference is persisted.
 *  - "tabs"    (default): each opened file accumulates as a tab in the editor
 *               area; the user can have several files open and switch between
 *               them.
 *  - "replace": opening a file replaces whatever was previously open, so at
 *               most one file is ever shown (simpler, lower-clutter).
 * Persisted as one of the two literals; restored at boot.
 */
export const UI_IDE_EDITOR_MODE_SETTING_KEY = "ui.ideEditorMode";

/**
 * Setting key under which the composer's persisted provider/model choice is
 * stored — the "next session" defaults the user picked (SDK + model + custom
 * config). Value is a JSON-encoded `{ providerId, model, customModelId }`
 * object; hydrated at boot so the last pick is pre-selected, and validated
 * against the current model lists (a deleted model falls back to auto).
 */
export const UI_COMPOSER_MODEL_SETTING_KEY = "ui.composerModel";

/**
 * Setting key under which the custom-model id used for git-commit-message
 * generation is persisted. Value is a config id from CustomModelStore, or
 * empty/null for "use built-in model". Shared between main (the generator
 * handler resolves the config) and renderer (the settings panel reads/writes).
 */
export const UI_COMMIT_GEN_MODEL_SETTING_KEY = "ui.commitGenModel";

/**
 * Setting key under which the prompt template for commit-message generation
 * is persisted. Value is a string; the staged diff is appended after it.
 * Empty/unset → use a built-in default prompt.
 */
export const UI_COMMIT_GEN_PROMPT_SETTING_KEY = "ui.commitGenPrompt";

/**
 * Setting key under which the custom-model id used for AI git-conflict
 * resolution is persisted. Same shape as UI_COMMIT_GEN_MODEL_SETTING_KEY
 * (`"configId:roleKey"`); null/empty = use the built-in model. Shared
 * between main (the resolve handler resolves the config) and renderer
 * (the settings panel reads/writes).
 */
export const UI_CONFLICT_RESOLVE_MODEL_SETTING_KEY = "ui.conflictResolveModel";

/**
 * Setting key under which the auto thread-title generation toggle is
 * persisted. Value is `"on"` (enabled) or `"off"` (disabled, default).
 * When enabled, the main process fires a one-shot LLM call on the first
 * user message of a new session to generate a short Chinese title, then
 * overwrites the placeholder title. Shared between main (the title-gen
 * routine reads it) and renderer (the settings panel reads/writes).
 */
export const UI_TITLE_GEN_ENABLED_SETTING_KEY = "ui.titleGenEnabled";

/** zod schema + TS union for the title-gen enabled preference. */
export const TitleGenEnabledSchema = z.enum(["on", "off"]);
export type TitleGenEnabled = z.infer<typeof TitleGenEnabledSchema>;

/**
 * Setting key under which the custom-model id used for auto thread-title
 * generation is persisted. Same shape as UI_COMMIT_GEN_MODEL_SETTING_KEY
 * (`"configId:roleKey"`); null/empty = use the built-in model. Shared
 * between main (the title-gen routine resolves the config) and renderer
 * (the settings panel reads/writes).
 */
export const UI_TITLE_GEN_MODEL_SETTING_KEY = "ui.titleGenModel";

/**
 * Setting key for per-repo collapsed state in the Git panel. Value is a
 * JSON-encoded `Record<string, boolean>` mapping repo paths to collapsed
 * state. Persisted so the collapsed/expanded state survives restarts.
 */
export const UI_GIT_COLLAPSED_REPOS_SETTING_KEY = "ui.gitCollapsedRepos";

/**
 * Setting key under which the user's notification preferences are persisted as
 * a JSON-encoded {@link NotificationPrefs} object. Controls whether OS-level
 * notifications fire (window unfocused) and which event categories trigger
 * them. Hydrated by the main-process NotificationManager at boot.
 */
export const NOTIFICATION_PREFS_SETTING_KEY = "notifications.prefs";

/** User-controllable notification preferences. Persisted under
 *  {@link NOTIFICATION_PREFS_SETTING_KEY}. */
export interface NotificationPrefs {
  /** Master switch for OS-level notifications. When false, no OS
   *  notifications are shown (in-app badges + toasts still work). Default
   *  true. */
  osEnabled: boolean;
  /** Notify on turn completion (non-active session). Default true. */
  turnComplete: boolean;
  /** Notify on errors (non-active session). Default true. */
  errors: boolean;
  /** Notify on blocking events (approval request / question / plan approval).
   *  Default true - these are the highest-value notifications since the agent
   *  is stalled until the user responds. */
  blocking: boolean;
  /** Notify when a backgrounded subagent finishes. Default true. */
  backgroundTasks: boolean;

  /* ── Outbound Webhook session notification rules ── */
  /** Master switch for pushing regular session events to webhook channels. Default false. */
  webhookEnabled: boolean;
  /** Target webhook channel IDs; empty array = all enabled channels. */
  webhookChannelIds: string[];
  /** Push blocking events (approval / question / plan approval) to webhook. Default true. */
  webhookBlocking: boolean;
  /** Push turn completion to webhook (subject to minTurnDurationSec). Default true. */
  webhookTurnComplete: boolean;
  /** Push session errors to webhook. Default true. */
  webhookErrors: boolean;
  /** Push background subagent completion to webhook. Default false. */
  webhookBackgroundTasks: boolean;
  /** Only fire session webhook notifications when the Mcode window is unfocused/minimized. Default true. */
  webhookOnlyWhenUnfocused: boolean;
  /** Minimum turn duration (seconds) before `turn.done` fires a webhook (anti-spam). 0 = always. Default 60. */
  webhookMinTurnDurationSec: number;
}

/** Default notification prefs: OS notifications on; session webhooks opt-in with safe anti-spam defaults. */
export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  osEnabled: true,
  turnComplete: true,
  errors: true,
  blocking: true,
  backgroundTasks: true,
  webhookEnabled: false,
  webhookChannelIds: [],
  webhookBlocking: true,
  webhookTurnComplete: true,
  webhookErrors: true,
  webhookBackgroundTasks: false,
  webhookOnlyWhenUnfocused: true,
  webhookMinTurnDurationSec: 60,
};

/** zod schema for the notification prefs JSON blob. */
export const NotificationPrefsSchema = z.object({
  osEnabled: z.boolean().default(true),
  turnComplete: z.boolean().default(true),
  errors: z.boolean().default(true),
  blocking: z.boolean().default(true),
  backgroundTasks: z.boolean().default(true),
  webhookEnabled: z.boolean().default(false),
  webhookChannelIds: z.array(z.string().min(1)).max(20).default([]),
  webhookBlocking: z.boolean().default(true),
  webhookTurnComplete: z.boolean().default(true),
  webhookErrors: z.boolean().default(true),
  webhookBackgroundTasks: z.boolean().default(false),
  webhookOnlyWhenUnfocused: z.boolean().default(true),
  webhookMinTurnDurationSec: z.number().int().min(0).max(86_400).default(60),
});

/**
 * Setting key under which the user's saved terminal quick-commands are
 * persisted. Value is a JSON-encoded `CustomCommand[]` (name + command + id).
 *
 * @deprecated Replaced by {@link UI_CUSTOM_COMMANDS_BY_PROJECT_SETTING_KEY}.
 * Commands are now scoped per-project. This key is no longer read or written
 * by the app; any persisted value is ignored. Kept only to avoid breaking
 * imports - to be removed in a future cleanup.
 */
export const UI_CUSTOM_COMMANDS_SETTING_KEY = "ui.customCommands";

/**
 * Setting key under which per-project terminal quick-commands are persisted.
 * Value is a JSON-encoded `Record<string, CustomCommand[]>` keyed by
 * `projectId`. Mirrors the per-project IDE-state persistence pattern
 * (ui.ideOpenFiles etc.): one setting row holds all projects' command lists,
 * and the renderer re-hydrates the whole map at boot.
 */
export const UI_CUSTOM_COMMANDS_BY_PROJECT_SETTING_KEY = "ui.customCommandsByProject";

/** One user-saved terminal quick-command. `id` is a stable client-side id
 *  (used as the React key and for edit/delete targeting); `name` is the menu
 *  label; `command` is the shell text written to the PTY (run verbatim). */
export interface CustomCommand {
  id: string;
  name: string;
  command: string;
}

/** zod schema + TS union for the IDE editor open-mode preference. */
export const IdeEditorModeSchema = z.enum(["tabs", "replace"]);
export type IdeEditorMode = z.infer<typeof IdeEditorModeSchema>;

/**
 * Setting key under which the user's preferred way of opening a file diff from
 * the Git panel is persisted.
 *  - "center" (default): the diff opens in the center-area Monaco editor (the
 *               existing behavior - replaces/accumulates as editor tabs).
 *  - "dialog": the diff opens in a floating modal dialog that supports multiple
 *               diff tabs at once. Closing the dialog keeps the tabs; a button
 *               in the Git panel toolbar re-opens it.
 * Persisted as one of the two literals; restored at boot.
 */
export const UI_GIT_DIFF_OPEN_MODE_SETTING_KEY = "ui.gitDiffOpenMode";

/**
 * Setting key for showing or hiding line numbers in diff views (DiffView, DiffPane, GitDiffPreviewPane).
 *  - "true": show line numbers
 *  - "false" (default): hide line numbers to save horizontal space
 */
export const UI_DIFF_SHOW_LINE_NUMBERS_SETTING_KEY = "ui.diffShowLineNumbers";

/** zod schema + TS union for the git-diff open-mode preference. */
export const GitDiffOpenModeSchema = z.enum(["center", "dialog"]);
export type GitDiffOpenMode = z.infer<typeof GitDiffOpenModeSchema>;

/** Per-file view mode for the center file editor.
 *  - "wysiwyg": rich-text WYSIWYG Markdown editor (TipTap)
 *  - "edit": editable Monaco source instance
 *  - "diff": read-only Monaco DiffEditor (vs a before-snapshot)
 *  - "preview": rendered read-only preview (images/PDF/video/Markdown annotation view)
 *  Markdown files default to "wysiwyg" on first open; the user can switch
 *  between "wysiwyg" / "preview" (annotate) / "edit" (source). Pure renderer state. */
export type FileViewMode = "wysiwyg" | "edit" | "diff" | "preview";

/**
 * Permission modes are now open strings (see `PermissionMode` in runtime.ts).
 * This constant is kept for backward compatibility and for the claude-sdk
 * provider's own validation. The IPC schemas below use `z.string()` so any
 * provider can declare its own mode set via `ProviderCapabilities`.
 */
export const PERMISSION_MODES = [
  "default",
  "acceptEdits",
  "plan",
  "bypassPermissions",
  "dontAsk",
  "auto",
] as const;
/** Legacy schema - still validates claude's 6 modes. Used only where we need
 *  to constrain to claude's set (e.g. the claude-sdk provider internals). */
export const PermissionModeSchema = z.enum(PERMISSION_MODES);

/* ──────────────────────────  Renderer → Main (RPC)  ────────────────────────── */

export const StartSessionSchema = z.object({
  projectId: z.string(),
  title: z.string().optional(),
  /** Provider id — which AI backend to use. Defaults to "claude-sdk". */
  providerId: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().default("default"),
  permissionMode: z.string().default("default"),
  /** Id of a custom-model config to bind to this session (omit/null = built-in). */
  customModelId: z.string().nullable().optional(),
  /** Antigravity account profile id bound to this session (omit/null = follow global). */
  antigravityAccountId: z.string().nullable().optional(),
  /** Session role: "chat" (default, normal left-bar session), "side"
   *  (side-chat Q&A session owned by the right-panel ask tab),
   *  "orch-worker" (orchestration worker sub-session; always creates a fresh
   *  row, invisible to every list — managed by the orchestrator), "automation"
   *  (one run of a scheduled automation task; always a fresh row, invisible
   *  to every list — created by the automation scheduler), or "terminal" (a
   *  live PTY session running the user's own Claude CLI in TTY mode; always
   *  a fresh row, VISIBLE in the lists — main pre-generates the CLI session
   *  UUID into claudeSessionId so restarts can `claude --resume`). */
  kind: z.enum(["chat", "side", "orch-worker", "automation", "terminal"]).default("chat"),
  /** For kind="automation": the owning automation task, denormalized onto
   *  the session row (automation_id column) so the automation page can list
   *  a task's runs with one indexed query. Ignored for other kinds. */
  automationId: z.string().optional(),
  /** For kind="side"/"orch-worker": the main session this subordinate thread
   *  belongs to. Ignored for chat. */
  parentSessionId: z.string().optional(),
  /** For kind="orch-worker": the structured dispatch context (completion
   *  authority credential). Stored on the session row (orch_meta column). */
  orchMeta: z
    .object({
      runId: z.string(),
      taskId: z.string(),
      dispatchId: z.string(),
      coordinatorSessionId: z.string(),
    })
    .optional(),
  /** Working-environment intent for the new session. "worktree" records that
   *  the session's turns should run in an isolated checkout — the worktree
   *  itself is created when the FIRST turn is sent (intent-first,
   *  materialize-late), so unused sessions never leave empty worktrees
   *  behind. Only meaningful for kind="chat". */
  envMode: z.enum(["local", "worktree"]).optional(),
  /** Worktree FORM for envMode="worktree": "branch" materializes on a
   *  generated `mcode/*` branch (durable named commits — feature work),
   *  "detached" (default) keeps the classic detached checkout (experimental
   *  verification). Ignored for local sessions. */
  wtStyle: z.enum(["detached", "branch"]).optional(),
  /** BIND to an existing managed worktree directory instead of creating a
   *  fresh one: the new session shares the checkout (and its dependencies)
   *  of an already-materialized worktree session — "continue working in the
   *  same directory with a fresh thread". Must name a directory some OTHER
   *  session already references (main validates); ignored otherwise. Only
   *  meaningful together with envMode="worktree". */
  worktreePath: z.string().optional(),
});
export type StartSessionInput = z.infer<typeof StartSessionSchema>;

/** List a main session's side chats (kind="side", parent = the given id),
 *  newest first — hydrates the right-panel ask tab's list view. */
export const ListSideChatsSchema = z.object({ parentSessionId: z.string() });
export type ListSideChatsInput = z.infer<typeof ListSideChatsSchema>;

/** One user-attached image sent inline with the turn (base64, no data: prefix).
 *  Media types match the Anthropic image-block allowlist (jpeg/png/gif/webp) —
 *  the Pi provider accepts the same values. The 6M-char cap keeps the decoded
 *  bytes under Anthropic's ~5MB-per-image API limit. */
export const SendTurnImageSchema = z.object({
  /** Base64-encoded image bytes (no data: prefix). */
  data: z.string().min(1).max(6_000_000),
  mimeType: z.enum(["image/jpeg", "image/png", "image/gif", "image/webp"]),
});
export type SendTurnImage = z.infer<typeof SendTurnImageSchema>;

export const ReferencedSessionInputSchema = z.object({
  sessionId: z.string().min(1),
  /** Optional cutoff message id (include up to this message's turn). */
  untilMessageId: z.string().min(1).optional(),
});
export type ReferencedSessionInput = z.infer<typeof ReferencedSessionInputSchema>;

export const SendTurnSchema = z.object({
  sessionId: z.string(),
  prompt: z.string(),
  attachments: z.array(z.string()).optional(),
  /** User-attached images inlined into the provider request as base64 content
   *  blocks (NOT paths — the model server can't read the local filesystem).
   *  Sent alongside `prompt`; an image-only turn passes an empty prompt. */
  images: z.array(SendTurnImageSchema).max(20).optional(),
  /** Historical sessions explicitly referenced in this turn. Main loads their
   *  persisted messages from SQLite and prepends bounded `<referenced_sessions>`
   *  context into the prompt sent to the provider (without polluting UI bubbles). */
  referencedSessions: z.array(ReferencedSessionInputSchema).max(5).optional(),
  /** Plugin `@<prefix>` mentions explicitly attached to this turn. Main wraps
   *  resolved context into `<plugin_context>` blocks (32 KiB/item, 96 KiB/turn)
   *  and activates `on-mention` tools registered by those plugins. */
  pluginMentions: z.array(PluginMentionRefSchema).max(20).optional(),
  /** Override session-scoped settings for this turn (reflects current UI state). */
  model: z.string().optional(),
  effort: z.string().optional(),
  permissionMode: z.string().optional(),
  /** Override the session's bound custom model for this turn. null = clear
   *  (use built-in credential discovery); a string = bind to that config. */
  customModelId: z.string().nullable().optional(),
  /** Override the session's bound Antigravity account for this turn. */
  antigravityAccountId: z.string().nullable().optional(),
  /** Per-turn provider override. Normally the session's providerId is
   *  fixed at creation, but the UI can pass the active providerId here so
   *  the in-memory session is patched before RuntimeManager resolves the
   *  backend. Used as a per-turn override (NOT persisted — the session
   *  row's providerId stays as it was). */
  providerId: z.string().optional(),
  /** Skill names picked via composer skill pills this turn (no leading "/").
   *  Forwarded to the provider as the SDK `skills` allowlist so the model's
   *  Skill tool can reach them (stream-json input doesn't parse /name). */
  skills: z.array(z.string()).optional(),
  /** The sender's local user message (id / createdAt / display blocks).
   *  When present, the host echoes it to every client as a `user.message`
   *  RuntimeEvent so the prompt's bubble appears on the OTHER devices in
   *  real time (the sender dedupes by id — it already appended locally).
   *  Optional so older/foreign callers keep working (no echo, no dupes). */
  userMessage: z
    .object({
      id: z.string().min(1),
      createdAt: z.number(),
      blocks: z.array(z.unknown()),
      /** Set only when this send is an EDIT of an earlier user message
       *  (editAndResendMessage). Carries the id of the message being
       *  replaced so every OTHER client can truncate its own store at that
       *  message before appending the re-sent bubble — keeping their in-memory
      *  tail (and their turn.done persistence of it) consistent with the
      *  originator's truncation. Absent for a normal first send. */
      editedMessageId: z.string().optional(),
    })
    .optional(),
  /** 会话内编排拆解标记(composer 自动编排开关):该回合在本会话内正常
   *  执行(历史/审批/停止全部复用普通回合),main 侧为它注入编排规划者
   *  系统提示与 orch_submit_plan 结构化工具,模型产出任务图后由 main 钳制
   *  建卡。普通回合不传 —— 不注入提示、不注册工具。 */
  orchestration: z.boolean().optional(),
});
export type SendTurnInput = z.infer<typeof SendTurnSchema>;

export const InterruptSchema = z.object({ sessionId: z.string() });
export type InterruptInput = z.infer<typeof InterruptSchema>;

/* Stop ONE running CLI task (a long-running bash command the agent started,
 * tracked in the bash-tasks roster) without aborting the whole turn. The
 * taskId comes from BashTaskSnapshot.taskId. Rejects when the session has no
 * live turn (the CLI process is gone — there is nothing left to stop). */
export const StopTaskSchema = z.object({
  sessionId: z.string(),
  taskId: z.string(),
});
export type StopTaskInput = z.infer<typeof StopTaskSchema>;

/* Clear settled (non-running) bash-task or subagent records for a session.
 * Running entries are always preserved. The host also remembers dismissed
 * task ids so subsequent REPLACE flushes from a live adapter don't resurrect
 * cleared entries. */
export const ClearSettledTasksSchema = z.object({
  sessionId: z.string(),
  kind: z.enum(["commands", "subagents"]),
});
export type ClearSettledTasksInput = z.infer<typeof ClearSettledTasksSchema>;

/* Stop ONE discovered agent-started service (a listening TCP socket under the
 * session's claude-CLI process subtree, tracked in the services roster) by
 * killing the owning process tree. The pid/port come from ServiceSnapshot.
 * Unlike stopTask this does NOT need a live turn — the scanner tracks the
 * socket directly, and orphans outlive the CLI anyway. */
export const StopServiceSchema = z.object({
  sessionId: z.string(),
  pid: z.number().int().positive(),
  port: z.number().int().positive(),
});
export type StopServiceInput = z.infer<typeof StopServiceSchema>;

export const ApproveSchema = z.object({
  sessionId: z.string(),
  requestId: z.string(),
  granted: z.boolean(),
  always: z.boolean().optional(),
  /* Scope of an "always allow" grant (only meaningful together with
   * granted+always). "session" (default, pre-existing behavior) records the
   * tool into the session's in-memory always-allowed set; "global"
   * additionally records it into the persisted global allowlist so every
   * session (this one included, across restarts) auto-allows the tool —
   * except in plan mode, where nothing is auto-allowed. */
  alwaysScope: z.enum(["session", "global"]).optional(),
  /* For browser-navigation DOMAIN approvals: the host being granted. When
   * present (together with granted+always), the always-grant records the
   * DOMAIN into the trusted-domain store instead of the tool name into the
   * tool allowlists — approving github.com once must not blanket-approve
   * every other site. */
  grantDomain: z.string().min(1).max(253).optional(),
  /* For desktop-control APP approvals: the app name being granted. When
   * present (together with granted+always), the always-grant records the
   * APP NAME into the trusted-desktop-apps store instead of the tool name. */
  grantDesktopApp: z.string().min(1).max(256).optional(),
});
export type ApproveInput = z.infer<typeof ApproveSchema>;

/* Setting key under which the global "always allow" tool list is persisted
 * (issue #24-style repeated-approval fatigue). Value is a JSON array of tool
 * names (e.g. ["Bash","WebSearch"]), read/written by the ApprovalBridge in
 * main. Tools listed here are auto-approved in every permission mode EXCEPT
 * plan mode (plan = review-everything by definition). Host-side hard
 * boundaries still run first: out-of-project writes / bash write targets /
 * isolated-mode out-of-project reads are denied regardless of this list. */
export const GLOBAL_ALLOWED_TOOLS_SETTING_KEY = "approval.globalAllowedTools";

/* Setting key for the browser-navigation trusted-domain list
 * (`browser.trustedDomains`, JSON string[]). Domains listed here are
 * navigable by the agent's browser tools without a per-site approval prompt;
 * localhost/file origins are always allowed and never need an entry. Managed
 * by main/browser/domainGate.ts (same lazy-load/persist pattern as
 * ApprovalBridge's global allowlist). */
export const BROWSER_TRUSTED_DOMAINS_SETTING_KEY = "browser.trustedDomains";

/* Setting key for the desktop-control trusted-apps list
 * (`desktop.trustedApps`, JSON string[]). Apps listed here can be operated by
 * mcode-desktop without per-app approval prompts (except high-risk tools like
 * kill_app and plan mode). Managed by main/desktop/desktopAppGate.ts. */
export const DESKTOP_TRUSTED_APPS_SETTING_KEY = "desktop.trustedApps";

/* Replace the persisted trusted-domain list (whole-list semantics — the
 * settings editor「浏览器 → 受信任域名」is the single writer; approval-card
 * "global" grants add one entry on top). */
export const SaveTrustedBrowserDomainsSchema = z.object({
  domains: z.array(z.string().min(1).max(253)).max(256),
});
export type SaveTrustedBrowserDomainsInput = z.infer<typeof SaveTrustedBrowserDomainsSchema>;

/* Replace the persisted global always-allow tool list (whole-list semantics —
 * the settings editor is the single writer; approval-card "global" grants
 * add one entry on top of the current list). Duplicates are dropped; the
 * resulting order is normalized to sorted on write. */
export const SaveGlobalAllowedToolsSchema = z.object({
  tools: z.array(z.string().min(1).max(120)).max(64),
});
export type SaveGlobalAllowedToolsInput = z.infer<typeof SaveGlobalAllowedToolsSchema>;

/* Answer to an AskUserQuestion. `requestId` matches the question.ask event.
 * Each value is one question's answer: option label (string), labels
 * (string[] for multi-select), or null (skipped). See UserInputAnswers.
 * `dismissed: true` means the user closed the question card without
 * answering — main resolves the provider's pending Deferred as dismissed so
 * the model's turn continues instead of blocking forever. */
export const RespondQuestionSchema = z.object({
  sessionId: z.string(),
  requestId: z.string(),
  answers: z.record(z.string(), z.union([z.string(), z.array(z.string()), z.null()])),
  dismissed: z.boolean().optional(),
});
export type RespondQuestionInput = {
  sessionId: string;
  requestId: string;
  answers: UserInputAnswers;
  dismissed?: boolean;
};

/* User's decision on a pending ExitPlanMode plan-approval request. `requestId`
 * matches the plan.approval_request event. The decision fields (approved /
 * editedPlan / reason) mirror PlanApprovalDecision in provider.ts; we spell
 * them out here so zod's inferred type matches without a circular import. */
export const RespondPlanApprovalSchema = z.object({
  sessionId: z.string(),
  requestId: z.string(),
  approved: z.boolean(),
  editedPlan: z.string().optional(),
  reason: z.string().optional(),
  /* User's plan-adjustment feedback from the approval sheet. Attached to the
   * decision: on approve it's delivered to the model alongside the approval
   * (execution should incorporate it); on reject it doubles as the reason. */
  feedback: z.string().optional(),
});
export type RespondPlanApprovalInput = z.infer<typeof RespondPlanApprovalSchema>;

/* Rewind a turn: restore the given files to their `before` state. The
 * renderer passes the explicit TurnFileEntry[] (the card's own frozen
 * list), so this works for BOTH the latest turn (entries from the live
 * snapshot) and any historical turn (entries persisted on the message),
 * AND for a session reopened after restart (entries rehydrated from the
 * DB) — none of those cases depend on the in-memory FileSnapshot being
 * present. Main resolves each path against the session's cwd and refuses
 * any path that escapes it (path-traversal guard).
 *
 * `targetFiles`: the requested path set, forwarded onto the
 * `turn.rewound` event so the renderer can locate the exact card to
 * mark `rewound: true`. Always present — the card is never removed,
 * only marked, for both latest-turn and historical rewinds.
 *
 * `latest`: whether the clicked card is the session's LATEST turn
 * (the renderer knows this from the block's `isLatestTurn` flag).
 * Path sets alone cannot identify a turn — rounds 1/2/3 may all have
 * touched the same file — so main gates its live-state cleanup on this
 * flag: only a latest-turn rewind clears the in-memory FileSnapshot and
 * the persisted latest-turn `turn_files` column. Omitted = historical
 * (older clients / mobile callers). */
export const RewindTurnSchema = z.object({
  sessionId: z.string(),
  files: z.array(
    z.object({
      filePath: z.string(),
      kind: z.enum(["modified", "created"]),
      adds: z.number(),
      dels: z.number(),
      before: z.string(),
    }),
  ),
  targetFiles: z.array(z.string()),
  latest: z.boolean().optional(),
});
export type RewindTurnInput = z.infer<typeof RewindTurnSchema>;

/* Revise the conversation at a sent user message — the conversation-level
 * sibling of rewindTurn (which rolls back FILES only, never the dialog).
 *
 * scope "from-message": delete the target user message AND every message
 * after it; the provider rewinds its own conversation state to just before
 * the message was sent (claude: transcript truncation; pi: native branch;
 * codex: native thread/revert). Used by edit-resend (followed immediately by
 * a fresh sendTurn with the edited text) and by retract ("撤回并清除之后的
 * 对话"). A middle-excision scope was deliberately cut — no provider SDK
 * offers it natively.
 *
 * Only offered for providers whose capabilities declare
 * supportsConversationRevision. Gated on the session being idle in main.
 * Returns the removed row count; every client also receives a
 * `session.revised` event (idempotent local splice) so all views converge. */
export const ReviseConversationSchema = z.object({
  sessionId: z.string(),
  messageId: z.string(),
  scope: z.enum(["from-message"]),
});
export type ReviseConversationInput = z.infer<typeof ReviseConversationSchema>;

/* Per-session settings update (model / effort / permissionMode / customModelId).
 * Only the fields present in the payload are persisted; omitted fields are
 * left as-is. */
export const UpdateSessionSettingsSchema = z.object({
  sessionId: z.string(),
  model: z.string().optional(),
  effort: z.string().optional(),
  permissionMode: z.string().optional(),
  customModelId: z.string().nullable().optional(),
  /** Antigravity account profile id bound to this session (null = follow global). */
  antigravityAccountId: z.string().nullable().optional(),
  /** Provider id (e.g. "claude-sdk"). Only honored while the session has no
   *  messages yet — once a turn has run the provider is fixed at creation, so
   *  the main handler rejects this field for non-empty sessions. */
  providerId: z.string().optional(),
  /** Working-environment intent flip (composer chip). Only meaningful while
   *  the session is un-materialized (no worktreePath yet) — the main-side
   *  updateSettings writes it, materialization later locks the environment. */
  envMode: z.enum(["local", "worktree"]).optional(),
  /** Worktree FORM flip (composer chip) — same un-materialized-only contract
   *  as envMode. null clears the intent back to the detached default (used
   *  when flipping the session to local so no stale intent lingers). */
  wtStyle: z.enum(["detached", "branch"]).nullable().optional(),
  /** Directory re-aim (new-session panel's directory switcher): move a FRESH
   *  local session to another project. The main handler honors it only while
   *  the session has no messages and no materialized worktree, and only onto
   *  an existing non-archived project — otherwise the whole call rejects and
   *  nothing changes. */
  projectId: z.string().optional(),
});
export type UpdateSessionSettingsInput = z.infer<typeof UpdateSessionSettingsSchema>;

export const CreateProjectSchema = z.object({
  name: z.string(),
  path: z.string(),
});
export type CreateProjectInput = z.infer<typeof CreateProjectSchema>;

/* Project / session lifecycle: archive (soft-delete, restorable) and delete
 * (hard, cascading — projects take their sessions+messages with them via the
 * DB's ON DELETE CASCADE). */
export const DeleteProjectSchema = z.object({ id: z.string() });
export const ArchiveProjectSchema = z.object({ id: z.string(), archived: z.boolean() });
/* Assign a project to a group (left-bar "grouped" view). `group` is null to
 * remove the project from any group. Group names are free-form strings; the
 * store trims and clamps the length before sending. */
export const SetProjectGroupSchema = z.object({
  id: z.string(),
  group: z.string().max(50).nullable(),
});
export type SetProjectGroupInput = z.infer<typeof SetProjectGroupSchema>;
/* Persist the user's drag-to-reorder. The renderer sends the full ordered
 * list of project ids as they should appear; the main process writes
 * sort_order = index for each row. Sending the whole list (rather than a
 * from/to pair) keeps the operation atomic and avoids drift when rows were
 * deleted (leaving gaps in sort_order). */
export const ReorderProjectsSchema = z.object({
  orderedIds: z.array(z.string()),
});
export type ReorderProjectsInput = z.infer<typeof ReorderProjectsSchema>;
/* Pin/unpin a project. Pinned projects float above the left bar's project
 * tree (and out of their group) in a dedicated section, most recent pin
 * first — the project-level counterpart of PinSessionSchema. */
export const PinProjectSchema = z.object({ id: z.string(), pinned: z.boolean() });
export type PinProjectInput = z.infer<typeof PinProjectSchema>;
/* Rename a project (user-edited display name). Display-only: the project's
 * path — the functional key used for cwd / path guards — is never touched.
 * Mirrors RenameSessionSchema's trim-and-clamp contract. */
export const RenameProjectSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(200),
});
export type RenameProjectInput = z.infer<typeof RenameProjectSchema>;
export const DeleteSessionSchema = z.object({ id: z.string() });
export const ArchiveSessionSchema = z.object({ id: z.string(), archived: z.boolean() });

/* Pin/unpin a session (project-scoped: pinned sessions sort to the top of
 * their project's list, most recent pin first). */
export const PinSessionSchema = z.object({ id: z.string(), pinned: z.boolean() });
export type PinSessionInput = z.infer<typeof PinSessionSchema>;

/* Replace a session's full bookmark list. The renderer owns the whole list
 * (single-digit cardinality) and sends the complete array on every add /
 * remove — an incremental protocol would be overkill. Excerpt is clamped in
 * the renderer before sending; the schema still bounds it to keep rows
 * defensive against hand-crafted payloads. */
export const SessionBookmarkSchema = z.object({
  id: z.string().min(1),
  messageId: z.string().min(1),
  excerpt: z.string().max(400),
  // Optional (not just nullable) so bookmark lists persisted before the
  // rename feature existed parse unchanged.
  title: z.string().max(80).nullable().optional(),
  role: z.enum(["user", "assistant"]),
  createdAt: z.number().int().nonnegative(),
});
export const UpdateBookmarksSchema = z.object({
  id: z.string(),
  bookmarks: z.array(SessionBookmarkSchema),
});
export type UpdateBookmarksInput = z.infer<typeof UpdateBookmarksSchema>;

/* Rename a session (user-edited title). Title is clamped to a sane length;
 * empty/whitespace-only is rejected by the min(1) on the trimmed value (the
 * store trims before sending). */
export const RenameSessionSchema = z.object({
  id: z.string(),
  title: z.string().min(1).max(200),
});
export type RenameSessionInput = z.infer<typeof RenameSessionSchema>;

/* Open a path in the OS file manager. The main handler refuses any path that
 * isn't an exact match for a known project root, so the renderer can't ask it
 * to open arbitrary locations. */
export const OpenPathSchema = z.object({ path: z.string() });
export type OpenPathInput = z.infer<typeof OpenPathSchema>;

/* Reveal a file or directory in the OS file manager (Finder / Explorer),
 * selecting it. Unlike `shell.openPath`, this accepts any path that resolves
 * inside a known project root (not just the root itself) - the main handler
 * enforces the same project-root containment check as the file handlers. Used
 * by the file-tree context menu's "Reveal in Explorer" action. */
export const ShowItemInFolderSchema = z.object({ path: z.string() });
export type ShowItemInFolderInput = z.infer<typeof ShowItemInFolderSchema>;

/** Open a file with the OS's default associated application (e.g. .docx in
 *  Word, .pdf in Preview). Accepts any path that resolves inside a known,
 *  non-archived project root - the same containment rule as
 *  `shell.showItemInFolder`. Used by the editor's "unsupported file" pane to
 *  let the user open binary files the editor can't preview. */
export const OpenFileSchema = z.object({ path: z.string() });
export type OpenFileInput = z.infer<typeof OpenFileSchema>;

/** Reveal an image the user is viewing in the OS file manager, selecting the
 *  file. The renderer sends the bytes it is displaying rather than a path
 *  (image blocks carry only base64 — see `main/lib/imageArtifacts.ts`): main
 *  hashes them and opens either the artifact it saved earlier (a browser
 *  screenshot / codex generation, found by content) or a deduped cache copy
 *  under `<userData>/images`. No renderer-supplied path is honored, so this
 *  cannot open an arbitrary location. */
export const ShowImageInFolderSchema = z.object({
  /** Full `data:image/<mime>;base64,...` URL of the displayed image. */
  dataUrl: z.string().regex(/^data:image\/[a-z0-9.+-]+;base64,/i).max(80_000_000),
});
export type ShowImageInFolderInput = z.infer<typeof ShowImageInFolderSchema>;

export const ShowImageInFolderResultSchema = z.object({
  ok: z.boolean(),
  /** Absolute path of the revealed file (set when ok) — for logging, not display. */
  path: z.string().optional(),
  error: z.string().optional(),
});
export type ShowImageInFolderResult = z.infer<typeof ShowImageInFolderResultSchema>;

/** List a project's sessions with optional pagination + archived filter.
 *  The left-bar tree loads the first `limit` (default 5) non-archived LOCAL
 *  threads and appends the next page on "load more"; the archived bin requests
 *  `archived: true` (unpaginated). `hasMore` / `total` let the UI decide
 *  whether to render the "load more" affordance. `worktree` narrows the query
 *  by worktree binding: "exclude" = local threads only (the tree's paginated
 *  list — worktree threads are fetched separately so they never eat into the
 *  5-row first page), "only" = worktree-bound threads only (the tree's
 *  worktree groups, fetched in full — a directory holds few threads). */
export const ProjectSessionsSchema = z.object({
  projectId: z.string(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().nonnegative().optional(),
  archived: z.boolean().optional(),
  worktree: z.enum(["exclude", "only"]).optional(),
});
export type ProjectSessionsInput = z.infer<typeof ProjectSessionsSchema>;

/** Cross-project aggregate of non-archived chat sessions, newest-first —
 *  the stream sidebar's flat "全部项目" list. Same paging contract as
 *  project.sessions (offset + hasMore/total), just without the projectId
 *  filter — unless an optional scope narrows it: the sidebar's scope switch
 *  must also re-scope `hasMore` / `total`, or the bottom "显示更多" button
 *  keeps counting the unfiltered aggregate after the user switches
 *  projects. */
export const SessionListAllSchema = z.object({
  limit: z.number().int().positive().optional(),
  offset: z.number().int().nonnegative().optional(),
  /** Project scope: only rows whose project_id is in this list. A plain
   *  project scope sends one id, a group scope its member ids. Absent =
   *  all projects. */
  projectIds: z.array(z.string()).optional(),
  /** Worktree-checkout scope: only sessions bound to that isolated
   *  checkout, as a normalized path key (renderer's normWorktreeKey form —
   *  main compares with its normPathKey twin, since stored paths and
   *  porcelain output differ in separators/casing surface). */
  worktreeKey: z.string().optional(),
  /** When true, restrict to `kind = 'chat'` sessions with at least one
   *  persisted message (used by the session-reference picker). */
  chatOnly: z.boolean().optional(),
});
export type SessionListAllInput = z.infer<typeof SessionListAllSchema>;

/** Cross-project session search by title substring. The unified Ctrl+K search
 *  palette uses this to list threads across the whole workspace (not just the
 *  active project's loaded page). Matches non-archived sessions only. */
export const SessionSearchSchema = z.object({
  query: z.string(),
  limit: z.number().int().positive().optional(),
  /** Optional project scope for narrowing session search (e.g. session reference picker). */
  projectIds: z.array(z.string()).optional(),
  /** When true, restrict to `kind = 'chat'` sessions with at least one persisted message. */
  chatOnly: z.boolean().optional(),
});
export type SessionSearchInput = z.infer<typeof SessionSearchSchema>;

/** One cross-session bookmark hit for the Ctrl+K palette. Carries the owning
 *  session's identity so the palette can open it, plus the bookmark itself
 *  (excerpt = the selected text at add time, title = the user rename). */
export interface BookmarkSearchResult {
  bookmark: SessionBookmark;
  sessionId: string;
  sessionTitle: string;
  projectId: string;
}

/** Cross-session bookmark search (title + excerpt substring). Scans the
 *  bookmarks JSON column of non-archived chat sessions — bookmark data is
 *  small (single-digit entries per session), so an in-memory filter over the
 *  non-null rows is fine at workspace scale. */
export const BookmarkSearchSchema = z.object({
  query: z.string(),
  limit: z.number().int().positive().optional(),
});
export type BookmarkSearchInput = z.infer<typeof BookmarkSearchSchema>;

/* A persisted message: content is opaque JSON (text/thinking/tool_use blocks).
 * P2's renderer serializes its ChatMessage.blocks array here.
 * We use z.custom<unknown>() for content: zod treats z.unknown()/z.any() as
 * optional in its inferred type, which would mismatch MessageRecord.content
 * (required `unknown`). z.custom() preserves the exact type we give it. */
export const MessageRecordSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  role: z.enum(["user", "assistant", "system"]),
  content: z.custom<unknown>((v) => v !== undefined, "content is required"),
  createdAt: z.number(),
});

/** Full session row by id — the phone's on-demand DETAIL fetch. Mobile list
 * RPCs (project:sessions / session:listPinned / session:search) return slim
 * rows with the heavy per-session payloads stripped (see `toSlimSession` in
 * main/lib/sessionSync.ts — `turnFiles.before` can hold whole file contents,
 * which must never ride a list page over the network). When a session is
 * opened, the mobile store re-fetches the full row through this channel so
 * the hydrate path (todos / plan / subagents / context ring / transcripts)
 * still works. */
export const SessionGetSchema = z.object({
  sessionId: z.string(),
});
export type SessionGetInput = z.infer<typeof SessionGetSchema>;

export const ForkSessionSchema = z.object({
  sessionId: z.string(),
  messageId: z.string().optional(),
  title: z.string().optional(),
  useWorktree: z.boolean().optional(),
  /** When the source session already lives in a materialized git worktree,
   *  true keeps the forked session inside that same worktree checkout instead
   *  of reverting to the project root. Ignored when `useWorktree` is true. */
  inheritWorktree: z.boolean().optional(),
  /** "chat" (default) = full visible forked main session;
   *  "side" = hidden side chat inheriting the parent's model transcript
   *  without copying parent UI messages into the side chat pane. */
  kind: z.enum(["chat", "side"]).optional(),
  /** Target provider id for cross-provider fork. Omit or pass the source
   *  session's providerId for a same-provider fork. */
  providerId: z.string().optional(),
  /** Initial model / effort / permissionMode / customModelId / antigravityAccountId
   *  for the forked session (typically seeded from the renderer's remembered slots
   *  for the target provider; validated & sanitized in main). */
  model: z.string().optional(),
  effort: z.string().optional(),
  permissionMode: z.string().optional(),
  customModelId: z.string().nullable().optional(),
  antigravityAccountId: z.string().nullable().optional(),
});
export type ForkSessionInput = z.infer<typeof ForkSessionSchema>;

export const SessionContextPreviewSchema = z.object({
  sessionId: z.string().min(1),
  untilMessageId: z.string().min(1).optional(),
});
export type SessionContextPreviewInput = z.infer<typeof SessionContextPreviewSchema>;

export interface SessionContextPreviewResult {
  sessionId: string;
  title: string;
  providerId: string;
  messageCount: number;
  charCount: number;
  previewText: string;
  truncated: boolean;
}

export const SessionMessagesSchema = z.object({
  sessionId: z.string(),
  /** Page size. Omit for the legacy unpaginated path (all rows). */
  limit: z.number().int().positive().optional(),
  /** Cursor: fetch the page strictly older than this (createdAt, id) pair.
   *  Omit on the first page (most recent). */
  beforeCreatedAt: z.number().optional(),
  beforeId: z.string().optional(),
  /** When true, strip non-empty `turn-files[].before` file snapshots in transit
   *  (setting `before: ""` and `beforeDeferred: true`) so list hydration avoids
   *  cloning multi-MB historical file bodies across IPC. Diff review & rewind
   *  resolve the exact snapshot on demand via `session:turnFileBefore`. */
  stripTurnFileBefore: z.boolean().optional(),
});
export type SessionMessagesInput = z.infer<typeof SessionMessagesSchema>;

/** On-demand fetch of a single `turn-files[].before` snapshot stripped by
 *  `session:messages` (`stripTurnFileBefore: true`). Scoped by `(sessionId,
 *  messageId, filePath)` so historical turns always diff/rewind against their
 *  exact pre-turn content. */
export const SessionTurnFileBeforeSchema = z.object({
  sessionId: z.string(),
  messageId: z.string(),
  filePath: z.string(),
});
export type SessionTurnFileBeforeInput = z.infer<typeof SessionTurnFileBeforeSchema>;
export interface SessionTurnFileBeforeResult {
  before: string | null;
}

export const SaveMessagesSchema = z.object({
  sessionId: z.string(),
  /** Full message snapshot for the session — replaces whatever is stored. */
  messages: z.array(MessageRecordSchema),
});
/**
 * We type `messages` against the domain MessageRecord rather than z.infer,
 * because zod renders z.unknown()/z.any() content as optional, which would
 * mismatch MessageRecord.content (required). The schema still validates shape
 * at runtime; the type is asserted to match the domain model.
 */
export type SaveMessagesInput = { sessionId: string; messages: MessageRecord[] };

/** Incremental message persist — upserts the given rows by id, leaving all
 *  other rows for the session untouched. Use for additive / localized changes
 *  (a turn's new messages, a turn-files card attached to a trailing message).
 *  Prefer this over {@link SaveMessagesSchema} when only a few rows changed —
 *  it avoids the O(N) DELETE+re-INSERT of a full snapshot. */
export const UpsertMessagesSchema = z.object({
  sessionId: z.string(),
  messages: z.array(MessageRecordSchema),
});
export type UpsertMessagesInput = { sessionId: string; messages: MessageRecord[] };

/** Edit-and-resend persist: delete every message at or after the cursor
 *  (createdAt, id) and insert the given replacement rows in one transaction.
 *  This is paginated-history-safe — older rows not loaded in renderer memory
 *  are preserved, whereas {@link SaveMessagesSchema} would wipe them. */
export const TruncateAndInsertMessagesSchema = z.object({
  sessionId: z.string(),
  cursorCreatedAt: z.number(),
  cursorId: z.string(),
  messages: z.array(MessageRecordSchema),
});
export type TruncateAndInsertMessagesInput = {
  sessionId: string;
  cursorCreatedAt: number;
  cursorId: string;
  messages: MessageRecord[];
};

/* ── Settings ── */
export const GetSettingSchema = z.object({ key: z.string() });
export type GetSettingInput = z.infer<typeof GetSettingSchema>;

export const SetSettingSchema = z.object({ key: z.string(), value: z.string() });
export type SetSettingInput = z.infer<typeof SetSettingSchema>;

/** Bulk read of setting keys — one IPC instead of N round-trips. Missing keys
 *  map to `null` in the result record. */
export const GetManySettingsSchema = z.object({ keys: z.array(z.string()) });
export type GetManySettingsInput = z.infer<typeof GetManySettingsSchema>;
export type GetManySettingsResult = Record<string, string | null>;

/** Close-button behavior when GUI chat turns are running. `"ask"` (default)
 *  intercepts the window close and shows a confirm dialog in the renderer;
 *  `"force"` quits directly. Read by the main process at close time — the
 *  renderer only mirrors it in the settings UI. */
export const QUIT_POLICY_SETTING_KEY = "app.quitPolicy";
export const QuitPolicySchema = z.enum(["ask", "force"]);
export type QuitPolicy = z.infer<typeof QuitPolicySchema>;

/* ── Voice input ── */

/**
 * Kick off an ASR session: ensure the model/engine is ready (downloading on
 * first use, lazily), create an online decoder for `lang`, and prepare to
 * receive PCM audio. `sessionId` lets the renderer run one live transcription
 * at a time per composer (a per-composer token); it is NOT the chat-session id.
 */
export const VoiceStartSchema = z.object({
  /** Opaque per-listen token chosen by the renderer (e.g. a random hex id). */
  sessionId: z.string().min(1),
  /** Speech language tag, e.g. "zh-CN" | "en-US". Picks the decoder language. */
  lang: z.string().min(1),
  /** Desired engine: "zipformer" (streaming, interim results) | "parakeet"
   *  (offline, higher accuracy). Falls back to zipformer when unavailable. */
  engine: VoiceEngineSchema,
});
export type VoiceStartInput = z.infer<typeof VoiceStartSchema>;

/** Feed a chunk of 16 kHz mono PCM samples to the active session's decoder.
 *  The Float32Array form is the preferred wire encoding (structured clone
 *  carries it at 4 bytes/sample and validation is a single instanceof check);
 *  the plain number[] form is still accepted for compatibility. */
export const VoiceFeedSchema = z.object({
  sessionId: z.string().min(1),
  pcm: z.union([z.instanceof(Float32Array), z.array(z.number()).max(65536 * 4)]),
});
export type VoiceFeedInput = z.infer<typeof VoiceFeedSchema>;

/** Stop the session and return the final (highest-confidence) transcript. */
export const VoiceStopSchema = z.object({ sessionId: z.string().min(1) });
export type VoiceStopInput = z.infer<typeof VoiceStopSchema>;

/** Cancel/discard a session (no final result emitted; drops partials). */
export const VoiceCancelSchema = z.object({ sessionId: z.string().min(1) });
export type VoiceCancelInput = z.infer<typeof VoiceCancelSchema>;

/** Result of voice.stop — the final recognized text ("" if nothing spoken). */
export const VoiceStopResultSchema = z.object({ text: z.string() });
export type VoiceStopResult = z.infer<typeof VoiceStopResultSchema>;

/** Main → renderer push: live recognition result for a voice session.
 *  `partial` = interim (streaming, possibly revised); `final` = committed
 *  segment for the current session. */
export const VoiceResultPayloadSchema = z.object({
  sessionId: z.string().min(1),
  kind: z.enum(["partial", "final"]),
  text: z.string(),
});
export type VoiceResultPayload = z.infer<typeof VoiceResultPayloadSchema>;

/* ── Voice model catalog + download ── */

/** One downloadable ASR model. `files` carry the exact filenames the engine
 *  requires (mirroring {@link STREAMING_ZIPFORMER_FILES} in the sherpa-onnx
 *  model zoo) plus per-file download URLs. `dir` is the local subdir name. */
export interface VoiceModelInfo {
  id: string;
  name: string;
  /** Human label for the primary language, e.g. "中文 (zh-CN)". */
  langLabel: string;
  /** Approximate expanded size, shown in the settings list. */
  sizeLabel: string;
  /** Subdirectory under the voice model dir that this model's files live in. */
  dir: string;
  files: { rel: string; url: string }[];
  /** Model architecture. Defaults to "transducer" (Zipformer) when omitted. */
  architecture?: "transducer" | "sense-voice";
}

/**
 * The set of models the app can download. All are free / open (Apache-2.0)
 * and run fully on-device. Hosted on HuggingFace under `csukuangfj`;
 * per-file URLs may move — keep them in sync with the sherpa-onnx model zoo.
 * @see https://k2-fsa.github.io/sherpa/onnx/
 */
export const VOICE_MODEL_CATALOG: VoiceModelInfo[] = [
  {
    id: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17",
    name: "SenseVoice 中文高精度",
    langLabel: "中/英/粤/日/韩 (高精度+标点+数字规范)",
    sizeLabel: "~228 MB",
    dir: "sense-voice-zh-en-ja-ko-yue",
    architecture: "sense-voice",
    files: [
      {
        rel: "tokens.txt",
        url: "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt",
      },
      {
        rel: "model.int8.onnx",
        url: "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx",
      },
    ],
  },
];

/** Start downloading a catalog model (`modelId`). Main streams files into the
 *  model dir and reports progress on `voice:downloadProgress`. */
export const VoiceDownloadModelSchema = z.object({
  modelId: z.string().min(1),
});
export type VoiceDownloadModelInput = z.infer<typeof VoiceDownloadModelSchema>;

/** List the catalog + which models are downloaded + the active selection. */
export const VoiceModelListSchema = z.object({});
export type VoiceModelListInput = z.infer<typeof VoiceModelListSchema>;
export const VoiceModelListResultSchema = z.object({
  models: z.array(z.custom<VoiceModelInfo>()),
  downloaded: z.array(z.string()),
  selected: z.string().nullable(),
  /** Active model root (after the user's customization, if any). */
  modelDir: z.string(),
  /** True when the user has set a custom model root. */
  isCustom: z.boolean(),
});
export type VoiceModelListResult = z.infer<typeof VoiceModelListResultSchema>;

/** Main → renderer push: download progress for a model. `percent` is 0–100
 *  across the whole model (byte-weighted when per-file sizes are known,
 *  file-count-weighted otherwise). */
export const VoiceDownloadProgressPayloadSchema = z.object({
  modelId: z.string().min(1),
  stage: z.enum(["downloading", "done", "error", "cancelled"]),
  /** Whole-model progress 0–100 (includes file index weighting). */
  percent: z.number().min(0).max(100),
  /** 0-based index of the file currently downloading. */
  fileIndex: z.number().min(0),
  fileCount: z.number().min(1),
  /** Bytes so far for the current file (for small-file UIs). */
  fileBytes: z.number().min(0),
  /** Total bytes of the current file when known (Content-Length); lets the
   *  UI render "12.3 / 50.6 MB" instead of a bare percentage. */
  fileTotalBytes: z.number().min(0).optional(),
  error: z.string().optional(),
});
export type VoiceDownloadProgressPayload = z.infer<
  typeof VoiceDownloadProgressPayloadSchema
>;

/* ── Notifications ── */

/** Input for getting/setting notification preferences. The prefs are persisted
 *  under {@link NOTIFICATION_PREFS_SETTING_KEY} as JSON; these RPCs provide a
 *  typed wrapper so the renderer doesn't hand-roll the JSON parse/stringify. */
export const GetNotificationPrefsSchema = z.object({});
export type GetNotificationPrefsInput = z.infer<typeof GetNotificationPrefsSchema>;

export const SetNotificationPrefsSchema = NotificationPrefsSchema;
export type SetNotificationPrefsInput = NotificationPrefs;

/** Input for focusing a session after an OS notification click. The main
 *  process brings the window to the front (show + focus), then pushes a
 *  `notification:focusSession` event so the renderer can navigate to the
 *  session (selectSession / openTab). */
export const FocusSessionSchema = z.object({
  sessionId: z.string(),
  botId: z.string().min(1).optional(),
  itemId: z.string().min(1).optional(),
});
export type FocusSessionInput = z.infer<typeof FocusSessionSchema>;

// Re-export webhook notification contracts so callers can import from "@contracts/ipc".
export {
  AutomationWebhookConfigSchema,
  WebhookChannelSaveSchema,
  WebhookChannelDeleteSchema,
  WebhookChannelTestSchema,
  WebhookManualSendSchema,
  SessionNotifyOnceSchema,
  GetSessionNotifyOnceSchema,
  WEBHOOK_CHANNELS_ENC_SETTING_KEY,
  WEBHOOK_CHANNELS_SETTING_KEY,
  WEBHOOK_CHANNEL_KINDS,
  DEFAULT_AUTOMATION_WEBHOOK_CONFIG,
};
export type {
  AutomationWebhookConfig,
  AutomationWebhookStatus,
  DingTalkWebhookChannel,
  DingTalkWebhookConfig,
  FeishuWebhookChannel,
  FeishuWebhookConfig,
  WeComWebhookChannel,
  WeComWebhookConfig,
  GenericWebhookChannel,
  GenericWebhookConfig,
  WebhookChannel,
  WebhookChannelDeleteInput,
  WebhookChannelKind,
  WebhookChannelSaveInput,
  WebhookChannelTestInput,
  WebhookSendResult,
  WebhookManualSendInput,
  WebhookManualSendResult,
  WebhookDeliveryLogEntry,
  SessionNotifyOnceInput,
  GetSessionNotifyOnceInput,
};

/* ── Custom model configs (user-defined Anthropic-compatible endpoints) ── */

/** One selectable model within a custom-model config. */
const CustomModelEntrySchema = z.object({
  id: z.string().min(1),
  displayName: z.string().optional(),
  supports1m: z.boolean().optional(),
  /** Thinking-control declaration (OpenAI-protocol configs only). Shape only
   *  — the value set is small and the renderer form is a Select, so the enum
   *  here is the real validation. Absent on all legacy records = inferred. */
  thinking: z
    .object({
      mode: z.enum(["reasoning_effort", "enable_thinking", "none"]),
      levels: z.array(z.string()).optional(),
      defaultLevel: z.string().optional(),
    })
    .optional(),
});

const ClaudeTierRoleMetaSchema = z.object({
  displayName: z.string().optional(),
  supports1m: z.boolean().optional(),
});

export const ClaudeTierModelsSchema = z.object({
  defaultModel: z.string().optional(),
  sonnet: z.string().optional(),
  opus: z.string().optional(),
  fable: z.string().optional(),
  haiku: z.string().optional(),
  subagent: z.string().optional(),
  roleMeta: z
    .object({
      sonnet: ClaudeTierRoleMetaSchema.optional(),
      opus: ClaudeTierRoleMetaSchema.optional(),
      fable: ClaudeTierRoleMetaSchema.optional(),
      haiku: ClaudeTierRoleMetaSchema.optional(),
      subagent: ClaudeTierRoleMetaSchema.optional(),
    })
    .optional(),
});

export const ClaudeSettingsSyncTargetSchema = z.enum(["none", "mcode", "claude", "both"]);

export const SetActiveCustomModelSchema = z.object({
  id: z.string().nullable(),
  model: z.string().optional(),
  role: z.enum(["sonnet", "opus", "fable", "haiku"]).optional(),
});

export const SetClaudeSyncTargetSchema = z.object({
  target: ClaudeSettingsSyncTargetSchema,
});

export const ImportClaudeSettingsSchema = z.object({
  source: z.enum(["claude", "mcode"]).optional(),
}).optional();

const AuthModeSchema = z.enum(["auth_token", "api_key"]);

const ProtocolSchema = z.enum(["anthropic", "openai"]);

/** Extra request headers for a custom endpoint, keyed by header name. Shape
 *  only — names/values are validated in main (see
 *  `providers/upstreamHeaders.ts`), which owns the delivery rules and drops
 *  entries a gateway would reject instead of failing the whole save. */
const CustomHeadersSchema = z.record(z.string(), z.string());

/** Save (create or update) a custom-model config. On update, an omitted
 *  `authToken` keeps the existing stored token; on create, `authToken` is
 *  required. At least one model entry is required. */
export const SaveCustomModelSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  baseUrl: z.string().min(1),
  authMode: AuthModeSchema.optional(),
  protocol: ProtocolSchema.optional(),
  authToken: z.string().optional(),
  models: z.array(CustomModelEntrySchema).min(1),
  tierModels: ClaudeTierModelsSchema.optional(),
  /** Task-subagent model pin (legacy field; kept for backward compat). */
  subagentModel: z.string().optional(),
  disableNonEssentialTraffic: z.boolean().optional(),
  timeoutMs: z.number().optional(),
  customHeaders: CustomHeadersSchema.optional(),
});
export type SaveCustomModelInput = CustomModelInput;

export const DeleteCustomModelSchema = z.object({ id: z.string() });

/** Probe a custom endpoint using the supplied (not-yet-saved) values, so the
 *  user can verify auth/baseUrl/a-specific-model before committing. The probe
 *  tests ONE model at a time (the user picks which model in the UI). */
export const TestCustomModelSchema = z.object({
  id: z.string().optional(),
  baseUrl: z.string().min(1),
  authToken: z.string().optional(),
  authMode: AuthModeSchema.optional(),
  protocol: ProtocolSchema.optional(),
  /** The single model id to probe in this request. */
  model: z.string().min(1),
  /** Whether to declare 1M context (adds the `[1m]` suffix) — mirrors the
   *  model row's toggle. */
  supports1m: z.boolean().optional(),
  disableNonEssentialTraffic: z.boolean().optional(),
  timeoutMs: z.number().optional(),
  /** Headers to probe with, so an endpoint that requires one (and would
   *  otherwise fail the test) can be verified before saving. */
  customHeaders: CustomHeadersSchema.optional(),
});
export type TestCustomModelInput = z.infer<typeof TestCustomModelSchema>;

export const FetchCustomModelsSchema = z.object({
  id: z.string().optional(),
  baseUrl: z.string().min(1),
  authToken: z.string().optional(),
  authMode: AuthModeSchema.optional(),
  protocol: ProtocolSchema.optional(),
  customHeaders: CustomHeadersSchema.optional(),
});
export type FetchCustomModelsInput = z.infer<typeof FetchCustomModelsSchema>;

/** Fetch the cleartext auth token for an already-saved custom-model config.
 *  This BREAKS the usual "cleartext never crosses IPC" rule on purpose: it
 *  exists solely so the settings UI can show the token when the user clicks
 *  the eye icon on an edit form. It MUST NOT be used by any background /
 *  turn-time path (those resolve the token in main via resolveApiConfig). */
export const GetCustomModelTokenSchema = z.object({ id: z.string().min(1) });
export type GetCustomModelTokenInput = z.infer<typeof GetCustomModelTokenSchema>;

/* ── Pi models (visual editor for ~/.pi/agent/models.json) ── */

/** Save a provider to models.json. `config` is the full provider object from
 *  the form; unknown fields are preserved by the store. `apiKey` is encrypted
 *  separately (safeStorage) and never written to models.json — empty string
 *  means "preserve the existing key" when updating; required when creating
 *  a new provider. */
export const SavePiProviderSchema = z.object({
  name: z.string().min(1),
  config: z.record(z.string(), z.unknown()),
  apiKey: z.string().optional(),
});
export type SavePiProviderInput = z.infer<typeof SavePiProviderSchema>;

export const DeletePiProviderSchema = z.object({ name: z.string().min(1) });
export type DeletePiProviderInput = z.infer<typeof DeletePiProviderSchema>;

/** Get a provider's API key in cleartext. Main-process only — never
 *  exposed to the renderer. Used by PiAgentSdkProvider to inject the key
 *  into the pi authStorage at turn time. */
export const GetPiApiKeySchema = z.object({ name: z.string().min(1) });
export type GetPiApiKeyInput = z.infer<typeof GetPiApiKeySchema>;

/** Scan ~/.pi/agent/sessions for terminal Pi sessions belonging to known
 *  projects and import the new ones as regular chat sessions (messages
 *  included, resume-capable via the pi session file path). `projectId`
 *  narrows the scan to one project; omit for all. */
export const PiScanSessionsSchema = z.object({
  projectId: z.string().min(1).optional(),
});
export type PiScanSessionsInput = z.infer<typeof PiScanSessionsSchema>;

/* ── Codex model providers (third-party Responses-API endpoints driving the
      Codex harness; materialized into <CODEX_HOME>/config.toml) ── */

/** Save (create/update) one Codex provider. `config` carries the metadata
 *  (name/baseUrl/models); `apiKey` is encrypted separately (safeStorage,
 *  `codexProviderKeys`) and never lands in config.toml — empty string means
 *  "preserve the existing key" when updating; required when creating. */
export const SaveCodexProviderSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  baseUrl: z.string().min(1),
  models: z.array(
    z.object({
      id: z.string().min(1),
      label: z.string().optional(),
      hint: z.string().optional(),
      /** Optional context-window override (spawned as `-c
       *  model_context_window=<n>`, process-local). */
      contextWindow: z.number().int().positive().optional(),
    }),
  ).min(1),
  /** Opt-in: unlock codex's image generation tool by injecting the
   *  `x-openai-actor-authorization` http_header into the provider's TOML
   *  table (gateway must back /v1/images/generations with gpt-image-2). */
  imageGeneration: z.boolean().optional(),
  apiKey: z.string().optional(),
});
export type SaveCodexProviderInput = z.infer<typeof SaveCodexProviderSchema>;

export const DeleteCodexProviderSchema = z.object({ id: z.string().min(1) });
export type DeleteCodexProviderInput = z.infer<typeof DeleteCodexProviderSchema>;

/** Cleartext apiKey getter — same security carve-out as
 *  customModel.getToken / piModels.getApiKey: settings-UI eye icon only,
 *  never a turn-time path (turn-time resolution happens inside main). */
export const GetCodexApiKeySchema = z.object({ id: z.string().min(1) });
export type GetCodexApiKeyInput = z.infer<typeof GetCodexApiKeySchema>;

/* ── OpenCode (v2) — official-login provider ──
      Unlike pi/codex there is NO third-party endpoint config: credentials
      live in opencode's own store (SQLite via the integration API) and are
      shared with the user's terminal CLI. The GUI surface is: login status,
      API-key connect (Zen / any key-based integration), logout, and the
      model list the server reports for the current auth state. */

/** One integration's login status for the settings panel. `connections` are
 *  stored credentials (opencode's ConnectionInfo projected — never secrets). */
export interface OpenCodeIntegrationStatus {
  id: string;
  name: string;
  /** True when this integration has at least one stored credential. */
  connected: boolean;
  /** Credential ids for logout (credential.remove). */
  credentialIds: string[];
  /** Available auth methods (key/env/oauth), for UI affordances. */
  methods: Array<{ type: string }>;
}

/** Model entry projected from the server's /api/model list. Extends the
 *  picker's BuiltinModelOption with OpenCode-specific affordances. */
export interface OpenCodeModelOption {
  /** `providerID/modelId` (same shape as pi/codex selections). */
  id: string;
  label: string;
  /** Context-window hint (e.g. "1M"). */
  hint?: string;
  /** Provider display name, for grouping. */
  supplier?: string;
  /** Reasoning-effort variants the model declares (Zen models map these to
   *  reasoningEffort settings, carried per-turn as ModelRef.variant).
   *  Empty/absent = no effort surface; the composer's effort chip filters
   *  against this list. */
  variants?: string[];
  /** Zen public models usable without any login (apiKey "public"). */
  free?: boolean;
}

/** Model entry returned by `antigravity.listModels` (with `<family>-<level>`
 *  variants folded into a base model + effort options). */
export interface AntigravityModelOption {
  id: string;
  label: string;
  hint?: string;
  variants?: string[];
}

/** Status of the user's local Antigravity CLI (`agy`) for ACP chats. */
export interface AntigravityCliStatus {
  installed: boolean;
  path?: string;
  version?: string;
  minVersion: string;
  usable: boolean;
  reason?: "not-installed" | "too-old";
}

/** One quota window bucket reported by `agy -p /usage --output-format json`. */
export interface AntigravityUsageBucket {
  id: string;
  name: string;
  window: "5h" | "weekly" | string;
  remainingPercent: number;
  resetsAt: number | null;
  description?: string;
}

/** One model group inside `agy /usage` (e.g. "Gemini Models", "Claude and GPT models"). */
export interface AntigravityUsageGroup {
  name: string;
  description?: string;
  buckets: AntigravityUsageBucket[];
}

/** Result of `antigravity.usage` IPC query. */
export interface AntigravityUsageResult {
  ok: boolean;
  /** Account profile id this quota snapshot belongs to (for strict UI matching). */
  accountId?: string;
  groups: AntigravityUsageGroup[];
  description?: string;
  fetchedAt: number;
  error?: string;
  /** True when the active account uses API-key / GCP billing rather than a subscription quota. */
  unmetered?: boolean;
}

/** Authentication method for an Antigravity (`agy acp`) account profile. */
export type AntigravityAuthMethod =
  | "default"
  | "oauth-personal"
  | "gemini-api-key"
  | "agent-platform";

/** Public metadata for a saved Antigravity account (never includes raw secrets). */
export interface AntigravityAccountPublic {
  id: string;
  name: string;
  method: AntigravityAuthMethod;
  hint?: string;
  baseUrl?: string;
  gcpProject?: string;
  gcpLocation?: string;
  createdAt: number;
}

export interface AntigravityAccountListResult {
  accounts: AntigravityAccountPublic[];
  activeAccountId: string;
  /** Pre-hydrated per-account cached model catalogs (from main memory + SQLite)
   *  so switching accounts never flashes a loading state or waits on an extra IPC. */
  cachedModelsByAccount?: Record<string, AntigravityModelOption[]>;
}

/** Read-only probe of the host's currently signed-in `agy` Google OAuth credential. */
export interface AntigravityGoogleLoginProbeResult {
  ok: boolean;
  found: boolean;
  /** Best-effort email hint extracted from the local credential blob (never raw secrets). */
  hint?: string;
  error?: string;
}

export interface AntigravitySaveAccountInput {
  id?: string;
  name: string;
  method: "gemini-api-key" | "agent-platform";
  apiKey?: string;
  baseUrl?: string;
  gcpProject?: string;
  gcpLocation?: string;
}

export type AntigravityLoginPhase =
  | "starting"
  | "waiting_auth"
  | "completing"
  | "succeeded"
  | "cancelled"
  | "error";

export interface AntigravityLoginState {
  active: boolean;
  phase: AntigravityLoginPhase | "idle";
  authUrl?: string;
  reauthAccountId?: string;
  account?: AntigravityAccountPublic;
  error?: string;
}

export interface AntigravityLoginEventMessage {
  channel: "antigravity:loginEvent";
  state: AntigravityLoginState;
}

export interface AntigravityStartGoogleLoginInput {
  name?: string;
  reauthAccountId?: string;
}

export interface AntigravitySubmitGoogleLoginCodeInput {
  codeOrUrl: string;
}

export interface AntigravityRenameAccountInput {
  accountId: string;
  name: string;
}

export const OpenCodeListModelsSchema = z.object({
  /** Project directory the server scopes the model list to. */
  directory: z.string().optional(),
});
export type OpenCodeListModelsInput = z.infer<typeof OpenCodeListModelsSchema>;

export const OpenCodeConnectKeySchema = z.object({
  integrationId: z.string().min(1),
  key: z.string().min(1),
  label: z.string().optional(),
});
export type OpenCodeConnectKeyInput = z.infer<typeof OpenCodeConnectKeySchema>;

export const OpenCodeLogoutSchema = z.object({ credentialId: z.string().min(1) });
export type OpenCodeLogoutInput = z.infer<typeof OpenCodeLogoutSchema>;

/* ── Theme / color scheme ── */

export const SetThemeSchema = z.object({ theme: ThemeNameSchema });
export type SetThemeInput = z.infer<typeof SetThemeSchema>;
export type GetThemeResult = { theme: ThemeName; effective: EffectiveTheme };

/* ── Fonts (UI font picker) ── */

/** Input for fonts.listSystemFamilies. Chromium's Local Font Access API
 *  (navigator.queryLocalFonts) is NOT exposed by Electron (probed on 33:
 *  the navigator member doesn't exist, blink feature flags don't help), so
 *  the main process enumerates installed families per-platform instead
 *  (macOS NSFontManager via osascript, Windows font registry, Linux
 *  fontconfig) and caches the result briefly. */
export const FontsListSystemFamiliesSchema = z.object({
  /** Bypass the main-process cache — user just installed a font and reopened
   *  the picker. */
  refresh: z.boolean().optional(),
});
export type FontsListSystemFamiliesInput = z.infer<
  typeof FontsListSystemFamiliesSchema
>;
/** Family names, sanitized (quotes/backslashes stripped, length-capped),
 *  deduped and sorted with localeCompare. */
export type FontsListSystemFamiliesResult = { families: string[] };

/* ── App / runtime info (About panel) ── */

/** Runtime info surfaced to the About panel. `appVersion` comes from
 *  Electron's `app.getVersion()` (reads the root package.json in dev, the
 *  built app's version in production); the rest come from `process.versions`
 *  and `process.platform` on the main side. No input - it's a parameterless
 *  RPC. */
export interface AppInfoResult {
  /** App version string (e.g. "0.0.0" in dev, the release version in prod). */
  appVersion: string;
  /** Electron version. */
  electron: string;
  /** Bundled Node.js version. */
  node: string;
  /** Bundled Chromium version. */
  chromium: string;
  /** OS platform: "win32" | "darwin" | "linux". */
  platform: string;
  /** CPU architecture (e.g. "x64", "arm64"). */
  arch: string;
}

/* ── Auto-update (electron-updater, GitHub Releases channel) ── */

/** Result of a manual/auto update check. */
export type CheckForUpdatesResult =
  | { status: "up-to-date"; version: string }
  | { status: "available"; version: string; manualInstallRequired: boolean }
  | { status: "error"; error: string };

/** Pushed when the updater finds a newer version on the release channel.
 *  Sent right after `update-available` fires in main; the renderer shows a
 *  download prompt. autoDownload is off, so the user opts in. */
export interface UpdateAvailableMessage {
  channel: "update:available";
  /** Version string of the pending update (e.g. "0.2.0"). */
  version: string;
  /** Release notes (markdown or plain) from the release, if any. */
  releaseNotes?: string;
  /** ISO date string of the release, if available. */
  releaseDate?: string;
  /** Where the check that discovered this update came from: "auto" = the
   *  boot/interval check initiated by main, "manual" = the user clicked
   *  "check for updates" in the About panel. The global update notification
   *  card only auto-shows for "auto" so a manual check never pops a redundant
   *  card over the panel the user is already looking at. */
  source?: "auto" | "manual";
  /** True when Squirrel.Mac can't auto-install updates (macOS ad-hoc
   *  signature). Surfaced at discovery time — before any bytes are downloaded
   *  — so the renderer can guide the user to the releases page immediately
   *  instead of wasting a ~100MB in-app download that ends in "manual install
   *  required". Always false on Windows. */
  manualInstallRequired?: boolean;
}

/** Pushed when a downloaded update is ready to install. The renderer offers a
 *  "restart & install" button that calls `app.quitAndInstall`.
 *
 *  On macOS with an ad-hoc signed app (no Apple Developer ID), Squirrel.Mac
 *  silently fails to apply the update — the button appears to do nothing.
 *  When `manualInstallRequired` is true the renderer should instead guide the
 *  user to manually download from the releases page. */
export interface UpdateDownloadedMessage {
  channel: "update:downloaded";
  /** Version string of the downloaded update. */
  version: string;
  /** Release notes (markdown or plain) from the release, if any. */
  releaseNotes?: string;
  /** True when Squirrel.Mac can't auto-install the update (e.g. macOS ad-hoc
   *  signature). The renderer should offer a "go to download" action instead
   *  of "restart & install". Always false on Windows. */
  manualInstallRequired?: boolean;
}

/** Pushed repeatedly while an update downloads, carrying live progress so the
 *  About panel can render a percentage + byte counter instead of a static
 *  spinner. `percent` is 0-100. */
export interface UpdateDownloadProgressMessage {
  channel: "update:downloadProgress";
  /** Version string of the update being downloaded. */
  version: string;
  /** Download progress, 0-100. */
  percent: number;
  /** Bytes transferred so far. */
  transferred: number;
  /** Total bytes to download (0 if unknown). */
  total: number;
  /** Current download speed in bytes/second. */
  bytesPerSecond: number;
}

/** Persisted snapshot of the update flow, stored under
 *  {@link UPDATE_STATE_SETTING_KEY} so the About panel can restore the banner
 *  after being unmounted/remounted or after an app restart. Only the states
 *  worth restoring are persisted - transient checks/errors stay in memory. */
export interface PersistedUpdateState {
  /** "downloading" = an update is mid-download (autoUpdater resumes on boot);
   *  "downloaded" = an update is ready to install on next restart. */
  status: "downloading" | "downloaded";
  /** Version string of the update. */
  version: string;
  /** Last seen download percent (0-100). Only meaningful for "downloading". */
  percent: number;
  /** Bytes transferred so far. Only meaningful for "downloading". */
  transferred: number;
  /** Total bytes (0 if unknown). Only meaningful for "downloading". */
  total: number;
  /** ISO timestamp of when this snapshot was written. */
  updatedAt: string;
  /** Mirrors {@link UpdateDownloadedMessage.manualInstallRequired} so the
   *  banner restores the correct action (manual download vs restart & install)
   *  after app restart. Only meaningful for "downloaded". */
  manualInstallRequired?: boolean;
}

/* ── File operations (read / list dir / write) ── */

/** Read a single file's current content as utf-8 text. The main handler
 *  resolves the path against the session's project cwd and refuses anything
 *  that escapes it (path-traversal guard) — the renderer (contextIsolation)
 *  has no filesystem access of its own. Used by the turn-files diff card to
 *  fetch the post-turn content to diff against the snapshotted `before`. */
export const FileReadSchema = z.object({
  /** Absolute or cwd-relative path. Must resolve inside a known project root. */
  filePath: z.string(),
});
export type FileReadInput = z.infer<typeof FileReadSchema>;

/** Read a file as base64-encoded binary, returned as a `data:` URL ready for an
 *  `<img src=...>`. Used by the editor's image preview pane. Same
 *  project-root path-traversal guard as `file:readFile`. The `mimeType` is
 *  derived from the extension on the main side so the renderer doesn't have to.
 *  On refusal / failure returns `{ dataUrl: "" }` so the renderer can show a
 *  friendly error instead of throwing. */
export const FileReadBinarySchema = z.object({
  /** Absolute path. Must resolve inside a known project root. */
  filePath: z.string(),
});
export type FileReadBinaryInput = z.infer<typeof FileReadBinarySchema>;

/** Read one bundled pdf.js auxiliary asset (CJK CMap / standard font / wasm)
 * from the installed `pdfjs-dist` package on disk. The PDF preview's custom
 * `BinaryDataFactory` calls this per asset — the production renderer is a
 * `file://` page where `fetch()` of any local resource is impossible, so the
 * bytes travel over IPC instead (same reason the cMaps can't be served over
 * HTTP). `name` is a bare filename (`UniGB-UCS2-H.bcmap`, `FoxitSans.pfb`,
 * `qcms_bg.wasm`) — main validates it against a strict charset and resolves
 * it inside the package root, so a hostile value can't read arbitrary files.
 * Returns base64; unknown assets resolve `{ data: "" }` (pdf.js then surfaces
 * its own fallback/warning) rather than throwing. */
export const FileReadPdfjsAssetSchema = z.object({
  /** Which bundled directory the asset lives in. */
  kind: z.enum(["cmap", "font", "wasm"]),
  /** Bare filename, no path separators. */
  name: z.string(),
});
export type FileReadPdfjsAssetInput = z.infer<typeof FileReadPdfjsAssetSchema>;

/** Whether main's read guards would admit this path (project root ∪
 *  materialized session worktree). Pure in-memory check — NO disk access.
 *  Drives the message attachment card: workspace-outside file cards refuse
 *  click-to-view instead of opening an unreadable editor tab or a failed
 *  image popover. */
export const FileIsViewableSchema = z.object({
  filePath: z.string(),
});
export type FileIsViewableInput = z.infer<typeof FileIsViewableSchema>;

/** Resolve a chat-referenced path token (absolute path, `~/...`, `file:///...`,
 *  relative suffix, or bare filename) against readable external artifacts
 *  when in-project resolution found nothing. */
export const FileResolveExternalSchema = z.object({
  token: z.string(),
  sessionId: z.string().optional(),
});
export type FileResolveExternalInput = z.infer<typeof FileResolveExternalSchema>;

/** Open the OS file dialog for image selection and return the files as base64.
 *  Main reads the files itself (the renderer can't read arbitrary paths under
 *  contextIsolation). A user-driven dialog is explicit consent, so no
 *  project-root guard applies — same trust level as `clipboard.saveFile`.
 *  Individual files above PICK_IMAGE_MAX_BYTES (main-side) are skipped; the
 *  renderer additionally downsizes before sending (see imageResize.ts). */
export const PickImagesSchema = z.object({});
export type PickImagesInput = z.infer<typeof PickImagesSchema>;

/** One image read from the user's file dialog. `data` is base64 without the
 *  `data:` prefix; `mimeType` is the SendTurn allowlist (jpeg/png/gif/webp). */
export interface PickedImage {
  /** Original file name (display only). */
  name: string;
  data: string;
  mimeType: SendTurnImage["mimeType"];
}

/** Save a file pasted from the OS clipboard (external image/file — copied in
 *  Finder, a browser, or a screenshot) to a temp path the agent can read.
 *  Bytes travel as base64 (matches the existing binary patterns); main
 *  preserves the original extension so the agent's Read tool can sniff image
 *  types, and returns the absolute temp path. The renderer then attaches it
 *  exactly like an internally dragged file (a `@path` file tag). */
export const ClipboardSaveFileSchema = z.object({
  /** Original file name (display + extension preservation). */
  name: z.string().min(1).max(255),
  /** base64-encoded file bytes (~52MB file ceiling). */
  bytes: z.string().min(1).max(70_000_000),
});
export type ClipboardSaveFileInput = z.infer<typeof ClipboardSaveFileSchema>;

export const ClipboardSaveFileResultSchema = z.object({
  ok: z.boolean(),
  /** Absolute temp path (set when ok). */
  path: z.string().optional(),
  error: z.string().optional(),
});
export type ClipboardSaveFileResult = z.infer<typeof ClipboardSaveFileResultSchema>;

/** Copy an image (a `data:image/...` URL, e.g. from an agent screenshot) onto
 *  the OS clipboard. The renderer's `navigator.clipboard` can't reliably write
 *  images, so main decodes the data URL into a nativeImage and calls
 *  `clipboard.writeImage`. The data URL scheme is validated here — main only
 *  trusts `data:image/` payloads, never remote URLs. */
export const ClipboardWriteImageSchema = z.object({
  /** Full `data:image/<mime>;base64,...` URL of the image to copy. */
  dataUrl: z.string().regex(/^data:image\/[a-z0-9.+-]+;base64,/i).max(80_000_000),
});
export type ClipboardWriteImageInput = z.infer<typeof ClipboardWriteImageSchema>;

export const ClipboardWriteImageResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
});
export type ClipboardWriteImageResult = z.infer<typeof ClipboardWriteImageResultSchema>;

/** Write a project/viewable file's path onto the OS clipboard as a native
 *  file reference (CF_HDROP on Windows, NSFilenamesPboardType on macOS,
 *  gnome-copied-files on Linux) so users can paste the file in Explorer/Finder,
 *  external apps, ChatComposer, etc. */
export const ClipboardWriteFileSchema = z.object({
  filePath: z.string().min(1),
});
export type ClipboardWriteFileInput = z.infer<typeof ClipboardWriteFileSchema>;

export const ClipboardWriteFileResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
});
export type ClipboardWriteFileResult = z.infer<typeof ClipboardWriteFileResultSchema>;

/** One entry returned by `file.listDir`. `path` is the absolute filesystem
 *  path (already validated to sit inside a project root); `name` is the base
 *  name for display. `size` is only populated for files (bytes). */
export interface FileTreeEntry {
  name: string;
  /** Absolute path (cwd-resolved + validated by main). */
  path: string;
  isDir: boolean;
  /** File size in bytes (omitted for directories). */
  size?: number;
}

/** List a single level of a directory (non-recursive). `dirPath` is relative
 *  to `projectPath` (empty string = the project root itself). Main resolves
 *  it, refuses escapes, filters out ignored entries (node_modules, .git, …),
 *  and returns entries sorted directories-first then alphabetical. On any
 *  read failure the handler returns `{ entries: [] }` so the tree degrades
 *  gracefully rather than throwing into the renderer. */
export const FileListDirSchema = z.object({
  /** Absolute path of the project root the listing is scoped to. Must match a
   *  persisted Project.path — main cross-checks this against ProjectRepo. */
  projectPath: z.string(),
  /** Directory to list, relative to projectPath. "" or "." = root. */
  dirPath: z.string(),
});
export type FileListDirInput = z.infer<typeof FileListDirSchema>;

/**
 * One file hit from `file.search`. Paths are absolute and already validated
 * to sit inside the project root. `relativePath` uses forward slashes for
 * stable display across platforms.
 */
export interface FileSearchEntry {
  name: string;
  /** Absolute filesystem path. */
  path: string;
  /** Path relative to the project root (forward-slash separated). */
  relativePath: string;
}

/**
 * Recursive file search under a project root for composer @-mention and
 * "add context" pickers. Main walks the tree (skipping the same ignored
 * dirs as listDir), optionally filters by case-insensitive substring on
 * name/relativePath, and returns at most `limit` files. Directories are
 * never returned — only files. Empty query returns a truncated breadth-
 * first sample so the picker has something to show immediately.
 */
export const FileSearchSchema = z.object({
  /** Absolute path of the project root. Must match a persisted Project.path. */
  projectPath: z.string(),
  /** Optional case-insensitive filter over file name / relative path. */
  query: z.string().optional(),
  /** Optional file-extension allow-list (no dots, lowercased). Empty or
   *  absent means no filter; name search drops files outside the list. */
  includeExts: z.array(z.string().min(1).max(32)).max(50).optional(),
  /** Max files to return. Defaults to 80 on the main side. */
  limit: z.number().int().positive().max(2000).optional(),
});
export type FileSearchInput = z.infer<typeof FileSearchSchema>;

/**
 * Result of a `file.search` call. `files` are already ranked and sliced to
 * `limit`. `truncated` is true when more matches existed than the requested
 * `limit` (the caller showed a slice, not the full set). `incompleteScan` is
 * true when the walk itself was cut short by the traversal budget (visit /
 * depth caps) — some subtrees were never visited, so results may miss
 * matches regardless of ranking.
 */
export interface FileSearchResult {
  files: FileSearchEntry[];
  /** More matches existed than the returned slice. */
  truncated: boolean;
  /** The tree walk hit its visit/depth budget before finishing. */
  incompleteScan: boolean;
}

/** Write utf-8 content to a file, creating it (and parent dirs) if absent.
 *  Path must resolve inside a known project root (path-traversal guard,
 *  same as readFile). Returns `{ ok }`; on refusal or failure `ok` is false
 *  and the handler logs — the renderer surfaces a non-blocking error. */
export const FileWriteSchema = z.object({
  /** Absolute or cwd-relative path. Must resolve inside a known project root. */
  filePath: z.string(),
  content: z.string(),
});
export type FileWriteInput = z.infer<typeof FileWriteSchema>;

/** Write base64-encoded binary content (e.g. pasted/dropped Markdown images)
 *  to a file, creating parent dirs if absent. Same project-root guard as
 *  `file:writeFile`. Capped at ~20MB decoded (~27MB base64). */
export const FileWriteBinarySchema = z.object({
  filePath: z.string(),
  base64: z.string().max(28 * 1024 * 1024),
});
export type FileWriteBinaryInput = z.infer<typeof FileWriteBinarySchema>;

/** Create a directory (and any missing ancestors), scoped to a known project
 *  root. Used by the file-tree "新建文件夹" action. `recursive: true` means an
 *  already-existing dir is not an error. Returns `{ ok }`; on refusal or
 *  failure `ok` is false and the handler logs. */
export const FileMkdirSchema = z.object({
  /** Absolute path of the directory to create. Must resolve inside a known
   *  project root (path-traversal guard, same as writeFile). */
  dirPath: z.string(),
});
export type FileMkdirInput = z.infer<typeof FileMkdirSchema>;

/** Delete a file or directory by moving it to the system trash (recoverable).
 *  Used by the file-tree "删除" right-click action. The path must resolve
 *  inside a known project root; on refusal or failure `ok` is false and the
 *  handler logs — the renderer surfaces a non-blocking error. Returns `{ ok }`. */
export const FileDeleteSchema = z.object({
  /** Absolute path of the file or directory to trash. Must resolve inside a
   *  known project root (path-traversal guard, same as writeFile/mkdir). */
  targetPath: z.string(),
});
export type FileDeleteInput = z.infer<typeof FileDeleteSchema>;

/** Rename a file or directory in place (same parent directory). Both paths
 *  must resolve inside the same known project root and share the same parent
 *  directory — cross-directory moves are refused (that is a move, not a
 *  rename). Used by the file-tree "重命名" right-click action. On refusal or
 *  failure `ok` is false and the handler logs. Returns `{ ok }`. */
export const FileRenameSchema = z.object({
  /** Absolute path of the entry to rename. Must resolve inside a known project
   *  root. */
  oldPath: z.string(),
  /** Absolute path of the new name. Must be in the same project root and the
   *  same parent directory as `oldPath`. */
  newPath: z.string(),
});
export type FileRenameInput = z.infer<typeof FileRenameSchema>;

/** Copy a file into a target directory (file-tree "复制/粘贴" pair). Both the
 *  source file and the destination directory must resolve inside known project
 *  roots; directories cannot be copied through this channel. If the plain
 *  destination name already exists the handler derives a free name by appending
 *  `suffix` (locale word for "copy", e.g. "副本"/"copy") and a counter — paste
 *  never overwrites. On refusal or failure `ok` is false and the handler logs.
 *  Returns `{ ok }`. */
export const FileCopySchema = z.object({
  /** Absolute path of the file to copy. Must resolve inside a known project
   *  root and be a regular file (not a directory). */
  srcPath: z.string(),
  /** Absolute path of the directory to copy into. Must resolve inside a known
   *  project root. */
  destDir: z.string(),
  /** Locale word used when deriving a clash-free name ("副本" / "copy").
   *  Defaults to "copy" when omitted. */
  suffix: z.string().optional(),
});
export type FileCopyInput = z.infer<typeof FileCopySchema>;

/** Paste regular files currently on the OS clipboard into a project directory,
 *  auto-renaming on name clashes. */
export const FilePasteFromClipboardSchema = z.object({
  /** Absolute path of the directory to paste into. Must resolve inside a known
   *  project root. */
  destDir: z.string(),
  /** Locale word used when deriving a clash-free name ("副本" / "copy"). */
  suffix: z.string().optional(),
});
export type FilePasteFromClipboardInput = z.infer<typeof FilePasteFromClipboardSchema>;

/** Copy image files currently on the OS clipboard into a project assets
 *  directory (e.g. `<mdDir>/assets/`), creating it if absent. Used when pasting
 *  OS file references into the Markdown WYSIWYG editor where Chromium's
 *  renderer FileReader cannot read CF_HDROP clipboard files directly. */
export const FilePasteImagesFromClipboardSchema = z.object({
  /** Absolute path of the target assets directory. Must resolve inside a
   *  known workspace root. */
  destDir: z.string(),
});
export type FilePasteImagesFromClipboardInput = z.infer<
  typeof FilePasteImagesFromClipboardSchema
>;

/** Native multi-file picker (project-external files allowed). Used by the
 *  composer "添加上下文" button to attach files that live outside the active
 *  project root — unlike the project-scoped `file.search`, this surfaces any
 *  file on the user's machine via the OS open dialog. */
export const DialogPickFilesSchema = z.object({
  /** Optional dialog title; defaults to a localized "选择文件" on the main side. */
  title: z.string().optional(),
});
export type DialogPickFilesInput = z.infer<typeof DialogPickFilesSchema>;

/**
 * One line-level match from `file.grep`. `lineNumber` is 1-based. `lineText`
 * is the raw matched line (untrimmed, so column offsets are meaningful).
 * `matches` are 0-based [start,end) column ranges for each occurrence of the
 * query on that line, for frontend highlighting.
 */
export interface FileGrepEntry {
  /** Absolute filesystem path. */
  path: string;
  /** Path relative to the project root (forward-slash separated). */
  relativePath: string;
  /** 1-based line number within the file. */
  lineNumber: number;
  /** Raw text of the matched line. */
  lineText: string;
  /** Column ranges of each query occurrence on this line (0-based [start,end)). */
  matches: Array<{ start: number; end: number }>;
}

/**
 * Grep file contents under a project root. Main walks the same ignored-dir-
 * filtered tree as `file.search`, skips binary files (null-byte sniff on the
 * first ~8KB + a binary-extension skip-list), and scans each text file's
 * lines for the query. Case-insensitive by default. Returns line-level
 * matches, capped at `limit` total and `maxResultsPerFile` per file.
 */
export const FileGrepSchema = z.object({
  /** Absolute path of the project root. Must match a persisted Project.path. */
  projectPath: z.string(),
  /** Substring to search for inside file contents. */
  query: z.string(),
  /** Optional file-extension allow-list (no dots, lowercased). Empty or
   *  absent means no filter; narrows rg's globs and the JS fallback. */
  includeExts: z.array(z.string().min(1).max(32)).max(50).optional(),
  /** Max total matches to return. Defaults to 200 on the main side. */
  limit: z.number().int().positive().max(500).optional(),
  /** Max matches per single file. Defaults to 10 on the main side. */
  maxResultsPerFile: z.number().int().positive().max(50).optional(),
  /** Case-sensitive match. Defaults to false. */
  caseSensitive: z.boolean().optional(),
});
export type FileGrepInput = z.infer<typeof FileGrepSchema>;

/**
 * Result of a `file.grep` call. `matches` are capped at `limit` total /
 * `maxResultsPerFile` per file. `truncated` is true when the match cap was
 * reached while more matches almost certainly exist in files scanned so far.
 * `incompleteScan` is true when the walk hit its visit/depth budget before
 * covering the whole tree — unseen subtrees may hold additional matches.
 */
export interface FileGrepResult {
  matches: FileGrepEntry[];
  /** The match cap was reached — more matches likely exist. */
  truncated: boolean;
  /** The tree walk hit its visit/depth budget before finishing. */
  incompleteScan: boolean;
}

/* ── ripgrep availability / one-click install ──
 *  `file.search` / `file.grep` prefer ripgrep when one is resolvable and
 *  degrade to the in-process scanners when not. These channels let the search
 *  dialog detect the missing binary and offer a one-click install (downloads
 *  the official release into `userData/bin`). */

/** Snapshot of ripgrep availability for the search dialog. `installing`
 *  mirrors the main-side in-flight guard so a reopen during an ongoing
 *  install shows the right state. */
export interface RgStatusResult {
  /** An `rg` binary is resolvable (bundled userData/bin checked first, then PATH). */
  available: boolean;
  /** Resolved binary path when available. */
  path?: string;
  /** An install has been requested and is still running. */
  installing: boolean;
}

export const RgInstallSchema = z.object({});
export type RgInstallInput = z.infer<typeof RgInstallSchema>;

/** Result of an `rg.install` request. On success the binary sits in
 *  `userData/bin` and subsequent searches pick it up. */
export interface RgInstallResult {
  ok: boolean;
  error?: string;
  /** Path of the installed binary on success. */
  path?: string;
}

/* ── Git operations (status / stage / commit / push / pull / diff) ──
 *  All git operations are scoped to a `repoPath` that must resolve inside a
 *  known project root. A single project folder may host MULTIPLE git repos
 *  (monorepo, submodules, nested projects) — `git.discoverRepos` finds them. */

/** A git repository discovered under a project folder. `path` is the absolute
 *  repo root (the directory containing `.git`). `name` is the relative path
 *  from the project root (or the basename for the root itself). */
export interface GitRepo {
  /** Absolute path to the repo root (contains `.git`). */
  path: string;
  /** Display name: path relative to the project root, or the folder name. */
  name: string;
  /** Always true — discriminator for future result unions. */
  isRepo: true;
}

/** Git status code for a single file, mirroring porcelain output. `index` is
 *  the staged (cached) status; `workingTree` is the unstaged status. Both use
 *  the same union of git status codes. */
export type GitStatusCode =
  | "unmodified"
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "copied"
  | "unmerged"
  | "ignored"
  | "untracked";

/** Per-file added/deleted line counts from `git diff --numstat`. */
export interface GitFileDiffStat {
  additions: number;
  deletions: number;
}

/** One file's status in a repo. `path` is relative to the repo root. */
export interface GitFileStatus {
  path: string;
  /** Staged status (what's in the index vs HEAD). */
  index: GitStatusCode;
  /** Working-tree status (what's on disk vs the index). */
  workingTree: GitStatusCode;
  /** Line tally for staged changes (HEAD vs index), batched by `git:status`. */
  stagedStats?: GitFileDiffStat;
  /** Line tally for unstaged working-tree changes (index vs disk), batched by `git:status`. */
  unstagedStats?: GitFileDiffStat;
}

/** Full status of a single repo. */
export interface GitStatusResult {
  /** Current branch name (empty in detached HEAD). */
  branch: string;
  /** Commits ahead of upstream (0 if no upstream). */
  ahead: number;
  /** Commits behind upstream (0 if no upstream). */
  behind: number;
  /** All changed files (staged + unstaged + untracked). */
  files: GitFileStatus[];
}

/** Result of a git operation that may fail (push/pull/commit). `ok` is false
 *  on any error; `error` carries a human-readable message (e.g. auth failure,
 *  no upstream, merge conflict). */
export interface GitOpResult {
  ok: boolean;
  /** Error message when ok is false. */
  error?: string;
  /** Set by `git:pull` when the pull produced a merge conflict. The repo is
   *  now in a conflicted (unmerged) state; `conflictedFiles` lists the paths
   *  that need resolution before the merge can be committed. */
  conflict?: boolean;
  conflictedFiles?: string[];
}

/** Discover all git repos under a project root (recursive, max depth 3).
 *  `rootOnly: true` checks ONLY the root level itself (`.git` present there)
 *  — used by the worktree picker, whose materialization requires a repo at
 *  the project root; a repo nested in a subdirectory doesn't qualify. */
export const GitDiscoverReposSchema = z.object({
  projectPath: z.string(),
  rootOnly: z.boolean().optional(),
  /** Bypass the short-lived discovery cache (used by explicit rescan buttons). */
  force: z.boolean().optional(),
});
export type GitDiscoverReposInput = z.infer<typeof GitDiscoverReposSchema>;

/** Input for operations targeting a single repo. */
export const GitRepoPathSchema = z.object({
  repoPath: z.string(),
});
export type GitRepoPathInput = z.infer<typeof GitRepoPathSchema>;

/** Push local commits to the upstream remote. With `setUpstream` + `branch`,
 *  pushes as `--set-upstream origin <branch>` — the create-PR flow uses this
 *  for branches that have never been pushed (plain `git push` fails with "no
 *  upstream" there). */
export const GitPushSchema = GitRepoPathSchema.extend({
  setUpstream: z.boolean().optional(),
  branch: z
    .string()
    .regex(/^[A-Za-z0-9._/\-]+$/, "invalid branch name")
    .optional(),
});
export type GitPushInput = z.infer<typeof GitPushSchema>;

/** Stage (git add) specific files. `filePaths` are relative to the repo root. */
export const GitStageSchema = z.object({
  repoPath: z.string(),
  filePaths: z.array(z.string()),
});
export type GitStageInput = z.infer<typeof GitStageSchema>;

/** Unstage (git reset) specific files. `filePaths` are relative to the repo root. */
export const GitUnstageSchema = z.object({
  repoPath: z.string(),
  filePaths: z.array(z.string()),
});
export type GitUnstageInput = z.infer<typeof GitUnstageSchema>;

/** Commit staged changes with a message. */
export const GitCommitSchema = z.object({
  repoPath: z.string(),
  message: z.string().min(1),
});
export type GitCommitInput = z.infer<typeof GitCommitSchema>;

/** Diff of a single file. `filePath` is relative to repo. When `staged` is
 *  true, diffs the index against HEAD (what will be committed); otherwise
 *  diffs the working tree against the index (unstaged changes). */
export const GitDiffSchema = z.object({
  repoPath: z.string(),
  filePath: z.string(),
  /** If true, show staged (cached) diff — index vs HEAD. */
  staged: z.boolean().optional(),
});
export type GitDiffInput = z.infer<typeof GitDiffSchema>;

/** Full old-side blob for the working-tree diff view. `index` reads the
 *  staged snapshot (`git show :path`), `"HEAD"` reads the last commit
 *  (`git show HEAD:path`). A missing blob (untracked / newly added /
 *  staged deletion) yields "". */
export const GitFileBlobSchema = z.object({
  repoPath: z.string(),
  filePath: z.string(),
  side: z.enum(["index", "HEAD"]),
});
export type GitFileBlobInput = z.infer<typeof GitFileBlobSchema>;

/** Discard (revert) local changes to specific files. For tracked files this
 *  runs `git checkout -- <files>` (restores to index/HEAD); for untracked files
 *  it runs `git clean -f -- <files>` (removes them). The handler decides per
 *  file based on its status. */
export const GitDiscardSchema = z.object({
  repoPath: z.string(),
  filePaths: z.array(z.string()),
});
export type GitDiscardInput = z.infer<typeof GitDiscardSchema>;

/** Generate a commit message from the staged diff using an LLM.
 *  `repoPath` scopes the diff; `customModelId` + `customModelRole` select the
 *  specific model (a config + its role binding); `prompt` is the user's
 *  configured prompt template. The handler collects the staged diff, feeds
 *  it to the model via a one-shot SDK query, and returns the generated text. */
export const GitGenerateCommitSchema = z.object({
  repoPath: z.string(),
  /** Custom-model config id (from CustomModelStore). null = use built-in. */
  customModelId: z.string().nullable(),
  /** Which role binding within the config to use (e.g. "sonnet"). Ignored
   *  when customModelId is null. */
  customModelRole: z.string().nullable(),
  /** The user's prompt template. The diff is appended after this. */
  prompt: z.string(),
  /** Optional cancellation key: when present, the AbortController driving the
   *  SDK query is registered under this id so git.cancelGenerateCommit can
   *  abort an in-flight generation. */
  requestId: z.string().optional(),
  /** Which diff feeds the generation: "staged" (default — index vs HEAD,
   *  the commit-box flow) or "worktree" (working tree vs HEAD, staged AND
   *  unstaged — the worktree merge-back flow, where agent changes are
   *  typically uncommitted). */
  scope: z.enum(["staged", "worktree"]).optional(),
});
export type GitGenerateCommitInput = z.infer<typeof GitGenerateCommitSchema>;

/** Cancel an in-flight git.generateCommitMessage call (matched by the
 *  requestId passed to it). No-op if that generation already finished. */
export const GitCancelGenerateCommitSchema = z.object({
  requestId: z.string(),
});
export type GitCancelGenerateCommitInput = z.infer<typeof GitCancelGenerateCommitSchema>;

/* ── Git history (log / show commit / show file at revision) ── */

/** One commit in a `git.log` / `git.showCommit` result. */
export interface GitCommitInfo {
  /** Full commit hash. */
  hash: string;
  /** Abbreviated hash (typically 7 chars). */
  shortHash: string;
  /** First line of the commit message. */
  subject: string;
  /** Remaining body after the subject (may be empty). */
  body?: string;
  /** Author display name. */
  author: string;
  /** Author date as ISO-8601 string. */
  authoredAt: string;
  /** Parent commit hashes (empty for root commits). Returned by git.log and
   *  showCommit alike — log's %P field feeds it (see parseLogOutput). */
  parents?: string[];
}

/** File change status inside a single commit (relative to its parent). */
export type GitCommitFileStatus =
  | "added"
  | "deleted"
  | "modified"
  | "renamed"
  | "copied";

/** One file changed by a commit. */
export interface GitCommitFile {
  /** Path relative to the repo root (new path for renames). */
  path: string;
  status: GitCommitFileStatus;
  /** Previous path when status is renamed/copied. */
  oldPath?: string;
  additions?: number;
  deletions?: number;
}

/** Full detail for one commit: meta + changed files. */
export interface GitCommitDetail {
  commit: GitCommitInfo;
  files: GitCommitFile[];
}

/** Paginated commit log. `limit` defaults to 50; `skip` defaults to 0. */
export const GitLogSchema = z.object({
  repoPath: z.string(),
  /** Max commits to return (default 50, max 200). */
  limit: z.number().int().min(1).max(200).optional(),
  /** Number of commits to skip (for pagination). */
  skip: z.number().int().min(0).optional(),
  /** Optional ref to start from (branch/tag/hash). Defaults to HEAD.
   *  Restricted to safe ref characters to avoid CLI injection. */
  ref: z
    .string()
    .regex(/^[A-Za-z0-9._/\-@^{}~]+$/, "invalid git ref")
    .optional(),
});
export type GitLogInput = z.infer<typeof GitLogSchema>;

/** Commit hashes are restricted to hex so callers cannot inject CLI args. */
const GitCommitHashSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{4,40}$/, "invalid commit hash");

/** Load meta + changed-file list for one commit. */
export const GitShowCommitSchema = z.object({
  repoPath: z.string(),
  commitHash: GitCommitHashSchema,
});
export type GitShowCommitInput = z.infer<typeof GitShowCommitSchema>;

/** Load parent-vs-commit file contents for Monaco diff. */
export const GitShowFileSchema = z.object({
  repoPath: z.string(),
  commitHash: GitCommitHashSchema,
  /** Path relative to the repo root (new path for renames). */
  filePath: z.string().min(1),
  /** Previous path when the file was renamed/copied in this commit. */
  oldPath: z.string().optional(),
});
export type GitShowFileInput = z.infer<typeof GitShowFileSchema>;

/* ── Git branch switching (list / checkout) ── */

/** Ref kind for `git.listBranches` entries. */
export type GitBranchType = "local" | "remote" | "tag";

/** One branch / tag entry in a `git.listBranches` result. */
export interface GitBranchInfo {
  /** Display name: short name for local (main), `origin/main` for remote,
   *  tag name for tags (v1.0.0). */
  name: string;
  /** True when this is the currently checked-out ref. */
  current: boolean;
  /** Short commit hash at this ref. */
  commit: string;
  /** Commit subject (first line of the message) at this ref. */
  label: string;
  /** Ref kind discriminator. */
  type: GitBranchType;
}

/** Grouped ref list returned by `git.listBranches`. */
export interface GitBranchListResult {
  /** Current branch name (empty string in detached HEAD). */
  current: string;
  /** True when the repo is in a detached HEAD state. */
  detached: boolean;
  /** Local branches (refs/heads). */
  local: GitBranchInfo[];
  /** Remote branches (refs/remotes), excluding the HEAD symref of each remote. */
  remote: GitBranchInfo[];
  /** Tags (refs/tags), annotated + lightweight. */
  tags: GitBranchInfo[];
}

/** Switch the working tree to another branch / tag / ref.
 *
 *  - `branch` is the target ref (local branch, remote branch, tag, or `HEAD`).
 *    Restricted to safe ref characters to avoid CLI injection (same charset as
 *    `GitLogSchema.ref`).
 *  - `newBranch`, when set, creates a new local branch from `branch` and checks
 *    it out (i.e. `git checkout -b <newBranch> <branch>`). Used both for
 *    creating a fresh branch from HEAD (`branch: "HEAD"`) and for tracking a
 *    remote branch (`branch: "origin/foo"`, `newBranch: "foo"`). */
export const GitCheckoutSchema = z.object({
  repoPath: z.string(),
  branch: z.string().regex(/^[A-Za-z0-9._/\-@^{}~]+$/, "invalid git ref"),
  /** When provided, create this new local branch from `branch` and check it out. */
  newBranch: z
    .string()
    .regex(/^[A-Za-z0-9._/\-]+$/, "invalid branch name")
    .optional(),
});
export type GitCheckoutInput = z.infer<typeof GitCheckoutSchema>;

/** Delete a LOCAL branch (`git branch -d` / `-D` with `force`). Remote and
 *  tag rows are not deletable from the picker (deleting a remote branch means
 *  pushing a ref deletion — out of scope here). `branch` reuses the checkout
 *  branch-name charset. */
export const GitDeleteBranchSchema = z.object({
  repoPath: z.string(),
  branch: z.string().regex(/^[A-Za-z0-9._/\-]+$/, "invalid branch name"),
  /** Force delete (`git branch -D`) — skips the fully-merged safety check. */
  force: z.boolean().optional(),
});
export type GitDeleteBranchInput = z.infer<typeof GitDeleteBranchSchema>;

/* ── Git branch merge ── */

/** Input for `git.mergePreview` / `git.merge`: merge `source` INTO the
 *  currently checked-out branch (HEAD). `source` may be a local branch, a
 *  remote-tracking ref (`origin/foo`) or any safe ref — same charset
 *  restriction as `GitCheckoutSchema.branch`. The merge direction is fixed
 *  (source → current branch) so the UI can always state it unambiguously. */
export const GitMergeSchema = z.object({
  repoPath: z.string(),
  source: z.string().regex(/^[A-Za-z0-9._/\-@^{}~]+$/, "invalid git ref"),
});
export type GitMergeInput = z.infer<typeof GitMergeSchema>;

/** Preview of a pending merge, computed WITHOUT touching the working tree
 *  (a single `git rev-list --left-right --count HEAD...source`). Feeds the
 *  confirm dialog: how many commits would come in, whether the merge would
 *  fast-forward, and whether it would be a no-op. */
export interface GitMergePreviewResult {
  ok: boolean;
  error?: string;
  /** True when HEAD already contains every commit of `source` — nothing to do. */
  upToDate: boolean;
  /** True when the merge can fast-forward (HEAD has no commits `source` lacks). */
  fastForward: boolean;
  /** Commits reachable from `source` but not from HEAD. */
  incomingCommits: number;
}

/** Result of `git.merge`. Mirrors `GitOpResult`'s conflict shape (pull parity)
 *  and adds merge-specific metadata for the UI's post-merge feedback. */
export interface GitMergeResult {
  ok: boolean;
  error?: string;
  /** Set when the merge stopped with conflicts. The repo is left in a merging
   *  state (MERGE_HEAD present); `git.mergeAbort` can unwind it to the
   *  pre-merge state. */
  conflict?: boolean;
  conflictedFiles?: string[];
  /** True when HEAD already contained everything (no merge was executed). */
  upToDate?: boolean;
  /** True when the merge fast-forwarded (no merge commit was created). */
  fastForward?: boolean;
}

/* ── Git worktrees (isolated agent sessions) ──
 *  Minimal single-direction lifecycle: a "worktree" session materializes a
 *  DETACHED checkout (no branch — git forbids one branch checked out in two
 *  worktrees, and branch naming is a user-level decision deferred to merge
 *  time), works in isolation, then merges its HEAD commit back into the
 *  local checkout's current branch and is removed. Worktrees live under a
 *  managed root (userData/worktrees/<repo>/<sessionId>) OUTSIDE every
 *  registered project root, so the project-scoped path guards never see
 *  them and the isolation boundary rides on the per-turn cwd alone. */

/** One linked checkout in a `git.worktreeList` result (main worktree
 *  included as the first entry, `main: true`, so the UI can state the
 *  merge-back target). */
export interface GitWorktreeInfo {
  /** Absolute path of the worktree directory. */
  path: string;
  /** Abbreviated HEAD commit hash (merge-back source; empty when missing). */
  head: string;
  /** Checked-out branch short name; "" for detached worktrees. Populated for
   *  branch-style worktrees (generated `mcode/*` refs). */
  branch: string;
  /** True for the repository's main worktree (the original checkout). */
  main: boolean;
  /** True when the worktree has uncommitted changes. */
  dirty: boolean;
  /** True when the directory no longer exists on disk (prunable). */
  missing: boolean;
  /** How many sessions reference this path as their worktreePath. Zero =
   *  orphan (its session was deleted) — safe to clean up. */
  referencedBy: number;
  /** True when NOTHING is left to merge: the worktree's HEAD is already
   *  contained in the MAIN worktree's HEAD AND the tree is clean. The
   *  ancestor probe alone is trivially true until someone commits inside
   *  the worktree (it detaches at the main HEAD; agents edit without
   *  committing), so a dirty tree must NOT read as merged — safe to clean
   *  up only when both hold. */
  merged: boolean;
}

export const GitWorktreeListSchema = z.object({
  /** The repo to list worktrees of. Any worktree of the repo works. */
  repoPath: z.string(),
});
export type GitWorktreeListInput = z.infer<typeof GitWorktreeListSchema>;

/** Single-worktree probe — the cheap variant `git.worktreeStatus` serves to
 *  pollers that only care about ONE tree (the Titlebar merge button): same
 *  enrichment semantics as the list, but one status probe instead of one
 *  per linked worktree. Null status = not a registered worktree. */
export const GitWorktreeStatusSchema = z.object({
  repoPath: z.string(),
  worktreePath: z.string(),
});
export type GitWorktreeStatusInput = z.infer<typeof GitWorktreeStatusSchema>;

/** Merge a worktree's work back into the local checkout's CURRENT branch.
 *  Orchestrated server-side: dirty worktree → auto-commit on its detached
 *  HEAD → `git merge --no-edit <worktree HEAD>` in the local repo. */
export const GitWorktreeMergeBackSchema = z.object({
  repoPath: z.string(),
  worktreePath: z.string(),
  /** Commit message for the pre-merge auto-commit of uncommitted worktree
   *  changes. Optional — blank/absent falls back to the built-in default
   *  ("worktree: auto-commit before merge back (<dir>)"). */
  message: z.string().optional(),
});
export type GitWorktreeMergeBackInput = z.infer<typeof GitWorktreeMergeBackSchema>;

export interface GitWorktreeMergeBackResult {
  ok: boolean;
  error?: string;
  /** True when the worktree had uncommitted changes that were auto-committed
   *  on its detached HEAD before merging. */
  committedChanges?: boolean;
  /** The local branch the merge landed on (for the UI's result message). */
  targetBranch?: string;
  /** True when the merge fast-forwarded (no merge commit). */
  fastForward?: boolean;
  /** Set when the merge stopped with conflicts — the local repo is left in a
   *  merging state; the existing conflict-resolution UI applies. */
  conflict?: boolean;
  conflictedFiles?: string[];
}

export const GitWorktreeRemoveSchema = z.object({
  repoPath: z.string(),
  worktreePath: z.string(),
  /** Skip the uncommitted-changes check and pass --force. */
  force: z.boolean().optional(),
  /** Before removing, persist the worktree's FULL unmerged work (commits
   *  since the merge-base with the main HEAD, plus uncommitted edits) as a
   *  binary patch under userData/worktree-snapshots/ (last-resort recovery
   *  for discarded work). `patchPath` in the result tells the user where it
   *  went. */
  exportPatch: z.boolean().optional(),
});
export type GitWorktreeRemoveInput = z.infer<typeof GitWorktreeRemoveSchema>;

export interface GitWorktreeRemoveResult {
  ok: boolean;
  error?: string;
  /** Absolute path of the exported patch, when exportPatch was requested
   *  and succeeded. */
  patchPath?: string;
  /** Set when the worktree ran on a generated `mcode/*` branch that could
   *  NOT be auto-deleted (typically a forced removal of an unmerged tree —
   *  `git branch -d` refuses, by design). The branch is RETAINED as the
   *  recovery path for the discarded commits; surface it to the user. */
  retainedBranch?: string;
}

/* ── Skill discovery (composer slash-command menu) ──
 *  The composer's `/` menu lists skills discovered by scanning the local
 *  filesystem (`~/.claude/skills/` global + `<project>/.claude/skills/`
 *  project-scoped). Each skill's SKILL.md frontmatter supplies the name +
 *  description; we don't depend on a running SDK session for the listing, so
 *  the menu is instant. Selecting a skill inserts `/name` into the textarea
 *  and the user sends it as a normal turn (SDK is started with
 *  `skills: "all"`, so the agent recognizes and runs the skill). */

/** Where a composer skill was discovered. "plugin" = contributed by an
 *  ENABLED plugin (read-only inventory: the composer menu lists it and the
 *  SDK loads it per-turn, but it has no user-editable file root — the skills
 *  read/save/delete handlers reject this source). "agent" = the project's
 *  platform-neutral drop-in directories `<project>/.agent/skills/` +
 *  `<project>/.agents/skills/` (scanned like "project" and fully editable,
 *  but surfaced with its own badge so agent-convention skills are
 *  distinguishable from `.claude/skills` ones). */
export type SkillSource = "global" | "project" | "agent" | "plugin";

/** One registered AI backend surfaced to the renderer via `provider.list`.
 *  The capabilities descriptor drives which composer chips / dropdown entries
 *  the UI renders for a given provider (declarative capability negotiation). */
export interface ProviderInfo {
  /** Provider id, e.g. "claude-sdk" / "pi-sdk". Persisted in Session.providerId. */
  id: string;
  /** Human-readable name for the provider picker. */
  displayName: string;
  capabilities: ProviderCapabilities;
}

/** One discoverable skill surfaced in the composer `/` menu. Mirrors the
 *  fields the SDK's own `SlashCommand` exposes (name / description /
 *  argumentHint) plus a `source` discriminator so the UI can show whether a
 *  skill came from the user's global dir or the active project. */
export interface SkillInfo {
  /** Skill name without the leading slash (e.g. "pdf"). Used as the slash
   *  command the user sends, and as the dedupe key (project overrides global). */
  name: string;
  /** Short description from SKILL.md frontmatter (may be empty when absent). */
  description: string;
  /** Hint for skill arguments (e.g. "<file>"), when present in frontmatter. */
  argumentHint?: string;
  /** Where the skill was discovered: user-global vs the active project. */
  source: SkillSource;
}

/** List skills for a project root. `projectPath` must match a persisted
 * Project.path (main cross-checks, same containment guard as file ops); it is
 * optional — when omitted, only the user-global root (~/.mcode/skills) is
 * scanned (the settings panel's "no projects yet" state still lists global
 * skills). */
export const SkillsListSchema = z.object({
  projectPath: z.string().optional(),
});
export type SkillsListInput = z.infer<typeof SkillsListSchema>;

/** Skill name charset — kebab-case-ish identifiers only. Restricting here
 *  (and again in main with pathWithin) prevents path-traversal via `../` or
 *  absolute paths. Matches what the SDK / Claude Code itself accepts. */
/** Skill name charset — also enforced per-item by the import handler (main
 *  imports this), since SkillsImportItemSchema deliberately does NOT regex-check
 *  the name (a scan result may carry an arbitrary display name; a bad one must
 *  fail just that item, not the whole batch via a zod parse error). */
export const SKILL_NAME_RE = /^[A-Za-z0-9_-]+$/;

/** Read one skill's full SKILL.md source. Returns the complete file text (no
 *  truncation — skills can be large). A missing file resolves to empty
 *  content so the editor opens cleanly for a not-yet-written skill.
 *  `projectPath` is only required for `source: "project"` (it must match a
 *  persisted Project.path); global skills resolve without it. */
export const SkillsReadSchema = z.object({
  /** Project root (must match a persisted Project.path). Only used to verify
   *  the caller's identity when source is "project"; the skill itself is
   *  resolved by `source` + `name`. */
  projectPath: z.string().optional(),
  /** Which skills root to read from: user-global, the active project's
   *  `.claude/skills`, or its platform-neutral drop-in roots (`.agent/skills`
   *  + `.agents/skills`). */
  source: z.enum(["global", "project", "agent"]),
  /** Skill name (= directory name under <root>/.claude/skills/). */
  name: z.string().regex(SKILL_NAME_RE, "invalid skill name"),
});
export type SkillsReadInput = z.infer<typeof SkillsReadSchema>;

/** Write (create or overwrite) a skill's SKILL.md. Creates the skill directory
 *  if absent; always writes the full file content (complete overwrite).
 *  `newName` is reserved for future rename support (when set and differs from
 *  `name`, the skill directory is moved first); v1 UI leaves it unset.
 *  `projectPath` is only required for `source: "project"`; a global skill can
 *  be created even when no project exists at all (settings panel's
 *  "no projects yet" state). */
export const SkillsSaveSchema = z.object({
  projectPath: z.string().optional(),
  source: z.enum(["global", "project", "agent"]),
  name: z.string().regex(SKILL_NAME_RE, "invalid skill name"),
  /** Full SKILL.md text (frontmatter + body). Written verbatim. */
  content: z.string(),
  newName: z.string().regex(SKILL_NAME_RE).optional(),
});
export type SkillsSaveInput = z.infer<typeof SkillsSaveSchema>;

/** Delete a skill directory. For a symlinked skill only the link is removed
 *  (the target - e.g. a gstack checkout - is left intact); for a real
 *  directory the whole skill folder is removed recursively. `projectPath` is
 *  only required for `source: "project"`. */
export const SkillsDeleteSchema = z.object({
  projectPath: z.string().optional(),
  source: z.enum(["global", "project", "agent"]),
  name: z.string().regex(SKILL_NAME_RE, "invalid skill name"),
});
export type SkillsDeleteInput = z.infer<typeof SkillsDeleteSchema>;

/* ── Skill import (settings panel) ──
 *  The settings panel's "Import" feature scans external skill directories
 *  (Claude Code ~/.claude/skills, Codex ~/.codex/skills, Zcode ~/.agents/skills
 *  + ~/.zcode/skills + plugin cache) and lets the user pick which skills to
 *  copy into Mcode's own global skills dir (~/.mcode/skills). This makes
 *  user-level skills available even under custom endpoints, where the SDK
 *  normally can't load them from ~/.claude/skills. */

/** Which external tool a scanned skill originated from. `"local"` covers skills
 *  discovered in an arbitrary user-picked local directory (the import dialog's
 *  "select folder" flow), as opposed to a known tool's install location. */
export type SkillTool = "claude-code" | "codex" | "zcode" | "local";

/** A skill discovered in an external tool's skill directory, available for
 *  import into Mcode's own ~/.mcode/skills. Carries the source directory's
 *  absolute path so the import handler can copy it without re-resolving. */
export interface ExternalSkillInfo {
  /** Skill name (from frontmatter, falling back to directory name). */
  name: string;
  /** Short description from SKILL.md frontmatter (may be empty). */
  description: string;
  /** Which external tool this skill was found in. */
  tool: SkillTool;
  /** Absolute path to the skill directory in the external tool's tree. */
  sourcePath: string;
}

/** Scan external tools' skill directories and return all discoverable skills.
 *  When `localDir` is provided, also scans that user-picked directory:
 *  if it directly contains a SKILL.md it is treated as a single skill,
 *  otherwise each SKILL.md-bearing subdirectory is treated as a skill (same
 *  rule as scanning a tool's skills root). When `localFile` is provided, that
 *  user-picked single markdown file is treated as one single-file skill (its
 *  frontmatter/`name` or file stem names the skill; importing materializes it
 *  as <name>/SKILL.md). Both picks are independent and may be combined.
 *  Always resolves (degrades to an empty list on any IO error). */
export const SkillsScanSourcesSchema = z.object({
  /** Optional: a user-picked local directory to scan in addition to the fixed
   *  external tool dirs. Used by the import dialog's "select folder" flow. */
  localDir: z.string().optional(),
  /** Optional: a user-picked single skill file (.md/.markdown) to import as a
   *  one-file skill. Used by the import dialog's "select file" flow. */
  localFile: z.string().optional(),
});
export type SkillsScanSourcesInput = z.infer<typeof SkillsScanSourcesSchema>;

/** A single skill to import: the source directory OR single file (from a scan
 *  result) and the name to use as the destination directory under
 *  ~/.mcode/skills. The name is validated per-item by the handler (regex),
 *  not here — one un-importable skill must not reject the whole batch. */
export const SkillsImportItemSchema = z.object({
  /** Absolute path to the source skill directory or file (from a scanSources
   *  result). */
  sourcePath: z.string(),
  /** Destination skill name (directory name under ~/.mcode/skills). */
  name: z.string().min(1),
});

/** Import (copy) selected skills from external tools into ~/.mcode/skills.
 *  Skills that already exist at the destination are skipped (not overwritten).
 *  Returns per-skill success/skip/error so the UI can report precisely. */
export const SkillsImportSchema = z.object({
  skills: z.array(SkillsImportItemSchema),
});
export type SkillsImportInput = z.infer<typeof SkillsImportSchema>;

/* ── Output style (settings panel) ──
 *  Claude sessions can run with a different "output style" — the CLI rewrites
 *  its system prompt to change HOW the model responds (default / Explanatory /
 *  Learning / Proactive / Concise, plus user-defined markdown styles). The SDK
 *  exposes this as `Settings.outputStyle` (NOT a top-level Options field) and
 *  offers no runtime switch control request, so the selection is persisted
 *  here and injected per-turn by the Claude provider. Changes therefore apply
 *  on the NEXT turn (same contract as the MCP panel). Pi sessions do not
 *  support output styles. */

/**
 * Setting key under which the selected output style name is persisted.
 * Value = the exact style name the CLI matches on: a built-in id
 * ("default" | "Explanatory" | "Learning" | "Proactive" | "Concise") or the
 * frontmatter `name` of a custom style in ~/.mcode/output-styles/*.md.
 * Empty/null = never configured → nothing injected (CLI default behavior).
 */
export const AGENT_OUTPUT_STYLE_SETTING_KEY = "agent.outputStyle";

/**
 * Setting key under which the user's custom agent prompt is persisted (设置 →
 * AI 能力 → 编排). Value = free-form prompt text, appended AFTER every built-in
 * prompt fragment in all three providers (Claude `systemPrompt.append`, Pi
 * `before_agent_start`, Codex `CODEX_HOME/AGENTS.md`).
 *
 * This exists because the Codex provider rewrites its AGENTS.md on every turn
 * (ensureCodexHomeIdentity), so hand-edits there are clobbered. Keeping the
 * user text in the settings table — and joining it last — means it survives and
 * is honored by the model. Empty/whitespace-only = never configured → nothing
 * injected. Changes apply on the NEXT turn (same contract as the MCP panel).
 */
export const AGENT_CUSTOM_PROMPT_SETTING_KEY = "agent.customPrompt";

/** Which source a listed output style comes from. */
export type OutputStyleSource = "builtin" | "user";

/** One row of the settings panel's output-style list. `id` is the value to
 *  persist under AGENT_OUTPUT_STYLE_SETTING_KEY. `description` is only set
 *  for user styles (verbatim frontmatter text — user content, not localized);
 *  built-in descriptions are i18n'd renderer-side by id. */
export interface OutputStyleEntry {
  id: string;
  source: OutputStyleSource;
  description?: string;
}

/** List selectable output styles (built-ins gated by the bundled CLI version
 *  + user styles scanned from ~/.mcode/output-styles). */
export const OutputStyleListSchema = z.object({});
export type OutputStyleListInput = z.infer<typeof OutputStyleListSchema>;

/* ── MCP management (settings panel) ──
 *  The settings panel's "MCP" section lists three MCP server sources and lets
 *  the user toggle, add, remove and import them:
 *   - user scope: the `mcpServers` object of ~/.mcode/.claude.json — Mcode's
 *     redirected Claude config root (CLAUDE_CONFIG_DIR). The claude binary
 *     loads these automatically (settingSources default includes "user"), so
 *     the file is the source of truth; disabling a server moves its config
 *     out of the file into the management-state stash below, which is what
 *     keeps the binary from loading it.
 *   - project scope: <projectRoot>/.mcp.json (read-only, never rewritten).
 *     The CLI's native first-use approval dialog can't surface through our
 *     onUserDialog bridge (unknown kinds get cancelled), so this panel
 *     replaces it: project servers default to OFF and are recorded here when
 *     explicitly enabled; the provider passes per-turn
 *     enabledMcpjsonServers / disabledMcpjsonServers accordingly.
 *   - builtin: the in-process "mcode-browser" server injected by the Claude
 *     provider each turn; toggling gates that injection. */

/** Setting key for the persisted MCP management state.
 *  Value = JSON.stringify(McpManagementState). */
export const MCP_MANAGEMENT_SETTING_KEY = "mcp.management";

/** Serializable MCP server config shapes, mirroring the Claude Agent SDK's
 *  McpStdioServerConfig / McpHttpServerConfig / McpSSEServerConfig. Transport
 *  fields only; exotic fields (timeout, tools, ...) survive import round-trips
 *  via passthrough. Absent `type` means stdio, same as the SDK. */
export const McpServerConfigSchema = z.union([
  z
    .object({
      type: z.literal("stdio").optional(),
      command: z.string().min(1),
      args: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("http"),
      url: z.string().min(1),
      headers: z.record(z.string(), z.string()).optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("sse"),
      url: z.string().min(1),
      headers: z.record(z.string(), z.string()).optional(),
    })
    .passthrough(),
]);
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

/** Persisted MCP management state (MCP_MANAGEMENT_SETTING_KEY). */
export interface McpManagementState {
  /** Built-in mcode-browser server disabled. Absent/false = enabled. */
  browserDisabled?: boolean;
  /** Built-in mcode-desktop (cua-driver) server enabled. Opt-in: absent/false = disabled. */
  desktopEnabled?: boolean;
  /** Built-in mcode-plugins (App Extension chat:tools proxy) server disabled. Absent/false = enabled. */
  pluginsDisabled?: boolean;
  /** Built-in mcode-automation (scheduled tasks) server disabled. Absent/false = enabled. */
  automationDisabled?: boolean;
  /** Built-in mcode-notify (outbound webhook push) server disabled. Absent/false = enabled. */
  notifyDisabled?: boolean;
  /** User-scope servers the user turned OFF. Their full configs are stashed
   *  here (keyed by name) so re-enabling restores them exactly; the config
   *  file meanwhile stays free of them, which is what keeps the binary from
   *  loading them. */
  userDisabled?: Record<string, McpServerConfig>;
  /** Project .mcp.json servers the user explicitly turned ON. Project servers
   *  default to OFF (this panel replaces the CLI's first-use approval dialog),
   *  so an allowlist — not a denylist — is persisted. Matched against the
   *  turn's cwd at startTurn. */
  projectEnabled?: Array<{ projectPath: string; name: string }>;
}

/** Which source a listed MCP server comes from. "plugin" = contributed by an
 *  enabled plugin (namespaced `<plugin>__<server>`); toggling it flips the
 *  per-server entry on the plugins.mcpDisabled list without touching the
 *  plugin's own enable state. */
export type McpScope = "user" | "project" | "builtin" | "plugin";

/** Transport kind shown in the panel badges; "builtin" = in-process server. */
export type McpKind = "stdio" | "http" | "sse" | "builtin";

/** One row of the MCP panel's server list. `detail` is a secret-free summary
 *  ("node server.js --foo" / "https://example.com/mcp") — env and header
 *  values are never included. */
export interface McpServerEntry {
  name: string;
  scope: McpScope;
  kind: McpKind;
  detail: string;
  enabled: boolean;
  /** Remote (http/sse) server that requires an OAuth login and holds no
   *  usable token, so its tools stay unavailable until the user completes the
   *  browser login — surfaced as an amber badge + a 去授权 action.
   *
   *  Two sources: the CLI's mcp-needs-auth-cache.json (written on an actual
   *  401 while connecting) and a proactive probe of the endpoint, so the entry
   *  appears before the first turn stumbles into it. Beats `authorized`. */
  needsAuth?: boolean;
  /** Remote server holding a stored OAuth token (the CLI's credential store —
   *  `.credentials.json` on win/linux, the macOS Keychain on darwin). Shows an
   *  "authorized" badge + a sign-out action in the panel. Mutually exclusive
   *  with needsAuth, and loses to it: needsAuth is written on a real 401 while
   *  connecting, so a stored token the runtime can't use (wrong credential
   *  key, expired, revoked) must not mask an unauthenticated server. */
  authorized?: boolean;
}

/** List MCP servers for the settings panel. `projectPath` scopes the project
 *  .mcp.json group and must match a persisted Project.path when present; the
 *  group is simply omitted when absent. */
export const McpListSchema = z.object({
  projectPath: z.string().optional(),
});
export type McpListInput = z.infer<typeof McpListSchema>;

/** Toggle a server. `projectPath` is required for scope "project". Scope
 *  "plugin" toggles one plugin-contributed server (plugins.mcpDisabled). */
export const McpToggleSchema = z.object({
  name: z.string().min(1),
  scope: z.enum(["user", "project", "builtin", "plugin"]),
  projectPath: z.string().optional(),
  enabled: z.boolean(),
});
export type McpToggleInput = z.infer<typeof McpToggleSchema>;

/** Run the OAuth browser login for a remote (http/sse) MCP server via the
 *  Claude CLI (`claude mcp login`). The server is registered under exactly
 *  `name` (the namespaced `<plugin>__<server>` form for plugin servers) for
 *  the duration of the flow and restored afterwards; the token itself persists
 *  in the CLI's credential store.
 *
 *  `url`/`kind` are only a fallback identity. The CLI keys OAuth credentials by
 *  a hash of the server NAME plus its `{ type, url, headers }`, so the main
 *  process resolves the server's real config by name across every source
 *  (user file / disable stash / plugin / project .mcp.json) and re-registers it
 *  verbatim — headers included. Registering a stripped config would store the
 *  token under a key the per-turn injected server never looks up. */
export const McpAuthorizeSchema = z.object({
  name: z.string().min(1),
  url: z.string().url(),
  kind: z.enum(["http", "sse"]),
  /** Source the clicked row came from. Scopes the main-side config lookup so a
   *  name shared by two sources (a user and a project server both called
   *  "github") resolves to the config that row actually points at — picking the
   *  other one's url/headers would file the token under a key the server never
   *  looks up. */
  scope: z.enum(["user", "project", "builtin", "plugin"]).optional(),
  /** Project whose .mcp.json the row came from (scope "project"). */
  projectPath: z.string().optional(),
});
export type McpAuthorizeInput = z.infer<typeof McpAuthorizeSchema>;

/** Clear the stored OAuth token (`claude mcp logout`). Same identity shape as
 *  authorize — the CLI resolves the server from the config file and keys the
 *  credentials by name + url + headers, so the same real-config registration
 *  applies. */
export const McpUnauthorizeSchema = McpAuthorizeSchema;
export type McpUnauthorizeInput = McpAuthorizeInput;

/** MCP server name charset — same family as skill names (letters, digits,
 *  underscore, hyphen). The name becomes a JSON object key, not a path, but
 *  staying conservative costs nothing. */
const MCP_NAME_RE = /^[A-Za-z0-9_-]+$/;

/** Reserved server name — collides with the built-in in-process browser server. */
export const MCP_RESERVED_NAME = "browser";

/** Reserved server name — collides with the built-in desktop control proxy. */
export const MCP_DESKTOP_RESERVED_NAME = "mcode-desktop";

/** Reserved server name — collides with the built-in plugin tools MCP proxy. */
export const MCP_PLUGINS_RESERVED_NAME = "mcode-plugins";

/** Reserved server name — collides with the built-in scheduled task MCP server. */
export const MCP_AUTOMATION_RESERVED_NAME = "mcode-automation";

/** Reserved server name — collides with the built-in outbound webhook notification MCP server. */
export const MCP_NOTIFY_RESERVED_NAME = "mcode-notify";

/** All built-in MCP server names in Settings display order. */
export const MCP_BUILTIN_NAMES = [
  MCP_RESERVED_NAME,
  MCP_DESKTOP_RESERVED_NAME,
  MCP_PLUGINS_RESERVED_NAME,
  MCP_AUTOMATION_RESERVED_NAME,
  MCP_NOTIFY_RESERVED_NAME,
] as const;

/* ── Desktop computer-use (mcode-desktop / cua-driver) ────────────────── */

export type DesktopDriverSource = "managed" | "system" | "none";

export interface DesktopActiveTaskInfo {
  sessionId: string;
  appName?: string;
  toolName: string;
  startedAt: number;
}

export interface DesktopDriverStatus {
  installed: boolean;
  source: DesktopDriverSource;
  path?: string;
  version?: string;
  pinnedVersion: string;
  latestVersion?: string | null;
  updateAvailable?: boolean;
  canRollback?: boolean;
  previousVersion?: string;
  platformSupported: boolean;
  permissions?: {
    accessibility?: boolean;
    screenRecording?: boolean;
  };
  emergencyStopped: boolean;
  activeTask: DesktopActiveTaskInfo | null;
}

export type DesktopEvent =
  | {
      type: "progress";
      stage: "checking" | "downloading" | "verifying" | "extracting" | "probing" | "done" | "error";
      version?: string;
      received?: number;
      total?: number;
      message?: string;
    }
  | {
      type: "activity";
      active: boolean;
      sessionId?: string;
      appName?: string;
      toolName?: string;
      emergencyStopped: boolean;
    };

export const DesktopStatusSchema = z.object({
  force: z.boolean().optional(),
});
export type DesktopStatusInput = z.infer<typeof DesktopStatusSchema>;

export const DesktopInstallSchema = z.object({
  version: z.string().min(1).max(64).optional(),
});
export type DesktopInstallInput = z.infer<typeof DesktopInstallSchema>;

export const DesktopInstallLocalSchema = z.object({
  filePath: z.string().min(1),
});
export type DesktopInstallLocalInput = z.infer<typeof DesktopInstallLocalSchema>;

export const DesktopSaveTrustedAppsSchema = z.object({
  apps: z.array(z.string().min(1).max(256)).max(256),
});
export type DesktopSaveTrustedAppsInput = z.infer<typeof DesktopSaveTrustedAppsSchema>;

/** Add a user-scope server. Rejected when the name already exists (enabled in
 *  the config file or stashed as disabled). The config is written into
 *  ~/.mcode/.claude.json. */
export const McpSaveSchema = z.object({
  name: z.string().regex(MCP_NAME_RE, "invalid MCP server name"),
  config: McpServerConfigSchema,
});
export type McpSaveInput = z.infer<typeof McpSaveSchema>;

/** Remove a user-scope server — from both the config file and the disabled
 *  stash (whichever holds it). Project/builtin entries have no delete. */
export const McpRemoveSchema = z.object({
  name: z.string().regex(MCP_NAME_RE, "invalid MCP server name"),
});
export type McpRemoveInput = z.infer<typeof McpRemoveSchema>;

/** A server discovered in the local Claude CLI config (~/.claude.json),
 *  offered by the import dialog. `origin` labels where it came from: the
 *  global scope or the project path it was configured for. */
export interface McpImportSource {
  name: string;
  kind: McpKind;
  detail: string;
  origin: string;
  config: McpServerConfig;
}

/** Scan the local Claude CLI config for importable MCP servers. Read-only;
 *  never writes to ~/.claude.json. */
export const McpScanImportSchema = z.object({});
export type McpScanImportInput = z.infer<typeof McpScanImportSchema>;

/** A single server to import (name + full config, from a scanImport result). */
export const McpImportItemSchema = z.object({
  name: z.string().min(1),
  config: McpServerConfigSchema,
});

/** Import selected servers into the user scope (Mcode's own config file).
 *  Already-existing names are skipped. Returns per-server lists. */
export const McpImportSchema = z.object({
  servers: z.array(McpImportItemSchema),
});
export type McpImportInput = z.infer<typeof McpImportSchema>;

/* ── Usage stats (settings panel) ──
 *  Aggregates the per-turn usage history persisted on each session row
 *  (`sessions.usage_history`, one TurnUsageRecord per completed turn) into
 *  daily / per-model / summary views. Read-only. */

/** Time ranges offered by the usage panel. `today` starts at local midnight;
 *  `7d` / `30d` span N-1 midnights back from today (today inclusive);
 *  `all` covers everything. */
export const USAGE_STATS_PRESETS = ["today", "7d", "30d", "all"] as const;
export type UsageStatsPreset = (typeof USAGE_STATS_PRESETS)[number];

export const UsageStatsSchema = z.object({
  preset: z.enum(USAGE_STATS_PRESETS),
});
export type UsageStatsInput = z.infer<typeof UsageStatsSchema>;

/** Per-day aggregate. `date` is the LOCAL calendar day as YYYY-MM-DD —
 *  "today" must mean the user's today, not UTC's. */
export interface UsageDayStat {
  date: string;
  turns: number;
  totalTokens: number;
  outputTokens: number;
  costUsd: number;
}

/** Per-model aggregate over the selected range, keyed by (vendor, model):
 *  the same model name from different vendors (e.g. "deepseek-v4-flash" via
 *  the official API vs a gateway) must not be lumped together.
 *  `model: null` groups turns whose record carried no model id. */
export interface UsageModelStat {
  /** Vendor/endpoint label the turns ran under: "Anthropic" for the built-in
   *  Claude path, the custom-model config's user-chosen name for a gateway
   *  endpoint, "Pi" for Pi-agent sessions. null = unknown (e.g. the binding
   *  config was deleted). */
  vendor: string | null;
  model: string | null;
  turns: number;
  totalTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
}

/** Range totals over the selected range. */
export interface UsageSummaryStat {
  turns: number;
  /** Distinct sessions that contributed at least one turn in the range. */
  sessions: number;
  totalTokens: number;
  /** Tokens attributed to Task-tool subagents (main-loop tokens excluded —
   *  see TurnUsageRecord.subagentTokens). Not attributed per model. */
  subagentTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
}

/** `usage.stats` response. `summary` / `models` aggregate the selected range;
 *  `daily` always covers the last 183 days (26 weeks, today inclusive) so the
 *  heatmap can render a fixed half-year grid regardless of the preset. */
export interface UsageStatsResult {
  summary: UsageSummaryStat;
  models: UsageModelStat[];
  daily: UsageDayStat[];
}

/* ──────────────────────────  Main → Renderer (events)  ─────────────────────── */

/* ── Language servers (LSP) ──
 *  Each language has an installable, toggleable language server (TS/JS,
 *  Python, Go, Java). Servers run in the main process as stdio JSON-RPC
 *  children; the renderer talks to them via the `lsp.*` RPC namespace and
 *  receives diagnostics/logs/state changes over the `lsp:event` push channel.
 *  Monaco providers (definition/references/hover) in the renderer call
 *  `lsp.request` to forward LSP method calls; document sync goes through
 *  `lsp.openDocument` / `lsp.didChange` / `lsp.didSave` / `lsp.closeDocument`. */

/** Setting key for the persisted LSP server config list.
 *  Value = JSON.stringify(LspServerConfig[]). */
export const LSP_SERVERS_SETTING_KEY = "lsp.servers";

/** Languages with first-class LSP support. The enum is reused across every
 *  LSP schema so the renderer, preload, and main share one vocabulary. */
export const LspLanguageSchema = z.enum(["typescript", "python", "go", "java"]);
export type LspLanguageId = z.infer<typeof LspLanguageSchema>;

/** A single language's persisted configuration. Stored as a JSON array under
 *  LSP_SERVERS_SETTING_KEY. Missing entries default to { enabled: false }. */
export interface LspServerConfig {
  language: LspLanguageId;
  enabled: boolean;
  /** User override for the server executable. Empty/absent -> auto-detect via
   *  PATH lookup (which/where). */
  serverPath?: string;
  /** Extra CLI args appended after the server's stdio flag. Advanced. */
  args?: string[];
  /** Java only: path to a JDK 17+ home (JAVA_HOME) used to RUN jdtls. This is
   *  independent of the project's JDK -- jdtls needs Java 17+ to run even when
   *  the project itself targets Java 8. Empty/absent -> use the app-managed
   *  private JRE (if installed) or system java. */
  javaHome?: string;
}

/** Generic success/failure result for install/stop/health operations. */
export interface LspOpResult {
  ok: boolean;
  error?: string;
}

/** Snapshot of one language's state, sent to the renderer by `lsp.list`. The
 *  renderer treats this as read-only display data. */
export interface LspLanguageState {
  language: LspLanguageId;
  enabled: boolean;
  /** Whether the server binary was found on disk (PATH or custom path). */
  installed: boolean;
  /** Resolved server path (or null if not found). */
  serverPath: string | null;
  /** Whether a server process is currently alive for this language (any
   *  workspace). */
  running: boolean;
  /** Whether an install/uninstall is currently in progress. */
  installing: boolean;
  /** Tail of the most recent install/uninstall output (truncated). */
  installLog: string;
  /** Last error from a failed server start (stderr summary). Empty when the
   *  server is running fine. Shown in the settings panel so the user knows
   *  WHY the server won't start (e.g. "jdtls requires at least Java 21"). */
  lastError: string;
}

/** `lsp:event` stateChanged payload: the language-server lifecycle for one
 *  (workspacePath, language). Emitted at every phase transition so the
 *  renderer can show startup progress in the editor toolbar. `stopped` after
 *  a failed start carries the reason in `error`. */
export interface LspStateChangedPayload {
  /** "starting" = spawned, initialize handshake in flight (can take minutes
   *  for Java); "running" = initialize done; "stopped" = exited/failed;
   *  "importing" = (Java) initialize done but jdtls is still importing the
   *  project — requests queue behind the import job, so the editor should
   *  explain the wait instead of showing a generic running state. */
  phase: "starting" | "running" | "stopped" | "importing";
  /** Boolean view of the phase (running === phase === "running"), kept for
   *  consumers that only care whether the server is usable. */
  running: boolean;
  /** Failure reason when the server couldn't start (phase "stopped"). */
  error?: string;
  /** Human-readable progress detail for the phase — jdtls reports live
   *  import progress ("24% · Importing project welfare-service") on every
   *  language/status update while importing. */
  detail?: string;
}

/** A diagnostic pushed from the server via publishDiagnostics. Mirrors LSP
 *  Diagnostic (0-based line/character). */
export interface LspDiagnostic {
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  /** 1=Error, 2=Warning, 3=Information, 4=Hint. */
  severity: 1 | 2 | 3 | 4;
  message: string;
  source?: string;
}

// -- RPC input schemas --

export const LspListSchema = z.object({});
export type LspListInput = z.infer<typeof LspListSchema>;

export const LspInstallSchema = z.object({ language: LspLanguageSchema });
export type LspInstallInput = z.infer<typeof LspInstallSchema>;

/** Install from a user-downloaded archive (tar.gz/zip) or binary. Used when
 *  the package-manager install fails due to network issues -- the user
 *  downloads the file manually via the download-page button, then selects it
 *  here. For Java the archive is extracted into userData/lsp/java; for other
 *  languages the file/binary path is recorded as a custom serverPath. */
export const LspInstallFromFileSchema = z.object({
  language: LspLanguageSchema,
  /** Absolute path to the user-selected file (archive or binary). */
  archivePath: z.string().min(1),
});
export type LspInstallFromFileInput = z.infer<typeof LspInstallFromFileSchema>;

export const LspUninstallSchema = z.object({ language: LspLanguageSchema });
export type LspUninstallInput = z.infer<typeof LspUninstallSchema>;

export const LspToggleSchema = z.object({
  language: LspLanguageSchema,
  enabled: z.boolean(),
});
export type LspToggleInput = z.infer<typeof LspToggleSchema>;

export const LspSetPathSchema = z.object({
  language: LspLanguageSchema,
  serverPath: z.string().optional(),
  args: z.array(z.string()).optional(),
  /** Java only: override the JDK used to run jdtls (JAVA_HOME). */
  javaHome: z.string().optional(),
});
export type LspSetPathInput = z.infer<typeof LspSetPathSchema>;

export const LspHealthCheckSchema = z.object({ language: LspLanguageSchema });
export type LspHealthCheckInput = z.infer<typeof LspHealthCheckSchema>;

/** Pre-warm a workspace's Java server: spawn it (and thus start the one-time
 *  Maven/Gradle project import) WITHOUT waiting for the user to open a Java
 *  file. Called when a project becomes active so the import runs while the
 *  user browses instead of blocking their first openDocument. Fire-and-forget
 *  semantics; idempotent (a live server is reused, never restarted). */
export const LspPrewarmSchema = z.object({
  /** Project root to pre-warm (must be a known project). */
  workspacePath: z.string(),
});
export type LspPrewarmInput = z.infer<typeof LspPrewarmSchema>;

/** Restart a language server for one workspace. Unlike a toggle-off/on this
 *  immediately relaunches (with the crash-loop guard cleared) so the editor's
 *  startup pill visibly goes starting → running/stopped. */
export const LspRestartSchema = z.object({
  /** Project root the server was started for (must be a known project). */
  workspacePath: z.string(),
  language: LspLanguageSchema,
});
export type LspRestartInput = z.infer<typeof LspRestartSchema>;

export const LspOpenDocSchema = z.object({
  workspacePath: z.string(),
  filePath: z.string(),
  language: LspLanguageSchema,
});
export type LspOpenDocInput = z.infer<typeof LspOpenDocSchema>;

export const LspCloseDocSchema = z.object({
  workspacePath: z.string(),
  filePath: z.string(),
});
export type LspCloseDocInput = z.infer<typeof LspCloseDocSchema>;

export const LspDidChangeSchema = z.object({
  workspacePath: z.string(),
  filePath: z.string(),
  text: z.string(),
  version: z.number().int(),
});
export type LspDidChangeInput = z.infer<typeof LspDidChangeSchema>;

export const LspDidSaveSchema = z.object({
  workspacePath: z.string(),
  filePath: z.string(),
  text: z.string(),
});
export type LspDidSaveInput = z.infer<typeof LspDidSaveSchema>;

export const LspRequestSchema = z.object({
  workspacePath: z.string(),
  language: LspLanguageSchema,
  /** LSP method, e.g. "textDocument/definition". */
  method: z.string(),
  /** LSP params object (passed through verbatim). */
  params: z.unknown(),
});
export type LspRequestInput = z.infer<typeof LspRequestSchema>;

/** `lsp.request` returns either the LSP result or an error object. */
export type LspRequestResult =
  | { result: unknown }
  | { error: { code: number; message: string } };

/* ── Agent runtimes (download-on-demand) ──
 *  The claude / codex binaries and the pi JS runtime are NOT bundled with the
 *  installer (~600MB per platform); they live under userData/runtimes and are
 *  downloaded on demand from the npm registry. The settings panel lists one
 *  card per agent via `runtimes.list`; install/remove go through
 *  `runtimes.install` / `runtimes.remove`; live download/extract progress is
 *  pushed over the `runtimes:event` channel. The pinned expected version comes
 *  from this app's own package.json (see runtimeInstaller.ts). */

export const RuntimeAgentSchema = z.enum(["claude", "codex", "pi"]);
export type RuntimeAgentId = z.infer<typeof RuntimeAgentSchema>;

/** Where the provider currently loads a runtime from. "managed" = the
 *  on-demand install under userData/runtimes (what this panel installs);
 *  "dev" = node_modules of a development checkout (devDependencies / the
 *  SDK's platform optionalDependency — absent in packaged builds);
 *  "bundled" = a legacy build that still ships the payload in
 *  app.asar.unpacked. null = not available anywhere → the provider errors
 *  on use and the panel should offer the install button. */
export type RuntimeAgentSource = "managed" | "dev" | "bundled";

/** Snapshot of one agent runtime for the settings panel. Read-only display
 *  data; mutations happen through install/remove and are reflected by
 *  re-listing plus `runtimes:event` pushes. */
export interface RuntimeAgentState {
  agent: RuntimeAgentId;
  /** Version this Mcode build expects (pinned in package.json). */
  expectedVersion: string;
  /** Version installed under userData/runtimes, or null when absent. Note:
   *  a runtime can be USABLE without being installed here (see `source`). */
  installedVersion: string | null;
  /** Second-newest managed version (the rollback target), or null when fewer
   *  than two versions are on disk. Bare semver (codex platform suffix
   *  stripped) — display only; rollback deletes the newest dir. */
  previousVersion: string | null;
  /** Where the runtime is currently loaded from (see RuntimeAgentSource). */
  source: RuntimeAgentSource | null;
  /** Version of the copy the provider actually loads (= installedVersion
   *  when source is "managed", else the dev/bundled fallback's version).
   *  Null when nothing is usable. */
  activeVersion: string | null;
  /** Absolute path of the payload the provider actually loads (binary /
   *  package.json). Null when nothing is usable. */
  activePath: string | null;
  /** Latest version advertised by the registry, or null when the check
   *  hasn't run yet / failed (offline). Populated lazily by `runtimes.list`. */
  latestVersion: string | null;
  /** Whether a managed copy exists under userData/runtimes. */
  installed: boolean;
  /** The ACTIVE copy (managed, else dev/bundled fallback) differs from the
   *  version this Mcode build expects. Happens after the app itself
   *  updated; the panel offers an update. */
  updateAvailable: boolean;
  installing: boolean;
  /** Tail of the last install/remove error. Empty when healthy. */
  lastError: string;
  /** On-disk footprint of the managed install (bytes; 0 when absent). */
  diskBytes: number;
  /** Managed install location of the active version (display only). */
  installPath: string | null;
}

/** `runtimes:event` payload — coarse phase + fraction for one agent. */
export interface RuntimeProgressPayload {
  agent: RuntimeAgentId;
  phase: "downloading" | "extracting" | "verifying" | "done" | "error";
  /** 0..1 during "downloading"; -1 when Content-Length is unknown. */
  progress: number;
  /** Populated when phase === "error". */
  error?: string;
}

export interface RuntimeEventMessage {
  channel: "runtimes:event";
  payload: RuntimeProgressPayload;
}

/** Verdict of one manual "check for updates" pass for a single agent.
 *  Purely advisory — the install-time gates re-verify everything that can be
 *  checked locally; the compat list is the only thing unique to the check. */
export type RuntimeCheckVerdict =
  | "up-to-date" // activeVersion is the registry latest
  | "ok" // update available AND listed in Mcode's compat list (regression-tested)
  | "untested" // update available but unlisted / list stale / registry unreachable
  | "blocked" // update available but listed as known-broken in the compat list
  | "not-installed"; // no usable runtime — panel offers the install flow instead

export interface RuntimeCheckResult {
  agent: RuntimeAgentId;
  /** Version the provider currently loads (null = nothing usable). */
  activeVersion: string | null;
  /** Registry latest at check time (null when both registries failed). */
  latestVersion: string | null;
  verdict: RuntimeCheckVerdict;
  /** Machine-readable reason codes (registry-unreachable / compat-broken /
   *  compat-list-stale / listed-tested) for UI hints and logs. */
  reasons: string[];
  /** True when the compat list couldn't be fetched/validated — the verdict
   *  degrades to "untested" at most, never blocks the version comparison. */
  compatListStale: boolean;
  checkedAt: string;
}

// -- RPC input schemas --

export const RuntimesListSchema = z.object({});
export type RuntimesListInput = z.infer<typeof RuntimesListSchema>;

/** Install (or update / reinstall) a runtime. Without `version` this installs
 *  the version pinned in the app's package.json (the historical behavior —
 *  "align with this build"). With `version` (bare semver) it installs THAT
 *  upstream version — the "update to latest" path. `force` skips the
 *  install-time compatibility gates (never the sha512 check) for untested /
 *  blocked targets; forced installs are recorded in install.json. */
export const RuntimesInstallSchema = z.object({
  agent: RuntimeAgentSchema,
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+(-[\w.+-]+)?$/, "bare semver expected")
    .optional(),
  force: z.boolean().optional(),
});
export type RuntimesInstallInput = z.infer<typeof RuntimesInstallSchema>;

/** Install from a user-picked LOCAL PATH. Escape hatch when the registry path
 *  fails: @mcode/runtime-pi not published yet, stale mirror, offline.
 *  Accepted: the agent's install directory (claude platform package dir /
 *  codex vendored package dir / pi meta-package dir with node_modules/), the
 *  agent binary file itself (claude/codex), or an npm-shaped .tgz. Mirrors
 *  `lsp.installFromFile` but path-based. */
export const RuntimesInstallLocalSchema = z.object({
  agent: RuntimeAgentSchema,
  /** Absolute local path (directory, binary, or .tgz). */
  localPath: z.string().min(1),
});
export type RuntimesInstallLocalInput = z.infer<typeof RuntimesInstallLocalSchema>;

/** Remove a runtime. Without `version` the whole agent dir goes (historical
 *  behavior); with `version` only that version dir is deleted (the pressure
 *  valve for the keep-previous-version rollback policy). */
export const RuntimesRemoveSchema = z.object({
  agent: RuntimeAgentSchema,
  version: z.string().min(1).optional(),
});
export type RuntimesRemoveInput = z.infer<typeof RuntimesRemoveSchema>;

/** Manual "check for updates" for all three agents — takes no input by
 *  design: it's a user click, always fresh (bypasses the list TTL cache),
 *  and never runs on a schedule. */
export const RuntimesCheckSchema = z.object({});
export type RuntimesCheckInput = z.infer<typeof RuntimesCheckSchema>;

/** Roll back one runtime by deleting its NEWEST managed version dir; the
 *  resolvers then fall back to the previous one. */
export const RuntimesRollbackSchema = z.object({ agent: RuntimeAgentSchema });
export type RuntimesRollbackInput = z.infer<typeof RuntimesRollbackSchema>;

/** Status of the USER'S Claude CLI — the runtime Claude sessions actually
 *  run since the managed download was retired (2026-11-24). Consumed by the
 *  provider picker to gate the claude-sdk item: a session on this provider
 *  spawns this CLI, so "installed" here — not the managed-runtime list — is
 *  what "available" means. */
export interface ClaudeCliStatus {
  /** The `claude` executable was found (PATH / ~/.local/bin). */
  installed: boolean;
  /** The path a user would recognise (`which claude`), when installed. */
  path?: string;
  /** Dotted version from `claude --version`, when the probe answered. */
  version?: string;
  /** Oldest version whose control protocol Mcode can drive. */
  minVersion: string;
  /** installed AND (no readable version OR version ≥ minVersion) — the same
   *  gate startTurn applies, so a green item cannot still fail at launch. */
  usable: boolean;
  /** Why not usable: `not-installed` (nothing on PATH) or `too-old` (the
   *  probe read a version below minVersion). Absent when usable. */
  reason?: "not-installed" | "too-old";
}

/** Probe the user's Claude CLI. Cached ~10 min on the main side (a spawn
 *  per probe); `force` bypasses the caches for a just-happened install. */
export const RuntimesClaudeCliSchema = z.object({ force: z.boolean().optional() });
export type RuntimesClaudeCliInput = z.infer<typeof RuntimesClaudeCliSchema>;

/** Status of the USER'S Pi CLI (same shape as ClaudeCliStatus). */
export type PiCliStatus = ClaudeCliStatus;
export const RuntimesPiCliSchema = z.object({ force: z.boolean().optional() });
export type RuntimesPiCliInput = z.infer<typeof RuntimesPiCliSchema>;

/** Status of the USER'S Codex CLI (same shape as ClaudeCliStatus). */
export type CodexCliStatus = ClaudeCliStatus;
export const RuntimesCodexCliSchema = z.object({ force: z.boolean().optional() });
export type RuntimesCodexCliInput = z.infer<typeof RuntimesCodexCliSchema>;

export interface ClaudeEventMessage {
  channel: "claude:event";
  sessionId: string;
  event: RuntimeEvent;
}

/**
 * Pushed from main to renderer when an auto-generated session title has been
 * written to the DB by the background title-gen routine. The renderer patches
 * its in-memory session lists so the sidebar / tabs reflect the new title
 * without a full reload. Mirrors the rename flow but is main-initiated.
 */
export interface SessionTitleUpdatedMessage {
  channel: "session:titleUpdated";
  sessionId: string;
  title: string;
}

export interface TerminalDataMessage {
  channel: "terminal:data";
  terminalId: string;
  data: string;
}

/** Fired when a PTY process exits (user typed `exit`, shell crashed, or kill). */
export interface TerminalExitMessage {
  channel: "terminal:exit";
  terminalId: string;
  /** Process exit code, or null if killed by signal / unknown. */
  exitCode: number | null;
}

/** Pushed from main -> renderer for LSP diagnostics, server logs, and running
 *  state changes. The `payload` shape depends on `type`:
 *  - "diagnostics":  { uri: string; diagnostics: LspDiagnostic[] }
 *  - "log":          { level: "info" | "warn" | "error"; message: string }
 *  - "stateChanged": { running: boolean }
 *  Kept as `unknown` here so the contract stays decoupled from the renderer's
 *  narrowing logic. */
export interface LspEventMessage {
  channel: "lsp:event";
  workspacePath: string;
  language: LspLanguageId;
  /** Type-specific shape: diagnostics → LspDiagnostic[], log →
   *  { level, message }, stateChanged → LspStateChangedPayload. */
  type: "diagnostics" | "log" | "stateChanged";
  payload: unknown;
}

/** A DOM element picked by the user from the embedded browser. This is the
 *  payload produced by the picker script injected into a page's main world,
 *  forwarded to the renderer where it becomes a `ContentTag` (kind="element")
 *  in the composer. */
export interface PickedElement {
  /** CSS selector path generated by the picker (id > class chain > nth-child). */
  selector: string;
  /** The element's outerHTML, truncated to a sane cap (≤ 2000 chars) so a huge
   *  subtree can't blow up the prompt. */
  outerHTML: string;
  /** The page URL the element was picked from. */
  url: string;
  /** Short single-line preview for the composer chip (e.g. `button.btn`). */
  preview: string;
  /** Stable in-page pick identifier for syncing edits/removals with page pins. */
  pickId?: string;
  /** User's modification comment / annotation entered in the in-page popover. */
  comment?: string;
  /** "upsert" (default) adds/updates the staged annotation; "remove" deletes it. */
  action?: "upsert" | "remove";
}

/** Pushed from main -> renderer for the embedded browser panel. The payload
 *  shape depends on `type`:
 *  - "navigation": the active page changed (URL/title/back/forward state).
 *  - "loading":    the page started or stopped loading.
 *  - "pickResult": the user clicked an element in pick mode.
 *  - "crashed":    the renderer process died; the view needs recreating.
 *  - "agentOpened": an agent tool created/reused a browser view; the renderer
 *    adopts it into the tab list and (when the browser isn't visible) shows a
 *    pulsing attention dot on the rail's browser icon — the right panel is NOT
 *    switched (an agent browsing in the background must not yank the user's
 *    current tab).
 *  - "tabOpened": a page opened a link in a new window (target=_blank /
 *    window.open); main created a fresh view for it and the renderer should
 *    adopt that browserId as a new panel tab (payload: BrowserTabOpened).
 *    BrowserPanel consumes this while a container is active; App.tsx's global
 *    listener adopts it as a fallback when none is (unwatched popup).
 *  - "authRequest": a page asked for HTTP Basic Auth; the payload is a
 *    BrowserAuthRequest and the renderer should show a login dialog, then
 *    answer via the browser.authRespond RPC.
 *  - "download": the embedded browser started/finished a file download
 *    (payload: BrowserDownloadProgress); the renderer currently only logs it —
 *    the agent reads state via the browser_downloads tool. */
export interface BrowserEventMessage {
  channel: "browser:event";
  browserId: string;
  type:
    | "navigation"
    | "loading"
    | "pickResult"
    | "pickExited"
    | "crashed"
    | "loadFailed"
    | "favicon"
    | "findResult"
    | "consoleError"
    | "shortcut"
    | "zoomChanged"
    | "agentOpened"
    | "tabOpened"
    | "authRequest"
    | "download"
    | "chromeRelay";
  payload: unknown;
}

export type BrowserShortcutAction =
  | "focus-address"
  | "new-tab"
  | "close-tab"
  | "reopen-tab"
  | "reload"
  | "hard-reload"
  | "find"
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset"
  | "back"
  | "forward"
  | "devtools"
  | "toggle-browser"
  | "command-palette";

export interface BrowserConsoleErrorPayload {
  level: "error" | "warn";
  message: string;
  sourceId?: string;
  line?: number;
  timestamp: number;
}

export interface BrowserLoadFailedPayload {
  errorCode: number;
  errorDescription: string;
  validatedURL: string;
}

export interface BrowserFindResultPayload {
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

/** Payload of the "chromeRelay" push event: lifecycle/connection state of the
 *  real-Chrome relay (see main/browser/chromeRelay.ts). Pushed on every
 *  change — server up/down, extension connect/disconnect — so the settings
 *  page and any future status chip stay live. */
export interface ChromeRelayStatusPayload {
  /** Feature switch state (browser.chromeBackend setting). */
  enabled: boolean;
  /** True while the loopback WS server is listening. */
  listening: boolean;
  /** Port the server listens on (null while stopped). */
  port: number | null;
  /** True while a paired extension is connected. */
  connected: boolean;
  /** Chrome version the extension reported (null until connected). */
  chromeVersion: string | null;
}

/** Payload of the "download" browser push event. Emitted when a download
 *  starts and again when it reaches a terminal state (completed / cancelled /
 *  interrupted); progress ticks are intentionally not pushed (the agent polls
 *  browser_downloads instead). `path` is where the file is being written. */
export interface BrowserDownloadProgress {
  downloadId: string;
  filename: string;
  path: string;
  url: string;
  state: "progressing" | "completed" | "cancelled" | "interrupted";
  receivedBytes: number;
  totalBytes: number;
}

/** Payload of the "tabOpened" browser push event. `background` is true when
 *  the link was opened behind the current tab (middle/ctrl-click); the
 *  renderer adds the tab without switching to it in that case. */
export interface BrowserTabOpened {
  url: string;
  title?: string;
  background?: boolean;
}

/** Payload of the "authRequest" browser push event. The requestId maps 1:1 to
 *  a pending Electron login callback held in main; answering (or cancelling)
 *  with browser.authRespond resolves it. */
export interface BrowserAuthRequest {
  requestId: string;
  /** Origin the credentials will be sent to (scheme://host[:port]). */
  origin: string;
  /** Host name only, for the dialog title. */
  host: string;
}

/**
 * Pushed from main -> renderer whenever the main window gains or loses focus.
 * The renderer uses this as the basis for notification decisions: when the
 * window is unfocused (minimized or another app is frontmost), background
 * session events warrant a stronger notification (OS notification); when
 * focused, only in-app toasts / badges are needed.
 */
export interface WindowFocusChangedMessage {
  channel: "window:focusChanged";
  /** True when the main window is focused (frontmost + not minimized). */
  focused: boolean;
}

/**
 * Pushed from main -> renderer whenever the main window maximizes or restores
 * so custom Windows/Linux window controls keep the maximize/restore icon in sync.
 */
export interface WindowMaximizedChangedMessage {
  channel: "window:maximizedChanged";
  maximized: boolean;
}

/**
 * Pushed from main -> renderer when the user clicks an OS notification. The
 * main process has already shown + focused the window; this event tells the
 * renderer which session to navigate to (selectSession / openTab) so the user
 * lands directly on the thread that generated the notification.
 */
export interface NotificationFocusSessionMessage {
  channel: "notification:focusSession";
  sessionId: string;
  /** Optional Bot target when clicking a `needs-you` OS notification. */
  botId?: string;
  itemId?: string;
}

/** Pushed from main → renderer on relay state changes (connecting, deployed,
 *  connected, error, disconnected). The renderer uses these to update the
 *  remote-access panel without polling. */
export interface RelayEventMessage {
  channel: "relay:event";
  status: RelayStatus;
}

/** Pushed from main → renderer with live ASR results for a voice-input
 *  session. `partial` = interim streaming text (may still change), `final` =
 *  a committed segment for the session. The renderer matches results to its
 *  composer via `sessionId` (the per-listen token it chose at voice.start). */
export interface VoiceResultMessage {
  channel: "voice:result";
  sessionId: string;
  kind: "partial" | "final";
  text: string;
}

/** Pushed from main → renderer while a voice model downloads. The settings
 *  panel renders a progress bar from this; `stage: "done"` means the model is
 *  ready to select. */
export interface VoiceDownloadProgressMessage {
  channel: "voice:downloadProgress";
  modelId: string;
  stage: "downloading" | "done" | "error" | "cancelled";
  percent: number;
  fileIndex: number;
  fileCount: number;
  fileBytes: number;
  error?: string;
}

/* ── Automations (scheduled tasks) ──
 * A task = prompt + execution config + a schedule rule. The main-process
 * scheduler fires it: create a kind="automation" session, send the prompt,
 * track status via runtime events, and prune old runs beyond keepRuns. */

export const AutomationSaveSchema = z.object({
  /** Absent = create a new task; present = update in place. */
  id: z.string().optional(),
  projectId: z.string(),
  /** The session whose composer created this task (receipt lands there).
   *  Stored on the task; drives the left bar's initiator badge. Create-only
   *  (updates ignore it). */
  parentSessionId: z.string().optional(),
  title: z.string().min(1).max(120),
  prompt: z.string().min(1).max(100_000),
  /** "/"-menu skill names (see Automation.skillNames). */
  skillNames: z.array(z.string().min(1)).max(50).default([]),
  /** Absolute file paths attached as @path references (see Automation.filePaths). */
  filePaths: z.array(z.string().min(1)).max(50).default([]),
  /** Plugin references bound via `@` mentions (live-resolved at run time). */
  pluginRefs: z.array(AutomationPluginRefSchema).max(20).default([]),
  providerId: z.string().optional(),
  model: z.string().optional(),
  customModelId: z.string().nullable().optional(),
  antigravityAccountId: z.string().nullable().optional(),
  effort: z.string().default("default"),
  permissionMode: z.string().default("acceptEdits"),
  schedule: AutomationScheduleSchema,
  enabled: z.boolean().default(true),
  keepRuns: z.number().int().min(1).max(200).default(20),
  /** Per-task webhook notification config (null/absent = disabled). */
  webhookConfig: AutomationWebhookConfigSchema.nullable().optional(),
});
export type AutomationSaveInput = z.infer<typeof AutomationSaveSchema>;

export const AutomationSetEnabledSchema = z.object({ id: z.string(), enabled: z.boolean() });
export type AutomationSetEnabledInput = z.infer<typeof AutomationSetEnabledSchema>;

export const AutomationDeleteSchema = z.object({
  id: z.string(),
  permanent: z.boolean().optional(),
});
export type AutomationDeleteInput = z.infer<typeof AutomationDeleteSchema>;

export const AutomationRestoreSchema = z.object({ id: z.string() });
export type AutomationRestoreInput = z.infer<typeof AutomationRestoreSchema>;

/** Model-judged scheduled-task intent: the composer's send flow consults the
 *  model when a send looks schedule-related; the structured verdict (is this
 *  a task + the parsed trigger rule) feeds the approval dialog. Null =
 *  model unavailable / unparsable — the UI falls back to manual config. */
export const AutomationParseIntentSchema = z.object({ text: z.string().min(1).max(20_000) });
export type AutomationParseIntentInput = z.infer<typeof AutomationParseIntentSchema>;
export interface ScheduleIntentResult {
  isTask: boolean;
  reason: string;
  schedule: AutomationSchedule;
}

/** Push payload for automation lifecycle updates (automation:event). Fired
 *  whenever a task's row changes (run started/finished, status flip, prune)
 *  so open automation pages refresh without polling. */
export interface AutomationEventMessage {
  channel: "automation:event";
  /** The task whose state changed (null = list-level churn, e.g. create). */
  automationId: string | null;
}

/** Pushed when the user closes the window while GUI chat turns (kind chat/side)
 *  are still running. Main has already preventDefault'ed the close and waits
 *  for the renderer's `app.confirmQuit` before proceeding. */
export interface AppQuitRequestMessage {
  channel: "app:quitRequest";
  /** Number of chat-family sessions with a turn in flight. */
  runningSessions: number;
  /** Up to 3 session titles for the confirm dialog body. */
  titles: string[];
}

export interface DesktopEventMessage {
  channel: "desktop:event";
  event: DesktopEvent;
}

export interface PluginAppsEventMessage {
  channel: "pluginApps:event";
  event: PluginAppPushEvent;
}

export interface BotEventMessage {
  channel: "bot:event";
  /** Affected bot id, or null for list-level refreshes. */
  botId: string | null;
  kind: "updated" | "deleted" | "files" | "items" | "channel" | "needs-you";
  /** Lightweight summary present when `kind === "needs-you"` (newly entered needs-you state). */
  needsYou?: BotNeedsYouSummary;
}

export type MainToRendererMessage =
  | ClaudeEventMessage
  | SessionTitleUpdatedMessage
  | TerminalDataMessage
  | TerminalExitMessage
  | LspEventMessage
  | BrowserEventMessage
  | DesktopEventMessage
  | ThemeChangedMessage
  | UpdateAvailableMessage
  | UpdateDownloadProgressMessage
  | UpdateDownloadedMessage
  | WindowFocusChangedMessage
  | WindowMaximizedChangedMessage
  | NotificationFocusSessionMessage
  | RelayEventMessage
  | AutomationEventMessage
  | AntigravityLoginEventMessage
  | AppQuitRequestMessage
  | PluginAppsEventMessage
  | BotEventMessage;

/* ── Integrated terminal (xterm.js + node-pty) ──
 *  PTY processes live in main. Renderer only sees opaque terminalIds and
 *  streams data over push channels. Every create is scoped to a known
 *  project root (cwd must resolve inside that root). */

export const TERMINAL_SHELL_SETTING_KEY = "terminal.shell";

/** Display position for the terminal panel: "right" (default) or "bottom". */
export type TerminalPosition = "right" | "bottom";

/** Setting key for the user-preferred terminal dock position ("right" | "bottom"). */
export const TERMINAL_POSITION_SETTING_KEY = "terminal.position";

/** Setting key for the directory where agent browser screenshots are saved.
 *  Empty/absent → the system Pictures directory. Screenshots are organized as
 *  `<dir>/<sessionId>/turn-<N>/<timestamp>-<toolCallId>.png`. */
export const BROWSER_SCREENSHOT_DIR_SETTING_KEY = "browser.screenshotDir";

/** Setting key for the directory where the embedded browser's session data is
 *  stored (cookies, form/autofill data, localStorage, IndexedDB, etc.). The
 *  browser views run on a dedicated persistent partition
 *  ("persist:mcode-browser"); when this is set, the partition is pointed at
 *  that directory via session.fromPartition's `path` option. Empty/absent →
 *  Electron's default partition location under userData. NOTE: Electron caches
 *  Session objects by partition string, so changing this only takes effect
 *  after an app restart. */
export const BROWSER_DATA_DIR_SETTING_KEY = "browser.dataDir";

/** Setting key for "remember browser sign-in state" (default on). When
 *  enabled, BrowserManager snapshots ALL live cookies of the embedded browser
 *  into `browser.cookieVault` on a background timer and before quit, and
 *  re-injects them into the browser session before its first navigation —
 *  sign-in state (including session cookies from sites where "remember me"
 *  was unchecked) survives app restarts. Needed because Electron ≤ 40 never
 *  commits cookies to disk for persistent partitions; from Electron 41 the
 *  native store works and the vault merely shadows it. Stored as "0" to
 *  disable; missing = enabled. */
export const BROWSER_PERSIST_LOGIN_SETTING_KEY = "browser.persistLogin";

/** Setting key holding the browser cookie vault — a JSON array of
 *  `VaultCookie` snapshots written by BrowserManager (main only) and restored
 *  when a browser view's session is first created after a restart. Legacy
 *  (plaintext) location: new writes go to `browser.cookieVault.enc` via
 *  safeStorage; this key remains only as the restore fallback for vaults
 *  written before the encrypted key existed (and when OS-level encryption is
 *  unavailable, e.g. Linux without a keyring). */
export const BROWSER_COOKIE_VAULT_SETTING_KEY = "browser.cookieVault";

/** Setting key holding the safeStorage-encrypted cookie vault (base64
 *  ciphertext of the same `VaultCookie` JSON array). Preferred over
 *  `browser.cookieVault` on both save and restore; sign-in cookies are
 *  credentials, so they must not sit in the DB in plaintext where the OS
 *  supports encryption (DPAPI on Windows, Keychain on macOS, kwallet/gnome-
 *  keyring on Linux — with automatic plaintext fallback where it doesn't). */
export const BROWSER_COOKIE_VAULT_ENC_SETTING_KEY = "browser.cookieVault.enc";

/* ── Real-Chrome relay (WS relay to the mcode-connector extension) ── */
/** Feature switch ("1" on / "0" off, default off). */
export const BROWSER_CHROME_BACKEND_SETTING_KEY = "browser.chromeBackend";
/** Pairing token, safeStorage-encrypted base64 (plaintext fallback key below
 *  mirrors the cookie-vault pattern for OSes without a credential store). */
export const BROWSER_CHROME_RELAY_TOKEN_ENC_SETTING_KEY = "browser.chromeRelayToken.enc";
export const BROWSER_CHROME_RELAY_TOKEN_SETTING_KEY = "browser.chromeRelayToken";

/** Setting key for the address-bar history (JSON array of
 *  `BrowserHistoryEntry`, most-recent first, capped at 50). Written only by
 *  the main process (BrowserManager on did-navigate); the renderer reads it
 *  via setting.get and removes entries via the browser.historyRemove /
 *  browser.historyClear RPCs. */
export const BROWSER_ADDRESS_HISTORY_SETTING_KEY = "browser.addressHistory";

/** Setting key for the browser panel's page bookmarks (JSON array of
 *  `BrowserBookmarkEntry`, most-recent first, capped at 100). Single writer is
 *  the main process (browser.bookmarkAdd / bookmarkRemove RPCs); the renderer
 *  reads it via setting.get — the exact pattern of the address history. */
export const BROWSER_BOOKMARKS_SETTING_KEY = "browser.bookmarks";

/** Setting key for default search engine used by the browser address bar. */
export const BROWSER_SEARCH_ENGINE_SETTING_KEY = "browser.searchEngine";
export type BrowserSearchEngine = "bing" | "baidu" | "google" | "duckduckgo";

/** Setting key controlling whether open browser tabs are restored across restarts ("1"/"0", default "1"). */
export const BROWSER_RESTORE_TABS_SETTING_KEY = "browser.restoreTabs";

/** Setting key persisting per-project browser tab snapshots for lazy restore on boot. */
export const BROWSER_SAVED_TABS_SETTING_KEY = "browser.savedTabs";

/** Setting key persisting the dedicated right-panel width when browsing (px). */
export const UI_BROWSER_RIGHT_WIDTH_SETTING_KEY = "ui.browserRightWidth";

/** One bookmarked page in the browser panel's "More" menu. */
export interface BrowserBookmarkEntry {
  url: string;
  /** Page title at bookmark time (may be empty). */
  title: string;
  /** Epoch ms of when the bookmark was added. */
  addedAt: number;
}

/** One address-bar history entry. */
export interface BrowserHistoryEntry {
  url: string;
  /** Page title at the time of navigation (may be empty for redirects). */
  title: string;
  /** Epoch ms of the last visit. */
  at: number;
}

/** Snapshot of a live (or just-exited) terminal session. */
export interface TerminalInfo {
  terminalId: string;
  /** Absolute cwd the PTY was spawned with. */
  cwd: string;
  /** Resolved shell executable path/name. */
  shell: string;
  /** OS process id while alive; 0 after exit. */
  pid: number;
  /** Project root this terminal is bound to. */
  projectPath: string;
}

/** Create a new PTY bound to a project. `cwd` defaults to `projectPath`. */
export const TerminalCreateSchema = z.object({
  projectPath: z.string().min(1),
  /** Optional working directory; must resolve inside projectPath. */
  cwd: z.string().min(1).optional(),
  cols: z.number().int().min(1).max(1000).optional(),
  rows: z.number().int().min(1).max(1000).optional(),
  /** Optional shell override for this session only. */
  shell: z.string().min(1).optional(),
  /** Optional command line typed into the shell once it has booted (first
   *  output chunk + short settle delay). Used by terminal SESSIONS to auto-
   *  launch `claude` (with --session-id/--resume) without the user typing
   *  it. The command runs inside the spawned shell — PATH/shim resolution
   *  is the shell's, and the user lands back in the shell when it exits. */
  initCommand: z.string().min(1).max(1000).optional(),
});
export type TerminalCreateInput = z.infer<typeof TerminalCreateSchema>;

export const TerminalWriteSchema = z.object({
  terminalId: z.string().min(1),
  data: z.string(),
});
export type TerminalWriteInput = z.infer<typeof TerminalWriteSchema>;

export const TerminalResizeSchema = z.object({
  terminalId: z.string().min(1),
  cols: z.number().int().min(1).max(1000),
  rows: z.number().int().min(1).max(1000),
});
export type TerminalResizeInput = z.infer<typeof TerminalResizeSchema>;

export const TerminalKillSchema = z.object({
  terminalId: z.string().min(1),
});
export type TerminalKillInput = z.infer<typeof TerminalKillSchema>;

export const TerminalListSchema = z.object({
  /** When set, only terminals bound to this project root are returned. */
  projectPath: z.string().min(1).optional(),
});
export type TerminalListInput = z.infer<typeof TerminalListSchema>;

/** What a NEW terminal would spawn right now, resolved without spawning one.
 *  Exists so the settings panel can show the truth about `terminal.shell`:
 *  a configured path that does not resolve is otherwise swallowed by
 *  `resolveDefaultShell`'s silent platform-default fallback. */
export interface TerminalResolveShellResult {
  /** Executable a new terminal would spawn (absolute path or command name). */
  shell: string;
  /** "setting" = the configured value was honored; "default" = the platform
   *  smart default is in effect (empty setting, or it failed to resolve). */
  source: "setting" | "default";
  /** The configured value echoed back when it failed to resolve. */
  failedSetting?: string;
  /** Platform-default shell an empty/unresolvable setting falls back to. */
  defaultShell: string;
}

/** Structured result for create — either success fields or ok:false + error. */
export type TerminalCreateResult =
  | {
      ok: true;
      terminalId: string;
      pid: number;
      cwd: string;
      shell: string;
    }
  | { ok: false; error: string };

export interface TerminalOpResult {
  ok: boolean;
  error?: string;
}

/* ── Terminal sessions (kind="terminal" PTY sessions running the user's own
 *  Claude CLI) ── The CLI probe powers the "latest CLI experience" badge and
 *  the not-installed empty state; the history RPCs persist a serialized
 *  scrollback snapshot per GUI session so a restart can restore the view
 *  (see TerminalSessionPane). */

/** Setting key for "persist terminal-session scrollback history" (default
 *  ON; store "0" to disable). When off, saveHistory is a no-op and restore
 *  finds nothing. Terminal output may contain sensitive text the user
 *  deliberately printed, so this is a user-controllable switch. */
export const TERMINAL_HISTORY_SETTING_KEY = "terminal.persistHistory";

/** Result of probing the user's own Claude CLI installation. */
export interface TerminalCliProbeResult {
  /** Whether a `claude` executable was found at all. */
  found: boolean;
  /** Resolved executable path/label when found. */
  path?: string;
  /** `claude --version` first line (e.g. "2.1.218 (Claude Code)"). */
  version?: string;
  /** Human-readable failure reason when found but the version probe failed. */
  error?: string;
}

/* ── Terminal-CLI management (设置 → Agent → 终端会话类型) ──
 *  Terminal sessions run the user's OWN CLIs (claude / pi / codex / agy) in
 *  a PTY. Not every machine has all four installed, so the settings page
 *  maintains them: probe install state, install/update/uninstall via npm
 *  (where applicable), and enable/disable per type — the NewTerminalMenu
 *  only offers ENABLED types. Enable state is a renderer-side setting
 *  (main never needs it); install state is probed fresh in main. */

/** Setting key for the per-CLI enable map: JSON `Record<providerId, boolean>`
 *  stored under `terminal.cliEnabled`. ABSENT key = enabled — a CLI type
 *  shipped after the map was written lights up without migration, and the
 *  map only ever records deliberate opt-outs (plus the toggles the user
 *  explicitly flipped back on, so re-enabling stays sticky). */
export const TERMINAL_CLI_ENABLED_SETTING_KEY = "terminal.cliEnabled";

/** The five terminal-CLI provider ids (mirror of the renderer's
 *  TERMINAL_CLI_PROVIDER_IDS — kept here so the zod schema can validate
 *  RPC input without importing renderer code). */
export const TERMINAL_CLI_IDS = ["claude-sdk", "pi-sdk", "codex-sdk", "opencode", "antigravity"] as const;
export type TerminalCliId = (typeof TERMINAL_CLI_IDS)[number];

/** How a terminal CLI can be managed from inside Mcode. */
export type TerminalCliManageMode = "npm" | "external";

/** One terminal CLI's install status (probe result + catalog metadata). */
export interface TerminalCliStatus {
  providerId: TerminalCliId;
  /** The shell command a terminal session injects (`claude`, `pi`, …). */
  command: string;
  /** npm package name for install/update/uninstall; null when external. */
  packageName: string | null;
  /** "npm" = installable from the settings page; "external" = installed by
   *  its own installer/IDE (settings page offers the download page only). */
  manageMode: TerminalCliManageMode;
  /** Whether the CLI resolved on this machine (PATH or known locations). */
  installed: boolean;
  /** Resolved executable path when installed. */
  path?: string;
  /** First `--version` line when installed and the probe succeeded. */
  version?: string;
  /** Probe failure reason (found but `--version` errored). */
  error?: string;
}

export interface TerminalCliListResult {
  clis: TerminalCliStatus[];
}

/** Registry latest for one CLI after a manual check (`npm view`). */
export interface TerminalCliCheckResult {
  providerId: TerminalCliId;
  /** Latest published version, or null when the lookup failed. */
  latestVersion: string | null;
  /** Lookup failure reason (offline / unknown package / …). */
  error?: string;
}

export interface TerminalCliCheckUpdatesResult {
  results: TerminalCliCheckResult[];
}

/** Install / uninstall action input. */
export const TerminalCliActionSchema = z.object({
  providerId: z.enum(TERMINAL_CLI_IDS),
});
export type TerminalCliActionInput = z.infer<typeof TerminalCliActionSchema>;

export interface TerminalCliActionResult {
  ok: boolean;
  error?: string;
}

export const TerminalHistorySaveSchema = z.object({
  /** GUI session id (the sess_* row id — also the history file's key). */
  sessionId: z.string().min(1).max(128),
  /** Serialized xterm buffer (serialize addon output, scrollback included). */
  content: z.string().max(8_000_000),
  /** Capture geometry — REQUIRED for correct replay: the serialize output
   *  carries wrap points + absolute cursor rows, so it must be written back
   *  into a terminal of the SAME size (the addon's documented contract).
   *  Optional only for legacy callers. */
  cols: z.number().int().min(1).max(1000).optional(),
  rows: z.number().int().min(1).max(1000).optional(),
});
export type TerminalHistorySaveInput = z.infer<typeof TerminalHistorySaveSchema>;

export const TerminalHistoryLoadSchema = z.object({
  sessionId: z.string().min(1).max(128),
});
export type TerminalHistoryLoadInput = z.infer<typeof TerminalHistoryLoadSchema>;

export interface TerminalHistoryLoadResult {
  /** Serialized buffer written by the last snapshot, or null when none was
   *  ever saved (first open) or persistence is disabled. */
  content: string | null;
  /** Capture geometry stored alongside the content (absent for legacy
   *  snapshots saved before the envelope format — replay then falls back
   *  to the terminal's default size). */
  cols?: number;
  rows?: number;
  /** CLI session ID associated with the session (e.g. after a pre-boot reconcile
   *  adopts an OpenCode/Codex/Agy session id). */
  claudeSessionId?: string | null;
}

/** Auto-name a terminal session from its scrollback (mirrors the chat
 *  sessions' titleGen flow). The renderer passes a HEAD excerpt of the live
 *  serialized buffer; main strips ANSI, gates (title still default? titleGen
 *  enabled + model configured? enough content?), then fire-and-forgets the
 *  one-shot LLM query — the resulting title arrives via the existing
 *  session:titleUpdated push + session.changed broadcast. */
export const TerminalSuggestTitleSchema = z.object({
  sessionId: z.string().min(1).max(128),
  /** Head of the serialized xterm buffer (ANSI-laden — main strips). */
  content: z.string().max(20_000),
});
export type TerminalSuggestTitleInput = z.infer<typeof TerminalSuggestTitleSchema>;

export interface TerminalSuggestTitleResult {
  /** true = this session needs no further suggestions (already named, or a
   *  query was accepted — success or failure, we don't retry). false = not
   *  nameable YET (feature/model not configured, or content too thin) — the
   *  caller may retry on a later snapshot. */
  done: boolean;
}

export const TerminalResolvePathSchema = z.object({
  projectPath: z.string().min(1),
  /** Candidate as printed in the terminal (absolute or project-relative,
   *  either separator style). */
  path: z.string().min(1).max(1024),
});
export type TerminalResolvePathInput = z.infer<typeof TerminalResolvePathSchema>;

export interface TerminalResolvePathResult {
  /** Absolute, correctly-separated path of an EXISTING file, or null. */
  path: string | null;
  /** When `path` is null because the BARE name matches MULTIPLE files in
   *  the project: the match list (absolute paths, capped) for the renderer's
   *  pick list — an ambiguous name degrades to a choice, not a dead click.
   *  Empty on unique hits and misses. */
  candidates: string[];
}

/* ── Embedded browser (WebContentsView + DOM element picker) ──
 *  The browser view lives in main (an OS-level WebContentsView overlaid on the
 *  main window). Renderer only sees an opaque browserId and drives it via RPC.
 *  The picker script is injected into the page's main world via executeJavaScript;
 *  picked elements come back as a push event (browser:event / pickResult). */

/** A pixel rect in window coordinates, used to position the WebContentsView
 *  over the renderer's browser-panel placeholder. Measured by the renderer via
 *  getBoundingClientRect() and forwarded on resize. */
export interface BrowserRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const BrowserCreateSchema = z.object({
  projectPath: z.string().min(1),
  /** Optional initial device-emulation preset applied once the view's renderer
   *  is ready (dom-ready). Used by the sidebar container to start in mobile
   *  mode without calling setDevice too early (which can crash the GPU
   *  process before it's initialized). Omit = desktop (no emulation). */
  initialDevice: z
    .enum([
      "desktop",
      "iphone",
      "iphone-se",
      "android",
      "galaxy-s23",
      "ipad-mini",
      "custom",
    ])
    .optional(),
});
export type BrowserCreateInput = z.infer<typeof BrowserCreateSchema>;

export const BrowserLoadUrlSchema = z.object({
  browserId: z.string().min(1),
  url: z.string().min(1),
});
export type BrowserLoadUrlInput = z.infer<typeof BrowserLoadUrlSchema>;

export const BrowserGoBackSchema = z.object({
  browserId: z.string().min(1),
});
export type BrowserGoBackInput = z.infer<typeof BrowserGoBackSchema>;

export const BrowserGoForwardSchema = z.object({
  browserId: z.string().min(1),
});
export type BrowserGoForwardInput = z.infer<typeof BrowserGoForwardSchema>;

export const BrowserReloadSchema = z.object({
  browserId: z.string().min(1),
  ignoreCache: z.boolean().optional(),
});
export type BrowserReloadInput = z.infer<typeof BrowserReloadSchema>;

export const BrowserStopSchema = z.object({
  browserId: z.string().min(1),
});
export type BrowserStopInput = z.infer<typeof BrowserStopSchema>;

export const BrowserSetZoomSchema = z.object({
  browserId: z.string().min(1),
  factor: z.number().min(0.25).max(3),
});
export type BrowserSetZoomInput = z.infer<typeof BrowserSetZoomSchema>;

export const BrowserOpenDevToolsSchema = z.object({
  browserId: z.string().min(1),
  mode: z.enum(["detach", "bottom", "right"]).optional(),
});
export type BrowserOpenDevToolsInput = z.infer<typeof BrowserOpenDevToolsSchema>;

export const BrowserFindInPageSchema = z.object({
  browserId: z.string().min(1),
  text: z.string(),
  forward: z.boolean().optional(),
  findNext: z.boolean().optional(),
  matchCase: z.boolean().optional(),
});
export type BrowserFindInPageInput = z.infer<typeof BrowserFindInPageSchema>;

export const BrowserStopFindInPageSchema = z.object({
  browserId: z.string().min(1),
  action: z.enum(["clearSelection", "keepSelection", "activateSelection"]).optional(),
});
export type BrowserStopFindInPageInput = z.infer<typeof BrowserStopFindInPageSchema>;

export const BrowserOpenExternalSchema = z.object({
  url: z.string().min(1),
});
export type BrowserOpenExternalInput = z.infer<typeof BrowserOpenExternalSchema>;

export interface BrowserLocalServerInfo {
  port: number;
  url: string;
}

export interface BrowserDetectLocalServersResult {
  servers: BrowserLocalServerInfo[];
}

export const BrowserSetBoundsSchema = z.object({
  browserId: z.string().min(1),
  x: z.number(),
  y: z.number(),
  width: z.number().int().min(1),
  height: z.number().int().min(1),
});
export type BrowserSetBoundsInput = z.infer<typeof BrowserSetBoundsSchema>;

export const BrowserPickBehaviorSchema = z.enum(["annotate", "instant"]);
export type BrowserPickBehavior = z.infer<typeof BrowserPickBehaviorSchema>;

export const BrowserSetPickModeSchema = z.object({
  browserId: z.string().min(1),
  enabled: z.boolean(),
  locale: z.enum(["zh", "en"]).optional(),
  behavior: BrowserPickBehaviorSchema.optional(),
});
export type BrowserSetPickModeInput = z.infer<typeof BrowserSetPickModeSchema>;

export const BrowserSyncPickPinsSchema = z.object({
  browserId: z.string().min(1),
  pins: z.array(
    z.object({
      pickId: z.string().min(1),
      comment: z.string(),
    }),
  ),
});
export type BrowserSyncPickPinsInput = z.infer<typeof BrowserSyncPickPinsSchema>;

export const BrowserFocusPickPinSchema = z.object({
  browserId: z.string().min(1),
  pickId: z.string().min(1),
});
export type BrowserFocusPickPinInput = z.infer<typeof BrowserFocusPickPinSchema>;

export const BrowserShowSchema = z.object({
  browserId: z.string().min(1),
});
export type BrowserShowInput = z.infer<typeof BrowserShowSchema>;

export const BrowserHideSchema = z.object({
  browserId: z.string().min(1),
});
export type BrowserHideInput = z.infer<typeof BrowserHideSchema>;

/** Renderer-driven suppression flag: true while the renderer has parked the
 *  browser view because an overlay (popup/dialog/freeze-frame) owns the
 *  screen. Main-side agent paths (real-input click, capturePage screenshot)
 *  would otherwise force the view back onscreen and fight the open overlay —
 *  while suppressed they use their offscreen-capable fallbacks instead. */
export const BrowserSetSuppressedSchema = z.object({
  suppressed: z.boolean(),
});
export type BrowserSetSuppressedInput = z.infer<typeof BrowserSetSuppressedSchema>;

export const BrowserCloseSchema = z.object({
  browserId: z.string().min(1),
});
export type BrowserCloseInput = z.infer<typeof BrowserCloseSchema>;

export const BrowserBookmarkAddSchema = z.object({
  url: z.string().min(1),
  title: z.string(),
});
export type BrowserBookmarkAddInput = z.infer<typeof BrowserBookmarkAddSchema>;

/** Act on a tracked browser download from the panel's download bar. The
 *  renderer passes only the downloadId — main resolves the path from its own
 *  download registry, so an arbitrary filesystem path never crosses IPC.
 *  "open" launches the file with the OS default app (only allowed once the
 *  download completed); "reveal" selects it in the containing folder. */
export const BrowserDownloadActionSchema = z.object({
  downloadId: z.string().min(1),
  action: z.enum(["open", "reveal"]),
});
export type BrowserDownloadActionInput = z.infer<typeof BrowserDownloadActionSchema>;

export const BrowserBookmarkRemoveSchema = z.object({
  url: z.string().min(1),
});
export type BrowserBookmarkRemoveInput = z.infer<typeof BrowserBookmarkRemoveSchema>;

export const BrowserCaptureFrameSchema = z.object({
  browserId: z.string().min(1),
});
export type BrowserCaptureFrameInput = z.infer<typeof BrowserCaptureFrameSchema>;

/** Result of browser.captureFrame: one PNG frame of the page for the
 *  renderer's frozen-frame placeholder (toolbar menus float over this
 *  snapshot while the real view parks offscreen). `data` is base64 PNG.
 *  ok:false = capture failed (compositor not ready, view gone) — the caller
 *  degrades to the plain hide. Purely in-memory: never persisted. */
export interface BrowserCaptureFrameResult {
  ok: boolean;
  data?: string;
  mimeType?: "image/png";
  error?: string;
}

/** Device presets for the browser panel's device emulation. "desktop" is the
 *  default (no emulation — the page viewport follows the panel's actual size,
 *  like a normal desktop browser window); the mobile presets set a viewport
 *  width/height + deviceScaleFactor + mobile screenPosition via
 *  enableDeviceEmulation. "custom" uses the width/height passed at set-device
 *  time instead of a fixed preset. */
export type BrowserDevicePreset =
  | "desktop"
  | "iphone"
  | "iphone-se"
  | "android"
  | "galaxy-s23"
  | "ipad-mini"
  | "custom";

/** Screen orientation for device emulation. "landscape" swaps the preset's
 *  width/height before applying emulation (e.g. 390×844 → 844×390). */
export type BrowserOrientation = "portrait" | "landscape";

/** One entry in the shared device preset catalog. `width`/`height` are the
 *  portrait-orientation logical (CSS) viewport dims; `scale` is the
 *  deviceScaleFactor passed to enableDeviceEmulation. Kept in contracts so
 *  main (BrowserManager.setDevice) and renderer (BrowserPanel bounds sync +
 *  BrowserToolbar labels) read the same numbers. */
export interface BrowserDeviceSpec {
  id: BrowserDevicePreset;
  label: string;
  width: number;
  height: number;
  scale: number;
}

/** Shared preset catalog — single source of truth for the device selector.
 *  "custom" is a menu entry (no fixed dims; width/height come from the input
 *  fields at set time).
 *
 *  "desktop" (no-emulation) is both the default device for new tabs and the
 *  selectable "桌面端" menu entry: the page viewport follows the panel's real
 *  size (responsive) instead of pinning a fixed emulated viewport. */
export const BROWSER_DEVICE_PRESETS: BrowserDeviceSpec[] = [
  { id: "desktop", label: "桌面端", width: 0, height: 0, scale: 1 },
  { id: "iphone", label: "iPhone 14", width: 390, height: 844, scale: 3 },
  { id: "iphone-se", label: "iPhone SE", width: 375, height: 667, scale: 2 },
  { id: "android", label: "Pixel 7", width: 412, height: 915, scale: 2.625 },
  { id: "galaxy-s23", label: "Galaxy S23", width: 360, height: 740, scale: 3 },
  { id: "ipad-mini", label: "iPad mini", width: 768, height: 1024, scale: 2 },
  { id: "custom", label: "自定义", width: 0, height: 0, scale: 3 },
];

/** Resolve a preset's portrait dims/scale, falling back to the given custom
 *  width/height (or the default preset) when the id is unknown. */
export function resolveBrowserDeviceSpec(
  device: BrowserDevicePreset,
  custom?: { width?: number; height?: number },
): BrowserDeviceSpec {
  const found = BROWSER_DEVICE_PRESETS.find((p) => p.id === device);
  if (device === "custom") {
    return {
      id: "custom",
      label: found?.label ?? "自定义",
      width: custom?.width ?? 390,
      height: custom?.height ?? 844,
      scale: found?.scale ?? 3,
    };
  }
  return (
    found ?? { id: "desktop", label: "桌面端", width: 0, height: 0, scale: 1 }
  );
}

export const BrowserSetDeviceSchema = z.object({
  browserId: z.string().min(1),
  device: z.enum([
    "desktop",
    "iphone",
    "iphone-se",
    "android",
    "galaxy-s23",
    "ipad-mini",
    "custom",
  ]),
  /** Custom viewport width (required when device === "custom"). */
  width: z.number().int().min(1).optional(),
  /** Custom viewport height (required when device === "custom"). */
  height: z.number().int().min(1).optional(),
  /** Screen orientation; "landscape" swaps width/height. Defaults to
   *  "portrait" when omitted (backward compatible with old callers). */
  orientation: z.enum(["portrait", "landscape"]).optional(),
  /** Effective emulated viewport size (CSS px) to apply. When set, overrides
   *  the preset/custom dims — used by the renderer to match the view's
   *  physical bounds exactly (e.g. a narrow sidebar column), which keeps
   *  capturePage() from returning black frames and pages from being clipped.
   *  Omit to use the preset/custom dims. */
  viewportWidth: z.number().int().min(1).optional(),
  viewportHeight: z.number().int().min(1).optional(),
  /** Optional Chromium device emulation scale factor (0.2..1) used to fit an
   *  emulated viewport inside a narrower sidebar stage without distorting CSS
   *  layout breakpoints. */
  scale: z.number().min(0.2).max(1).optional(),
});
export type BrowserSetDeviceInput = z.infer<typeof BrowserSetDeviceSchema>;

/** Current viewport configuration for a browser view (mirrors what was last
 *  passed to browser.setDevice). Custom dims are present only for "custom";
 *  orientation defaults to "portrait" when the field is absent. effWidth/
 *  effHeight are the EFFECTIVE emulated viewport size (CSS px) actually
 *  applied — equals the preset/custom dims (post-orientation) unless the
 *  renderer overrode them to match the view's physical bounds. */
export interface BrowserViewport {
  device: BrowserDevicePreset;
  width?: number;
  height?: number;
  orientation: BrowserOrientation;
  effWidth?: number;
  effHeight?: number;
}

/** Structured result for browser.create - either success with the id, or
 *  ok:false + error. */
export type BrowserCreateResult =
  | { ok: true; browserId: string }
  | { ok: false; error: string };

/** Generic ok/error result for browser navigation / view ops. */
export interface BrowserOpResult {
  ok: boolean;
  error?: string;
}

/* ── Address history ──
 *  History is written by main only (on did-navigate); these RPCs let the
 *  renderer remove entries without racing main's writes. */

export const BrowserHistoryRemoveSchema = z.object({
  url: z.string().min(1),
});
export type BrowserHistoryRemoveInput = z.infer<typeof BrowserHistoryRemoveSchema>;

export const BrowserHistoryClearSchema = z.object({});
export type BrowserHistoryClearInput = z.infer<typeof BrowserHistoryClearSchema>;

/** Renderer's answer to an "authRequest" push event. */
export const BrowserAuthRespondSchema = z.object({
  requestId: z.string().min(1),
  /** Empty username+password cancels the auth prompt. */
  username: z.string(),
  password: z.string(),
});
export type BrowserAuthRespondInput = z.infer<typeof BrowserAuthRespondSchema>;

/* ── GitHub integration (PR / issue panel) ──
 * The main process wraps the GitHub REST API v3 (token from the encrypted
 * settings entry, falling back to the `gh` CLI's stored credentials) and
 * normalizes responses into the shapes in contracts/github.ts. Owner/repo
 * always travel explicitly: the renderer resolves them from the project's
 * git remotes (`github:getContext`) or the user's manual entries, so main
 * stays stateless. */

export const GithubSlugSchema = z.object({
  owner: z.string().min(1).max(100),
  repo: z.string().min(1).max(100),
});
export type GithubSlugInput = z.infer<typeof GithubSlugSchema>;

/** Boot payload: project path whose git remotes are scanned for github.com. */
export const GithubGetContextSchema = z.object({ projectPath: z.string().min(1) });
export type GithubGetContextInput = z.infer<typeof GithubGetContextSchema>;

export const GithubGetPullSchema = GithubSlugSchema.extend({
  number: z.number().int().min(1).max(1_000_000),
});
export type GithubGetPullInput = z.infer<typeof GithubGetPullSchema>;

export const GithubListIssuesSchema = GithubSlugSchema.extend({
  /** "all" includes closed ones (default "open"). */
  state: z.enum(["open", "closed", "all"]).default("open"),
});
export type GithubListIssuesInput = z.infer<typeof GithubListIssuesSchema>;

export const GithubMergePullSchema = GithubSlugSchema.extend({
  number: z.number().int().min(1),
  method: z.enum(["merge", "squash", "rebase"]).default("merge"),
  /** Ask GitHub to delete the head branch after a successful merge. */
  deleteBranch: z.boolean().default(false),
  /** Custom commit title/body (squash/rebase only; null = GitHub default). */
  commitTitle: z.string().max(600).nullable().optional(),
  commitMessage: z.string().max(10_000).nullable().optional(),
});
export type GithubMergePullInput = z.infer<typeof GithubMergePullSchema>;

/** Comments on a PR and on an issue share one endpoint — `number` is the
 *  issue/PR number either way. */
export const GithubCreateCommentSchema = GithubSlugSchema.extend({
  number: z.number().int().min(1),
  body: z.string().min(1).max(20_000),
});
export type GithubCreateCommentInput = z.infer<typeof GithubCreateCommentSchema>;

export const GithubSetIssueStateSchema = GithubSlugSchema.extend({
  number: z.number().int().min(1),
  state: z.enum(["open", "closed"]),
});
export type GithubSetIssueStateInput = z.infer<typeof GithubSetIssueStateSchema>;

export const GithubCreateIssueSchema = GithubSlugSchema.extend({
  title: z.string().min(1).max(600),
  body: z.string().max(100_000).default(""),
});
export type GithubCreateIssueInput = z.infer<typeof GithubCreateIssueSchema>;

export const GithubCreatePullSchema = GithubSlugSchema.extend({
  title: z.string().min(1).max(600),
  head: z.string().min(1).max(300),
  base: z.string().min(1).max(300),
  body: z.string().max(100_000).default(""),
  draft: z.boolean().default(false),
});
export type GithubCreatePullInput = z.infer<typeof GithubCreatePullSchema>;

export const GithubSetTokenSchema = z.object({
  /** Empty string clears the stored token (fall back to gh CLI). */
  token: z.string().max(300),
});
export type GithubSetTokenInput = z.infer<typeof GithubSetTokenSchema>;

export const GithubPollDeviceFlowSchema = z.object({
  deviceCode: z.string().min(1),
});
export type GithubPollDeviceFlowInput = z.infer<typeof GithubPollDeviceFlowSchema>;

export const GithubGenerateIssueSchema = z.object({
  projectPath: z.string().optional(),
  owner: z.string().min(1),
  repo: z.string().min(1),
  prompt: z.string().min(1).max(2000),
  kind: z.enum(["bug", "feature", "general"]).default("general"),
  customModelId: z.string().nullable().optional(),
  customModelRole: z.string().optional(),
});
export type GithubGenerateIssueInput = z.infer<typeof GithubGenerateIssueSchema>;

/** Shared failure shape for mutating calls — handled like the git ops so a
 *  GitHub-side error never throws into the renderer. */
export const GithubOpResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
});
export type GithubOpResult = z.infer<typeof GithubOpResultSchema>;

/* ──────────────────────────  RPC method map  ───────────────────────────────── */

/** Revoke a paired mobile device. Input to `mobile.revokeDevice`. */
export const RevokeMobileDeviceSchema = z.object({ deviceId: z.string().min(1) });
export const SetMobileHostNameSchema = z.object({ hostName: z.string().max(48) });
export const RemoteHostDiscoverSchema = z.object({
  /** Optional VPS gateway base URL (defaults to current relay config endpoint). */
  baseUrl: z.string().max(512).optional(),
});
export const RemoteHostPairSchema = z.object({
  /** Base URL of the remote host (e.g. `https://vps.example.com/h/pc-xxx` or `http://192.168.1.5:7331`). */
  endpoint: z.string().min(1).max(512),
  /** One-time pairing nonce (optional when completing via code from a pasted pairing link). */
  nonce: z.string().min(1).max(64),
  /** 6-digit verification code displayed on the remote computer. */
  code: z.string().regex(/^\d{4,8}$/),
  /** Display name for this local computer sent to the remote host. */
  deviceName: z.string().min(1).max(64).optional(),
  /** Optional friendly alias overriding the remote host's self-reported name. */
  alias: z.string().max(48).optional(),
});
export const RemoteHostIdSchema = z.object({ hostId: z.string().min(1).max(64) });
export const RemoteHostRenameSchema = z.object({
  hostId: z.string().min(1).max(64),
  name: z.string().min(1).max(48),
});

/** A typed map of all renderer→main RPC invocations. The preload exposes a
 * typed `window.api` matching this shape; the renderer imports it for safety. */
export const BrowserChromeRelaySetEnabledSchema = z.object({
  enabled: z.boolean(),
});
export type BrowserChromeRelaySetEnabledInput = z.infer<typeof BrowserChromeRelaySetEnabledSchema>;

export const PerfLogSchema = z.object({
  tag: z.string().min(1).max(64),
  durationMs: z.number().finite().min(0).max(3_600_000),
  detail: z.string().max(240).optional(),
});
export type PerfLogInput = z.infer<typeof PerfLogSchema>;

export interface RpcMap {
  // Claude
  "claude.startSession": (input: StartSessionInput) => Promise<{ session: Session }>;
  /** List a main session's side chats (kind="side"), newest first. */
  "claude.listSideChats": (input: ListSideChatsInput) => Promise<{ sessions: Session[] }>;
  /** Returns the (possibly retitled) session so the renderer can refresh. */
  "claude.sendTurn": (input: SendTurnInput) => Promise<{ session: Session }>;
  "claude.interrupt": (input: InterruptInput) => Promise<void>;
  /** Stop one running CLI task (see BashTaskSnapshot) without aborting the
   *  turn. Resolves once the stop_task control request was delivered; the
   *  roster update arrives via the bash-tasks.update event stream. */
  "claude.stopTask": (input: StopTaskInput) => Promise<void>;
  /** Clear settled (non-running) command or subagent records for a session. */
  "claude.clearSettledTasks": (input: ClearSettledTasksInput) => Promise<void>;
  /** Kill the process tree owning one discovered service (see
   *  ServiceSnapshot). The services roster refreshes on the scanner's next
   *  pass (it also runs an immediate post-kill re-scan). */
  "claude.approve": (input: ApproveInput) => Promise<void>;
  /** Read the persisted global always-allow tool list (sorted). */
  "claude.listGlobalAllowedTools": () => Promise<{ tools: string[] }>;
  /** Replace the persisted global always-allow tool list (whole-list). */
  "claude.saveGlobalAllowedTools": (input: SaveGlobalAllowedToolsInput) => Promise<void>;
  /** Read the persisted browser trusted-domain list (sorted). See
   *  main/browser/domainGate.ts. */
  "claude.listTrustedBrowserDomains": () => Promise<{ domains: string[] }>;
  /** Replace the persisted browser trusted-domain list (whole-list). */
  "claude.saveTrustedBrowserDomains": (input: SaveTrustedBrowserDomainsInput) => Promise<void>;
  /** Submit the user's answers to a pending AskUserQuestion. */
  "claude.respondQuestion": (input: RespondQuestionInput) => Promise<void>;
  /** Submit the user's approve/reject decision on a pending ExitPlanMode plan. */
  "claude.respondPlanApproval": (input: RespondPlanApprovalInput) => Promise<void>;
  /** Rewind a turn: restore the given files to their pre-turn state.
   *  Works for the latest turn, any historical turn, or a session
   *  reopened after restart (the renderer passes the explicit entries).
   *  Returns the list of paths that were actually restored (failed
   *  paths are silently logged in main). */
  "claude.rewindTurn": (input: RewindTurnInput) => Promise<{ restored: string[] }>;
  /** Conversation-level revision at a sent user message (edit-resend's
   *  provider-side surgery, cascade retract, and single-exchange retract).
   *  Performs DB row surgery + provider transcript truncation/excision and
   *  broadcasts `session.revised` to every client. See
   *  ReviseConversationSchema for the two scopes' semantics. */
  "claude.reviseConversation": (
    input: ReviseConversationInput,
  ) => Promise<{ removed: number }>;
  /** Update the active session's model / effort / permissionMode / customModelId in-place. */
  "session.updateSettings": (input: UpdateSessionSettingsInput) => Promise<void>;
  // Projects
  "project.create": (input: CreateProjectInput) => Promise<{ project: Project }>;
  "project.list": () => Promise<{ projects: Project[] }>;
  "project.sessions": (input: ProjectSessionsInput) => Promise<{ sessions: Session[]; hasMore: boolean; total: number }>;
  /** Cross-project non-archived sessions, newest-first (stream sidebar). */
  "session.listAll": (input: SessionListAllInput) => Promise<{ sessions: Session[]; hasMore: boolean; total: number }>;
  /** Hard-delete a project; its sessions + messages cascade-delete (DB FK). */
  "project.delete": (input: { id: string }) => Promise<void>;
  /** Set a project's archived flag (soft-delete; restorable). */
  "project.archive": (input: { id: string; archived: boolean }) => Promise<{ project: Project }>;
  /** Assign a project to a group (left-bar "grouped" view); null removes it. */
  "project.setGroup": (input: SetProjectGroupInput) => Promise<{ project: Project }>;
  /** Persist a drag-to-reorder: writes sort_order = index for each id. */
  "project.reorder": (input: ReorderProjectsInput) => Promise<void>;
  /** Pin/unpin a project (top-of-left-bar pinned section). Returns the updated row. */
  "project.pin": (input: PinProjectInput) => Promise<{ project: Project }>;
  /** Rename a project (display-only). Returns the updated row. */
  "project.rename": (input: RenameProjectInput) => Promise<{ project: Project }>;
  // Sessions (P2 persistence)
  /** Cross-project session search by title substring (Ctrl+K unified search). */
  "session.search": (input: SessionSearchInput) => Promise<{ sessions: Session[] }>;
  /** Cross-session bookmark search (Ctrl+K unified search). */
  "session.searchBookmarks": (input: BookmarkSearchInput) => Promise<{ results: BookmarkSearchResult[] }>;
  /** All pinned non-archived sessions across projects (most recent pin
   *  first) — powers the left bar's global pinned section above the project
   *  tree. */
  "session.listPinned": () => Promise<{ sessions: Session[] }>;
  /** Full session row (heavy payloads included) by id — the mobile
   *  companion's on-demand detail fetch after slim list loads. */
  "session.get": (input: SessionGetInput) => Promise<{ session: Session | null }>;
  /** Fork an existing session (optionally up to a specific messageId, optionally
   *  targeting a different provider) into a new session. */
  "session.fork": (input: ForkSessionInput) => Promise<{ session: Session }>;
  /** Compact formatted preview of a session's context for session-reference chips. */
  "session.contextPreview": (
    input: SessionContextPreviewInput,
  ) => Promise<SessionContextPreviewResult | null>;
  "session.messages": (
    input: SessionMessagesInput,
  ) => Promise<{ messages: MessageRecord[]; hasMore: boolean }>;
  "session.turnFileBefore": (
    input: SessionTurnFileBeforeInput,
  ) => Promise<SessionTurnFileBeforeResult>;
  "session.saveMessages": (input: SaveMessagesInput) => Promise<void>;
  "session.upsertMessages": (input: UpsertMessagesInput) => Promise<void>;
  "session.truncateAndInsertMessages": (
    input: TruncateAndInsertMessagesInput,
  ) => Promise<void>;
  /** Hard-delete a session; its messages cascade-delete (DB FK). */
  "session.delete": (input: { id: string }) => Promise<void>;
  /** Set a session's archived flag (soft-delete; restorable). */
  "session.archive": (input: { id: string; archived: boolean }) => Promise<{ session: Session }>;
  /** Rename a session (persist a user-edited title). Returns the updated row. */
  "session.rename": (input: RenameSessionInput) => Promise<{ session: Session }>;
  /** Pin/unpin a session (project-scoped). Returns the updated row. */
  "session.pin": (input: PinSessionInput) => Promise<{ session: Session }>;
  /** Replace a session's bookmark list (full-array write). Returns the updated row. */
  "session.updateBookmarks": (input: UpdateBookmarksInput) => Promise<{ session: Session }>;
  // Providers
  "provider.list": () => Promise<{ providers: ProviderInfo[] }>;
  // Settings
  "setting.get": (input: GetSettingInput) => Promise<{ value: string | null }>;
  "setting.set": (input: SetSettingInput) => Promise<void>;
  "setting.getMany": (input: GetManySettingsInput) => Promise<GetManySettingsResult>;
  // Notifications
  /** Get the user's notification preferences (typed wrapper over settings). */
  "notification.getPrefs": () => Promise<{ prefs: NotificationPrefs }>;
  /** Set (persist) the user's notification preferences. */
  "notification.setPrefs": (input: SetNotificationPrefsInput) => Promise<{ prefs: NotificationPrefs }>;
  /** Focus a session after an OS notification click. Main shows + focuses the
   *  window, then pushes `notification:focusSession` so the renderer navigates. */
  "notification.focusSession": (input: FocusSessionInput) => Promise<void>;
  /** List all configured outbound webhook notification channels. */
  "notification.webhookList": () => Promise<{ channels: WebhookChannel[] }>;
  /** Create or update an outbound webhook notification channel. */
  "notification.webhookSave": (
    input: WebhookChannelSaveInput,
  ) => Promise<{ channel: WebhookChannel; channels: WebhookChannel[] }>;
  /** Delete an outbound webhook notification channel by id. */
  "notification.webhookDelete": (
    input: WebhookChannelDeleteInput,
  ) => Promise<{ channels: WebhookChannel[] }>;
  /** Send a test notification to a saved channel or an unsaved draft. */
  "notification.webhookTest": (input: WebhookChannelTestInput) => Promise<WebhookSendResult>;
  /** Push a manual markdown message (e.g., from an AI reply card) to selected/all enabled webhook channels. */
  "notification.webhookSend": (input: WebhookManualSendInput) => Promise<WebhookManualSendResult>;
  /** List recent outbound webhook delivery logs (newest first). */
  "notification.webhookLogs": () => Promise<{ logs: WebhookDeliveryLogEntry[] }>;
  /** Toggle one-shot "notify me via webhook when this session's turn finishes". */
  "notification.setSessionNotifyOnce": (input: SessionNotifyOnceInput) => Promise<{ enabled: boolean }>;
  /** Query whether one-shot webhook notification is armed for a session. */
  "notification.getSessionNotifyOnce": (input: GetSessionNotifyOnceInput) => Promise<{ enabled: boolean }>;
  // Custom models (user-defined Anthropic-compatible endpoints)
  "customModel.list": () => Promise<{ models: CustomModelPublic[] }>;
  "customModel.save": (input: SaveCustomModelInput) => Promise<{ models: CustomModelPublic[]; activeProviderId: string | null; syncWarning?: string }>;
  "customModel.delete": (input: { id: string }) => Promise<{ models: CustomModelPublic[]; activeProviderId: string | null }>;
  "customModel.test": (input: TestCustomModelInput) => Promise<TestCustomModelResult>;
  "customModel.fetchModels": (input: FetchCustomModelsInput) => Promise<FetchCustomModelsResult>;
  /** Settings UI eye-icon only — returns cleartext token for display. */
  "customModel.getToken": (input: GetCustomModelTokenInput) => Promise<{ token: string | null }>;
  "customModel.getSyncState": () => Promise<ClaudeSettingsSyncState>;
  "customModel.setActive": (input: {
    id: string | null;
    model?: string;
    role?: ClaudeMenuRoleKey;
  }) => Promise<{ state: ClaudeSettingsSyncState; warning?: string }>;
  "customModel.setSyncTarget": (input: { target: ClaudeSettingsSyncTarget }) => Promise<{ state: ClaudeSettingsSyncState; warning?: string }>;
  "customModel.importSettings": (input?: { source?: "claude" | "mcode" }) => Promise<{ candidate: ClaudeImportCandidate | null }>;
  "customModel.claudeCli": () => Promise<{ config: ClaudeCliModelConfig | null }>;
  // Pi models (visual editor for ~/.pi/agent/models.json)
  "piModels.list": () => Promise<{ providers: Record<string, PiProviderPublic> }>;
  "piModels.save": (input: SavePiProviderInput) => Promise<{ providers: Record<string, PiProviderPublic> }>;
  "piModels.delete": (input: DeletePiProviderInput) => Promise<{ providers: Record<string, PiProviderPublic> }>;
  /** Returns cleartext apiKey. Used two ways: (1) main-process turn-time
   *  injection into the pi authStorage; (2) the settings UI's eye-icon view
   *  (same security carve-out as customModel.getToken). */
  "piModels.getApiKey": (input: GetPiApiKeyInput) => Promise<{ apiKey: string | null }>;
  /** List models the SDK can authenticate with the current configured keys.
   *  Builds a fresh ModelRuntime with all encrypted apiKeys injected, then
   *  returns getAvailable() projected into BuiltinModelOption[] shape for
   *  the composer's model picker. */
  "piModels.listAvailable": () => Promise<{ models: BuiltinModelOption[] }>;
  /** Scan ~/.pi/agent/sessions and import terminal Pi sessions that belong to
   *  known projects (new sessions + message tails grown since the last scan).
   *  Imported sessions are regular chat rows (provider pi-sdk) and resume the
   *  original pi session file on the next turn. Desktop-only affordance. */
  "piSessions.scan": (
    input: PiScanSessionsInput,
  ) => Promise<{ imported: number; updated: number }>;
  // Codex model providers (visual editor for <CODEX_HOME>/config.toml's
  // [model_providers]; keys live in the encrypted settings map)
  "codexModels.list": () => Promise<{ providers: CodexProviderPublic[] }>;
  "codexModels.save": (input: SaveCodexProviderInput) => Promise<{ providers: CodexProviderPublic[] }>;
  "codexModels.delete": (input: DeleteCodexProviderInput) => Promise<{ providers: CodexProviderPublic[] }>;
  /** Settings UI eye-icon only — same security carve-out as
   *  customModel.getToken / piModels.getApiKey. */
  "codexModels.getApiKey": (input: GetCodexApiKeyInput) => Promise<{ apiKey: string | null }>;
  // OpenCode (v2) — official-login provider: model list + integration auth.
  /** Models the server reports for the current auth state (starts the
   *  embedded server if needed). Also returns login status so the picker can
   *  show the "login required" empty state. */
  "opencode.listModels": (
    input: OpenCodeListModelsInput,
  ) => Promise<{ models: OpenCodeModelOption[]; loggedIn: boolean }>;
  /** Binary health + per-integration login status (connected integrations
   *  with their credential ids). Never returns secrets. */
  "opencode.authStatus": () => Promise<{
    installed: boolean;
    version?: string;
    integrations: OpenCodeIntegrationStatus[];
    error?: string;
  }>;
  /** Connect an integration with an API key (opencode Zen: integration id
   *  "opencode", key from opencode.ai/auth). Desktop-only. */
  "opencode.connectKey": (input: OpenCodeConnectKeyInput) => Promise<{ ok: boolean; error?: string }>;
  /** Remove one stored credential (logout). Desktop-only. */
  "opencode.logout": (input: OpenCodeLogoutInput) => Promise<{ ok: boolean; error?: string }>;
  // Antigravity (`agy acp`) — model listing & CLI availability probe.
  "antigravity.listModels": (input?: {
    force?: boolean;
    accountId?: string;
  }) => Promise<{
    installed: boolean;
    models: AntigravityModelOption[];
    loggedIn: boolean;
    accountId?: string;
    error?: string;
  }>;
  "antigravity.cliStatus": (input?: { force?: boolean }) => Promise<AntigravityCliStatus>;
  "antigravity.usage": (input?: { force?: boolean; accountId?: string }) => Promise<AntigravityUsageResult>;
  "antigravity.listAccounts": () => Promise<AntigravityAccountListResult>;
  "antigravity.selectAccount": (input: { accountId: string; sessionId?: string }) => Promise<{ ok: boolean; activeAccountId: string; sessionId?: string; error?: string }>;
  "antigravity.saveAccount": (input: AntigravitySaveAccountInput) => Promise<{ ok: boolean; account?: AntigravityAccountPublic; authChanged?: boolean; error?: string }>;
  "antigravity.captureGoogleAccount": (input: { name: string }) => Promise<{ ok: boolean; account?: AntigravityAccountPublic; error?: string }>;
  "antigravity.probeGoogleLogin": () => Promise<AntigravityGoogleLoginProbeResult>;
  "antigravity.startGoogleLogin": (input?: AntigravityStartGoogleLoginInput) => Promise<{ ok: boolean; started?: boolean; error?: string }>;
  "antigravity.submitGoogleLoginCode": (input: AntigravitySubmitGoogleLoginCodeInput) => Promise<{ ok: boolean; error?: string }>;
  "antigravity.cancelGoogleLogin": () => Promise<{ ok: boolean }>;
  "antigravity.getGoogleLoginState": () => Promise<AntigravityLoginState>;
  "antigravity.renameAccount": (input: AntigravityRenameAccountInput) => Promise<{ ok: boolean; account?: AntigravityAccountPublic; error?: string }>;
  "antigravity.getApiKey": (input: { accountId: string }) => Promise<{ apiKey: string | null }>;
  "antigravity.deleteAccount": (input: { accountId: string }) => Promise<{ ok: boolean; activeAccountId: string; error?: string }>;
  // GitHub integration (PR / issue panel)
  /** Token status + github.com repos discoverable under a project path. */
  "github.getContext": (input: GithubGetContextInput) => Promise<{ context: GitHubContextResult }>;
  /** Repo facts: default branch + whether the token may push. */
  "github.getRepo": (input: GithubSlugInput) => Promise<{ repo: GitHubRepoInfo }>;
  /** Open (or all) pull requests, newest-updated first. */
  "github.listPulls": (input: GithubSlugInput) => Promise<{ pulls: GitHubPullSummary[] }>;
  /** Issues (PRs filtered out — the REST issues list returns both). */
  "github.listIssues": (input: GithubListIssuesInput) => Promise<{ issues: GitHubIssueSummary[] }>;
  /** Full PR detail: body, comments, changed files, linked issues. */
  "github.getPull": (input: GithubGetPullInput) => Promise<{ pull: GitHubPullDetail }>;
  /** Full issue detail: body, comments, cross-referenced PRs. */
  "github.getIssue": (input: GithubGetPullInput) => Promise<{ issue: GitHubIssueDetail }>;
  /** Merge a PR (merge / squash / rebase, optional head-branch deletion). */
  "github.mergePull": (input: GithubMergePullInput) => Promise<GithubOpResult>;
  /** Comment on a PR or issue (same endpoint). */
  "github.createComment": (input: GithubCreateCommentInput) => Promise<{ comment: GitHubCommentEntry }>;
  /** Open/close an issue or PR. */
  "github.setIssueState": (input: GithubSetIssueStateInput) => Promise<GithubOpResult>;
  /** Create an issue; returns its number. */
  "github.createIssue": (input: GithubCreateIssueInput) => Promise<GithubOpResult & { number: number | null }>;
  /** Create a PR; returns its number (null on failure). */
  "github.createPull": (input: GithubCreatePullInput) => Promise<GithubOpResult & { number: number | null; htmlUrl: string | null }>;
  /** Branch names + default branch for the create-PR base picker. */
  "github.listBranches": (input: GithubSlugInput) => Promise<{ branches: string[]; defaultBranch: string }>;
  /** Store (or clear with "") the GitHub token, encrypted at rest. */
  "github.setToken": (input: GithubSetTokenInput) => Promise<void>;
  /** Validate the current token chain (settings → gh CLI); returns the login. */
  "github.verifyToken": () => Promise<{ ok: boolean; login: string | null; source: "settings" | "gh" | "none"; error: string | null }>;
  /** Initiate GitHub OAuth 2.0 Device Flow (opens browser and returns verification codes). */
  "github.startDeviceFlow": () => Promise<GitHubDeviceCodeInit>;
  /** Poll access token for GitHub OAuth 2.0 Device Flow. */
  "github.pollDeviceFlow": (input: GithubPollDeviceFlowInput) => Promise<GitHubDevicePollResult>;
  /** Generate issue title and body using AI based on prompt and project context. */
  "github.generateIssue": (input: GithubGenerateIssueInput) => Promise<GitHubGenerateIssueResult>;
  // Theme / color scheme
  "theme.get": () => Promise<GetThemeResult>;
  "theme.set": (input: SetThemeInput) => Promise<GetThemeResult>;
  // Fonts (UI font picker)
  "fonts.listSystemFamilies": (
    input: FontsListSystemFamiliesInput,
  ) => Promise<FontsListSystemFamiliesResult>;
  // File read (on-demand diff rendering)
  "file.readFile": (input: FileReadInput) => Promise<{ content: string }>;
  /** Read a binary file as a base64 data URL (image preview). Same path guard. */
  "file.readBinary": (input: FileReadBinaryInput) => Promise<{ dataUrl: string }>;
  /** Read a bundled pdf.js asset (CJK CMap / standard font / wasm) as base64. */
  /** Pure containment check (no disk access): is the path inside a known
   *  project root or session worktree — i.e. would the read guards admit it? */
  "file.isViewable": (input: FileIsViewableInput) => Promise<{ viewable: boolean }>;
  /** Resolve a token against readable external artifacts (session-written
   *  external files or managed artifact directories). */
  "file.resolveExternal": (
    input: FileResolveExternalInput,
  ) => Promise<{ path: string | null; candidates: string[] }>;
  /** OS dialog image picker → base64 images (composer 图片 button). */
  "file.pickImages": (input: PickImagesInput) => Promise<{ images: PickedImage[]; skipped: string[] }>;
  /** Persist a clipboard-pasted external file to a temp path (composer paste). */
  "clipboard.saveFile": (input: ClipboardSaveFileInput) => Promise<ClipboardSaveFileResult>;
  /** Copy an image data URL onto the OS clipboard (image lightbox 复制). */
  "clipboard.writeImage": (input: ClipboardWriteImageInput) => Promise<ClipboardWriteImageResult>;
  /** Copy a local file reference onto the OS clipboard (file-tree 复制). */
  "clipboard.writeFile": (input: ClipboardWriteFileInput) => Promise<ClipboardWriteFileResult>;
  /** Check whether the OS clipboard currently holds file references. */
  "clipboard.hasFiles": () => Promise<{ hasFiles: boolean }>;
  /** List one level of a directory (non-recursive), scoped to a project root. */
  "file.listDir": (input: FileListDirInput) => Promise<{ entries: FileTreeEntry[] }>;
  /** Recursive file search under a project root (composer @ / add-context). */
  "file.search": (input: FileSearchInput) => Promise<FileSearchResult>;
  /** Write content to a file (creates parents), scoped to a project root. */
  "file.writeFile": (input: FileWriteInput) => Promise<{ ok: boolean }>;
  /** Write base64-encoded binary bytes to a file (creates parents), scoped to a project root. */
  "file.writeBinary": (input: FileWriteBinaryInput) => Promise<{ ok: boolean }>;
  /** Create a directory (recursive), scoped to a project root. */
  "file.mkdir": (input: FileMkdirInput) => Promise<{ ok: boolean }>;
  /** Delete a file or directory (moves to system trash), scoped to a project root. */
  "file.delete": (input: FileDeleteInput) => Promise<{ ok: boolean }>;
  /** Rename a file or directory in place, scoped to a project root. */
  "file.rename": (input: FileRenameInput) => Promise<{ ok: boolean }>;
  "file.copy": (input: FileCopyInput) => Promise<{ ok: boolean; destPath?: string }>;
  "file.pasteFromClipboard": (
    input: FilePasteFromClipboardInput,
  ) => Promise<{ ok: boolean; destPaths?: string[] }>;
  "file.pasteImagesFromClipboard": (
    input: FilePasteImagesFromClipboardInput,
  ) => Promise<{ ok: boolean; files?: Array<{ fileName: string; alt: string }> }>;
  /** Grep file contents under a project root (line-level matches). */
  "file.grep": (input: FileGrepInput) => Promise<FileGrepResult>;
  /** ripgrep availability snapshot (drives the search-dialog install banner). */
  "rg.status": () => Promise<RgStatusResult>;
  /** Download + install the ripgrep binary into userData/bin (one-click). */
  "rg.install": (input: RgInstallInput) => Promise<RgInstallResult>;
  // Git operations (P4 Git panel)
  /** Discover all git repos under a project root (recursive, max depth 3). */
  "git.discoverRepos": (input: GitDiscoverReposInput) => Promise<{ repos: GitRepo[] }>;
  /** Get the status of a single repo (branch / ahead / behind / files). */
  "git.status": (input: GitRepoPathInput) => Promise<{ status: GitStatusResult }>;
  /** Stage (git add) specific files. */
  "git.stage": (input: GitStageInput) => Promise<GitOpResult>;
  /** Unstage (git reset) specific files. */
  "git.unstage": (input: GitUnstageInput) => Promise<GitOpResult>;
  /** Commit staged changes with a message. */
  "git.commit": (input: GitCommitInput) => Promise<GitOpResult>;
  /** Push local commits to the upstream remote. With `setUpstream` + `branch`,
   *  pushes the named branch as `--set-upstream origin <branch>` (first push
   *  of a new branch — see GitPushSchema). */
  "git.push": (input: GitPushInput) => Promise<GitOpResult>;
  /** Pull remote changes into the current branch. */
  "git.pull": (input: GitRepoPathInput) => Promise<GitOpResult>;
  /** Get the unstaged diff patch for a single file. */
  "git.diff": (input: GitDiffInput) => Promise<{ patch: string }>;
  /** Full old-side blob for the Git panel's diff view (`git show rev:path`). */
  "git.fileBlob": (input: GitFileBlobInput) => Promise<{ content: string }>;
  /** Discard local changes to specific files (checkout tracked / clean untracked). */
  "git.discard": (input: GitDiscardInput) => Promise<GitOpResult>;
  /** Generate a commit message from the staged diff via an LLM one-shot call. */
  "git.generateCommitMessage": (input: GitGenerateCommitInput) => Promise<{ ok: boolean; message?: string; error?: string }>;
  "git.cancelGenerateCommitMessage": (input: GitCancelGenerateCommitInput) => Promise<{ ok: boolean }>;
  /** Paginated commit log for a repo (newest first). */
  "git.log": (input: GitLogInput) => Promise<{ commits: GitCommitInfo[]; hasMore: boolean }>;
  /** Meta + changed files for one commit. */
  "git.showCommit": (input: GitShowCommitInput) => Promise<GitCommitDetail | null>;
  /** Parent-vs-commit file contents for a single path (Monaco diff). */
  "git.showFile": (
    input: GitShowFileInput,
  ) => Promise<{ before: string; after: string }>;
  /** List local branches, remote branches and tags for a repo (grouped). */
  "git.listBranches": (input: GitRepoPathInput) => Promise<{ branches: GitBranchListResult }>;
  /** Check out a branch / tag / ref. With `newBranch`, creates a new local
   *  branch from the target and checks it out (tracking branch or new branch). */
  "git.checkout": (input: GitCheckoutInput) => Promise<GitOpResult>;
  /** Delete a local branch (`git branch -d`; `-D` with `force`). */
  "git.deleteBranch": (input: GitDeleteBranchInput) => Promise<GitOpResult>;
  /** Preview a merge of `source` into the current branch without touching the
   *  working tree (incoming commit count / fast-forward / up-to-date). */
  "git.mergePreview": (input: GitMergeInput) => Promise<GitMergePreviewResult>;
  /** Merge `source` into the current branch. Conflicts are reported via
   *  `conflict` + `conflictedFiles` (same shape as git.pull). */
  "git.merge": (input: GitMergeInput) => Promise<GitMergeResult>;
  /** Abort an in-progress merge (`git merge --abort`). Fails when the repo is
   *  not in a merging state. */
  "git.mergeAbort": (input: GitRepoPathInput) => Promise<GitOpResult>;
  /** List the repo's worktrees (linked + main) with lifecycle state. */
  "git.worktreeList": (input: GitWorktreeListInput) => Promise<{ worktrees: GitWorktreeInfo[] }>;
  /** Lifecycle state of ONE worktree (cheap probe for pollers). */
  "git.worktreeStatus": (
    input: GitWorktreeStatusInput,
  ) => Promise<{ status: GitWorktreeInfo | null }>;
  /** Merge a worktree's HEAD back into the local current branch. */
  "git.worktreeMergeBack": (input: GitWorktreeMergeBackInput) => Promise<GitWorktreeMergeBackResult>;
  /** Remove a worktree (optionally force / with a patch export first). */
  "git.worktreeRemove": (input: GitWorktreeRemoveInput) => Promise<GitWorktreeRemoveResult>;
  // Integrated terminal (P4 IDE right panel)
  /** Spawn a PTY in the project cwd (or a subdir). */
  "terminal.create": (input: TerminalCreateInput) => Promise<TerminalCreateResult>;
  /** Write raw input bytes/text to a live PTY. */
  "terminal.write": (input: TerminalWriteInput) => Promise<TerminalOpResult>;
  /** Notify the PTY of a cols/rows change (after xterm fit). */
  "terminal.resize": (input: TerminalResizeInput) => Promise<TerminalOpResult>;
  /** Kill a PTY process and drop it from the manager. */
  "terminal.kill": (input: TerminalKillInput) => Promise<TerminalOpResult>;
  /** List live terminals, optionally filtered by project. */
  "terminal.list": (input: TerminalListInput) => Promise<{ terminals: TerminalInfo[] }>;
  /** Resolve the configured shell (terminal.shell setting) WITHOUT spawning a
   *  terminal — the settings panel uses it to report which shell a new
   *  terminal will actually use, and to flag a setting that doesn't resolve. */
  "terminal.resolveShell": () => Promise<TerminalResolveShellResult>;
  /** Probe the user's own Claude CLI (path + version) for terminal sessions. */
  "terminal.cliProbe": () => Promise<TerminalCliProbeResult>;
  /** List all four terminal CLIs with install status (设置 → Agent → 终端会话类型). */
  "terminal.cliList": () => Promise<TerminalCliListResult>;
  /** Manual registry check: npm latest version per npm-managed CLI. */
  "terminal.cliCheckUpdates": () => Promise<TerminalCliCheckUpdatesResult>;
  /** Install (or update to) the CLI's npm latest; external CLIs open their
   *  download page in the OS browser instead. */
  "terminal.cliInstall": (input: TerminalCliActionInput) => Promise<TerminalCliActionResult>;
  /** Remove the CLI's npm global package (confirm happens in the renderer). */
  "terminal.cliUninstall": (input: TerminalCliActionInput) => Promise<TerminalCliActionResult>;
  /** Persist a terminal session's serialized scrollback snapshot. */
  "terminal.saveHistory": (input: TerminalHistorySaveInput) => Promise<TerminalOpResult>;
  /** Load a terminal session's last scrollback snapshot (null = none). */
  "terminal.loadHistory": (input: TerminalHistoryLoadInput) => Promise<TerminalHistoryLoadResult>;
  /** Auto-name a terminal session from its scrollback (titleGen variant). */
  "terminal.suggestTitle": (input: TerminalSuggestTitleInput) => Promise<TerminalSuggestTitleResult>;
  /** Resolve a path printed in terminal output for click-to-open: returns
   *  the absolute path when it exists as a FILE (never a directory) —
   *  relative candidates resolve against `projectPath`, absolute ones are
   *  accepted as-is (POSIX style normalized to win32 when needed). */
  "terminal.resolvePath": (input: TerminalResolvePathInput) => Promise<TerminalResolvePathResult>;
  // Embedded browser (WebContentsView + DOM element picker)
  /** Create a browser view bound to a project root. Returns an opaque id. */
  "browser.create": (input: BrowserCreateInput) => Promise<BrowserCreateResult>;
  /** Navigate the view to a URL. */
  "browser.loadUrl": (input: BrowserLoadUrlInput) => Promise<BrowserOpResult>;
  /** History back. */
  "browser.goBack": (input: BrowserGoBackInput) => Promise<BrowserOpResult>;
  /** History forward. */
  "browser.goForward": (input: BrowserGoForwardInput) => Promise<BrowserOpResult>;
  /** Reload the current page. */
  "browser.reload": (input: BrowserReloadInput) => Promise<BrowserOpResult>;
  /** Stop loading the current page. */
  "browser.stop": (input: BrowserStopInput) => Promise<BrowserOpResult>;
  /** Set page zoom factor (0.25..3). */
  "browser.setZoom": (input: BrowserSetZoomInput) => Promise<BrowserOpResult & { factor?: number }>;
  /** Toggle/open Chromium DevTools for the browser view. */
  "browser.openDevTools": (input: BrowserOpenDevToolsInput) => Promise<BrowserOpResult>;
  /** Start/continue in-page text search. */
  "browser.findInPage": (input: BrowserFindInPageInput) => Promise<BrowserOpResult>;
  /** Stop in-page text search and clear highlights. */
  "browser.stopFindInPage": (input: BrowserStopFindInPageInput) => Promise<BrowserOpResult>;
  /** Open a web/file URL in the OS default browser. */
  "browser.openExternal": (input: BrowserOpenExternalInput) => Promise<BrowserOpResult>;
  /** Probe common local dev server ports on 127.0.0.1 for the start page. */
  "browser.detectLocalServers": () => Promise<BrowserDetectLocalServersResult>;
  /** Reposition/resize the view over the renderer's placeholder. */
  "browser.setBounds": (input: BrowserSetBoundsInput) => Promise<BrowserOpResult>;
  /** Inject/remove the DOM element picker into the page's main world. */
  "browser.setPickMode": (input: BrowserSetPickModeInput) => Promise<BrowserOpResult>;
  /** Sync staged annotation pins (removals / edits / numbering) into the page. */
  "browser.syncPickPins": (input: BrowserSyncPickPinsInput) => Promise<BrowserOpResult>;
  /** Scroll a pinned element into view and open its in-page annotation popover. */
  "browser.focusPickPin": (input: BrowserFocusPickPinInput) => Promise<BrowserOpResult>;
  /** Show the view (attach + restore bounds). */
  "browser.show": (input: BrowserShowInput) => Promise<BrowserOpResult>;
  /** Hide the view (move offscreen without destroying the session). */
  "browser.hide": (input: BrowserHideInput) => Promise<BrowserOpResult>;
  /** Tell main whether the renderer parked the view for an open overlay —
   *  agent paths consult this to prefer offscreen-capable fallbacks over
   *  force-showing the view over the user's dialog. */
  "browser.setSuppressed": (input: BrowserSetSuppressedInput) => Promise<BrowserOpResult>;
  /** Destroy the view and drop it from the manager. */
  "browser.close": (input: BrowserCloseInput) => Promise<BrowserOpResult>;
  /** Capture one frame of the current page (visibility untouched) for the
   *  renderer's frozen-frame placeholder. */
  "browser.captureFrame": (input: BrowserCaptureFrameInput) => Promise<BrowserCaptureFrameResult>;
  /** Bookmark a page (dedupe by URL, move to front). */
  "browser.bookmarkAdd": (input: BrowserBookmarkAddInput) => Promise<BrowserOpResult>;
  /** Remove one bookmark by URL. */
  "browser.bookmarkRemove": (input: BrowserBookmarkRemoveInput) => Promise<BrowserOpResult>;
  /** Set the device emulation preset (desktop / iphone / android). */
  "browser.setDevice": (input: BrowserSetDeviceInput) => Promise<BrowserOpResult>;
  /** Clear the embedded browser's HTTP cache + temporary site storage
   *  (localStorage / IndexedDB / service workers / etc.). Cookies and login
   *  data are preserved, so the user stays signed in. */
  "browser.clearCache": () => Promise<BrowserOpResult>;
  /** Clear ALL cookies from the shared browser session (sign-out everywhere)
   *  AND wipe the persisted cookie vault, so sign-ins cannot resurrect on
   *  restart via restoreCookieVault. */
  "browser.clearCookies": () => Promise<BrowserOpResult>;
  /** Remove one entry from the address-bar history. */
  "browser.historyRemove": (input: BrowserHistoryRemoveInput) => Promise<BrowserOpResult>;
  /** Clear the whole address-bar history. */
  "browser.historyClear": (input: BrowserHistoryClearInput) => Promise<BrowserOpResult>;
  /** Answer a pending HTTP Basic Auth prompt (see "authRequest" push event). */
  "browser.authRespond": (input: BrowserAuthRespondInput) => Promise<void>;
  /** Open a tracked download's file with the OS default app ("open", only
   *  allowed once the download completed) or select it in the containing
   *  folder ("reveal"). The path is resolved main-side from the download
   *  registry — see BrowserDownloadActionSchema. */
  "browser.downloadAction": (input: BrowserDownloadActionInput) => Promise<BrowserOpResult>;
  /** Live relay status for the settings page (also pushed as the
   *  "chromeRelay" browser event on every change). */
  "browser.chromeRelayStatus": () => Promise<ChromeRelayStatusPayload>;
  /** Enable/disable the relay (also flips the browser.chromeBackend setting —
   *  the dedicated RPC owns the server lifecycle, plain setting writes only
   *  seed the next app start). */
  "browser.chromeRelaySetEnabled": (input: { enabled: boolean }) => Promise<ChromeRelayStatusPayload>;
  /** Regenerate the pairing token (disconnects the current extension). The
   *  new token is returned ONCE for display — afterwards it is only stored
   *  encrypted. */
  "browser.chromeRelayResetToken": () => Promise<{ token: string }>;
  /** App version + runtime info for the About panel. */
  "app.info": () => Promise<AppInfoResult>;
  /** Check for updates on the GitHub Releases channel. Returns the current
   *  version when up-to-date, the new version when available, or an error.
   *  In dev this short-circuits to "up-to-date" (updater only runs in prod). */
  "app.checkForUpdates": () => Promise<CheckForUpdatesResult>;
  /** Start downloading the pending update (autoDownload is off, so the user
   *  opts in via this call). Resolves once the download begins; the
   *  `update:downloaded` push event fires when it's ready to install. */
  "app.downloadUpdate": () => Promise<void>;
  /** Quit the app and install the downloaded update (called after
   *  `update:downloaded`). */
  "app.quitAndInstall": () => Promise<void>;
  /** Renderer confirmed quitting (quit-confirm dialog). Main sets its
   *  quit-confirmed flag — which lets the close interceptor pass — and quits. */
  "app.confirmQuit": () => Promise<void>;
  /** Custom window controls for Windows/Linux rounded titlebar (replaces native titleBarOverlay). */
  "app.windowMinimize": () => Promise<void>;
  "app.windowToggleMaximize": () => Promise<boolean>;
  "app.windowClose": () => Promise<void>;
  "app.windowIsMaximized": () => Promise<boolean>;
  /** Fire-and-forget renderer performance mark / longtask log entry. */
  "app.perfLog": (input: PerfLogInput) => void;
  /** Open a path in the OS file manager. Main refuses any path that isn't a
   *  known project root, so this can't be used to open arbitrary locations. */
  "shell.openPath": (input: OpenPathInput) => Promise<void>;
  /** Reveal a file or directory in the OS file manager, selecting it. Accepts
   *  any path that resolves inside a known project root (not just the root). */
  "shell.showItemInFolder": (input: ShowItemInFolderInput) => Promise<void>;
  /** Open a file with the OS's default associated application. Accepts any
   *  path that resolves inside a known project root (not just the root). */
  "shell.openFile": (input: OpenFileInput) => Promise<void>;
  /** Reveal a chat image in the OS file manager. Takes the displayed bytes
   *  (never a path); main resolves them to the file it saved, or to a cache
   *  copy, and reveals that. */
  "shell.showImageInFolder": (input: ShowImageInFolderInput) => Promise<ShowImageInFolderResult>;
  /** Native multi-file picker (project-external files allowed). Returns the
   *  selected absolute paths; empty array when the user cancels. */
  "dialog.pickFiles": (input: DialogPickFilesInput) => Promise<{ paths: string[] }>;
  /** Discover skills for the composer `/` menu. Scans the user-global
   *  `~/.claude/skills/` plus the active project's `.claude/skills/` and
   *  parses each SKILL.md's frontmatter. Always resolves (degrades to an
   *  empty list on any IO error). */
  "skills.list": (input: SkillsListInput) => Promise<{ skills: SkillInfo[] }>;
  /** Read one skill's full SKILL.md source (no truncation). Missing file →
   *  empty content. */
  "skills.read": (input: SkillsReadInput) => Promise<{ content: string }>;
  /** Create or overwrite a skill's SKILL.md (full content write; creates the
   *  skill directory if absent). Returns ok:false + error on any IO failure. */
  "skills.save": (input: SkillsSaveInput) => Promise<{ ok: boolean; error?: string }>;
  /** Delete a skill directory (symlink → unlink link only; real dir → recursive
   *  remove). Returns ok:false + error on any IO failure. */
  "skills.delete": (input: SkillsDeleteInput) => Promise<{ ok: boolean; error?: string }>;
  /** Scan external tools (Claude Code / Codex / Zcode) for skills available
   *  for import into Mcode's own ~/.mcode/skills. Returns the full list of
   *  discoverable skills with their source paths. */
  "skills.scanSources": (input: SkillsScanSourcesInput) => Promise<{ sources: ExternalSkillInfo[] }>;
  /** Import (copy) selected skills from external tool directories into
   *  ~/.mcode/skills. Already-existing skills are skipped. Returns per-skill
   *  imported / skipped / error lists. */
  "skills.import": (input: SkillsImportInput) => Promise<{
    imported: string[];
    skipped: string[];
    errors: Array<{ name: string; error: string }>;
  }>;
  // MCP management (settings panel)
  /** List all MCP servers across the three sources (user config file, project
   *  .mcp.json, built-in mcode-browser) with their enabled state. */
  "mcp.list": (input: McpListInput) => Promise<{ servers: McpServerEntry[] }>;
  /** Enable/disable a server. User scope moves the config between the config
   *  file and the management stash; project/builtin update the management
   *  state. Takes effect on the next turn. */
  "mcp.toggle": (input: McpToggleInput) => Promise<{ ok: boolean; error?: string }>;
  /** Run the OAuth browser login for a remote MCP server (claude mcp login).
   *  Opens the system browser; resolves when the CLI reports the flow done. */
  "mcp.authorize": (input: McpAuthorizeInput) => Promise<{ ok: boolean; error?: string }>;
  /** Clear a remote MCP server's stored OAuth token (claude mcp logout). */
  "mcp.unauthorize": (input: McpUnauthorizeInput) => Promise<{ ok: boolean; error?: string }>;
  /** Add a user-scope server (writes into ~/.mcode/.claude.json). */
  "mcp.save": (input: McpSaveInput) => Promise<{ ok: boolean; error?: string }>;
  /** Remove a user-scope server (from both the config file and the stash). */
  "mcp.remove": (input: McpRemoveInput) => Promise<{ ok: boolean; error?: string }>;
  /** Scan the local Claude CLI config (~/.claude.json) for servers available
   *  for import (global + per-project entries). Read-only. */
  "mcp.scanImport": (input: McpScanImportInput) => Promise<{ sources: McpImportSource[] }>;
  /** Import selected servers into the user scope. Already-existing names are
   *  skipped. Returns per-server imported / skipped / error lists. */
  "mcp.import": (input: McpImportInput) => Promise<{
    imported: string[];
    skipped: string[];
    errors: Array<{ name: string; error: string }>;
  }>;
  /** Output styles (settings panel): list built-in + user styles. The
   *  selection itself is persisted via the generic setting.get/set channels
   *  under AGENT_OUTPUT_STYLE_SETTING_KEY. */
  "outputStyle.list": (
    input: OutputStyleListInput,
  ) => Promise<{ styles: OutputStyleEntry[] }>;
  // Usage stats (settings panel)
  /** Aggregate the persisted per-turn usage history into summary / per-model /
   *  per-day views for the requested time range. Read-only. */
  "usage.stats": (input: UsageStatsInput) => Promise<UsageStatsResult>;
  // Language servers (LSP)
  /** List all language servers and their install/running state. */
  "lsp.list": () => Promise<{ languages: LspLanguageState[] }>;
  /** Install a language server via its package manager (npm/pip/go/brew). */
  "lsp.install": (input: LspInstallInput) => Promise<LspOpResult>;
  /** Install from a user-downloaded archive/binary (manual download fallback
   *  for when the package-manager install fails due to network issues). */
  "lsp.installFromFile": (input: LspInstallFromFileInput) => Promise<LspOpResult>;
  /** Uninstall a language server. */
  "lsp.uninstall": (input: LspUninstallInput) => Promise<LspOpResult>;
  /** Enable/disable a language (disabling kills any running server). Returns
   *  the refreshed state list. */
  "lsp.toggle": (input: LspToggleInput) => Promise<{ languages: LspLanguageState[] }>;
  /** Set a custom server path / args override. Returns the refreshed list. */
  "lsp.setPath": (input: LspSetPathInput) => Promise<{ languages: LspLanguageState[] }>;
  /** Verify the server binary runs (--version or --help probe). */
  "lsp.healthCheck": (input: LspHealthCheckInput) => Promise<LspOpResult>;
  "lsp.prewarm": (input: LspPrewarmInput) => Promise<LspOpResult>;
  /** Restart a language server for one workspace (stop + clear the crash-loop
   *  guard + immediately relaunch). Clicking a startup-failure notice calls
   *  this after the user fixes the environment. */
  "lsp.restart": (input: LspRestartInput) => Promise<LspOpResult>;
  /** Open a document in the server (textDocument/didOpen). Lazily starts the
   *  server for (workspacePath, language) on first call. */
  "lsp.openDocument": (input: LspOpenDocInput) => Promise<void>;
  /** Close a document (textDocument/didClose). */
  "lsp.closeDocument": (input: LspCloseDocInput) => Promise<void>;
  /** Notify the server of a full-content change (textDocument/didChange). */
  "lsp.didChange": (input: LspDidChangeInput) => Promise<void>;
  /** Notify the server of a save (textDocument/didSave). */
  "lsp.didSave": (input: LspDidSaveInput) => Promise<void>;
  /** Forward an arbitrary LSP request (definition/references/hover/...) to the
   *  server and await its response. */
  "lsp.request": (input: LspRequestInput) => Promise<LspRequestResult>;
  /** Status of the user's Claude CLI (see {@link ClaudeCliStatus}). The
   *  provider picker gates the claude-sdk item on `usable`. */
  "runtimes.claudeCli": (input: RuntimesClaudeCliInput) => Promise<ClaudeCliStatus>;
  /** Status of the user's Pi CLI (see {@link PiCliStatus}). */
  "runtimes.piCli": (input: RuntimesPiCliInput) => Promise<PiCliStatus>;
  /** Status of the user's Codex CLI (see {@link CodexCliStatus}). */
  "runtimes.codexCli": (input: RuntimesCodexCliInput) => Promise<CodexCliStatus>;
  // ── Plugin Apps v2 (docs/plugin-platform-v2-plan.md) ──
  "pluginApps.list": () => Promise<{ plugins: PluginAppInfo[]; devFolders: string[] }>;
  "pluginApps.getDataContributions": () => Promise<PluginAppDataContributions>;
  "pluginApps.installLocal": (
    input: PluginAppsInstallLocalInput,
  ) => Promise<{ ok: boolean; error?: string; plugin?: PluginAppInfo }>;
  "pluginApps.installGit": (
    input: PluginAppsInstallGitInput,
  ) => Promise<{ ok: boolean; error?: string; plugin?: PluginAppInfo }>;
  "pluginApps.installMarketplace": (
    input: PluginAppsInstallMarketplaceInput,
  ) => Promise<{ ok: boolean; error?: string; plugin?: PluginAppInfo }>;
  "pluginApps.approve": (
    input: PluginAppsApproveInput,
  ) => Promise<{ ok: boolean; error?: string; plugin?: PluginAppInfo }>;
  "pluginApps.setEnabled": (
    input: PluginAppsSetEnabledInput,
  ) => Promise<{ ok: boolean; error?: string; plugin?: PluginAppInfo }>;
  "pluginApps.remove": (
    input: PluginAppsRemoveInput,
  ) => Promise<{ ok: boolean; error?: string }>;
  "pluginApps.devAdd": (
    input: PluginAppsDevAddInput,
  ) => Promise<{ ok: boolean; error?: string; plugin?: PluginAppInfo }>;
  "pluginApps.devRemove": (
    input: PluginAppsDevRemoveInput,
  ) => Promise<{ ok: boolean; error?: string }>;
  "pluginApps.discoverInProject": (
    input: PluginAppsDiscoverInProjectInput,
  ) => Promise<{ candidates: PluginAppProjectCandidate[] }>;
  "pluginApps.catalogList": (
    input?: PluginAppsCatalogListInput,
  ) => Promise<{
    ok: boolean;
    repoUrl: string;
    entries: PluginAppCatalogEntry[];
    syncedAt: number | null;
    error?: string;
  }>;
  "pluginApps.catalogInstall": (
    input: PluginAppsCatalogInstallInput,
  ) => Promise<{ ok: boolean; error?: string; plugin?: PluginAppInfo }>;
  "pluginApps.getSettings": (
    input: PluginAppsGetSettingsInput,
  ) => Promise<{ ok: boolean; values: Record<string, string | number | boolean>; error?: string }>;
  "pluginApps.setSettings": (
    input: PluginAppsSetSettingsInput,
  ) => Promise<{ ok: boolean; error?: string }>;
  "pluginApps.registerFrame": (
    input: PluginAppsRegisterFrameInput,
  ) => Promise<{ ok: boolean; error?: string }>;
  "pluginApps.editorOpen": (
    input: PluginAppsEditorOpenInput,
  ) => Promise<PluginEditorOpenResult>;
  "pluginApps.editorClose": (
    input: PluginAppsEditorCloseInput,
  ) => Promise<{ ok: boolean }>;
  "pluginApps.editorFlush": (
    input: PluginAppsEditorFlushInput,
  ) => Promise<{ ok: boolean; timedOut?: boolean; content?: string; version?: number; dirty?: boolean; error?: string }>;
  "pluginApps.editorSave": (
    input: PluginAppsEditorSaveInput,
  ) => Promise<{ ok: boolean; timedOut?: boolean; error?: string }>;
  "pluginApps.editorReload": (
    input: PluginAppsEditorReloadInput,
  ) => Promise<{ ok: boolean; version?: number; error?: string }>;
  "pluginApps.workerAction": (
    input: PluginAppsWorkerActionInput,
  ) => Promise<{ ok: boolean; error?: string }>;
  "pluginApps.resync": (
    input: PluginAppsResyncInput,
  ) => Promise<{ ok: boolean; error?: string; plugin?: PluginAppInfo }>;
  "pluginApps.update": (
    input: PluginAppsUpdateInput,
  ) => Promise<{ ok: boolean; error?: string; plugin?: PluginAppInfo }>;
  "pluginApps.checkUpdates": (
    input?: PluginAppsCheckUpdatesInput,
  ) => Promise<PluginAppUpdateCheckResult>;
  "pluginApps.listMentions": () => Promise<{ mentions: PluginMentionDescriptor[] }>;
  "pluginApps.searchMention": (
    input: PluginAppsSearchMentionInput,
  ) => Promise<{ ok: boolean; candidates: PluginMentionCandidate[]; error?: string }>;
  "pluginApps.resolveMention": (
    input: PluginAppsResolveMentionInput,
  ) => Promise<{ ok: boolean; result?: PluginMentionResolveResult; error?: string }>;
  // ── Mobile companion (LAN pairing + device management) ──
  /** Begin a pairing session: returns QR URL + 6-digit code + endpoint.
   *  Optional `host` overrides auto-detected LAN IP (for multi-NIC machines
   *  where the phone can only reach one interface). */
  "mobile.startPairing": (input?: {
    host?: string;
    mode?: "lan" | "remote";
    endpoint?: string;
    /** Void the pending pairing (if any) and generate a fresh nonce + code.
     *  Without this the call reuses the pending pairing within its TTL, which
     *  is what the manual "refresh QR" buttons need to bypass. */
    force?: boolean;
  }) => Promise<{ pairing: PairingStartResult }>;
  /** Read the current pending pairing (for the dialog to rehydrate after a
   *  close/reopen). Null when no pairing is active. */
  "mobile.getPairing": () => Promise<{ pairing: { code: string; expiresAt: number } | null }>;
  /** Cancel the active pairing (clears the nonce). */
  "mobile.cancelPairing": () => Promise<{ ok: true }>;
  /** List paired devices (token stripped). */
  "mobile.listDevices": () => Promise<{ devices: PairedDevice[] }>;
  /** Revoke a paired device; its token stops working immediately. */
  "mobile.revokeDevice": (input: { deviceId: string }) => Promise<{ ok: true }>;
  /** Server status (running, port, endpoint, candidate LAN IPs) for the dialog. */
  "mobile.getStatus": () => Promise<{
    running: boolean;
    port: number;
    endpoint: string;
    lanIp: string | null;
    lanIps: string[];
    hostId: string;
    hostName: string;
  }>;
  /** Set this desktop's friendly display name (empty reverts to OS hostname). */
  "mobile.setHostName": (input: { hostName: string }) => Promise<{ hostId: string; hostName: string }>;
  /** Count of paired devices that are currently "active" (made a request
   *  within {@link MOBILE_ACTIVE_WINDOW_MS}). */
  "mobile.getActiveCount": () => Promise<{ count: number }>;
  // ── Remote hosts (connect this desktop to another Mcode computer) ──
  /** List saved remote hosts (tokens stripped) + which ones have an open window. */
  "remoteHosts.list": () => Promise<{ hosts: Array<RemoteHost & { windowOpen: boolean }> }>;
  /** Discover hosts registered on a VPS shared gateway (`GET /hosts.json`). */
  "remoteHosts.discover": (input?: { baseUrl?: string }) => Promise<{
    ok: boolean;
    baseUrl?: string;
    hosts: GatewayHostSummary[];
    error?: string;
  }>;
  /** Probe a remote host endpoint (`/api/health`) to check reachability and identity. */
  "remoteHosts.probe": (input: { endpoint: string }) => Promise<{
    ok: boolean;
    hostId?: string;
    hostName?: string;
    endpoint?: string;
    error?: string;
  }>;
  /** Pair with a remote host using a pairing link nonce + 6-digit code and save it. */
  "remoteHosts.pair": (input: {
    endpoint: string;
    nonce: string;
    code: string;
    deviceName?: string;
    alias?: string;
  }) => Promise<{ ok: boolean; host?: RemoteHost; error?: string }>;
  /** Rename a saved remote host locally. */
  "remoteHosts.rename": (input: { hostId: string; name: string }) => Promise<{ ok: true }>;
  /** Forget a saved remote host (closes its window if open). */
  "remoteHosts.remove": (input: { hostId: string }) => Promise<{ ok: true }>;
  /** Open (or focus) an independent desktop window connected to a saved remote host. */
  "remoteHosts.openWindow": (input: { hostId: string }) => Promise<{ ok: boolean; error?: string }>;
  /** Fetch the remote host info for a pairing session initiated via `POST /api/pair/verify`
   *  or saved host list — also used to check open remote windows. */
  "remoteHosts.listOpen": () => Promise<{ hostIds: string[] }>;
  // ── Relay (SSH-based remote access) ──
  /** Save VPS connection config to settings (persisted across restarts). */
  "relay.saveConfig": (input: RelayVpsConfigInput) => Promise<{ ok: true }>;
  /** Read the saved VPS config (passwords included — main→renderer only). */
  "relay.getConfig": () => Promise<{ config: RelayVpsConfig | null }>;
  /** Connect to the VPS: SSH + deploy forwarder + reverse tunnel. */
  "relay.connect": () => Promise<{ ok: boolean; error?: string }>;
  /** Disconnect from the VPS (forwarder keeps running on the VPS). */
  "relay.disconnect": () => Promise<{ ok: true }>;
  /** Read the current relay status. */
  "relay.status": () => Promise<RelayStatus>;
  // ── Agent orchestration ──
  /** List agent role profiles (builtin + user). */
  // Automations (scheduled tasks)
  "automation.list": () => Promise<{ automations: Automation[] }>;
  "automation.save": (input: AutomationSaveInput) => Promise<{ automation: Automation }>;
  /** Soft-delete or hard-delete a task. */
  "automation.delete": (input: AutomationDeleteInput) => Promise<{ permanent: boolean; automation?: Automation }>;
  /** Restore a soft-deleted task. */
  "automation.restore": (input: AutomationRestoreInput) => Promise<{ automation: Automation }>;
  "automation.setEnabled": (input: AutomationSetEnabledInput) => Promise<{ automation: Automation }>;
  /** Fire a task immediately without touching its schedule. Returns the new
   *  run's session, or null when the task is already running (overlap guard). */
  "automation.runNow": (input: { id: string }) => Promise<{ session: Session | null }>;
  "automation.parseIntent": (
    input: AutomationParseIntentInput,
  ) => Promise<{ intent: ScheduleIntentResult | null }>;

  // Desktop computer-use (mcode-desktop / cua-driver)
  "desktop.status": (input?: DesktopStatusInput) => Promise<DesktopDriverStatus>;
  "desktop.checkUpdate": () => Promise<{
    latestVersion: string | null;
    updateAvailable: boolean;
    error?: string;
  }>;
  "desktop.install": (
    input?: DesktopInstallInput,
  ) => Promise<{ ok: boolean; version?: string; error?: string }>;
  "desktop.installLocal": (
    input: DesktopInstallLocalInput,
  ) => Promise<{ ok: boolean; version?: string; error?: string }>;
  "desktop.uninstall": () => Promise<{ ok: boolean; error?: string }>;
  "desktop.rollback": () => Promise<{ ok: boolean; version?: string; error?: string }>;
  "desktop.trustedAppsList": () => Promise<{ apps: string[] }>;
  "desktop.trustedAppsSave": (
    input: DesktopSaveTrustedAppsInput,
  ) => Promise<{ apps: string[] }>;
  "desktop.emergencyStop": () => Promise<{ ok: boolean }>;
  "desktop.resume": () => Promise<{ ok: boolean }>;

  // Bots (persistent local AI coordinators)
  "bot.list": () => Promise<{ bots: Bot[]; botsRoot: string }>;
  "bot.get": (input: BotIdInput) => Promise<{ bot: Bot | null }>;
  "bot.templates": () => Promise<{ templates: BotTemplateInfo[] }>;
  "bot.create": (input: BotCreateInput) => Promise<{ bot: Bot; homeSession: Session }>;
  "bot.update": (input: BotUpdateInput) => Promise<{ bot: Bot }>;
  "bot.delete": (input: BotDeleteInput) => Promise<{ ok: true }>;
  "bot.pin": (input: BotPinInput) => Promise<{ bot: Bot }>;
  "bot.reorder": (input: BotReorderInput) => Promise<{ ok: true }>;
  "bot.readHomeFiles": (input: BotIdInput) => Promise<BotHomeFiles>;
  "bot.saveHomeFile": (input: BotSaveHomeFileInput) => Promise<BotHomeFiles>;
  "bot.restoreMemory": (input: BotRestoreMemoryInput) => Promise<BotHomeFiles>;
  "bot.openHomeChat": (input: BotIdInput) => Promise<{ bot: Bot; session: Session }>;
  "bot.bootstrapSoul": (input: BotIdInput) => Promise<{ started: boolean }>;
  "bot.startChat": (input: BotStartChatInput) => Promise<{ session: Session }>;
  "bot.listSessions": (input: BotListSessionsInput) => Promise<{ sessions: Session[] }>;
  "bot.listItems": (input: BotItemsListInput) => Promise<{ items: BotItem[] }>;
  "bot.needsYouCounts": () => Promise<{ counts: Record<string, number> }>;
  "bot.needsYouSummaries": () => Promise<{
    counts: Record<string, number>;
    summariesByBot: Record<string, BotNeedsYouSummary[]>;
  }>;
  "bot.answerItem": (input: BotItemAnswerInput) => Promise<{ item: BotItem }>;
  "bot.setItemStatus": (input: BotItemSetStatusInput) => Promise<{ item: BotItem }>;
  "bot.deleteItem": (input: BotItemDeleteInput) => Promise<{ ok: true }>;
  "bot.stopWorker": (input: BotWorkerStopInput) => Promise<{ ok: true }>;
  "bot.stopDelegation": (input: BotDelegationStopInput) => Promise<{ ok: true }>;
  "bot.resetContext": (
    input: BotResetContextInput,
  ) => Promise<{ session: Session; dividerMessage: MessageRecord }>;
  "bot.switchSessionProvider": (
    input: BotSwitchSessionProviderInput,
  ) => Promise<{ session: Session; switched: boolean }>;
  "bot.getMemorySnapshot": (input: { id: string; snapshotId: string }) => Promise<BotMemorySnapshotDetail>;
  "bot.readMemoryTopic": (input: { id: string; fileName: string }) => Promise<{ fileName: string; content: string }>;
  "bot.saveMemoryTopic": (input: { id: string; fileName: string; content: string }) => Promise<{ fileName: string; content: string }>;
  "bot.listBlocklist": (input: BotIdInput) => Promise<{ facts: BotForgottenFact[] }>;
  "bot.removeBlocklist": (input: { id: string; hash: string }) => Promise<{ removed: boolean; facts: BotForgottenFact[] }>;
  "bot.listSkills": (input: BotIdInput) => Promise<{ skills: BotSkillSummary[] }>;
  "bot.listGuardAudit": (input: BotIdInput) => Promise<{ entries: BotGuardAuditEntry[] }>;
  "bot.previewContext": (input: { id: string; sessionId?: string }) => Promise<BotContextPreview>;
  "bot.listDelegations": (input: BotIdInput) => Promise<{ delegations: BotDelegationSummaryItem[] }>;
  // Phase 3: External IM Channels & Allowlist
  "bot.listChannels": (input: BotIdInput) => Promise<{ channels: BotChannelStatusView[]; links: BotChannelLink[] }>;
  "bot.saveChannel": (input: BotChannelSaveInput) => Promise<{ channel: BotChannelStatusView; bot: Bot }>;
  "bot.deleteChannel": (input: BotChannelDeleteInput) => Promise<{ ok: true; bot: Bot }>;
  "bot.toggleChannel": (input: BotChannelToggleInput) => Promise<{ channel: BotChannelStatusView; bot: Bot }>;
  "bot.reconnectChannel": (input: BotChannelActionInput) => Promise<{ ok: boolean; error?: string }>;
  "bot.testChannel": (input: BotChannelActionInput) => Promise<BotChannelTestResult>;
  "bot.createChannelPairCode": (input: BotChannelPairCodeCreateInput) => Promise<{ code: string; expiresAt: number }>;
  "bot.addMember": (input: BotMemberAddInput) => Promise<{ bot: Bot }>;
  "bot.removeMember": (input: BotMemberRemoveInput) => Promise<{ bot: Bot }>;
  // Phase 4: Proactive Bot Routines & Loops
  "bot.listRoutines": (input: BotIdInput) => Promise<{ routines: BotRoutineSummary[] }>;
  "bot.upsertRoutine": (input: BotRoutineUpsertInput) => Promise<{ routine: BotRoutineSummary }>;
  "bot.toggleRoutine": (input: BotRoutineToggleInput) => Promise<{ routine: BotRoutineSummary }>;
  "bot.runRoutineNow": (input: BotRoutineActionInput) => Promise<{ ok: boolean; sessionId?: string; error?: string }>;
  "bot.deleteRoutine": (input: BotRoutineActionInput) => Promise<{ ok: true }>;
  "bot.configureBuiltinLoop": (input: BotBuiltinLoopConfigureInput) => Promise<{ routine: BotRoutineSummary; bot: Bot }>;
  "bot.runBuiltinLoopNow": (input: BotBuiltinLoopRunNowInput) => Promise<{ ok: boolean; sessionId?: string; error?: string }>;

  /** List orchestration templates (builtin pipeline/competition + user). */
}

/** The channel names used in invoke/handle and send/on. Keep these centralized
 * so the preload allowlist and the main handlers never drift. */
export const IPC = {
  // invoke/handle (RPC)
  CLAUDE_START_SESSION: "claude:startSession",
  CLAUDE_LIST_SIDE_CHATS: "claude:listSideChats",
  CLAUDE_SEND_TURN: "claude:sendTurn",
  CLAUDE_INTERRUPT: "claude:interrupt",
  CLAUDE_STOP_TASK: "claude:stopTask",
  CLAUDE_CLEAR_SETTLED_TASKS: "claude:clearSettledTasks",
  CLAUDE_APPROVE: "claude:approve",
  CLAUDE_LIST_GLOBAL_ALLOWED_TOOLS: "claude:listGlobalAllowedTools",
  CLAUDE_SAVE_GLOBAL_ALLOWED_TOOLS: "claude:saveGlobalAllowedTools",
  // Browser trusted-domain list (settings editor「浏览器 → 受信任域名」)
  CLAUDE_LIST_TRUSTED_BROWSER_DOMAINS: "claude:listTrustedBrowserDomains",
  CLAUDE_SAVE_TRUSTED_BROWSER_DOMAINS: "claude:saveTrustedBrowserDomains",
  CLAUDE_RESPOND_QUESTION: "claude:respondQuestion",
  CLAUDE_RESPOND_PLAN_APPROVAL: "claude:respondPlanApproval",
  CLAUDE_REWIND_TURN: "claude:rewindTurn",
  CLAUDE_REVISE_CONVERSATION: "claude:reviseConversation",
  PROJECT_CREATE: "project:create",
  PROJECT_LIST: "project:list",
  PROJECT_SESSIONS: "project:sessions",
  PROJECT_DELETE: "project:delete",
  PROJECT_ARCHIVE: "project:archive",
  PROJECT_SET_GROUP: "project:setGroup",
  PROJECT_REORDER: "project:reorder",
  PROJECT_PIN: "project:pin",
  PROJECT_RENAME: "project:rename",
  SESSION_DELETE: "session:delete",
  SESSION_ARCHIVE: "session:archive",
  SESSION_RENAME: "session:rename",
  SESSION_PIN: "session:pin",
  SESSION_UPDATE_BOOKMARKS: "session:updateBookmarks",
  SESSION_LIST_PINNED: "session:listPinned",
  SESSION_LIST_ALL: "session:listAll",
  SESSION_SEARCH: "session:search",
  SESSION_SEARCH_BOOKMARKS: "session:searchBookmarks",
  SESSION_GET: "session:get",
  SESSION_FORK: "session:fork",
  SESSION_CONTEXT_PREVIEW: "session:contextPreview",
  SESSION_MESSAGES: "session:messages",
  SESSION_TURN_FILE_BEFORE: "session:turnFileBefore",
  SESSION_SAVE_MESSAGES: "session:saveMessages",
  SESSION_UPSERT_MESSAGES: "session:upsertMessages",
  SESSION_TRUNCATE_AND_INSERT_MESSAGES: "session:truncateAndInsertMessages",
  SESSION_UPDATE_SETTINGS: "session:updateSettings",
  PROVIDER_LIST: "provider:list",
  // Settings
  SETTING_GET: "setting:get",
  SETTING_SET: "setting:set",
  SETTING_GET_MANY: "setting:getMany",
  // Voice input
  VOICE_START: "voice:start",
  VOICE_FEED: "voice:feed",
  VOICE_STOP: "voice:stop",
  VOICE_CANCEL: "voice:cancel",
  /** Main → renderer push for live ASR results. */
  VOICE_RESULT: "voice:result",
  /** List catalog + downloaded models + active selection. */
  VOICE_MODEL_LIST: "voice:modelList",
  /** Preload the selected model into the ASR engine. */
  VOICE_WARMUP: "voice:warmup",
  /** Begin downloading a catalog model. */
  VOICE_DOWNLOAD_MODEL: "voice:downloadModel",
  /** Cancel an in-flight model download. */
  VOICE_CANCEL_MODEL_DOWNLOAD: "voice:cancelModelDownload",
  /** Select a downloaded model as the active voice model. */
  VOICE_SELECT_MODEL: "voice:selectModel",
  /** Delete a downloaded model's local files. */
  VOICE_REMOVE_MODEL: "voice:removeModel",
  /** Read the current voice model root directory. */
  VOICE_GET_MODEL_DIR: "voice:getModelDir",
  /** Change the voice model root directory (or reset to default). */
  VOICE_SET_MODEL_DIR: "voice:setModelDir",
  /** Main → renderer push for model download progress. */
  VOICE_DOWNLOAD_PROGRESS: "voice:downloadProgress",
  // Notifications
  NOTIFICATION_GET_PREFS: "notification:getPrefs",
  NOTIFICATION_SET_PREFS: "notification:setPrefs",
  NOTIFICATION_FOCUS_SESSION: "notification:focusSession",
  NOTIFICATION_WEBHOOK_LIST: "notification:webhookList",
  NOTIFICATION_WEBHOOK_SAVE: "notification:webhookSave",
  NOTIFICATION_WEBHOOK_DELETE: "notification:webhookDelete",
  NOTIFICATION_WEBHOOK_TEST: "notification:webhookTest",
  NOTIFICATION_WEBHOOK_SEND: "notification:webhookSend",
  NOTIFICATION_WEBHOOK_LOGS: "notification:webhookLogs",
  NOTIFICATION_SET_SESSION_NOTIFY_ONCE: "notification:setSessionNotifyOnce",
  NOTIFICATION_GET_SESSION_NOTIFY_ONCE: "notification:getSessionNotifyOnce",
  // Custom models (user-defined Anthropic-compatible endpoints)
  CUSTOM_MODEL_LIST: "customModel:list",
  CUSTOM_MODEL_SAVE: "customModel:save",
  CUSTOM_MODEL_DELETE: "customModel:delete",
  CUSTOM_MODEL_TEST: "customModel:test",
  CUSTOM_MODEL_FETCH_MODELS: "customModel:fetchModels",
  CUSTOM_MODEL_GET_TOKEN: "customModel:getToken",
  CUSTOM_MODEL_GET_SYNC_STATE: "customModel:getSyncState",
  CUSTOM_MODEL_SET_ACTIVE: "customModel:setActive",
  CUSTOM_MODEL_SET_SYNC_TARGET: "customModel:setSyncTarget",
  CUSTOM_MODEL_IMPORT_SETTINGS: "customModel:importSettings",
  CUSTOM_MODEL_CLAUDE_CLI: "customModel:claudeCli",
  // Pi models (visual editor for ~/.pi/agent/models.json)
  PI_MODELS_LIST: "piModels:list",
  PI_MODELS_SAVE: "piModels:save",
  PI_MODELS_DELETE: "piModels:delete",
  PI_MODELS_GET_API_KEY: "piModels:getApiKey",
  PI_MODELS_LIST_AVAILABLE: "piModels:listAvailable",
  // Terminal Pi session import (~/.pi/agent/sessions → chat sessions)
  PI_SCAN_SESSIONS: "pi:scanSessions",
  // Codex model providers (materialized into <CODEX_HOME>/config.toml)
  CODEX_MODELS_LIST: "codexModels:list",
  CODEX_MODELS_SAVE: "codexModels:save",
  CODEX_MODELS_DELETE: "codexModels:delete",
  CODEX_MODELS_GET_API_KEY: "codexModels:getApiKey",
  // OpenCode (v2) — official-login provider
  OPENCODE_LIST_MODELS: "opencode:listModels",
  OPENCODE_AUTH_STATUS: "opencode:authStatus",
  OPENCODE_CONNECT_KEY: "opencode:connectKey",
  OPENCODE_LOGOUT: "opencode:logout",
  // Antigravity (`agy acp`)
  ANTIGRAVITY_LIST_MODELS: "antigravity:listModels",
  ANTIGRAVITY_CLI_STATUS: "antigravity:cliStatus",
  ANTIGRAVITY_USAGE: "antigravity:usage",
  ANTIGRAVITY_LIST_ACCOUNTS: "antigravity:listAccounts",
  ANTIGRAVITY_SELECT_ACCOUNT: "antigravity:selectAccount",
  ANTIGRAVITY_SAVE_ACCOUNT: "antigravity:saveAccount",
  ANTIGRAVITY_CAPTURE_GOOGLE_ACCOUNT: "antigravity:captureGoogleAccount",
  ANTIGRAVITY_PROBE_GOOGLE_LOGIN: "antigravity:probeGoogleLogin",
  ANTIGRAVITY_START_GOOGLE_LOGIN: "antigravity:startGoogleLogin",
  ANTIGRAVITY_SUBMIT_GOOGLE_LOGIN_CODE: "antigravity:submitGoogleLoginCode",
  ANTIGRAVITY_CANCEL_GOOGLE_LOGIN: "antigravity:cancelGoogleLogin",
  ANTIGRAVITY_GET_GOOGLE_LOGIN_STATE: "antigravity:getGoogleLoginState",
  ANTIGRAVITY_RENAME_ACCOUNT: "antigravity:renameAccount",
  ANTIGRAVITY_GET_API_KEY: "antigravity:getApiKey",
  ANTIGRAVITY_DELETE_ACCOUNT: "antigravity:deleteAccount",
  ANTIGRAVITY_LOGIN_EVENT: "antigravity:loginEvent",
  // Theme / color scheme
  THEME_GET: "theme:get",
  THEME_SET: "theme:set",
  // Fonts (UI font picker)
  FONTS_LIST_SYSTEM_FAMILIES: "fonts:listSystemFamilies",
  // File read (on-demand diff rendering)
  FILE_READ: "file:readFile",
  // File read as base64 data URL (image preview)
  FILE_READ_BINARY: "file:readBinary",
  // Bundled pdf.js auxiliary asset (CJK CMap / standard font / wasm) → base64
  // Path containment check (project/worktree membership, no disk access)
  FILE_IS_VIEWABLE: "file:isViewable",
  // External generated-file resolution (session artifacts / managed dirs)
  FILE_RESOLVE_EXTERNAL: "file:resolveExternal",
  // OS dialog image picker → base64 images (composer 图片 button)
  FILE_PICK_IMAGES: "file:pickImages",
  // Clipboard-pasted external file → temp path (composer paste)
  CLIPBOARD_SAVE_FILE: "clipboard:saveFile",
  // Image data URL → OS clipboard (image lightbox 复制)
  CLIPBOARD_WRITE_IMAGE: "clipboard:writeImage",
  // Local file → OS clipboard as native file drop (file-tree 复制)
  CLIPBOARD_WRITE_FILE: "clipboard:writeFile",
  // Probe whether the OS clipboard holds file references
  CLIPBOARD_HAS_FILES: "clipboard:hasFiles",
  // File tree listing + writing (P4 IDE right panel)
  FILE_LIST_DIR: "file:listDir",
  FILE_SEARCH: "file:search",
  FILE_WRITE: "file:writeFile",
  FILE_WRITE_BINARY: "file:writeBinary",
  // Create a directory (file-tree "新建文件夹")
  FILE_MKDIR: "file:mkdir",
  // Delete a file or directory (file-tree "删除" — moves to system trash)
  FILE_DELETE: "file:delete",
  // Rename a file or directory in place (file-tree "重命名")
  FILE_RENAME: "file:rename",
  // Copy a file into a directory (file-tree "复制" + "粘贴" pair)
  FILE_COPY: "file:copy",
  // Paste files from OS clipboard into a project directory
  FILE_PASTE_FROM_CLIPBOARD: "file:pasteFromClipboard",
  // Copy OS-clipboard image files into an assets directory (Markdown WYSIWYG paste)
  FILE_PASTE_IMAGES_FROM_CLIPBOARD: "file:pasteImagesFromClipboard",
  FILE_GREP: "file:grep",
  RG_STATUS: "rg:status",
  RG_INSTALL: "rg:install",
  // Git operations (P4 Git panel)
  GIT_DISCOVER_REPOS: "git:discoverRepos",
  GIT_STATUS: "git:status",
  GIT_STAGE: "git:stage",
  GIT_UNSTAGE: "git:unstage",
  GIT_COMMIT: "git:commit",
  GIT_PUSH: "git:push",
  GIT_PULL: "git:pull",
  GIT_DIFF: "git:diff",
  GIT_FILE_BLOB: "git:fileBlob",
  GIT_DISCARD: "git:discard",
  GIT_GENERATE_COMMIT: "git:generateCommitMessage",
  GIT_CANCEL_GENERATE_COMMIT: "git:cancelGenerateCommitMessage",
  GIT_LOG: "git:log",
  GIT_SHOW_COMMIT: "git:showCommit",
  GIT_SHOW_FILE: "git:showFile",
  GIT_LIST_BRANCHES: "git:listBranches",
  GIT_CHECKOUT: "git:checkout",
  GIT_DELETE_BRANCH: "git:deleteBranch",
  GIT_MERGE_PREVIEW: "git:mergePreview",
  GIT_MERGE: "git:merge",
  GIT_MERGE_ABORT: "git:mergeAbort",
  // Git worktrees (isolated agent sessions)
  GIT_WORKTREE_LIST: "git:worktreeList",
  GIT_WORKTREE_STATUS: "git:worktreeStatus",
  GIT_WORKTREE_MERGE_BACK: "git:worktreeMergeBack",
  GIT_WORKTREE_REMOVE: "git:worktreeRemove",
  // GitHub PR / issue management (right-panel GitHub tab). All RPC — no push
  // channel; the panel refreshes on demand.
  GITHUB_GET_CONTEXT: "github:getContext",
  GITHUB_GET_REPO: "github:getRepo",
  GITHUB_LIST_PULLS: "github:listPulls",
  GITHUB_LIST_ISSUES: "github:listIssues",
  GITHUB_GET_PULL: "github:getPull",
  GITHUB_GET_ISSUE: "github:getIssue",
  GITHUB_MERGE_PULL: "github:mergePull",
  GITHUB_CREATE_COMMENT: "github:createComment",
  GITHUB_SET_ISSUE_STATE: "github:setIssueState",
  GITHUB_CREATE_ISSUE: "github:createIssue",
  GITHUB_CREATE_PULL: "github:createPull",
  GITHUB_LIST_BRANCHES: "github:listBranches",
  GITHUB_SET_TOKEN: "github:setToken",
  GITHUB_VERIFY_TOKEN: "github:verifyToken",
  GITHUB_START_DEVICE_FLOW: "github:startDeviceFlow",
  GITHUB_POLL_DEVICE_FLOW: "github:pollDeviceFlow",
  GITHUB_GENERATE_ISSUE: "github:generateIssue",
  // Integrated terminal (P4 IDE right panel)
  TERMINAL_CREATE: "terminal:create",
  TERMINAL_WRITE: "terminal:write",
  TERMINAL_RESIZE: "terminal:resize",
  TERMINAL_KILL: "terminal:kill",
  TERMINAL_LIST: "terminal:list",
  TERMINAL_RESOLVE_SHELL: "terminal:resolveShell",
  // Terminal sessions (user's own Claude CLI in a PTY)
  TERMINAL_CLI_PROBE: "terminal:cliProbe",
  TERMINAL_CLI_LIST: "terminal:cliList",
  TERMINAL_CLI_CHECK_UPDATES: "terminal:cliCheckUpdates",
  TERMINAL_CLI_INSTALL: "terminal:cliInstall",
  TERMINAL_CLI_UNINSTALL: "terminal:cliUninstall",
  TERMINAL_HISTORY_SAVE: "terminal:saveHistory",
  TERMINAL_HISTORY_LOAD: "terminal:loadHistory",
  TERMINAL_SUGGEST_TITLE: "terminal:suggestTitle",
  TERMINAL_RESOLVE_PATH: "terminal:resolvePath",
  // Embedded browser (WebContentsView + DOM element picker)
  BROWSER_CREATE: "browser:create",
  BROWSER_LOAD_URL: "browser:loadUrl",
  BROWSER_GO_BACK: "browser:goBack",
  BROWSER_GO_FORWARD: "browser:goForward",
  BROWSER_RELOAD: "browser:reload",
  BROWSER_STOP: "browser:stop",
  BROWSER_SET_ZOOM: "browser:setZoom",
  BROWSER_OPEN_DEVTOOLS: "browser:openDevTools",
  BROWSER_FIND_IN_PAGE: "browser:findInPage",
  BROWSER_STOP_FIND_IN_PAGE: "browser:stopFindInPage",
  BROWSER_OPEN_EXTERNAL: "browser:openExternal",
  BROWSER_DETECT_LOCAL_SERVERS: "browser:detectLocalServers",
  BROWSER_SET_BOUNDS: "browser:setBounds",
  BROWSER_SET_PICK_MODE: "browser:setPickMode",
  BROWSER_SYNC_PICK_PINS: "browser:syncPickPins",
  BROWSER_FOCUS_PICK_PIN: "browser:focusPickPin",
  BROWSER_SHOW: "browser:show",
  BROWSER_HIDE: "browser:hide",
  BROWSER_SET_SUPPRESSED: "browser:setSuppressed",
  BROWSER_CLOSE: "browser:close",
  BROWSER_CAPTURE_FRAME: "browser:captureFrame",
  BROWSER_BOOKMARK_ADD: "browser:bookmarkAdd",
  BROWSER_BOOKMARK_REMOVE: "browser:bookmarkRemove",
  BROWSER_SET_DEVICE: "browser:setDevice",
  BROWSER_CLEAR_CACHE: "browser:clearCache",
  // Clear sign-in state (cookies) of the embedded browser — separate from
  // clearCache, which deliberately keeps cookies so users stay signed in.
  BROWSER_CLEAR_COOKIES: "browser:clearCookies",
  // Address history + HTTP Basic Auth (embedded browser)
  BROWSER_HISTORY_REMOVE: "browser:historyRemove",
  BROWSER_HISTORY_CLEAR: "browser:historyClear",
  BROWSER_AUTH_RESPOND: "browser:authRespond",
  // Download bar (embedded browser): open file / reveal in folder
  BROWSER_DOWNLOAD_ACTION: "browser:downloadAction",
  // Real-Chrome relay (mcode-connector extension over loopback WebSocket)
  BROWSER_CHROME_RELAY_STATUS: "browser:chromeRelayStatus",
  BROWSER_CHROME_RELAY_SET_ENABLED: "browser:chromeRelaySetEnabled",
  BROWSER_CHROME_RELAY_RESET_TOKEN: "browser:chromeRelayResetToken",
  // App / runtime info (About panel)
  APP_INFO: "app:info",
  // Auto-update (electron-updater)
  APP_CHECK_FOR_UPDATES: "app:checkForUpdates",
  APP_DOWNLOAD_UPDATE: "app:downloadUpdate",
  APP_QUIT_AND_INSTALL: "app:quitAndInstall",
  // Quit interception: main pushes this when the user closes the window while
  // chat turns are running; renderer answers with app.confirmQuit.
  APP_QUIT_REQUEST: "app:quitRequest",
  APP_CONFIRM_QUIT: "app:confirmQuit",
  APP_WINDOW_MINIMIZE: "app:windowMinimize",
  APP_WINDOW_TOGGLE_MAXIMIZE: "app:windowToggleMaximize",
  APP_WINDOW_CLOSE: "app:windowClose",
  APP_WINDOW_IS_MAXIMIZED: "app:windowIsMaximized",
  APP_PERF_LOG: "app:perfLog",
  // Open a project root in the OS file manager (main refuses non-project paths)
  SHELL_OPEN_PATH: "shell:openPath",
  // Reveal a file/dir inside a project root in the OS file manager (selects it)
  SHELL_SHOW_ITEM_IN_FOLDER: "shell:showItemInFolder",
  // Open a file inside a project root with the OS default application
  SHELL_OPEN_FILE: "shell:openFile",
  // Reveal a chat image in the OS file manager (bytes in, resolved in main)
  SHELL_SHOW_IMAGE_IN_FOLDER: "shell:showImageInFolder",
  // Native multi-file picker (project-external files allowed) for the composer
  DIALOG_PICK_FILES: "dialog:pickFiles",
  // Skill discovery for the composer `/` menu (scans ~/.claude/skills + project)
  SKILLS_LIST: "skills:list",
  // Skill management (settings panel): read / save / delete a single skill
  SKILLS_READ: "skills:read",
  SKILLS_SAVE: "skills:save",
  SKILLS_DELETE: "skills:delete",
  // Skill import (settings panel): scan external tools + copy into ~/.mcode/skills
  SKILLS_SCAN_SOURCES: "skills:scanSources",
  SKILLS_IMPORT: "skills:import",
  // MCP management (settings panel): list / toggle / add / remove / import
  MCP_LIST: "mcp:list",
  MCP_TOGGLE: "mcp:toggle",
  MCP_AUTHORIZE: "mcp:authorize",
  MCP_UNAUTHORIZE: "mcp:unauthorize",
  MCP_SAVE: "mcp:save",
  MCP_REMOVE: "mcp:remove",
  MCP_SCAN_IMPORT: "mcp:scanImport",
  MCP_IMPORT: "mcp:import",
  // Output styles (settings panel): list built-in + user styles
  OUTPUT_STYLE_LIST: "outputStyle:list",
  // Usage stats (settings panel): aggregated token/cost usage over time ranges
  USAGE_STATS: "usage:stats",
  // Language servers (LSP): install/enable/sync/request
  LSP_LIST: "lsp:list",
  LSP_INSTALL: "lsp:install",
  LSP_INSTALL_FROM_FILE: "lsp:installFromFile",
  LSP_UNINSTALL: "lsp:uninstall",
  LSP_TOGGLE: "lsp:toggle",
  LSP_SET_PATH: "lsp:setPath",
  LSP_HEALTH_CHECK: "lsp:healthCheck",
  LSP_PREWARM: "lsp:prewarm",
  LSP_RESTART: "lsp:restart",
  LSP_OPEN_DOC: "lsp:openDocument",
  LSP_CLOSE_DOC: "lsp:closeDocument",
  LSP_DID_CHANGE: "lsp:didChange",
  LSP_DID_SAVE: "lsp:didSave",
  LSP_REQUEST: "lsp:request",
  // Agent runtimes: local CLI probes for the provider picker
  RUNTIMES_CLAUDE_CLI: "runtimes:claudeCli",
  RUNTIMES_PI_CLI: "runtimes:piCli",
  RUNTIMES_CODEX_CLI: "runtimes:codexCli",
  // Plugin Apps v2 (app extensions: themes/syntaxes/panels/customEditors/trusted-worker)
  PLUGIN_APPS_LIST: "pluginApps:list",
  PLUGIN_APPS_GET_DATA_CONTRIBUTIONS: "pluginApps:getDataContributions",
  PLUGIN_APPS_INSTALL_LOCAL: "pluginApps:installLocal",
  PLUGIN_APPS_INSTALL_GIT: "pluginApps:installGit",
  PLUGIN_APPS_INSTALL_MARKETPLACE: "pluginApps:installMarketplace",
  PLUGIN_APPS_APPROVE: "pluginApps:approve",
  PLUGIN_APPS_SET_ENABLED: "pluginApps:setEnabled",
  PLUGIN_APPS_REMOVE: "pluginApps:remove",
  PLUGIN_APPS_DEV_ADD: "pluginApps:devAdd",
  PLUGIN_APPS_DEV_REMOVE: "pluginApps:devRemove",
  PLUGIN_APPS_DISCOVER_IN_PROJECT: "pluginApps:discoverInProject",
  PLUGIN_APPS_CATALOG_LIST: "pluginApps:catalogList",
  PLUGIN_APPS_CATALOG_INSTALL: "pluginApps:catalogInstall",
  PLUGIN_APPS_GET_SETTINGS: "pluginApps:getSettings",
  PLUGIN_APPS_SET_SETTINGS: "pluginApps:setSettings",
  PLUGIN_APPS_REGISTER_FRAME: "pluginApps:registerFrame",
  PLUGIN_APPS_EDITOR_OPEN: "pluginApps:editorOpen",
  PLUGIN_APPS_EDITOR_CLOSE: "pluginApps:editorClose",
  PLUGIN_APPS_EDITOR_FLUSH: "pluginApps:editorFlush",
  PLUGIN_APPS_EDITOR_SAVE: "pluginApps:editorSave",
  PLUGIN_APPS_EDITOR_RELOAD: "pluginApps:editorReload",
  PLUGIN_APPS_WORKER_ACTION: "pluginApps:workerAction",
  PLUGIN_APPS_RESYNC: "pluginApps:resync",
  PLUGIN_APPS_UPDATE: "pluginApps:update",
  PLUGIN_APPS_CHECK_UPDATES: "pluginApps:checkUpdates",
  PLUGIN_APPS_LIST_MENTIONS: "pluginApps:listMentions",
  PLUGIN_APPS_SEARCH_MENTION: "pluginApps:searchMention",
  PLUGIN_APPS_RESOLVE_MENTION: "pluginApps:resolveMention",
  PLUGIN_APPS_EVENT: "pluginApps:event",
  // Internal guest-webview ↔ main Host API bridge channels (not exposed on main window.api)
  PLUGIN_HOST_CALL: "pluginHost:call",
  PLUGIN_HOST_EVENT: "pluginHost:event",
  PLUGIN_HOST_LOG: "pluginHost:log",
  // Mobile companion (LAN pairing + device management) — invoke/handle (RPC).
  MOBILE_START_PAIRING: "mobile:startPairing",
  MOBILE_GET_PAIRING: "mobile:getPairing",
  MOBILE_CANCEL_PAIRING: "mobile:cancelPairing",
  MOBILE_LIST_DEVICES: "mobile:listDevices",
  MOBILE_REVOKE_DEVICE: "mobile:revokeDevice",
  MOBILE_GET_STATUS: "mobile:getStatus",
  MOBILE_SET_HOST_NAME: "mobile:setHostName",
  MOBILE_GET_ACTIVE_COUNT: "mobile:getActiveCount",
  // Remote hosts (connect this desktop to another Mcode computer in a separate window).
  REMOTE_HOSTS_LIST: "remoteHosts:list",
  REMOTE_HOSTS_DISCOVER: "remoteHosts:discover",
  REMOTE_HOSTS_PROBE: "remoteHosts:probe",
  REMOTE_HOSTS_PAIR: "remoteHosts:pair",
  REMOTE_HOSTS_RENAME: "remoteHosts:rename",
  REMOTE_HOSTS_REMOVE: "remoteHosts:remove",
  REMOTE_HOSTS_OPEN_WINDOW: "remoteHosts:openWindow",
  REMOTE_HOSTS_LIST_OPEN: "remoteHosts:listOpen",
  // Relay (SSH-based remote access) — invoke/handle (RPC).
  RELAY_SAVE_CONFIG: "relay:saveConfig",
  RELAY_GET_CONFIG: "relay:getConfig",
  RELAY_CONNECT: "relay:connect",
  RELAY_DISCONNECT: "relay:disconnect",
  RELAY_STATUS: "relay:status",
  // Relay push events (main → renderer).
  RELAY_EVENT: "relay:event",
  // Automations (scheduled tasks) — invoke/handle (RPC).
  AUTOMATION_LIST: "automation:list",
  AUTOMATION_SAVE: "automation:save",
  AUTOMATION_DELETE: "automation:delete",
  AUTOMATION_RESTORE: "automation:restore",
  AUTOMATION_SET_ENABLED: "automation:setEnabled",
  AUTOMATION_RUN_NOW: "automation:runNow",
  AUTOMATION_PARSE_INTENT: "automation:parseIntent",
  // Automation push events (main → renderer): a task row changed.
  AUTOMATION_EVENT: "automation:event",
  // Desktop computer-use (mcode-desktop / cua-driver)
  DESKTOP_STATUS: "desktop:status",
  DESKTOP_CHECK_UPDATE: "desktop:checkUpdate",
  DESKTOP_INSTALL: "desktop:install",
  DESKTOP_INSTALL_LOCAL: "desktop:installLocal",
  DESKTOP_UNINSTALL: "desktop:uninstall",
  DESKTOP_ROLLBACK: "desktop:rollback",
  DESKTOP_TRUSTED_APPS_LIST: "desktop:trustedAppsList",
  DESKTOP_TRUSTED_APPS_SAVE: "desktop:trustedAppsSave",
  DESKTOP_EMERGENCY_STOP: "desktop:emergencyStop",
  DESKTOP_RESUME: "desktop:resume",
  DESKTOP_EVENT: "desktop:event",
  // Bots (persistent local AI coordinators)
  BOT_LIST: "bot:list",
  BOT_GET: "bot:get",
  BOT_TEMPLATES: "bot:templates",
  BOT_CREATE: "bot:create",
  BOT_UPDATE: "bot:update",
  BOT_DELETE: "bot:delete",
  BOT_PIN: "bot:pin",
  BOT_REORDER: "bot:reorder",
  BOT_READ_HOME_FILES: "bot:readHomeFiles",
  BOT_SAVE_HOME_FILE: "bot:saveHomeFile",
  BOT_RESTORE_MEMORY: "bot:restoreMemory",
  BOT_OPEN_HOME_CHAT: "bot:openHomeChat",
  BOT_BOOTSTRAP_SOUL: "bot:bootstrapSoul",
  BOT_START_CHAT: "bot:startChat",
  BOT_LIST_SESSIONS: "bot:listSessions",
  BOT_ITEMS_LIST: "bot:itemsList",
  BOT_ITEMS_COUNTS: "bot:itemsCounts",
  BOT_ITEMS_SUMMARIES: "bot:itemsSummaries",
  BOT_ITEM_ANSWER: "bot:itemAnswer",
  BOT_ITEM_SET_STATUS: "bot:itemSetStatus",
  BOT_ITEM_DELETE: "bot:itemDelete",
  BOT_WORKER_STOP: "bot:workerStop",
  BOT_DELEGATION_STOP: "bot:delegationStop",
  BOT_RESET_CONTEXT: "bot:resetContext",
  BOT_SWITCH_SESSION_PROVIDER: "bot:switchSessionProvider",
  BOT_GET_MEMORY_SNAPSHOT: "bot:getMemorySnapshot",
  BOT_READ_MEMORY_TOPIC: "bot:readMemoryTopic",
  BOT_SAVE_MEMORY_TOPIC: "bot:saveMemoryTopic",
  BOT_LIST_BLOCKLIST: "bot:listBlocklist",
  BOT_REMOVE_BLOCKLIST: "bot:removeBlocklist",
  BOT_LIST_SKILLS: "bot:listSkills",
  BOT_LIST_GUARD_AUDIT: "bot:listGuardAudit",
  BOT_PREVIEW_CONTEXT: "bot:previewContext",
  BOT_LIST_DELEGATIONS: "bot:listDelegations",
  BOT_LIST_CHANNELS: "bot:listChannels",
  BOT_SAVE_CHANNEL: "bot:saveChannel",
  BOT_DELETE_CHANNEL: "bot:deleteChannel",
  BOT_TOGGLE_CHANNEL: "bot:toggleChannel",
  BOT_RECONNECT_CHANNEL: "bot:reconnectChannel",
  BOT_TEST_CHANNEL: "bot:testChannel",
  BOT_CREATE_CHANNEL_PAIR_CODE: "bot:createChannelPairCode",
  BOT_ADD_MEMBER: "bot:addMember",
  BOT_REMOVE_MEMBER: "bot:removeMember",
  BOT_LIST_ROUTINES: "bot:listRoutines",
  BOT_UPSERT_ROUTINE: "bot:upsertRoutine",
  BOT_TOGGLE_ROUTINE: "bot:toggleRoutine",
  BOT_RUN_ROUTINE_NOW: "bot:runRoutineNow",
  BOT_DELETE_ROUTINE: "bot:deleteRoutine",
  BOT_CONFIGURE_BUILTIN_LOOP: "bot:configureBuiltinLoop",
  BOT_RUN_BUILTIN_LOOP_NOW: "bot:runBuiltinLoopNow",
  BOT_EVENT: "bot:event",
  // send/on (push events)
  CLAUDE_EVENT: "claude:event",
  SESSION_TITLE_UPDATED: "session:titleUpdated",
  TERMINAL_DATA: "terminal:data",
  TERMINAL_EXIT: "terminal:exit",
  LSP_EVENT: "lsp:event",
  BROWSER_EVENT: "browser:event",
  THEME_CHANGED: "theme:changed",
  UPDATE_AVAILABLE: "update:available",
  UPDATE_DOWNLOAD_PROGRESS: "update:downloadProgress",
  UPDATE_DOWNLOADED: "update:downloaded",
  WINDOW_FOCUS_CHANGED: "window:focusChanged",
  WINDOW_MAXIMIZED_CHANGED: "window:maximizedChanged",
} as const;

export type IpcChannel = (typeof IPC)[keyof typeof IPC];
