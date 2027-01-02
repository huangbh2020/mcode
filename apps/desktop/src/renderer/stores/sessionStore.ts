import { create } from "zustand";
import { BOT_HOME_PROJECT_ID } from "@contracts/bot";
import type { Project, Session, MessageRecord, SessionTodoItem, SessionPlanDraft, SessionBookmark } from "@contracts/session";
import {
  AUTOMATION_SESSION_PROTECTED_PREFIX,
  type Automation,
  type AutomationPluginRef,
  type AutomationSchedule,
} from "@contracts/automation";
import type { AutomationWebhookConfig } from "@contracts/webhook";
import { describeSchedule } from "@renderer/components/automation/automationFormat.js";
import type { AutomationSaveInput } from "@contracts/ipc";
import type {
  RuntimeEvent,
  PermissionMode,
  EffortLevel,
  AskUserQuestionItem,
  ApprovalRequestEvent,
  PlanApprovalRequestEvent,
  PlanUpdateEvent,
  SubagentSnapshot,
  SubagentTranscriptBlock,
  BashTaskSnapshot,
  BotWorkerCardPayload,
  BotDelegationCardPayload,
  ServiceSnapshot,
  ContextSnapshot,
  TurnReplyQuote,
  TurnUsageRecord,
  SessionListEntry,
  RevisionScope,
} from "@contracts/runtime";
import type { TurnFileEntry } from "@renderer/lib/turnFiles.js";
import type { ContentTag } from "@renderer/lib/contentTag.js";
import {
  createMdAnnotation,
  parseMdAnnotationsMap,
  type MdAnnotation,
  type MdAnnotationStatus,
  type SelectionAnchor,
} from "@renderer/lib/mdAnnotations.js";
import {
  createBrowserElementAnnotation,
  type BrowserElementAnnotation,
} from "@renderer/lib/browserAnnotations.js";
import { isValidSnapshot } from "@renderer/lib/contextWindow.js";
import { getLastCursor, type NavEntry } from "@renderer/lib/editorNav.js";
import { disposeModel, getDisplayedPath, getLatestContent, updateBaseline } from "@renderer/lib/editorModelCache.js";
import {
  CLAUDE_CLI_CONFIG_ID,
  CLAUDE_CLI_DEFAULT_MODEL,
  type ClaudeCliModelConfig,
  type ClaudeMenuRoleKey,
  type CustomModelPublic,
} from "@contracts/customModel";
import type { PiThinkingLevelMap } from "@contracts/piModel";
import {
  StreamRateTracker,
  STREAM_RATE_PUBLISH_INTERVAL_MS,
  STREAM_RATE_STALE_MS,
  type StreamRateSnapshot,
} from "@contracts/streamRate";
import { resolveEffortLevels, coerceEffortValue } from "@renderer/lib/thinkingLevels.js";
import { mergeRememberedEntry } from "@renderer/lib/composerMemory.js";
import { api, isWebTransport } from "@renderer/lib/api.js";
import { isElectron } from "@renderer/lib/platform.js";
import { normWorktreeKey } from "@renderer/lib/worktree.js";
import { translate } from "@renderer/lib/i18n/core.js";
import { DEFAULT_GESTURE_SETTINGS } from "@renderer/lib/gestures.js";
import { DEFAULT_QUICK_REPLIES_CONFIG, parseQuickRepliesConfig } from "@renderer/lib/quickReplies.js";
import {
  DEFAULT_EDITOR_THEME_CHOICE,
  parseEditorThemeChoice,
  setPluginEditorThemes,
  setPluginSyntaxes,
  type EditorThemeChoice,
  type EditorThemeId,
} from "@renderer/lib/editorThemes.js";
import {
  DEFAULT_TERMINAL_THEME_ID,
  setPluginTerminalThemes,
} from "@renderer/lib/terminalThemes.js";

/** Retained raw `ui.editorTheme` setting so plugin editor themes restore cleanly
 *  once `reloadPluginApps` finishes after first-paint hydration. */
let lastRawEditorThemeSetting: string | null = null;
let pluginAppsEventSubscribed = false;

function parsePluginPanelPlacements(
  raw: string | null | undefined,
): Record<string, PluginAppPanelPlacement> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, PluginAppPanelPlacement> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v === "sidebar" || v === "mainTab") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function persistPluginPanelPlacements(next: Record<string, PluginAppPanelPlacement>): void {
  void api.setting
    .set({
      key: PLUGIN_APPS_PANEL_PLACEMENTS_SETTING_KEY,
      value: JSON.stringify(next),
    })
    .catch((err) => {
      console.error("persist pluginApps.panelPlacements failed:", err);
    });
}

function resolveSidebarRightPanelAfterMovingToMain(
  s: {
    pluginApps: PluginAppInfo[];
    rightPanelTab: RightPanelGlobalTab;
    activeRightPluginPanelKey: string | null;
    rightPanelRailConfig: RightPanelRailConfig;
    terminalPosition: TerminalPosition;
  },
  openTabs: string[],
  movedTabKey: string,
): {
  rightPanelTab?: RightPanelGlobalTab;
  activeRightPluginPanelKey?: string | null;
} {
  const openSet = new Set(openTabs);
  const sidebarPluginKeys: string[] = [];
  for (const p of s.pluginApps) {
    if (!p.enabled) continue;
    for (const panel of p.panels) {
      const tk = makePluginPanelTabKey(p.key, panel.id);
      if (!openSet.has(tk)) sidebarPluginKeys.push(tk);
    }
  }
  const hidden = new Set(s.rightPanelRailConfig.hiddenIds);
  const visiblePluginKeys = sidebarPluginKeys.filter((k) => !hidden.has(k));
  const visiblePluginSet = new Set(visiblePluginKeys);
  const orderedVisiblePlugin =
    s.rightPanelRailConfig.pinnedOrder.find((id) => visiblePluginSet.has(id)) ??
    visiblePluginKeys[0] ??
    null;

  const wasShowingMoved =
    s.rightPanelTab === "plugins" &&
    (s.activeRightPluginPanelKey === movedTabKey ||
      !s.activeRightPluginPanelKey ||
      openSet.has(s.activeRightPluginPanelKey));

  if (!wasShowingMoved) {
    if (s.activeRightPluginPanelKey === movedTabKey) {
      return { activeRightPluginPanelKey: orderedVisiblePlugin ?? sidebarPluginKeys[0] ?? null };
    }
    return {};
  }

  if (orderedVisiblePlugin) {
    return { activeRightPluginPanelKey: orderedVisiblePlugin };
  }

  const isCoreAvailable = (id: string): id is RightPanelGlobalTab =>
    id === "files" ||
    id === "git" ||
    id === "browser" ||
    (id === "terminal" && s.terminalPosition !== "bottom");
  const fallbackCore: RightPanelGlobalTab =
    (s.rightPanelRailConfig.pinnedOrder.find(
      (id) => !hidden.has(id) && isCoreAvailable(id),
    ) as RightPanelGlobalTab | undefined) ??
    (!hidden.has("files")
      ? "files"
      : !hidden.has("git")
        ? "git"
        : !hidden.has("browser")
          ? "browser"
          : "files");

  return {
    rightPanelTab: fallbackCore,
    activeRightPluginPanelKey: sidebarPluginKeys[0] ?? null,
  };
}
import { sanitizeFontFamily } from "@renderer/lib/theme.js";
import {
  TABS_FILE_PREVIEW_PLACEMENT_SETTING_KEY,
  TAB_BAR_MULTI_ROW_SETTING_KEY,
  FILE_TREE_HIDDEN_SETTING_KEY,
  INLINE_FILE_MENTION_SETTING_KEY,
  LEFTBAR_MODE_SETTING_KEY,
  LEFTBAR_EXPANDED_PROJECTS_SETTING_KEY,
  LEFTBAR_EXPANDED_WORKTREES_SETTING_KEY,
  LEFTBAR_ARCHIVED_OPEN_SETTING_KEY,
  LEFTBAR_COLLAPSED_GROUPS_SETTING_KEY,
  LEFTBAR_PINNED_SESSIONS_OPEN_SETTING_KEY,
  LEFTBAR_PINNED_PROJECTS_OPEN_SETTING_KEY,
  THEME_STYLE_SETTING_KEY,
  SKETCH_PALETTE_SETTING_KEY,
  UI_FONT_FAMILY_SETTING_KEY,
  UI_LOCALE_SETTING_KEY,
  UI_QUICK_REPLIES_SETTING_KEY,
  type QuickRepliesConfig,
  DEFAULT_PROVIDER_ID,
  UI_CHAT_FONT_SIZE_SETTING_KEY,
  UI_RIGHT_PANEL_FONT_SIZE_SETTING_KEY,
  UI_PASTE_TAG_THRESHOLD_CHARS_SETTING_KEY,
  PASTE_PLAIN_TEXT_SETTING_KEY,
  UI_USER_MSG_COLOR_SETTING_KEY,
  UI_ACCENT_COLOR_SETTING_KEY,
  UI_RIGHT_PANEL_TAB_SETTING_KEY,
  UI_RIGHT_PANEL_RAIL_CONFIG_SETTING_KEY,
  RightPanelRailConfigSchema,
  DEFAULT_RIGHT_PANEL_RAIL_CONFIG,
  type RightPanelRailConfig,
  UI_SETTINGS_SECTION_SETTING_KEY,
  UI_VOICE_LANG_SETTING_KEY,
  UI_VOICE_ENGINE_SETTING_KEY,
  UI_VOICE_MIC_PERMISSION_SETTING_KEY,
  UI_VOICE_MODEL_DIR_SETTING_KEY,
  UI_IDE_OPEN_FILES_SETTING_KEY,
  UI_IDE_ACTIVE_FILE_SETTING_KEY,
  UI_IDE_EXPANDED_DIRS_SETTING_KEY,
  UI_IDE_MD_ANNOTATIONS_SETTING_KEY,
  UI_IDE_EDITOR_MODE_SETTING_KEY,
  UI_GIT_DIFF_OPEN_MODE_SETTING_KEY,
  UI_DIFF_SHOW_LINE_NUMBERS_SETTING_KEY,
  UI_COMMIT_GEN_MODEL_SETTING_KEY,
  UI_COMMIT_GEN_PROMPT_SETTING_KEY,
  UI_CONFLICT_RESOLVE_MODEL_SETTING_KEY,
  UI_COMPOSER_MODEL_SETTING_KEY,
  UI_TITLE_GEN_ENABLED_SETTING_KEY,
  UI_TITLE_GEN_MODEL_SETTING_KEY,
  AGENT_OUTPUT_STYLE_SETTING_KEY,
  UI_GIT_COLLAPSED_REPOS_SETTING_KEY,
  UI_CUSTOM_COMMANDS_BY_PROJECT_SETTING_KEY,
  UI_PANE_WIDTHS_SETTING_KEY,
  UI_PROJECT_VIEW_SETTING_KEY,
  UI_PROJECT_GROUPS_SETTING_KEY,
  UI_LAST_PROJECT_SETTING_KEY,
  UI_LAST_SESSION_SETTING_KEY,
  UI_STREAM_SCOPE_SETTING_KEY,
  UI_STREAM_COLLAPSED_PROJECTS_SETTING_KEY,
  UI_STREAM_RECENT_PROJECTS_SETTING_KEY,
  UI_SHORTCUTS_SETTING_KEY,
  UI_GESTURES_SETTING_KEY,
  UI_CHAT_DENSITY_SETTING_KEY,
  UI_EDITOR_THEME_SETTING_KEY,
  UI_TERMINAL_THEME_SETTING_KEY,
  PLUGIN_APPS_PANEL_PLACEMENTS_SETTING_KEY,
  makePluginPanelTabKey,
  parsePluginPanelTabKey,
  type PluginAppInfo,
  type PluginAppLogEntry,
  type PluginAppPanelPlacement,
  type PluginMentionRef,
  AUTO_ARCHIVE_SETTING_KEY,
  AUTOMATION_CONFIRMED_PROPOSALS_SETTING_KEY,
  DEFAULT_AUTO_ARCHIVE_CONFIG,
  parseAutoArchiveConfig,
  SESSION_WORKTREE_DEFAULT_SETTING_KEY,
  WORKTREE_NAMES_SETTING_KEY,
  PROJECT_COLORS_SETTING_KEY,
  ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY,
  TERMINAL_POSITION_SETTING_KEY,
  TERMINAL_CLI_ENABLED_SETTING_KEY,
  type TerminalPosition,
  ShortcutBindingsSchema,
  GestureSettingsSchema,
  type AutoArchiveConfig,
  type DisplayMode,
  type TabsFilePreviewPlacement,
  type LeftBarMode,
  type Locale,
  type VoiceEngine,
  type GestureSettings,
  type GestureSequence,
  type ChatDensity,
  type ProjectView,
  type GitWorktreeInfo,
  type ProjectGroupsMeta,
  type ProjectGroupMeta,
  type RightPanelGlobalTab,
  type IdeEditorMode,
  type GitDiffOpenMode,
  type FileViewMode,
  type CustomCommand,
  type SkillInfo,
  type ProviderInfo,
  type ShortcutBindings,
  type Accelerator,
  type LspLanguageState,
  type LspStateChangedPayload,
  type RuntimeAgentId,
  type RuntimeAgentState,
  type RuntimeProgressPayload,
  type PickedElement,
  BROWSER_SEARCH_ENGINE_SETTING_KEY,
  BROWSER_RESTORE_TABS_SETTING_KEY,
  BROWSER_SAVED_TABS_SETTING_KEY,
  type BrowserAuthRequest,
  type BrowserConsoleErrorPayload,
  type BrowserDownloadProgress,
  type BrowserLoadFailedPayload,
  type BrowserSearchEngine,
  type BrowserDevicePreset,
  type BrowserOrientation,
  type BrowserPickBehavior,
  type OpenCodeModelOption,
  type AntigravityModelOption,
  type AntigravityAccountPublic,
} from "@contracts/ipc";
import type { ThemeStyle, SketchPalette } from "@contracts/theme";
import { isEphemeralWorkspaceBucketKey } from "@renderer/lib/botFileWorkspaces.js";

/** Session-scoped right-panel tabs. Unlike the global rail tabs (files/git/
 *  orch — one active value for the whole app, persisted), these are opened
 *  per session via the rail's "+" menu: every session remembers its own open
 *  set + which of them is active, so they "follow the session" across
 *  switches. The browser panel joins this layer too — only its VISIBILITY is
 *  per-session; the tab list / WebContentsViews behind it stay global. NOT
 *  persisted — resets on restart. */
export type SessionRightPanelTabId = "turns" | "sidechat" | "browser" | "sched" | "github" | "bot";

/** One browser tab, shared across the sidebar and overlay containers. `id` is
 *  renderer-local; `browserId` is the main-process view id. All
 *  navigation/loading/pick state is per-tab. Lives in the store (not component
 *  state) so the sidebar and overlay containers can swap without losing tabs. */
export interface BrowserConsoleLogEntry extends BrowserConsoleErrorPayload {
  id: string;
}

export interface BrowserDownloadState {
  downloadId: string;
  filename: string;
  path: string;
  state: BrowserDownloadProgress["state"];
  receivedBytes: number;
  totalBytes: number;
}

export interface ClosedBrowserTabEntry {
  url: string;
  title: string;
}

export interface BrowserTab {
  id: string;
  browserId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  pickMode: boolean;
  /** Device emulation preset (desktop = full width, mobile = narrow). */
  device: BrowserDevicePreset;
  /** Custom viewport width — set when device === "custom". */
  customWidth?: number;
  /** Custom viewport height — set when device === "custom". */
  customHeight?: number;
  /** Screen orientation (portrait/landscape). "landscape" swaps width/height
   *  when emulating. Defaults to "portrait" when absent. */
  orientation?: BrowserOrientation;
  /** Page favicon URL pushed by page-favicon-updated. */
  favicon?: string;
  /** Current page zoom factor (default 1 = 100%). */
  zoomFactor?: number;
  /** Last main-frame load failure (cleared on next navigation/load). */
  loadError?: BrowserLoadFailedPayload | null;
  /** True after render-process-gone until user reloads/navigates. */
  crashed?: boolean;
  /** Recent console errors & warnings captured from the page (capped). */
  consoleErrors?: BrowserConsoleLogEntry[];
  /** True for tabs restored from persistence before their WebContentsView has
   *  been spawned (created lazily when the user activates the tab). */
  lazy?: boolean;
}
import type { BuiltinModelOption, UserInputAnswers } from "@contracts/provider";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { reportPerfMark } from "@renderer/lib/perfMonitor.js";
import { useAntigravityUsageStore } from "@renderer/stores/antigravityUsageStore.js";

/** Toast push for orchestration flows (outside ingestEvent's session-gated
 *  helper). Always shown — orchestration toasts concern runs, not a
 *  particular chat the user may be looking at. */
function pushToastLite(kind: "info" | "warning" | "error", title: string, body?: string): void {
  useToastStore.getState().push({ kind, title, body });
}

/** Per-launch latch for the runtime-update reminder (see reloadRuntimes):
 *  the prompt must fire once at startup hydration, not again on every
 *  re-list (install done/error events and ProviderDropdown both re-run
 *  reloadRuntimes). Dismissing the dialog means "not again until the next
 *  app launch". */
let runtimeUpdatePromptShown = false;

/** True for `.md` / `.markdown` files - used to default the editor into preview
 *  mode on first open. Kept here (not in lib/path) because it's a content-type
 *  decision, not a pure path operation. */
function isMarkdownPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown");
}

/** True for image files the editor previews as a data-URL `<img>` (via
 *  `file:readBinary`). Mirrors `isImage()` in FileEditor.tsx - kept here so
 *  `openFileInIde` can default images into preview mode without importing
 *  the component. SVG is text but renders as an image, so it's included. */
function isImagePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return [
    ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp",
    ".svg", ".tif", ".tiff", ".avif",
  ].some((ext) => lower.endsWith(ext));
}

/** True for video files the editor plays via the guarded `app-resource://`
 *  streaming protocol. Mirrors `isVideo()` in FileEditor.tsx — keep the
 *  extension lists in sync. */
function isVideoPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return [
    ".mp4", ".m4v", ".webm", ".mov", ".mkv", ".ogv", ".avi",
  ].some((ext) => lower.endsWith(ext));
}

/** True for PDF files the editor renders with pdf.js (PdfPreviewPane).
 *  Mirrors `isPdf()` in FileEditor.tsx — keep in sync. */
function isPdfPath(filePath: string): boolean {
  return filePath.toLowerCase().endsWith(".pdf");
}

/** True for binary file types the editor can neither edit nor preview (Office
 *  docs, archives, binaries, audio, fonts). Mirrors `isUnsupported()`
 *  in FileEditor.tsx. These default to preview mode so the user sees the
 *  "can't preview" notice instead of garbled Monaco content. */
function isUnsupportedPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return [
    ".doc", ".docx", ".rtf", ".xls", ".xlsx", ".ppt", ".pptx",
    ".odt", ".ods", ".odp",
    ".zip", ".gz", ".tar", ".tgz", ".rar", ".7z", ".bz2", ".xz",
    ".exe", ".dll", ".so", ".dylib", ".bin", ".class", ".jar", ".wasm",
    ".mp3", ".ogg", ".flac", ".wav", ".m4a",
    ".db", ".sqlite", ".sqlite3",
    ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ].some((ext) => lower.endsWith(ext));
}

/* ───────────────────── editor navigation history ───────────────────── */
/* Alt+← / Alt+→ back/forward across editor jumps (goto-definition, file
 * switches). The stacks live in store state (per project, ephemeral); the
 * helpers below are shared by the actions. */

/** Max entries per stack (matches VS Code's navigation-history cap). */
const NAV_HISTORY_CAP = 50;

/** True when two history entries point at the same spot (path + 1-based
 *  line/column). Used to dedup consecutive pushes and to skip snapshotting a
 *  "current" location that equals the reveal target. */
function sameNavEntry(a: NavEntry, b: NavEntry): boolean {
  return a.filePath === b.filePath && a.line === b.line && a.column === b.column;
}

/** True while a navigateBack/navigateForward reveal is running. openFileInIde
 *  and setIdeActiveFile record the outgoing location into the back stack on
 *  user-initiated navigation; a history-driven reveal must NOT record (the
 *  history actions manage both stacks themselves). Set/cleared synchronously
 *  around the openFileInIde call. */
let navHistoryRevealing = false;

/** Whether a browser container is currently on screen — i.e. the user can see
 *  the embedded WebContentsViews right now. True when the PC-fullscreen
 *  overlay is open, or the right panel is open with the browser tab showing
 *  (a session-scoped tab shadows the global one — same effective-tab rule
 *  RightPanel uses for rendering). False while the settings / sched overlay
 *  is up: the OS-level view hides under those, so nothing is watchable.
 *  Mirrors BrowserPanel's local `isActive` computation — keep the two in
 *  sync. Consumers: markAgentBrowsing (attention-dot gating) and App.tsx's
 *  global tabOpened fallback (adopt only when no container is subscribed). */
export function browserContainerActive(s: {
  browserPanelOpen: boolean;
  rightOpen: boolean;
  rightPeekOpen?: boolean;
  rightPanelTab: string;
  activeSessionId: string | null;
  sessionRightTabsBySession: Record<string, { active: string | null }>;
  settingsOpen: boolean;
  schedPageOpen: boolean;
}): boolean {
  if (s.settingsOpen || s.schedPageOpen) return false;
  if (s.browserPanelOpen) return true;
  const sess = s.activeSessionId ? s.sessionRightTabsBySession[s.activeSessionId] : undefined;
  const effTab = sess?.active ?? s.rightPanelTab;
  return (s.rightOpen || Boolean(s.rightPeekOpen)) && effTab === "browser";
}

function normProjectPathKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function resolveProjectIdByPath(
  projects: ReadonlyArray<{ id: string; path: string }>,
  projectPath?: string,
): string | null {
  if (!projectPath || !projectPath.trim()) return null;
  const target = normProjectPathKey(projectPath);
  return projects.find((p) => normProjectPathKey(p.path) === target)?.id ?? null;
}

function isOnlyBlankStartTabs(tabs: ReadonlyArray<BrowserTab> | undefined): boolean {
  return !tabs || tabs.length === 0 || tabs.every((t) => !t.browserId && !t.url);
}

/** Pure state patch that swaps the active browser tab strip (`browserTabs` /
 *  `browserActiveTabId` / `browserTabCount`) when `activeProjectId` transitions
 *  to `nextProjectId`. Must be applied on EVERY project-switching path so
 *  different projects always see only their own opened browser pages. */
function projectBrowserSwitchPatch(
  s: Pick<
    SessionState,
    | "activeProjectId"
    | "browserTabs"
    | "browserActiveTabId"
    | "browserTabsByProject"
    | "browserActiveTabIdByProject"
  >,
  nextProjectId: string | null,
): Partial<SessionState> {
  if (s.activeProjectId === nextProjectId) return {};
  let nextTabsByProject = s.browserTabsByProject;
  const outgoingTab = s.browserActiveTabId
    ? s.browserTabs.find((t) => t.id === s.browserActiveTabId)
    : undefined;
  if (s.activeProjectId) {
    if (outgoingTab?.pickMode) {
      nextTabsByProject = {
        ...s.browserTabsByProject,
        [s.activeProjectId]: s.browserTabs.map((t) =>
          t.id === outgoingTab.id ? { ...t, pickMode: false } : t,
        ),
      };
    } else if (!(s.activeProjectId in s.browserTabsByProject) && s.browserTabs.length > 0) {
      nextTabsByProject = {
        ...s.browserTabsByProject,
        [s.activeProjectId]: s.browserTabs,
      };
    }
  }
  const nextTabs = nextProjectId ? (nextTabsByProject[nextProjectId] ?? []) : [];
  const storedActiveId = nextProjectId ? s.browserActiveTabIdByProject[nextProjectId] : undefined;
  const nextActiveId =
    storedActiveId && nextTabs.some((t) => t.id === storedActiveId)
      ? storedActiveId
      : (nextTabs[0]?.id ?? null);
  return {
    ...(nextTabsByProject !== s.browserTabsByProject ? { browserTabsByProject: nextTabsByProject } : {}),
    browserTabs: nextTabs,
    browserActiveTabId: nextActiveId,
    browserTabCount: nextTabs.length,
    pendingBrowserUrl: null,
  };
}

/** Snapshot the ACTIVE project's current location (active file + its
 *  last-known cursor) as a history entry, or null when no file is active.
 *  The cursor comes from lib/editorNav (module state, see its docs). A
 *  pending not-yet-consumed reveal targeting the active file wins: during a
 *  rapid Alt+← Alt+← sequence the EditPane hasn't mounted/consumed the first
 *  reveal yet, and that reveal target is the location being left. */
function currentNavEntryFor(get: () => SessionState, bucketKey?: string): NavEntry | null {
  const pid = bucketKey ?? get().activeProjectId;
  if (!pid) return null;
  const file = get().ideActiveFileByProject[pid] ?? null;
  if (!file) return null;
  const pending = get().idePendingReveal;
  if (pending && pending.filePath === file) {
    return { filePath: file, line: pending.line, column: pending.column };
  }
  const cursor = getLastCursor(file) ?? { line: 1, column: 1 };
  return { filePath: file, ...cursor };
}

/** Whether `sid`'s chat counts as "on screen" for unread-badge / toast
 *  gating in ingestEvent: non-active sessions are never on screen; the
 *  active one is — UNLESS the unified center bar (not in wide-panel mode
 *  where the chat column still shows) has handed the center to the editor,
 *  hiding the active session's pane behind it. In that state noteworthy
 *  events (turn done / approval needed) must badge and toast again, or
 *  they'd be silently missed. Split-view members are ALL visibly mounted
 *  while their per-tab group owns the center (the active tab's group) — a
 *  group of an INACTIVE tab is not visible and its members still
 *  badge/toast. */
/** Exported for ChatPane's cold-eviction self-heal effect: a pane that
 *  re-appears without an activation action (editor-focus overlay exit,
 *  split-grid re-show) must re-fetch if its transcript was evicted while it
 *  was hidden. Boolean result → stable Zustand selector. */
export function isSessionChatOnScreen(
  sid: string,
  s: Pick<SessionState, "activeSessionId" | "activeSplitRootId" | "openTabs" | "tabsFilePreviewPlacement" | "centerTabFocus" | "widePanelOpen" | "splitGroupsBySession">,
): boolean {
  if (s.activeSessionId) {
    const group = activeTabsModeSplitGroup(s);
    if (group) {
      if (!group.includes(sid)) return false;
      // The grid only shows while the chat owns the center — when a file
      // open handed the center to the editor in full-center mode
      // (`centerTabFocus === "editor"`), the members are hidden again and must
      // badge/toast normally. In `center-split` mode the chat stays visible
      // side-by-side on the left half.
      return !(
        s.tabsFilePreviewPlacement === "center" &&
        s.centerTabFocus === "editor" &&
        !s.widePanelOpen
      );
    }
  }
  if (sid !== s.activeSessionId) return false;
  return !(
    s.tabsFilePreviewPlacement === "center" &&
    s.centerTabFocus === "editor" &&
    !s.widePanelOpen
  );
}

/** True when the full-center file/plan editor covers the active session's chat
 *  pane, so the session has lost center focus and clicking the titlebar
 *  session chip/tab returns to chat. */
export function isCenterEditorFocused(
  s: Pick<
    SessionState,
    | "widePanelOpen"
    | "tabsFilePreviewPlacement"
    | "centerTabFocus"
    | "activeProjectId"
    | "ideActiveFileByProject"
    | "activeSessionId"
    | "planTabActiveBySession"
    | "activePluginPanelTab"
  >,
  bucketKeyOverride?: string | null,
): boolean {
  if (s.widePanelOpen || s.tabsFilePreviewPlacement === "center-split") return false;
  if (s.centerTabFocus !== "editor") return false;
  if (s.activePluginPanelTab) return true;
  const pid = bucketKeyOverride ?? s.activeProjectId;
  const activeFile = pid
    ? s.ideActiveFileByProject[pid] ?? null
    : null;
  const planTabActive = s.activeSessionId
    ? s.planTabActiveBySession[s.activeSessionId] ?? false
    : false;
  return (!!activeFile && s.tabsFilePreviewPlacement !== "sidebar") || planTabActive;
}

/** The split group currently owning the tabs-mode center: resolved from the
 *  active split root (when valid) or the focused session's own tab/group.
 *  Undefined when nothing is split or the focused session has no group. */
function activeTabsModeSplitGroup(
  s: Pick<SessionState, "activeSessionId" | "activeSplitRootId" | "openTabs" | "splitGroupsBySession">,
): string[] | undefined {
  const root = activeTabsModeSplitRoot(s);
  return root ? s.splitGroupsBySession[root] : undefined;
}

/** The tab (root session id) whose content a tabs-mode split gesture or
 *  center pane targets. Prefers `activeSplitRootId` when the focused session
 *  is currently viewed inside that split group (even if the focused session
 *  also happens to exist as a separate entry in `openTabs`), preventing a
 *  split drop or pane click from jumping away to another tab. */
export function activeTabsModeSplitRoot(
  s: Pick<SessionState, "activeSessionId" | "activeSplitRootId" | "openTabs" | "splitGroupsBySession">,
): string | null {
  const a = s.activeSessionId;
  if (!a) return null;
  if (
    s.activeSplitRootId &&
    s.openTabs.includes(s.activeSplitRootId) &&
    s.splitGroupsBySession[s.activeSplitRootId]?.includes(a)
  ) {
    return s.activeSplitRootId;
  }
  if (s.openTabs.includes(a)) return a;
  for (const [root, members] of Object.entries(s.splitGroupsBySession)) {
    if (members.includes(a)) return root;
  }
  return null;
}

/** Optional bridge registered by `botStore` so `sessionStore.openTab` and
 *  `closeTab` can route `kind === "bot-worker"` sessions into the Bot titlebar's
 *  right-side inspection strip without importing `botStore` (avoids a circular
 *  module dependency). */
export interface BotWorkerTabBridge {
  resolveOwningBotId: (session: Session) => string | null;
  findOwningBotForOpenWorker: (workerSessionId: string) => string | null;
  openWorkerTab: (
    botId: string,
    workerSessionId: string,
    opts?: { originSessionId?: string | null },
  ) => Promise<void>;
  registerWorkerTab: (botId: string, workerSessionId: string) => void;
  closeWorkerTab: (botId: string, workerSessionId: string) => Promise<void>;
}

let botWorkerTabBridge: BotWorkerTabBridge | null = null;

export function registerBotWorkerTabBridge(bridge: BotWorkerTabBridge | null): void {
  botWorkerTabBridge = bridge;
}

type TabProjectLookupState = Pick<
  SessionState,
  | "openTabs"
  | "sessionsByProject"
  | "archivedSessionsByProject"
  | "pinnedSessions"
  | "streamSessions"
  | "orchWorkersById"
>;

function resolveTabProjectId(s: TabProjectLookupState, sessionId: string): string | undefined {
  return findSession(
    s.sessionsByProject,
    s.archivedSessionsByProject,
    s.pinnedSessions,
    s.streamSessions,
    sessionId,
    s.orchWorkersById,
  )?.projectId;
}

/** Insert `sessionId` right after the last existing tab belonging to the same
 *  project so multi-project tabs stay naturally clustered instead of
 *  interleaving across projects. Falls back to appending at the end when this
 *  project has no open tabs yet. */
function insertTabGroupedByProject(
  s: TabProjectLookupState,
  sessionId: string,
  knownProjectId?: string,
): string[] {
  if (s.openTabs.includes(sessionId)) return s.openTabs;
  const targetProjectId = knownProjectId ?? resolveTabProjectId(s, sessionId);
  if (targetProjectId) {
    let lastSameIdx = -1;
    for (let i = s.openTabs.length - 1; i >= 0; i--) {
      if (resolveTabProjectId(s, s.openTabs[i]) === targetProjectId) {
        lastSameIdx = i;
        break;
      }
    }
    if (lastSameIdx !== -1) {
      const next = [...s.openTabs];
      next.splice(lastSameIdx + 1, 0, sessionId);
      return next;
    }
  }
  return [...s.openTabs, sessionId];
}

/** Stable-group `openTabs` by owning project, preserving the first-seen order
 *  of projects and the relative order of tabs within each project. Returns the
 *  original array reference when already grouped. */
function groupOpenTabsByProject(s: TabProjectLookupState): string[] {
  if (s.openTabs.length <= 2) return s.openTabs;
  const buckets = new Map<string, string[]>();
  const order: string[] = [];
  for (const id of s.openTabs) {
    const key = resolveTabProjectId(s, id) ?? `__unknown__:${id}`;
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
      order.push(key);
    }
    list.push(id);
  }
  const next: string[] = [];
  for (const key of order) {
    const list = buckets.get(key);
    if (list) next.push(...list);
  }
  const unchanged = next.every((id, idx) => id === s.openTabs[idx]);
  return unchanged ? s.openTabs : next;
}

/** True when `sid` belongs to a loaded side chat (any parent's bucket in
 *  sideChatsByParent). Side chats live outside the left-bar lists, so the
 *  unread-badge / global-toast machinery must skip them entirely: the ask
 *  tab is their only surface. */
function isSideChatSession(sid: string, s: Pick<SessionState, "sideChatsByParent">): boolean {
  for (const list of Object.values(s.sideChatsByParent)) {
    if (list?.some((x) => x.id === sid)) return true;
  }
  return false;
}

/** Target for the mobile shell's fullscreen viewer overlay. The web (phone)
 *  shell has no editor column / PlanViewer, so chat-stream touchpoints
 *  (FileLink, TurnFilesCard rows, plan cards) redirect here instead:
 *  - file: read-only file content (text via readFile + shiki, images inline)
 *  - diff: frozen turn `before` vs the current on-disk content (lineDiff)
 *  - plan: plan markdown rendered read-only
 * Desktop never sets this (the Electron-only UIs consume those touchpoints). */
export type MobileViewerTarget =
  | { kind: "file"; name: string; path: string; line?: number; endLine?: number }
  | { kind: "diff"; name: string; path: string; /** Undefined only on cards
   * persisted by builds predating the snapshot field — the viewer degrades
   * to a plain file view then. */ before?: string }
  | { kind: "plan"; plan: string };

/** A single content block within a message (mirrors how claude structures output). */
export type Block =
  | { kind: "text"; text: string; /** Names of skill pills embedded inline in
    *  this text (from the rich-text composer). The Markdown renderer uses this
    *  to render the corresponding `/name` occurrences as styled pills so they
    *  read the same in the stream as they did in the composer. Empty/absent
    *  for plain-text messages. */
    skillNames?: string[] }
  | { kind: "thinking"; text: string }
  | { kind: "tool_use"; toolCallId: string; toolName: string; input: unknown; status: "running" | "done" | "error"; result?: unknown }
  | { kind: "error"; message: string }
  | { kind: "turn-incomplete"; /** Mirrors TurnIncompleteEvent.kind —
    * "dangling-tools" = the turn closed with unanswered tool_use;
    * "empty-response" = tools ran but the model never replied with text;
    * "unfinished-text" = the final text-only message ends with continuation
    * punctuation — the announced next step never arrived. */
    incompleteKind: "dangling-tools" | "empty-response" | "unfinished-text";
    /** Display names of the tool calls that never got a result
     *  ("dangling-tools" only). */
    pendingToolNames: string[] }
  | {
      kind: "attachment";
      preview: string;
      content: string;
      attachmentKind?: "paste" | "file" | "quote" | "session" | "pluginMention" | "webhookNotify" | "project" | "bot";
      filePath?: string;
      referencedSessionId?: string;
      referencedProviderId?: string;
      untilMessageId?: string;
      pluginMention?: PluginMentionRef;
      webhookNotifyChannelId?: string;
      webhookNotifyChannelName?: string;
      referencedProjectId?: string;
      referencedProjectName?: string;
      referencedBotId?: string;
      referencedBotName?: string;
      referencedBotSlug?: string;
    }
  | {
      kind: "plan";
      /** Stable id for the in-turn live plan block — "current" while the turn
       *  is streaming (single live plan per turn). Lets the store upsert /
       *  replace on each plan.update without spawning duplicate blocks. When
       *  the turn ends the block is frozen in place (its planId stays). */
      planId: string;
      /** The plan markdown text drafted by the model (EnterPlanMode →
       *  ExitPlanMode). Empty during the initial drafting phase before the
       *  model has produced any plan content. */
      plan: string;
      /** Lifecycle phase mirrored from PlanUpdateEvent: "drafting" while the
       *  model is still composing, "ready" once ExitPlanMode is approved,
       *  "cleared" is transient (handled as a remove, never persisted on a
       *  frozen block). */
      phase: PlanUpdateEvent["phase"];
      /** True while an ExitPlanMode approval is pending — drives the 待审阅
       *  badge on the inline card so it mirrors the composer approval sheet. */
      hasApproval?: boolean;
    }
  | {
      kind: "turn-files";
      /** Stable id for the in-turn live turn-files block — "current" while the
       *  turn is streaming. Same pattern as the plan block's planId: lets the
       *  store upsert/replace on each turn.files event without spawning
       *  duplicates. Stays on the block after the turn freezes. */
      filesId: string;
      /** Files touched in this turn (filePath / kind / adds / dels / before).
       *  Mirrors TurnFileEntry verbatim — the same shape crosses the
       *  turn.files event, the persisted block, and the TurnFilesCard props,
       *  so the card renders identically live and from-DB. */
      files: TurnFileEntry[];
      /** True ONLY on the LATEST turn's card — gates whether the 撤销本轮
       *  button renders as the "live" rewind (clears the card on success).
       *  Demoted to false the moment a new turn opens; older cards are
       *  still rewindable individually (see `rewound`). */
      isLatestTurn?: boolean;
      /** True once this turn's files have been rewound. The card stays in
       *  the stream (the conversation record is preserved — mirroring SDK
       *  checkpoint semantics where file rollback never rolls back the
       *  conversation), but renders as a dimmed, non-interactive "已撤销"
       *  state. Set by the `turn.rewound` handler on the card the user
       *  actually rewound (pinned via `pendingRewind` at click time; the
       *  path-set scan is only the cross-client fallback). */
      rewound?: boolean;
    }
  | {
      kind: "compact-summary";
      /** What triggered the compaction - manual `/compact` or auto. */
      trigger: "manual" | "auto";
      /** Token count before compaction. */
      preTokens: number;
      /** Token count after compaction (may be absent). */
      postTokens?: number;
      /** How long the compaction took, in ms (may be absent). */
      durationMs?: number;
    }
  | {
      /** Persistent visual separator inserted when a Bot contact resets its
       *  underlying provider context ("New topic" / `/new` / `/clear`) while
       *  keeping the scrollable chat transcript intact. */
      kind: "context-divider";
      reason: "manual" | "auto";
      createdAt: number;
    }
  | ({
      /** Inline Bot Worker card showing live loading status while running and
       *  the worker's markdown report once settled. */
      kind: "bot-worker";
    } & BotWorkerCardPayload)
  | ({
      /** Inline peer-Bot delegation card showing live delegation status while
       *  running and the peer Bot's final markdown report once settled. */
      kind: "bot-delegation";
    } & BotDelegationCardPayload)
  | {
      kind: "image";
      /** The tool_use whose screenshot produced this image. Present on
       *  tool-produced images (renders next to its tool_use card, dedup by
       *  replace); ABSENT on user-attached images (the composer's 图片/paste
       *  flow), which sit standalone on the user message. */
      toolCallId?: string;
      /** Base64-encoded image bytes (no data: prefix). */
      data: string;
      /** Image MIME type — "image/png" for browser screenshots; the SendTurn
       *  allowlist (jpeg/png/gif/webp) for user-attached images. */
      mimeType: string;
    }
  | {
      /** Inline video player for a media file a Bash window produced on
       *  disk (render/tutorial scripts — `tool.media` events). The script-
       *  generated twin of the screenshot image block: sits right after the
       *  owning Bash tool_use card. Streams via the guarded app-resource://
       *  protocol by absolute path — bytes are never inlined. */
      kind: "video";
      /** The Bash tool_use whose window created the file. */
      toolCallId: string;
      /** Absolute path of the video file. */
      filePath: string;
    }
  | {
      /** 编排画布:聊天流内的任务 DAG 卡片(自动编排流第②-④步的载体)。
       *  块只锚定 run(节点/状态实时读 orchRunsBySession,run.updated 推送
       *  已驱动);goal 冗余存一份,run 被持久化上限(50 条)挤出时降级为
       *  「已归档」卡仍可读。 */
      kind: "orch-canvas";
      canvasId: string;
      runId: string;
      goal: string;
    }
  | {
      /** 结果整理卡(画布流第⑤步):run 全部完成后自动追加的汇总消息。
       *  与画布块同模式 —— 只锚定 run,各任务产出/产物/统计实时读
       *  orchRunsBySession;main 侧的结果整理回合(模型汇总)紧随其后。 */
      kind: "orch-synth";
      synthId: string;
      runId: string;
      goal: string;
    };

/** Turn-level timing metadata. Attached to the FIRST assistant message of
 *  a turn (the one created when the first text.delta / thinking / tool.use
 *  arrives) so the renderer can show "started at · duration" once per turn,
 *  above that message. `endedAt` is set when `turn.done` (or `error`) lands;
 *  while undefined the turn is still running and the duration ticks live.
 *
 *  Persisted as part of the message snapshot, so the stats survive reload. */
export interface TurnMeta {
  /** Wall-clock ms when the turn started (first assistant block arrived). */
  startedAt: number;
  /** Wall-clock ms when the turn ended (turn.done / error). Undefined while
   *  the turn is still streaming — the renderer treats this as "live". */
  endedAt?: number;
  /** Model this turn was SENT with (the composer's resolved send-model id,
   *  e.g. "deepseek-flash" / "claude-sonnet-4-5"), stamped from the send-time
   *  anchor at turn creation. Recorded per turn because the model can change
   *  between turns — the stream shows which model produced each reply.
   *  Undefined for turns that predate this field (they render without it) and
   *  for turns opened by something other than a send (resumed/legacy). */
  model?: string;
  /** Optional quote-reply references attached to this turn (e.g. a Bot
   *  worker-completion wakeup turn quoting the finished Worker card). */
  replyTo?: TurnReplyQuote[];
}

/**
 * Extract ALL images (base64 + mimeType) from a tool_result's content. A single
 * tool result may carry multiple image blocks (e.g. a multi-screenshot capture
 * session). Handles all shapes that can reach the store:
 *  - MCP format (Pi extension tools + Claude in-process MCP handlers):
 *      `{ type: "image", data, mimeType }`
 *  - Anthropic API format (claude binary round-trips tool_result content
 *    through the Messages API, which represents images as):
 *      `{ type: "image", source: { type: "base64", media_type, data } }`
 *  - The content array itself may be nested one level: Anthropic wraps the
 *    tool_result content blocks inside an outer array —
 *    `[{ type: "tool_result", content: [{ type: "image", ... }] }]`. We peek
 *    one level into any `tool_result` block's `content` too.
 *  - Pi wrapper: the Pi adapter forwards the tool execute() return value
 *    verbatim as `event.result`, which is `{ content: [...], details: {} }`
 *    (the AgentToolResult shape), NOT the bare content array. We unwrap a
 *    top-level `.content` array when the payload itself isn't an array.
 *
 * Returns every image found (as base64 + mimeType), in document order. Empty
 * array if none. Used by the `tool.result` reducer to attach inline image
 * blocks (the Claude path); the Pi path emits a dedicated `browser.image`
 * event per screenshot instead.
 */
/**
 * Strip the image payloads out of a tool result, keeping everything else.
 *
 * WHY: a screenshot result carries the base64 PNG twice — once inside
 * `result` (the raw content the provider sent) and once as the sibling
 * `image` block the reducer extracts for inline rendering. Live they share
 * one string, but a rehydrated message (JSON.parse of the persisted row)
 * holds TWO independent copies. Measured on a real install: the message
 * store holds 209 MB of image base64 + 256 MB of tool results, and the
 * screenshots are the bulk of those results. Dropping the images from
 * `result` keeps the card's structure (it still renders its text and
 * metadata) while the sibling image block carries the pixels.
 *
 * Returns the ORIGINAL object when it holds no image (the common case —
 * no copy, no churn).
 */
function stripImagesFromToolResult(content: unknown): unknown {
  const scan = (blocks: unknown[]): { changed: boolean; kept: unknown[] } => {
    const kept: unknown[] = [];
    let changed = false;
    for (const block of blocks) {
      if (!block || typeof block !== "object") {
        kept.push(block);
        continue;
      }
      const b = block as Record<string, unknown>;
      if (b.type === "image") {
        changed = true;
        continue;
      }
      if (b.type === "tool_result" && Array.isArray(b.content)) {
        const inner = scan(b.content);
        if (inner.changed) {
          changed = true;
          kept.push({ ...b, content: inner.kept });
          continue;
        }
      }
      kept.push(block);
    }
    return { changed, kept };
  };
  if (Array.isArray(content)) {
    const res = scan(content);
    return res.changed ? res.kept : content;
  }
  if (content && typeof content === "object") {
    const inner = (content as { content?: unknown }).content;
    if (Array.isArray(inner)) {
      const res = scan(inner);
      if (!res.changed) return content;
      return { ...(content as Record<string, unknown>), content: res.kept };
    }
  }
  return content;
}

function extractImagesFromToolResult(content: unknown): { data: string; mimeType: "image/png" }[] {
  const out: { data: string; mimeType: "image/png" }[] = [];
  const scan = (blocks: unknown[]): void => {
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "image") {
        // MCP format: top-level data + mimeType.
        if (typeof b.data === "string" && typeof b.mimeType === "string") {
          out.push({ data: b.data, mimeType: "image/png" });
          continue;
        }
        // Anthropic format: nested source.{media_type, data}.
        const src = b.source as Record<string, unknown> | undefined;
        if (
          src &&
          typeof src === "object" &&
          typeof src.data === "string" &&
          typeof src.media_type === "string"
        ) {
          out.push({ data: src.data as string, mimeType: "image/png" });
        }
        continue;
      }
      // Anthropic may wrap the image inside a tool_result block's content.
      if (b.type === "tool_result" && Array.isArray(b.content)) {
        scan(b.content);
      }
    }
  };
  // Claude path: content is the bare content-block array.
  if (Array.isArray(content)) {
    scan(content);
  } else if (content && typeof content === "object") {
    // Pi path: content is the AgentToolResult wrapper { content: [...], details }.
    const inner = (content as { content?: unknown }).content;
    if (Array.isArray(inner)) scan(inner);
  }
  return out;
}

/** One queued prompt: a fully-prepared turn payload held back while the
 *  session is busy. When the session goes fully idle the head of the queue
 *  is drained and replayed through the normal `sendPrompt` path (so the user
 *  message, attachments, and turn lifecycle are identical to a live send).
 *
 *  `prompt` is the composed text (typed text + inlined @path / paste blocks)
 *  the SDK receives; `displayText` is just the typed text shown in the user
 *  bubble so attachment content isn't duplicated; `attachments` mirror the
 *  composer's tags so the sent message keeps its chip cards. */
export interface QueuedPrompt {
  id: string;
  prompt: string;
  displayText: string;
  attachments?: PromptAttachment[];
  /** User-attached images (downsized, ready to send). Empty/absent = text-only. */
  images?: PromptImage[];
  /** Names of skill pills embedded in the queued text (for stream rendering). */
  skillNames?: string[];
  /** Rich blocks for the user bubble, replacing the default single text block
   *  (plan handoff renders "note + plan card" instead of the raw kickoff
   *  text — `displayText` still carries the queue card's preview line). */
  displayBlocks?: Block[];
}

/** Attachment payload shared by sendPrompt and the queue (kept loose here so
 *  the queue type doesn't depend on the store's private attachment shape). */
export interface PromptAttachment {
  preview: string;
  content: string;
  attachmentKind?: "paste" | "file" | "quote" | "session" | "pluginMention" | "webhookNotify" | "project" | "bot";
  filePath?: string;
  referencedSessionId?: string;
  referencedProviderId?: string;
  untilMessageId?: string;
  pluginMention?: PluginMentionRef;
  webhookNotifyChannelId?: string;
  webhookNotifyChannelName?: string;
  referencedProjectId?: string;
  referencedProjectName?: string;
  referencedBotId?: string;
  referencedBotName?: string;
  referencedBotSlug?: string;
}

/** One-shot hand-off item for queuing a historical session reference into a
 *  ChatPane composer (e.g. from sidebar context menu). */
export interface QueuedSessionReference {
  sessionId: string;
  title: string;
  providerId: string;
  projectId: string;
  untilMessageId?: string;
}

/** Execution target picked in the plan-approval sheet's 执行方式 row.
 *  "remodel" = end the blocked turn, rebind THIS session's model, fire the
 *  plan as a fresh turn in the same thread (transcript context carries).
 *  "newSession" = end the blocked turn and hand the plan to a brand-new
 *  session (optionally another SDK) as its first prompt — context rebuilds
 *  from the plan document. Approving in place is NOT part of this union; it
 *  goes through submitPlanApproval. */
export type PlanHandoffTarget =
  | { kind: "remodel"; model: string; customModelId: string | null }
  | { kind: "newSession"; providerId: string; model: string; customModelId: string | null };

/** Compose the kickoff prompt that hands an approved plan to a (possibly
 *  different) executor. The plan text is embedded verbatim (the staged editor
 *  draft when one exists) because the receiving agent may have no transcript
 *  access to it — for the new-session path this prompt is the ONLY context
 *  that carries. Model-facing prompt text, deliberately NOT in the i18n
 *  dictionaries (AGENTS.md: only UI chrome is translated). */
function buildPlanKickoffPrompt(plan: string, feedback: string | undefined, sameThread: boolean): string {
  const lead = sameThread
    ? "下面的计划已经用户审批通过（可能经过编辑）。请在当前会话直接执行它，无需再次规划或征求确认："
    : "下面的计划来自另一个会话，已经用户审批通过（可能经过编辑）。请在本会话执行它：先按计划中列出的文件快速核对现状，再按步骤执行，无需再次规划或征求确认。";
  const parts = [lead, "", "<approved-plan>", plan, "</approved-plan>"];
  if (feedback) parts.push("", `执行时注意：${feedback}`);
  return parts.join("\n");
}

/** User-attached image payload shared by sendPrompt and the queue — already
 *  downsized to the SendTurn allowlist (base64 without the data: prefix). */
export interface PromptImage {
  data: string;
  mimeType: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
}

/** A snapshot of the composer's unsent content for one session. Written
 *  through to the store on every change and restored when the session's
 *  ChatPane remounts (single-mode session switch, tab close/reopen), so the
 *  user's typed text + attachment chips survive thread switches.
 *
 *  `text` is the plain-text-with-skills mirror (drives the empty-state/send
 *  button); `html` is the Tiptap document HTML so skill pills round-trip on
 *  restore (`getHTML()`/`setContent()`); `tags` are the file/paste/element
 *  chips above the editor. NOT persisted — in-memory only, cleared when the
 *  draft is sent or the session is deleted. */
export interface ComposerDraft {
  text: string;
  html: string;
  tags: ContentTag[];
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  /** "system" = 本地合成信息卡(定时任务回执等),渲染为中性样式,
   *  不参与 user/assistant 的回合语义。 */
  role: "user" | "assistant" | "system";
  blocks: Block[];
  createdAt: number;
  /** Present only on the first assistant message of a turn. Drives the
   *  per-turn "开始时间 · 工作时长" stat row above the answer. */
  turnMeta?: TurnMeta;
  /** 编排入口标记(自动编排开关 / @agents 目标)——用户气泡右上角的
   *  「✦ 自动编排」徽标。仅在 orchestration 拦截路径追加的用户消息上出现。 */
  orchTag?: "auto" | "targets";
}

/** A single todo item from claude's TodoWrite tool. */
export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority: "high" | "medium" | "low";
}

/** Per-session plan-mode draft for the activity capsule. `plan: ""` and
 *  `phase: "cleared"` means "not in plan mode" — the capsule drops the Plan
 *  section entirely. */
export interface PlanDraft {
  plan: string;
  phase: PlanUpdateEvent["phase"];
}

/** One open diff tab inside the Git diff dialog (the "dialog" open-mode).
 *  `id` is a stable client-side id used as the React key + dedup key; we reuse
 *  the absolute file path so re-clicking the same file refreshes its tab
 *  instead of opening a duplicate. */
export interface GitDiffDialogTab {
  /** Stable id. Working-tree: `${absPath}::staged|work`; history: absPath
   *  (or commit-scoped id from the history view). Used as the dedup key. */
  id: string;
  /** Absolute path of the file being diffed. */
  filePath: string;
  /** Original-side content (the "before" blob). */
  before: string;
  /** Modified-side content. When omitted, DiffPane reads the working-tree
   *  file from disk (working-tree diffs). History / staged diffs supply both. */
  after?: string;
  /** Short label for the tab (file basename). */
  title: string;
  /** Repo the file belongs to (for context / grouping). */
  repoPath: string;
  /** Where the diff came from - working tree vs a history commit. */
  source: "working" | "history";
  /** For working-tree diffs: whether this is the staged (index) side.
   *  Staged and unstaged views of the same file are distinct tabs. */
  staged?: boolean;
}

export type SelectedGitDiffTarget =
  | {
      source?: "working";
      repoPath: string;
      repoName: string;
      filePath: string;
      staged: boolean;
      status: string;
      additions?: number;
      deletions?: number;
    }
  | {
      source: "history";
      repoPath: string;
      repoName: string;
      filePath: string;
      oldPath?: string;
      commitHash: string;
      shortHash: string;
      status: string;
      additions?: number;
      deletions?: number;
    };

/** Composer working-environment choice (the chip above the textarea). The
 *  two worktree forms differ ONLY in what materialization creates — a
 *  detached checkout ("wt-detached", experimental verification) or a
 *  generated `mcode/*` branch ("wt-branch", real feature work). Also the
 *  persisted string format of settings key `session.worktreeDefault`. */
export type EnvChoice = "local" | "wt-detached" | "wt-branch";

export interface SessionState {
  /* ── projects & sessions (tree cache) ──
   * sessions are cached per-project so the left-bar tree can render every
   * project's threads without a round-trip per expand. `sessions` is kept
   * as a convenience alias for the active project's sessions. */
  projects: Project[];
  activeProjectId: string | null;
  /** Active (non-archived) sessions per project — a TWO-SECTION array (see
   *  splitSessionSections): the first `SESSION_PAGE_SIZE` LOCAL rows are
   *  loaded on init / project expand and `loadMoreSessions(projectId)` appends
   *  the next page; worktree-bound threads follow after (fetched in full, see
   *  loadWorktreeSessions). Pagination math (total / hasMore / offset) counts
   *  the LOCAL section only. `sessions` is kept as a convenience alias for
   *  the active project's cached page. */
  sessionsByProject: Record<string, Session[]>;
  /** `true` when a project has more active sessions on the server than are
   *  currently loaded into `sessionsByProject[pid]`. Drives the "加载更多"
   *  affordance under the project's thread list. */
  sessionsHasMoreByProject: Record<string, boolean>;
  /** Total active-session count per project (server-side). Lets the UI show
   *  "还有 N 条" alongside the load-more button. */
  sessionsTotalByProject: Record<string, number>;
  /** Archived sessions per project (unpaginated). Powers the bottom "已归档"
   *  bin, which is now grouped by project rather than a flat dump. Only
   *  populated for projects that have ≥1 archived session. */
  archivedSessionsByProject: Record<string, Session[]>;
  /** Pinned non-archived sessions across ALL projects (most recent pin
   *  first), hoisted out of their project's active list into the left bar's
   *  global pinned section ABOVE the project tree. Loaded once at init via
   *  `session.listPinned` and maintained incrementally by the pin/archive/
   *  delete mutations and the cross-client `session.changed` reducer. */
  pinnedSessions: Session[];

  /** More archived rows remain server-side beyond each project's loaded
   * archived page (mobile only — the desktop IPC handler lists the archived
   * bin unpaginated, so this stays empty there). Drives the archived
   * drawer's "加载更多" row. */
  archivedHasMoreByProject: Record<string, boolean>;
  /** In-flight guard for `loadMoreArchivedSessions`. */
  loadingArchivedByProject: Record<string, boolean>;
  /** Sessions whose full row (heavy payloads included) has been fetched via
   * `session:get`. Only the web transport needs this — its list RPCs return
   * slimmed rows and the full row is re-fetched once per app run when the
   * session is opened (desktop IPC rows are always full). */
  sessionDetailLoadedBySession: Record<string, boolean>;

  /* ── stream sidebar cache ("stream" leftBarMode) ──
   *  Flat cross-project aggregate behind `session.listAll` — the SAME rows
   *  `sessionsByProject` serves, just merged (newest-first, pinned excluded
   *  because pinned threads render in the stream's pinned block). The two
   *  caches are independent: mutations mark `streamDirty` and the stream
   *  view refetches its first page on the next paint (a 10-row local
   *  SELECT beats duplicating the per-project patch logic). */
  streamSessions: Session[];
  /** More rows remain server-side beyond `streamSessions`. */
  streamHasMore: boolean;
  /** Server-side total matching the aggregate filter. */
  streamTotal: number;
  /** A mutation/event invalidated the cached first page (ordering, title,
   *  archive, pin, …). The stream view refetches while visible. */
  streamDirty: boolean;
  /** The stream sidebar's project scope filter: null = 全部项目,
   *  "g:<name>" = a group, "wt:<normWorktreeKey>" = a worktree checkout,
   *  otherwise a projectId. Persisted under `ui.streamScope` so re-entering
   *  the view (remount or relaunch) restores the last selected project
   *  instead of resetting to the unfiltered view. */
  streamScope: string | null;
  /** Which project sections in the stream sidebar are collapsed
   *  (projectId → collapsed). Absent key = expanded. Persisted under
   *  `ui.streamCollapsedProjects`. */
  streamCollapsedProjects: Record<string, boolean>;
  /** MRU order of project ids selected in the stream sidebar's "new session"
   *  project picker (most recently selected first). Persisted under
   *  `ui.streamRecentProjects`. */
  streamRecentProjectIds: string[];

  /** Sessions whose LAST turn ended in an error — the stream sidebar's red
   *  「失败」status label. Cleared when a new turn starts. */
  turnErrorBySession: Record<string, boolean>;

  /** Sessions explicitly closed/dismissed by the user from tabs or the stream
   *  sidebar. Suppresses background/running/input/failed/done status from
   *  keeping a closed session pinned in the stream sidebar's active list until
   *  the user reopens it or starts a new turn. */
  streamDismissedBySession: Record<string, true>;

  /** Per-repo worktree inventory for the stream sidebar's inline branch /
   *  unmerged indicators, cached against `gitChangeVersionByRepo` as the
   *  invalidation key (bumped version = stale entry). */
  worktreeInfoByRepo: Record<string, { version: number; worktrees: GitWorktreeInfo[] }>;

  /** Sessions of the active project (derived view; components may read either). */
  sessions: Session[];
  activeSessionId: string | null;
  /** Which projects are expanded in the tree. Explicit user toggles persist
   *  under `leftbar.expandedProjects`; absent key = collapsed, and the
   *  landing / active-session auto-expansions below stay transient. */
  expandedProjects: Record<string, boolean>;
  /** Per-project left-bar VIEW: false (default) = local threads only,
   *  true = worktree groups. Flipped by the project row's fork toggle;
   *  auto-flipped (to true) when a worktree thread activates so the active
   *  row is always visible. UI-only, not persisted. */
  worktreeViewByProject: Record<string, boolean>;
  /** Which worktree group nodes are expanded in the tree (keyed by
   *  normalized worktree path; absent key = collapsed). Explicit toggles
   *  persist under `leftbar.expandedWorktrees`. */
  expandedWorktrees: Record<string, boolean>;
  /** Left-bar display names for worktree directories (normalized path →
   *  name). Persisted in the `settings` table; cosmetic only — missing
   *  entries fall back to the directory basename. */
  worktreeNames: Record<string, string>;
  /** Per-project avatar color overrides (projectId → hex). Persisted under
   *  `project.colors`; cosmetic only — missing entries fall back to the
   *  deterministic name-hash color (lib/projectAvatar.ts). */
  projectColors: Record<string, string>;
  /** Whether the "archived" section at the bottom of the tree is expanded.
   *  Shared with the stream view's shelf and persisted under
   *  `leftbar.archivedOpen` ("true"/"false"). */
  archivedViewOpen: boolean;
  /** Which group headers in the "grouped" project view are COLLAPSED
   *  (groupName → collapsed). Inverted default vs. `expandedProjects`:
   *  absent key = expanded, so the persisted blob only ever names the
   *  folded groups (`leftbar.collapsedGroups`). */
  collapsedGroups: Record<string, boolean>;
  /** Whether the pinned-projects section (top of the tree) is expanded.
   *  Default open; persisted under `leftbar.pinnedProjectsOpen`. */
  pinnedProjectsOpen: boolean;
  /** Whether the pinned-sessions section (below pinned projects) is
   *  expanded. Default open; persisted under `leftbar.pinnedSessionsOpen`. */
  pinnedSessionsOpen: boolean;

  /* ── tab state (center pane) ──
   *  `openTabs` is the ordered list of sessionIds the user has open in the
   *  center pane; it drives the titlebar tab strip, and switching between
   *  them is the primary way to navigate. */
  openTabs: string[];
  /** How the center pane renders. The `single` (单会话) mode was removed on
   *  2026-10-31 — the tab bar is the only layout, so this is the constant
   *  "tabs" (kept as a field so the many readers stay one-shaped; the
   *  settings key is no longer read or written). */
  displayMode: DisplayMode;
  /** Per-tab split groups in `tabs` displayMode: a session TAB can itself
   *  host a 2×2 grid — dragging a sidebar session onto the open tab splits
   *  THAT tab in place (single-mode style) WITHOUT opening the dragged
   *  session as a tab. Keyed by the tab's own (root) session id; the value
   *  is the ordered grid members INCLUDING the root. Invariant: an entry
   *  exists only while it has ≥ 2 members (collapsing dissolves it, the
   *  tab reverts to its plain pane). In-memory only — openTabs is
   *  in-memory too, so groups naturally die with the tab strip across
   *  restarts. Focus inside the group is still plain `activeSessionId`
   *  (it can be a non-tab member pane — the tab whose group contains the
   *  focused session is the "active tab" for strip highlighting and
   *  center rendering; see activeTabsModeSplitRoot). */
  splitGroupsBySession: Record<string, string[]>;
  /** Root session id of the split group currently owning the center view, when
   *  focused inside a split grid. Disambiguates a focused member pane that
   *  also happens to exist in `openTabs`. */
  activeSplitRootId: string | null;
  /** Measured width (px) of the split grid area, written by SplitChatArea's
   *  ResizeObserver. Drives the width-adaptive capacity (splitCapacityForWidth)
   *  that gates addToSplit. Null until the first measure (capacity 4,
   *  optimistic); zero-size reports (hidden grids) are ignored by the
   *  writer. UI-only, not persisted. */
  splitAreaWidth: number | null;
  setSplitAreaWidth: (width: number) => void;
  /** In `tabs` displayMode: whether file previews open in the center unified
   *  tab bar ("center", default) or in the right sidebar's dual-column preview ("sidebar").
   *  Persisted in the `settings` table under `ui.tabsFilePreviewPlacement`. */
  tabsFilePreviewPlacement: TabsFilePreviewPlacement;
  setTabsFilePreviewPlacement: (
    placement: TabsFilePreviewPlacement,
    bucketKeyOverride?: string | null,
  ) => void;
  toggleTabsFilePreviewPlacement: () => void;
  /** Whether the Files tab hides the directory tree and renders the editor/
   *  preview column full-width instead (toggled from the tree header's
   *  sidebar button — 2026-11-17 repurposed from the placement toggle).
   *  Persisted in the `settings` table under `ui.fileTreeHidden`. */
  fileTreeHidden: boolean;
  setFileTreeHidden: (hidden: boolean) => void;
  toggleFileTreeHidden: () => void;
  /** Whether the tab strips wrap their tabs onto multiple rows instead of
   *  scrolling one horizontal row (toggled from the bars' "⋯" overflow
   *  menu). Persisted under `ui.tabBarMultiRow`. */
  tabBarMultiRow: boolean;
  /** Whether picking a file via the composer's @-mention keeps a lightweight
   *  `@<basename>` marker inline in the message body (issue #22) instead of
   *  only stacking the file cards above the prose. Persisted under
   *  `ui.inlineFileMention`. */
  inlineFileMention: boolean;
  /** Stream-tail quick-reply bar preferences & custom phrases. Persisted under
   *  `ui.quickReplies`; `items: null` follows locale built-in defaults. */
  quickRepliesConfig: QuickRepliesConfig;
  /** Which left-bar view is mounted: the classic project tree ("tree",
   *  default) or the session-first flat stream ("stream", T3-style cards
   *  with a project scope filter). Persisted; the two views are pure
   *  renderers over the same store data. */
  leftBarMode: LeftBarMode;
  /** UI theme STYLE, orthogonal to the light/dark scheme: "classic" (default)
   *  or "sketch" (纸面手绘 — paper palette + handwriting font + hand-drawn
   *  shapes, styles.css `html.sketch` section). Persisted under
   *  `ui.themeStyle`; applied to <html> as a `.sketch` class next to `.dark`
   *  (lib/theme.ts applyThemeStyle via useThemeStyle in lib/appearance.ts). */
  themeStyle: ThemeStyle;
  /** Active color palette preset under `"sketch"` theme style (`"cotton"` |
   *  `"washi"` | `"stone"`). Persisted under `ui.sketchPalette`. */
  sketchPalette: SketchPalette;
  /** Custom UI font family ("" = stylesheet default system stack). Persisted
   *  under `ui.uiFontFamily`; applied to <html> as the `--app-font` CSS var
   *  (lib/theme.ts applyUiFontFamily via useChatAppearance). Only affects
   *  the classic style — sketch overrides with the bundled handwriting face.
   *  The value is a single family name; the composed CSS stack keeps the
   *  system UI stack as fallback so an uninstalled font degrades gracefully. */
  uiFontFamily: string;
  /** Which tab kind owns the center content area in `tabs` displayMode: the
   *  active session's chat ("chat") or the editor — file / plan tab
   *  ("editor"). Only read in `tabs` mode; `single` mode keeps the legacy
   *  chat|editor split and ignores it. UI-only (not persisted). Treat
   *  "editor" as effective only while the editor has content (an active file
   *  or an active plan tab); consumers fall back to "chat" at render time
   *  when it doesn't. */
  centerTabFocus: "chat" | "editor";
  /** UI language for all translated chrome. `"zh"` (the project's original
   *  language) is the default. Persisted in the `settings` table; components
   *  subscribe via `useI18n()` and re-render live when it flips. */
  locale: Locale;
  /** Session auto-archive rules (master switch + default inactivity days +
   *  per-project overrides). Persisted as JSON in the `settings` table under
   *  `session.autoArchive`; read fresh by the main-process AutoArchiver on
   *  every tick, so a change here takes effect within an hour. */
  autoArchiveConfig: AutoArchiveConfig;
  /** Chat message-stream vertical density. Persisted in the `settings` table
   *  under `ui.chatDensity`; applied to <html> as the --chat-row-gap-* /
   *  --chat-block-gap CSS vars by lib/appearance.ts. */
  chatDensity: ChatDensity;
  /** How the left bar renders projects. `"flat"` (default) is a plain list;
   *  `"grouped"` clusters them under collapsible headers keyed by
   *  `Project.group`. Persisted in the `settings` table. */
  projectView: ProjectView;
  /** Per-group metadata (color + display order), keyed by group name.
   *  Persisted as a JSON blob in the `settings` table. Groups themselves
   *  aren't a DB entity (they're derived from `Project.group`), so their
   *  metadata lives here. */
  groupMeta: ProjectGroupsMeta;
  /** Chat content font size in px (12–20). Persisted in the `settings`
   *  table. Applied to <html> as the --chat-font-size CSS var by
   *  lib/appearance.ts so it cascades into the message rows + markdown. */
  chatFontSize: number;
  /** Global side-panel + settings font size in px (10–22). Despite the
   *  legacy field name, this drives the whole app chrome: the left project
   *  bar, the right files/git/terminal panels, AND the settings page all
   *  inherit it. Persisted in the `settings` table. Applied to <html> as the
   *  --right-panel-font-size CSS var (plus --rp-fs-* derived variants) by
   *  lib/appearance.ts, and also fed to the xterm terminal fontSize. */
  rightPanelFontSize: number;
  /** Character threshold above which a paste is promoted to a content-tag
   *  chip (50–5000). Persisted in the `settings` table. Drives
   *  `shouldPromoteToTag` in contentTag.ts via the composer's
   *  shouldPromotePaste prop. */
  pasteTagThresholdChars: number;
  /** Whether pastes are always inserted inline as plain text (issue #23).
   *  When true the paste-to-card promotion — and the threshold above — is
   *  bypassed entirely. Persisted as `ui.pastePlainText` in the `settings`
   *  table. */
  pastePlainText: boolean;
  /** Default speech-recognition language tag (e.g. "zh-CN" | "en-US"). */
  voiceLang: string;
  /** Preferred ASR engine ("zipformer" streaming | "parakeet" offline). Falls
   *  back to zipformer when the chosen engine/model is unavailable. */
  voiceEngine: VoiceEngine;
  /** Cached mic-permission outcome: "granted" | "denied" | "". Empty until the
   *  user first attempts voice input. Surfaces a clear "grant access" mic
   *  state instead of a silent failure. */
  voiceMicPermission: string;
  /** Absolute path to the user-selected local ASR model directory (empty = not
   *  configured). The app never downloads models — the user fetches the files
   *  themselves and points Settings → 语音输入 → 模型目录 here. */
  voiceModelDir: string;
  /** True when a voice model is both SELECTED and present on disk (from
   *  `voice.modelList`, which rescans the model root). The composer's mic
   *  button renders only while this is true — before the user downloads a
   *  model in Settings → 语音输入 there is nothing to dictate with, so the
   *  icon stays hidden instead of failing on click. Refreshed at boot and
   *  whenever the settings dialog closes (covers select/download/remove done
   *  inside the panel). */
  voiceModelReady: boolean;
  /** Custom user-message background color as an "R G B" triplet string
   *  (e.g. "124 58 237"), or null to use the theme default. Persisted in
   *  the `settings` table. Applied to <html> as --user-bubble. */
  userMessageColor: string | null;
  /** Custom global brand/accent color as an "R G B" triplet string
   *  (e.g. "5 150 105"), or null to use the theme default. Persisted in
   *  the `settings` table. Applied to <html> as --accent, which cascades
   *  into the `accent` Tailwind token used by buttons, links, selected
   *  states, focus rings, and the prompt-card accents. */
  accentColor: string | null;
  /** Monaco editor color-scheme choice, one scheme id per app theme (the
   *  file editor + plan viewer follow the effective light/dark mode; the
   *  dark scheme applies in dark mode, the light one in light mode).
   *  Persisted as JSON in the `settings` table under `ui.editorTheme`;
   *  themes themselves are registered by lib/monacoSetup.ts from
   *  lib/editorThemes.ts. Consumed by FileEditor's useMonacoTheme(). */
  editorTheme: EditorThemeChoice;
  /** Terminal color-scheme choice ("default" or plugin terminal theme id). */
  terminalTheme: string;
  /** Plugin Platform v2 installed + dev app extensions. */
  pluginApps: PluginAppInfo[];
  pluginAppDevFolders: string[];
  /** Monotonic counter bumped whenever plugin data contributions refresh. */
  pluginAppsRevision: number;
  /** Per-plugin reload nonce bumped on dev hot-reload (`reloadFrame`). */
  pluginFrameReloadNonceByKey: Record<string, number>;
  /** Throttled console/worker logs per pluginKey (capped at 100 entries/key). */
  pluginAppLogsByKey: Record<string, PluginAppLogEntry[]>;
  /** Global synthetic tab keys (`plugin-panel:<key>:<panelId>`) currently opened in main editor area. */
  openPluginPanelTabs: string[];
  /** Active synthetic plugin panel tab in the main editor strip (null = file/plan/chat active). */
  activePluginPanelTab: string | null;
  /** Currently selected plugin panel in the right sidebar (`plugin-panel:<key>:<panelId>`). */
  activeRightPluginPanelKey: string | null;
  /** User-chosen placement override per plugin panel (`plugin-panel:<key>:<panelId>`).
   *  Persisted in the `settings` table under `pluginApps.panelPlacements`. */
  pluginPanelPlacementOverrides: Record<string, PluginAppPanelPlacement>;
  /** User's keyboard-shortcut overrides: commandId → Accelerator. Only the
   *  entries the user has rebound live here; every other command falls back
   *  to its compiled-in `defaultAccelerator` (see lib/shortcuts.ts). Persisted
   *  in the `settings` table as one JSON blob. Hydrated in `initDeferred`. */
  shortcutOverrides: ShortcutBindings;

  messagesBySession: Record<string, ChatMessage[]>;
  /** Whether older messages remain unloaded on the server, per session.
   *  `undefined`/absent = not yet determined (session never loaded); `true` =
   *  more history is available above the current head; `false` = all loaded. */
  hasMoreMessagesBySession: Record<string, boolean>;
  /** In-flight FIRST-PAGE history fetch, per session. True between the
   *  activation/prefetch fetch starting and its IPC round-trip landing.
   *  The ChatPane reads this (bucket undefined + loading) to show a
   *  skeleton instead of the empty-thread welcome while persisted history
   *  streams in — no more "blank composer, then content pops in" flash. */
  loadingMessagesBySession: Record<string, boolean>;
  /** In-flight "load older" request, per session. Guards against stacking
   *  concurrent paginated fetches when the user holds the scroll at the top. */
  loadingOlderBySession: Record<string, boolean>;
  /** Per-session "persisted history hydrated" flag. True ONLY after
   *  prefetchSessionMessages has merged the DB's first page into the bucket
   *  (or the session was created locally, whose history is empty by
   *  definition). Bucket EXISTENCE is not enough as the guard: ingestEvent
   *  creates partial buckets on the fly for sessions never opened locally
   *  (e.g. a turn driven from the mobile companion while the desktop app was
   *  running but the thread wasn't open) — such a bucket holds only the live
   *  event window, and letting it suppress the first-page fetch hides every
   *  earlier persisted message (sent from this PC in a previous run, or from
   *  the phone) until an app restart re-hydrates from the DB. */
  historyLoadedBySession: Record<string, boolean>;
  /** Per-session running flag. Keyed by sessionId so a turn running in
   *  thread A doesn't lock the composer in thread B — the user can keep
   *  composing / inspecting other threads while a background turn streams.
   *  `false` / missing entry = idle. Reads should go through the
   *  `isRunningForActiveSession` selector below (or compute on the fly)
   *  so consumers always see "am I running?" relative to the active thread. */
  runningBySession: Record<string, boolean>;
  /** Per-session wall-clock ms stamped at send time - the time anchor for the
   *  "开始 · 用时" stat row BEFORE the first assistant content block arrives.
   *  Without this, the stat row only appears when the first delta/tool/plan
   *  lands (which can lag send by seconds while the model "thinks"), leaving
   *  the user with no running feedback. The three isNewTurn stamping sites
   *  (flushDeltas / tool.use / upsertLivePlanBlock) fall back to this value
   *  so the real turnMeta.continues the synthesized row's timing seamlessly.
   *  NOT persisted - it's transient: cleared on turn.done / error / interrupt
   *  / session delete, alongside runningBySession. */
  runningTurnStartedAt: Record<string, number>;
  /** Send-time MODEL anchor: the resolved model id the in-flight turn was sent
   *  with (see resolveSendModel). Consumed by the same three isNewTurn stamping
   *  sites as runningTurnStartedAt to write `turnMeta.model`, so the stream can
   *  show which model produced each turn even though the composer's selection
   *  can change between turns. Read at CREATE time only — unlike the requested
   *  config it can't be retroactively changed by a later model switch.
   *  NOT persisted — transient, same lifetime as runningTurnStartedAt. */
  runningTurnModelBySession: Record<string, string>;
  /** Transient quote-reply references for the currently running wakeup turn
   *  (stamped onto the opener's `turnMeta.replyTo` and shown on `pendingTurn`). */
  runningTurnReplyToBySession: Record<string, TurnReplyQuote[]>;
  /** Per-session "用户已手动停止"哨兵。interrupt() 置位,下一个真正启动的
   *  turn (sendPrompt / editAndResendMessage) 清除。存活期间,迟到的
   *  subagent.update / turn.done 不得复活 running 子代理或保留 running roster
   *  -- 用户的中断是权威意图。NOT persisted - 仅内存态,随 deleteSession
   *  一并清理。 */
  interruptedBySession: Record<string, boolean>;
  /** Per-session "turn ended but the work didn't finish" flag. Set by
   *  `turn.incomplete` (gateway returned an empty final response — the turn
   *  closed with dangling tool_use or no reply text); consumed by the very
   *  next turn.done, which then skips its misleading "回合完成" toast/unread
   *  bump (the turn.incomplete case already toasted a warning). Lifetime is
   *  effectively milliseconds — the adapter always emits turn.incomplete
   *  immediately before turn.done. NOT persisted. */
  turnIncompleteBySession: Record<string, boolean>;
  /** Per-session transient upstream-network issue (the OpenAI bridge's retry
   *  loop: connect timeout / reset / refused — see UpstreamIssueEvent). Set on
   *  `upstream.issue{kind:"retry"}`; cleared on kind:"ok", turn end (turn.done
   *  / error), interrupt, session delete, and a decay timer (a retry that goes
   *  quiet without any terminal event must not pin the hint forever). The chat
   *  renders it beside the streaming spinner so a 10s+ mid-turn stall is
   *  explained instead of looking like a hang. NOT persisted — live feedback. */
  upstreamIssueBySession: Record<string, { cause: string; attempt: number; attempts: number }>;
  /** Per-session LIVE generation rate (estimated tokens/s over the current
   *  streaming burst — see the accumulator near deltaBuf). Written by
   *  flushDeltas while deltas flow; cleared on turn.done / error / interrupt
   *  / session delete. Consumers hide the readout when the snapshot is stale
   *  (lastDeltaAt older than the burst-gap threshold) so the number only
   *  appears while text is actively streaming. NOT persisted — live feedback
   *  only; the turn-end receipt keeps the authoritative token count. */
  streamRateBySession: Record<string, StreamRateSnapshot>;
  /** Per-session unread event counter. Incremented in `ingestEvent` whenever a
   *  noteworthy event (turn done, error, blocking approval/question, background
   *  subagent completion) arrives for a session that is NOT the active session.
   *  Cleared to 0 when the user selects/opens that session (selectSession /
   *  openTab). Drives the red dot badge in the left bar + tab strip. NOT
   *  persisted - unread state is transient and shouldn't survive a restart. */
  unreadBySession: Record<string, number>;
  /** Per-repo git-change version, bumped by the `git.changed` runtime event
   *  (broadcast by the main process after ANY client's commit / stage /
   *  unstage / push / pull / discard / checkout). Git surfaces (mobile Git
   *  screen, desktop GitRepoCard, GitHistoryView) select the counter for the
   *  repo they're viewing and re-fetch when it moves — so a commit on the
   *  phone refreshes the desktop panel and vice versa, with no polling. NOT
   *  persisted — a missed bump just means one manual refresh. */
  gitChangeVersionByRepo: Record<string, number>;
  /** Whether the main window is currently focused (frontmost + not minimized +
   *  the renderer tab is visible). Fed from the Electron `window:focusChanged`
   *  push event + `document.visibilitychange`. The notification layer reads
   *  this to decide between an OS notification (window unfocused) vs an in-app
   *  toast (window focused). NOT persisted. */
  isWindowFocused: boolean;
  claudeInstalled: boolean | null;
  /** Settings modal visibility (opened from the LeftBar ⚙ footer and the CLI-missing CTA). */
  settingsOpen: boolean;
  /** 定时任务查看页(只读)可见性:左栏快捷区「定时任务」入口打开,与设置页
   *  同款覆盖层形态(主区内 absolute inset-0,工作区子树保持挂载)。与
   *  settingsOpen 互斥(后开者关闭先开者)。 */
  schedPageOpen: boolean;
  /** Initial settings section to land on when the modal opens. Callers that
   *  know which section the user wants (e.g. the composer's "管理模型…"
   *  entry → "custom-models" / "pi-models") pass it to setSettingsOpen; null
   *  means "use the persisted last-viewed section". Cleared on close. */
  settingsSection: string | null;
  /** Last settings section the user viewed (set by SettingsPage whenever the
   *  active section changes, deep-linked or clicked). Persisted to
   *  ui.settingsSection so the next plain open of the settings modal lands
   *  where the user left off. Kept as a raw string — SettingsPage validates
   *  it against its nav table (stale ids from older builds fall back to the
   *  first nav item). */
  settingsLastSection: string | null;
  /** "尚未配置模型" dialog visibility. Opened by sendPrompt / editAndResendMessage
   *  when the active provider has no configured model to send with (model is
   *  auto/"default" and nothing is configured). NOT persisted. */
  modelConfigPromptOpen: boolean;
  /** Send-blocked-because-no-model-picked pulse counter. Bumped by the
   *  send-time guard instead of firing a global toast: the ModelDropdown chip
   *  watches this nonce and answers in place — a short shake + a small
   *  floating "请先选择模型" hint anchored above the chip. Monotonic so
   *  repeat sends while blocked re-trigger the nudge. NOT persisted. */
  modelGuardPulse: number;
  /** Command palette (Cmd/Ctrl+K) visibility. Toggled by the global hotkey
   *  wired in App.tsx and by any in-app "command palette" affordance. The
   *  palette itself (CommandPalette.tsx) reads this to mount/unmount. */
  commandPaletteOpen: boolean;
  /** File search dialog visibility. Opened from the Files panel search
   *  button, the `files.search` command, or the Cmd/Ctrl+Shift+F hotkey.
   *  The dialog (SearchDialog.tsx) reads this to mount/unmount. NOT persisted. */
  searchDialogOpen: boolean;
  /** Left sidebar visibility. Lifted from App.tsx local state so the
   *  command palette (and other store consumers) can toggle it. Workspace-only
   *  — the settings view pins it open. NOT persisted (matches original behavior). */
  leftOpen: boolean;
  /** Left-panel hover-peek drawer is slid in. Only meaningful while
   *  leftOpen=false and the workspace is visible: the mounted aside presents
   *  as a fixed floating overlay (no layout space) instead of the pinned
   *  in-flow sidebar. NOT persisted (pure interaction state). Set by the
   *  left-edge trigger strip in App.tsx; dismissed by mouse-leave grace,
   *  scrim click, or collapseLeftPanel. */
  leftPeekOpen: boolean;
  /** Right-panel hover-peek drawer is slid in. Only meaningful while
   *  rightOpen=false and the workspace is visible: the mounted aside presents
   *  as a fixed floating overlay (no layout space) instead of the pinned
   *  in-flow panel. NOT persisted (pure interaction state). Set by the
   *  right-edge trigger strip in App.tsx; dismissed by mouse-leave grace,
   *  scrim click, or pinning the panel. Mirror of leftPeekOpen. */
  rightPeekOpen: boolean;
  /** Right (IDE) panel visibility. Lifted from App.tsx local state. NOT persisted.
   *  `ideFocusNonce` bumps still drive this to `true` (the App effect now
   *  calls setRightOpen(true) instead of touching local state). */
  rightOpen: boolean;
  /** Bottom terminal bar visibility. Lifted from App.tsx local state. NOT
   *  persisted. The bar stays mounted (keep-alive) regardless; this only
   *  controls whether it's expanded. */
  bottomTerminalOpen: boolean;
  /** Terminal dock position: "right" (default) or "bottom". Persisted in settings. */
  terminalPosition: TerminalPosition;
  /** Terminal-CLI enable map (设置 → Agent → 终端会话类型): providerId →
   *  enabled. ABSENT key = enabled, so a CLI type shipped in a later build
   *  lights up without migrating the stored map. The NewTerminalMenu offers
   *  only entries whose value !== false. Persisted as JSON under
   *  TERMINAL_CLI_ENABLED_SETTING_KEY; main never reads it. */
  terminalCliEnabled: Record<string, boolean>;
  /** Browser panel visibility. When true the BrowserPanel overlay mounts over
   *  the workspace and the embedded WebContentsView is shown; false hides both.
   *  NOT persisted (pure in-memory, like the other layout flags). */
  browserPanelOpen: boolean;
  /** Wide-panel (3:7) mode: hides the left sidebar + center editor so the
   *  workspace shows only the chat column (3) and the full right panel (7).
   *  Toggled from the right-panel rail fullscreen button / command palette.
   *  While on, the left sidebar can't be opened. NOT persisted (transient,
   *  like the other layout flags); on exit the pre-enter layout state is
   *  restored from widePanelSnapshot. */
  widePanelOpen: boolean;
  /** Right-panel share (%) of the wide-panel chat|right split; the chat column
   *  gets the remainder. Default 70 → the requested 3:7. Draggable via the
   *  split's Divider; double-click resets to the default. In-memory only. */
  widePanelPct: number;
  /** Layout state captured when wide-panel mode opened, restored on exit.
   *  rightPanelTab is deliberately NOT snapshotted — tab switches the user
   *  makes while in wide mode are respected on exit. */
  widePanelSnapshot: { leftOpen: boolean; rightOpen: boolean; rightWidth: number } | null;
  /** Right IDE panel maximized state: takes 100% of the workbench space below Titlebar.
   *  NOT persisted (pure in-memory layout state). */
  rightPanelMaximized: boolean;
  rightPanelMaximizedSnapshot: { leftOpen: boolean; rightOpen: boolean } | null;
  /** Number of open browser tabs (mirrors BrowserPanel's local tabs state so
   *  the Titlebar toggle button can show a count badge). Updated by the panel
   *  via setBrowserTabCount. NOT persisted. */
  browserTabCount: number;
  /** Browser views the agent opened/reused while the user wasn't watching,
   *  keyed by projectId so background browsing in Project A never lights up
   *  Project B's rail icon. Cleared per project when that project's browser
   *  becomes visible. NOT persisted. */
  agentBrowsingByProject: Record<string, string[]>;
  /** Device-toolbar visibility in the browser panel (the DevTools-style bar
   *  under the address bar with the device dropdown + custom dims + rotate).
   *  Toggled by the 📱 button in BrowserToolbar; a per-session in-memory flag
   *  (NOT persisted) like the other browser layout state. */
  browserDeviceToolbarOpen: boolean;
  /** Open browser tabs, shared between the sidebar (mobile-first) and overlay
   *  (PC fullscreen) containers. Each owns a main-process WebContentsView by
   *  browserId; the view pool survives container swaps. NOT persisted. */
  browserTabs: BrowserTab[];
  browserActiveTabId: string | null;
  /** Browser tabs keyed by projectId so each project retains its own tabs. */
  browserTabsByProject: Record<string, BrowserTab[]>;
  browserActiveTabIdByProject: Record<string, string | null>;
  /** A URL staged by an external entry (e.g. file-tree "open in browser") to
   *  be loaded into the browser panel when no tab exists yet. BrowserPanel's
   *  first-tab effect consumes and clears it. NOT persisted. */
  pendingBrowserUrl: string | null;
  /** Suppression counter for the embedded browser's OS-level WebContentsView.
   *  The native view always floats above renderer DOM, so a renderer-DOM
   *  overlay that must cover it (image lightbox, etc.) increments this while
   *  open; BrowserPanel reacts by hiding the view, and restores it when the
   *  counter returns to zero. A counter (not a boolean) composes correctly
   *  when multiple overlays are open at once. NOT persisted. */
  browserViewSuppressed: number;
  /** True while the user is dragging the right-panel resize divider so
   *  BrowserPanel freezes/shields the OS-level WebContentsView cleanly. */
  browserResizing: boolean;
  /** Session downloads lifted to the store so sidebar↔overlay container swaps
   *  never drop in-flight or completed download chips. */
  browserDownloads: BrowserDownloadState[];
  /** Pending HTTP Basic Auth prompt lifted to the store across mode swaps. */
  browserAuthRequest: BrowserAuthRequest | null;
  /** Default search engine for bare address-bar queries. Persisted. */
  browserSearchEngine: BrowserSearchEngine;
  /** Whether to save & lazy-restore browser tabs across restarts. Persisted. */
  browserRestoreTabs: boolean;
  /** Recently closed tabs stack per project (for Ctrl+Shift+T reopen). */
  closedBrowserTabsByProject: Record<string, ClosedBrowserTabEntry[]>;
  /** Last non-browser global right-panel tab so toggling browser off returns
   *  to where the user came from. */
  browserLastGlobalTab: Exclude<RightPanelGlobalTab, "browser">;
  /** Dedicated right-panel width when viewing the browser tab (px). Persisted. */
  browserRightWidth: number;

  /* ── Draggable pane sizes ──
   *  Persisted as one JSON blob (UI_PANE_WIDTHS_SETTING_KEY) and re-clamped
   *  on hydrate. Updated live during drag (synchronous set); the DB write is
   *  debounced so a drag doesn't hammer the settings table. */
  /** Left sidebar share of the window width, as a percentage 0–100
   *  (default/min 12 — a compact ~259px sidebar on a 2160px window). */
  leftWidthPct: number;
  /** Right IDE panel width in px. */
  rightWidth: number;
  /** Normal right panel width in px when not in expanded preview mode. */
  normalRightWidth: number;
  /** Preview right panel width in px when in expanded preview mode. */
  previewRightWidth: number;
  /** True when right panel is automatically expanded for single-mode file preview. */
  isRightPreviewExpanded: boolean;
  /** File preview column share (%) in FilesPanel dual-column mode. */
  fileTreeSplitPct: number;
  /** Diff preview column share (%) in GitPanel dual-column mode. */
  gitDiffSplitPct: number;
  /** Currently selected file for diff preview in GitPanel. */
  selectedGitDiffFile: SelectedGitDiffTarget | null;
  /** Monotonic counter bumped whenever git status changes to notify listeners. */
  gitStatusNonce: number;
  /** Bottom terminal bar height in px (when expanded). */
  bottomTerminalHeight: number;

  /** Editor-column share of the center pane, as a percentage 0–100. The chat
   *  column gets the remainder. Only meaningful when a file is open. */
  editorWidthPct: number;
  /** Permission mode for the next session. The 6-value union
   *  (default / acceptEdits / plan / bypassPermissions / dontAsk / auto)
   *  mirrors the Claude Agent SDK's accepted literals; the composer chip
   *  only surfaces the 4 user-facing ones. See PermissionMode in
   *  @contracts/runtime for the full list. */
  permissionMode: PermissionMode;
  /** Default working environment for NEW sessions: "local" (project root),
   *  "wt-detached" (isolated detached checkout — experimental verification)
   *  or "wt-branch" (isolated checkout on a generated `mcode/*` branch —
   *  real feature work). The worktree materializes on the first turn.
   *  Persisted (settings key `session.worktreeDefault`, same three-value
   *  strings) so the choice sticks across restarts. Flipping the chip while
   *  the ACTIVE
   *  session is still an un-materialized intent edits THAT session instead
   *  (see setEnvChoice) — the slot itself only seeds new rows. */
  envChoice: EnvChoice;
  /** Provider powering the next session ("claude-sdk" / "pi-sdk"). Chosen in
   *  the composer's provider chip; persisted on the session row at creation.
   *  Once a session has messages, this is read-only (a session's provider is
   *  fixed at creation). */
  providerId: string;
  /** Model for the next session ("default" = let claude pick). → --model. */
  model: string;
  /** Custom-model config bound to the active session (null = built-in). */
  customModelId: string | null;
  /** Last user-picked composer config per provider ("记住每个 SDK 上次选的
   *  模型 / 思考级别 / 权限级别"). The model binding is written by setModel /
   *   setCustomModel; the thinking-level + permission-mode slots by setEffort /
   *   setPermissionMode; setProvider stashes the OUTGOING provider's full
   *  snapshot and restores the target's remembered one — switching SDKs back
   *  re-selects what the user last used with that provider (values the target
   *  doesn't declare are snapped to "default" via coerceSlotsForProvider)
   *  instead of carrying the outgoing provider's values over. startSession
   *  seeds a NEW thread from the entry too (view slots can carry a visited
   *  thread's stale config — the entry is the user's standing pick for the
   *  SDK). Persisted as part of the composer selection setting. Entries whose
   *  model was deleted are dropped (see validateComposerSelection). */
  lastModelByProvider: Record<
    string,
    {
      model: string;
      customModelId: string | null;
      /** Optional: older persisted entries carry only the model binding. */
      effort?: EffortLevel;
      permissionMode?: PermissionMode;
    }
  >;
  /** User-defined custom-model configs (desensitized — tokens masked). */
  customModels: CustomModelPublic[];
  /** Models/auth auto-discovered from the user's local Claude CLI setup
   *  (`~/.claude/settings.json`, OAuth credentials, or env vars). */
  claudeCliConfig: ClaudeCliModelConfig | null;
  /** Currently active/synced Claude provider id (mirrors settings sync state). */
  activeClaudeProviderId: string | null;
  /** Currently picked Claude role in the composer dropdown (disambiguates roles sharing a model id). */
  activeClaudeRole: ClaudeMenuRoleKey | null;
  /** Registered AI backends from `provider.list`. Empty until initDeferred. */
  providers: ProviderInfo[];
  /** Pi SDK models the user can pick (from ~/.pi/agent/models.json +
   *  injected apiKeys). Populated by `reloadPiAvailableModels` — used by
   *  ModelDropdown when the active provider is pi-sdk, since pi's
   *  `capabilities.builtinModels` is empty (models are dynamic). */
  piAvailableModels: BuiltinModelOption[];
  /** Per-model thinkingLevelMap from ~/.pi/agent/models.json, keyed by
   *  `<provider>/<modelId>` (the pi session.model shape). Populated by
   *  `reloadPiAvailableModels` — the effort chip / coercion filter a model's
   *  不支持 levels out of the composer's ladder (see resolveEffortLevels).
   *  Absent ref = no filter (builtin catalog / legacy rows show all levels). */
  piModelMaps: Record<string, PiThinkingLevelMap>;
  /** Codex models the user can pick (configured third-party providers from
   *  the settings panel, projected to "providerId/modelId"). Populated by
   *  `reloadCodexAvailableModels` — used by ModelDropdown when the active
   *  provider is codex-sdk, since codex's `capabilities.builtinModels` is
   *  empty (models come from user config, mirroring pi). */
  codexAvailableModels: BuiltinModelOption[];
  /** OpenCode (v2) models from the official server (official-login surface —
   *  Zen free models appear even without login). Populated by
   *  `reloadOpencodeAvailableModels`; used by ModelDropdown when the active
   *  provider is opencode-sdk. */
  opencodeAvailableModels: OpenCodeModelOption[];
  /** Per-model reasoning-effort variants from the server's model list, keyed
   *  by "providerID/modelId" (the opencode session.model shape). The effort
   *  chip filters a model's ladder against this — models without variants
   *  hide the chip entirely (see resolveEffortLevels; the opencode analogue
   *  of piModelMaps). Absent key = no filter (provider ladder shows). */
  opencodeModelVariants: Record<string, string[]>;
  /** Antigravity (`agy acp`) models parsed from `agy models` (with folded
   *  `<family>-<level>` groups). */
  antigravityAvailableModels: AntigravityModelOption[];
  antigravityModelVariants: Record<string, string[]>;
  antigravityModelsLoading: boolean;
  antigravityModelsError: string | null;
  /** Account profile id that `antigravityAvailableModels` currently reflects. */
  antigravityModelsAccountId: string | null;
  /** Per-account cached Antigravity model lists so switching between sessions
   *  bound to different accounts doesn't flash stale or empty lists. */
  antigravityModelsByAccount: Record<
    string,
    { models: AntigravityModelOption[]; variants: Record<string, string[]>; error: string | null }
  >;
  /** Saved Antigravity (`agy acp`) account profiles & global fallback id. */
  antigravityAccounts: AntigravityAccountPublic[];
  antigravityAccountsLoaded: boolean;
  antigravityActiveAccountId: string;
  /** Per-project Antigravity account preference (`projectId → accountId`). */
  antigravityAccountByProject: Record<string, string>;
  /** Monotonic counter bumped whenever an Antigravity account switch occurs. */
  antigravityAccountVersion: number;
  /** Whether each composer config list has landed (initDeferred reloads run
   *  concurrently). validateComposerSelection stays hands-off until ALL are
   *  in — validating against a not-yet-loaded list reads "empty" as "the
   *  model was deleted" and would wipe (and persist the wipe of) a
   *  legitimate pick purely because another IPC won the race. */
  providersLoaded: boolean;
  customModelsLoaded: boolean;
  claudeCliLoaded: boolean;
  piModelsLoaded: boolean;
  codexModelsLoaded: boolean;
  opencodeModelsLoaded: boolean;
  antigravityModelsLoaded: boolean;
  /** Discovered skills for the composer `/` menu. Cached per active project
   *  (global ~/.claude/skills + the project's .claude/skills); refreshed on
   *  init and project switch. Empty list = no skills installed. */
  skills: SkillInfo[];
  /** Reasoning effort for the next session ("default" = don't pass --effort).
   *  Defaults to "high" so new sessions get the most thinking out of the
   *  box — users can cycle down to Auto if they want claude to pick. */
  effort: EffortLevel;
  /** Latest task list per session (from claude's TodoWrite; null = none yet). */
  todosBySession: Record<string, TodoItem[]>;
  /** Per-session plan-mode draft (empty = not in plan mode). Drives the
   *  Plan section of the activity capsule. */
  planBySession: Record<string, PlanDraft>;
  /** Per-session permission mode remembered prior to the model entering plan
   *  mode self-initiated (via EnterPlanMode). Restored when exiting plan mode
   *  via ExitPlanMode approval. Cleared if the user manually overrides the
   *  mode in the composer while in plan mode. */
  prePlanPermissionModeBySession: Record<string, PermissionMode>;
  /** Per-session plan text selected for viewing in the editor column as a
   *  plan tab. null = no plan tab open. Set when the user clicks a plan title
   *  in the activity popover or a plan card in the message stream; cleared on
   *  close / session reset. Ephemeral (not persisted). */
  planDrawerPlanBySession: Record<string, string | null>;
  /** Per-session flag: when true AND planDrawerPlanBySession[sid] is non-null,
   *  the editor column shows the PlanViewer (plan tab is "active"). Switching
   *  to a file tab sets this false (but keeps the plan text so the plan tab
   *  can be re-activated). Ephemeral. */
  planTabActiveBySession: Record<string, boolean>;
  /** Per-session edited draft of a pending plan approval. When the user edits
   *  the plan in the Monaco editor (opened from the approval prompt via
   *  "编辑计划"), the edited text is staged here so PlanApprovalPrompt picks
   *  it up as its draft - the user still confirms via 批准并执行, so editing
   *  in the editor never auto-approves. Cleared on submitPlanApproval /
   *  closePlanDrawer / session reset. Ephemeral (not persisted). */
  planApprovalDraftBySession: Record<string, string>;
  /** Mobile-shell fullscreen viewer target (see {@link MobileViewerTarget}).
   *  null = closed. Ephemeral (not persisted). */
  mobileViewer: MobileViewerTarget | null;
  /** Bumped on mobile when `revealRightFilesPanel()` is invoked (e.g. tapping
   *  an `@project` chip in Bot chat or "open worktree files"), letting
   *  `AppMobile` switch straight to the Files view. */
  mobileFilesRevealNonce: number;
  /** Per-session subagent roster (REPLACE semantics from `subagent.update`).
   *  Empty array = no subagents active. Includes recently-completed ones
   *  until the next turn clears them. */
  subagentsBySession: Record<string, SubagentSnapshot[]>;
  /** Per-session subagent live transcripts (the side-panel subagent viewer).
   *  Outer key = sessionId, inner key = the spawning Task tool_use id (same
   *  id as SubagentSnapshot.toolUseId). NOT persisted — process-lifetime
   *  data rebuilt each turn; cleared when a new turn starts (mirroring the
   *  roster's rebuild cycle). */
  subagentTranscriptsBySession: Record<string, Record<string, SubagentTranscriptBlock[]>>;
  /** Per-session roster of the agent's tracked bash commands (REPLACE
   *  semantics from `bash-tasks.update`) — the model-started processes
   *  (dev servers, long scripts) the activity console's「运行命令」node
   *  lists with per-task stop controls. NOT persisted: the CLI and every
   *  command it spawned die with the app, so a restart starts empty. */
  bashTasksBySession: Record<string, BashTaskSnapshot[]>;
  /** Per-session roster of discovered agent-started services (REPLACE
   *  semantics from `services.update` — the main-process service scanner's
   *  ground-truth port scan: listening sockets under the session's CLI
   *  subtree, nohup orphans included). The activity console's「服务」node
   *  lists them with port/open/stop controls. NOT persisted — entries live
   *  exactly as long as the socket does. */
  servicesBySession: Record<string, ServiceSnapshot[]>;
  /** Per-session context-window snapshot (from `token-usage.updated` events).
   *  The adapter already did all the math (usedTokens / maxTokens / pct /
   *  warning), so the renderer only stores + renders. Keyed by sessionId so
   *  each tab shows its own occupancy. Hydrated from the session row on
   *  select/open (the snapshot is persisted), then kept live as
   *  `token-usage.updated` events stream in. */
  contextSnapshotBySession: Record<string, ContextSnapshot>;
  /** Per-session, append-only log of finalized turn usage snapshots.
   *  Appended at `turn.done` from the latest ContextSnapshot, so each entry
   *  is the post-turn token/cost breakdown for one completed turn. Used by
   *  the activity capsule's "上下文消耗" section to show a per-turn history
   *  + a session total. Ephemeral (not persisted): a restart starts empty,
   *  same as todos/subagents. */
  usageHistoryBySession: Record<string, TurnUsageRecord[]>;
  /** Per-session pending AskUserQuestion. Keyed by sessionId so a
   *  question popping up in tab B doesn't clobber tab A's. The sessionId
   *  lives on the inner record for cross-checking at render time.
   *
   *  `requestId` correlates the answer back to the provider's pending
   *  user-input Deferred — submitting answers resolves that Deferred so
   *  the SAME turn continues (it does NOT start a new turn). Absent only
   *  for the sentinel-fallback path (no Deferred to resolve). */
  pendingQuestionBySession: Record<string, { questions: AskUserQuestionItem[]; requestId?: string }>;
  /** Per-session tool-approval queue. The head (index 0 of the sub-array
   *  for the session) is what's rendered in the composer overlay. The
   *  top-level array holds all sessions' pending approvals; UI filters
   *  by sessionId. */
  pendingApprovals: ApprovalRequestEvent[];
  /** Per-session pending ExitPlanMode approval. Unlike tool approvals
   *  (which queue), plan approval is one-at-a-time per session — the model
   *  calls ExitPlanMode once per plan. `null` = no plan awaiting decision.
   *  Keyed by sessionId so each tab tracks its own. */
  pendingPlanApprovalBySession: Record<string, PlanApprovalRequestEvent>;

  /** Files modified or created in the most recent turn (for the
   *  "本轮文件" rewind card). Per-session: a new turn in session A does
   *  not overwrite session B's card. The card is cleared on
   *  `turn.rewound` for the same session. */
  turnFilesBySession: Record<string, TurnFileEntry[]>;

  /** Ephemeral pre-modification file contents captured live via `turn.filePre`
   *  before a turn finishes, so Write cards can render a before/after diff
   *  mid-turn instead of waiting for `turn.files`. Cleared when `turn.files`
   *  freezes the snapshot into messages. */
  liveBeforeBySession: Record<string, Record<string, string>>;

  /** Per-session user-placed message bookmarks (selection → "添加书签").
   *  Persisted on the session row; hydrated on select/open so the capsule
   *  segment + timeline markers survive a reopen. Per-session for the same
   *  tab-isolation reason as turnFilesBySession. Stale entries (their
   *  message was truncated away by an edit-resend) are kept until the user
   *  deletes them — the popover renders them greyed out. */
  bookmarksBySession: Record<string, SessionBookmark[]>;

  /** Per-session ephemeral queue of absolute file paths the user wants added
   *  to the composer as file-reference tags (e.g. from the file-tree context
   *  menu's "Add to chat" action). The owning ChatPane drains its session's
   *  queue via {@link drainChatFileQueue} and converts the paths to tags.
   *  NOT persisted - it's a one-shot hand-off channel, not session data. */
  chatFileQueueBySession: Record<string, string[]>;

  /** Per-session ephemeral queue of historical sessions referenced via sidebar
   *  context menu ("Reference in current/new session"). ChatPane drains via
   *  {@link drainChatSessionRefQueue} and converts them into session tags. */
  chatSessionRefQueueBySession: Record<string, QueuedSessionReference[]>;

  /** Per-session ephemeral queue of DOM elements picked from the embedded
   *  browser panel. The owning ChatPane drains its session's queue via
   *  {@link drainChatElementQueue} and converts each to an element tag. Same
   *  one-shot hand-off pattern as chatFileQueueBySession. NOT persisted. */
  chatElementQueueBySession: Record<string, PickedElement[]>;

  /** Per-session ephemeral queue of Markdown review annotation batches pushed
   *  from the preview annotation bar. ChatPane drains via
   *  {@link drainChatAnnotationQueue} and converts them into an annotation tag. */
  chatAnnotationQueueBySession: Record<string, MdAnnotation[][]>;

  /** Staged DOM elements with per-element annotations picked in the embedded
   *  browser panel (shared between sidebar and overlay modes). */
  browserPickedElements: BrowserElementAnnotation[];
  /** Currently expanded/editing item in `browserPickedElements`. */
  activeBrowserPickedId: string | null;
  /** Preferred behavior when picking elements in the embedded browser:
   *  `annotate` opens the in-page popover to write notes; `instant` sends the
   *  element straight to the chat input box. */
  browserPickBehavior: BrowserPickBehavior;
  /** Per-session ephemeral queue of browser element annotation batches pushed
   *  from the browser panel. ChatPane drains via
   *  {@link drainChatElementAnnotationQueue}. */
  chatElementAnnotationQueueBySession: Record<string, BrowserElementAnnotation[][]>;

  /** Per-session FIFO prompt queue. Populated when the user "排队" a prompt
   *  while the session is busy; auto-drained (head sent) when the session
   *  goes fully idle (no running turn AND no running background subagent).
   *  Keyed by sessionId so the queue survives tab switches — draining lives
   *  in the store's event handlers, where there's no component to hold it.
   *  NOT persisted: ephemeral run-ahead buffer, not session history. */
  promptQueueBySession: Record<string, QueuedPrompt[]>;

  /** Per-session composer draft (typed-but-unsent content + attachment chips).
   *  Written through by the ChatPane on every composer change; restored when
   *  the session's pane remounts (single-mode thread switch, tab close/reopen)
   *  so the user's input survives thread switches. NOT persisted — in-memory
   *  only, cleared once the draft is sent or the session is deleted. */
  composerDraftBySession: Record<string, ComposerDraft>;

  /* ── Side chat (right-panel ask tab) ──
   *  Side chats are full sessions with kind="side" + parentSessionId, hidden
   *  from every left-bar list (repo queries exclude them). They run fully
   *  concurrent with their parent — RuntimeManager keys everything by
   *  sessionId — and are managed here, keyed by their PARENT session id. */
  /** Loaded side-chat lists, keyed by parent (main) session id. Hydrated on
   *  demand when the ask tab opens or the active main session changes
   *  (hydrateSideChats); NOT part of sessionsByProject. Ordered by
   *  created_at DESC (newest Q&A thread first), matching the repo query. */
  sideChatsByParent: Record<string, Session[]>;
  /** The side chat currently open in the ask tab's chat view; null = the
   *  list view is showing. NOT reset on main-session switch — the panel
   *  derives "activeSideChat belongs to the current parent" and falls back
   *  to the list view when it doesn't, so switching threads can't strand
   *  the user in another thread's chat view. */
  activeSideChatId: string | null;
  /** One-shot seed text waiting to be dropped into a side chat's composer,
   *  keyed by the SIDE chat's session id. Written by askInSideChat (the
   *  message-stream selection toolbar's "发送到侧边对话" action), consumed and
   *  drained by the side chat's own ChatPane instance. One-shot channel,
   *  not persisted — same hand-off pattern as chatFileQueueBySession. */
  sideChatSeedBySession: Record<string, string>;
  /** One-shot "open this subagent's transcript" request from outside the
   *  side panel (the ActivityPopover's subagent row click). Carries the
   *  PARENT session id (ownership check) + the subagent's taskId; consumed
   *  and drained by SideChatPanel. Not persisted. */
  pendingSubagentView: { sessionId: string; taskId: string } | null;
  /** One-shot "open this session and jump to this message" request.
   *  Producers: the Ctrl+K palette's bookmark result click, and the turn
   *  flow panel's step rows (locate-in-chat navigation). Consumed by the
   *  target session's ChatPane once the message stream holds the target
   *  message (openTab's history prefetch is async); cleared without jumping
   *  when the history is loaded but the message is gone (stale bookmark /
   *  truncated by an edit-resend). Not persisted. */
  pendingBookmarkJump: {
    sessionId: string;
    messageId: string;
    excerpt?: string;
  } | null;

  /* ── IDE right-panel state ──
   *  Editor state (open files, active file, view mode, expanded tree dirs)
   *  is PER-PROJECT: switching to project B shows B's open files, and
   *  switching back to A restores A's. This mirrors the per-session bucket
   *  pattern (messagesBySession, todosBySession). Keyed by projectId.
   *
   *  A few IDE prefs remain global (not per-project) because they express a
   *  user preference, not project state: rightPanelTab, ideEditorMode,
   *  ideFocusNonce. */
  /** Active GLOBAL tab in the right panel (files/git/orch). Persisted
   *  so reopening the app restores the last-used inspector. The session-scoped
   *  "turns"/"sidechat"/"browser" tabs are NOT part of this value — they live
   *  in sessionRightTabsBySession and shadow it while one of them is active. */
  rightPanelTab: RightPanelGlobalTab;
  /** User customization for the right-panel top rail: display style, semantic
   *  tints, pinned order, hidden items, and per-item color overrides.
   *  Persisted under UI_RIGHT_PANEL_RAIL_CONFIG_SETTING_KEY. */
  rightPanelRailConfig: RightPanelRailConfig;
  /** Per-session open set + active tab of the session-scoped right-panel tabs
   *  ("turns" / "sidechat" / "browser"). Outer key = sessionId. `open` is
   *  insertion-ordered (rail icon order); `active` must be a member of `open`
   *  (null = none of them is showing — the panel falls back to the global
   *  rightPanelTab). NOT persisted: follows the session across switches
   *  within the app lifetime, resets on restart. */
  sessionRightTabsBySession: Record<
    string,
    { open: SessionRightPanelTabId[]; active: SessionRightPanelTabId | null }
  >;
  /** Per-project terminal quick-commands. Outer key = projectId, value = that
   *  project's saved commands. Persisted as a JSON object (keyed by projectId)
   *  in the settings table; read/written by the terminal toolbar's commands
   *  menu and the settings → terminal panel. */
  customCommandsByProject: Record<string, CustomCommand[]>;
  /** Per-Bot selected workspace id for the right-hand `FilesPanel` switcher
   *  (project.id, `worktree:<norm>`, or `__mcode_bots_home__:<botId>`). */
  botFileWorkspaceByBot: Record<string, string>;
  /** Per-project ordered list of absolute file paths open in the Monaco
   *  editor area. Drives the OpenTabsBar. Persisted as a JSON object keyed
   *  by projectId. */
  ideOpenFilesByProject: Record<string, string[]>;
  /** Per-project currently-active file (member of the project's open list,
   *  or null). Persisted as a JSON object keyed by projectId. */
  ideActiveFileByProject: Record<string, string | null>;
  /** Per-project Markdown preview annotations (can span multiple `.md` files).
   *  Persisted under UI_IDE_MD_ANNOTATIONS_SETTING_KEY; never mutates source files. */
  mdAnnotationsByProject: Record<string, MdAnnotation[]>;
  /** Whether the right-side Marginalia Rail is expanded in Markdown preview. */
  mdAnnotationRailOpen: boolean;
  /** One-shot jump target when clicking an annotation in the cross-file drawer. */
  pendingAnnotationJump: { filePath: string; annotationId: string; nonce: number } | null;
  /** Per-project per-file view mode ("diff" shows before-vs-current; "edit"
   *  is the normal editor). Outer key = projectId, inner key = filePath.
   *  NOT persisted — resets each session, since the `before` snapshot only
   *  exists for the latest turn anyway. */
  ideFileViewModeByProject: Record<string, Record<string, FileViewMode>>;
  /** How opening a file affects the open-file list:
   *   - "tabs"    (default): each file accumulates as a tab.
   *   - "replace": opening a file replaces whatever was open (≤1 file at a
   *     time). Persisted in the settings table. Global (not per-project). */
  ideEditorMode: IdeEditorMode;
  /** Where a git-diff click opens the diff viewer:
   *   - "center"  (default): center-area Monaco editor (existing behavior).
   *   - "dialog": a floating modal dialog with multiple diff tabs.
   *  Persisted in the settings table. Global (not per-project). */
  gitDiffOpenMode: GitDiffOpenMode;
  /** Whether line numbers are shown in diff views (DiffView, DiffPane, GitDiffPreviewPane).
   *  Defaults to false. Persisted in settings table under UI_DIFF_SHOW_LINE_NUMBERS_SETTING_KEY. */
  diffShowLineNumbers: boolean;
  /** Diff tabs currently open in the Git diff dialog (the "dialog" open-mode).
   *  Ephemeral (NOT persisted) - restarting clears them. Dedup by file path. */
  gitDiffDialogTabs: GitDiffDialogTab[];
  /** Active tab id in the Git diff dialog, or null when none. Ephemeral. */
  gitDiffDialogActiveId: string | null;
  /** Whether the Git diff dialog is currently shown. Closing it keeps the
   *  tabs; the Git panel toolbar button re-opens it. Ephemeral. */
  gitDiffDialogOpen: boolean;
  /** How the Git diff dialog presents its open diff files:
   *   - "tabs"   (default): show a top tab strip + the left file list.
   *   - "single": hide the tab strip; navigate via the left file list only.
   *  Ephemeral (NOT persisted) - restarting resets to "tabs". */
  gitDiffDialogViewMode: "tabs" | "single";
  /** Per-project absolute directory paths expanded in the file tree.
   *  Persisted as a JSON object keyed by projectId so each project's tree
   *  re-opens to where the user left it. */
  ideExpandedDirsByProject: Record<string, string[]>;
  /** Per-project per-file git diff pair for the center Monaco DiffEditor.
   *  - Working-tree clicks stash `{ before }` only → DiffPane reads disk as after.
   *  - History clicks stash `{ before, after }` → DiffPane uses both blobs (no disk).
   *  Ephemeral (NOT persisted). Outer key = projectId, inner key = abs filePath. */
  gitDiffByProject: Record<string, Record<string, { before: string; after?: string }>>;
  /** Per-project per-file "open-as-diff" before-snapshot override. When a
   *  turn-files card opens a file for review it passes the card's frozen
   *  `before` (works for HISTORICAL turns too, whose snapshot is gone from
   *  turnFilesBySession). FileEditor uses this as a fallback diff source.
   *  Ephemeral (NOT persisted) - a stale before is harmless: the worst case
   *  is an outdated left pane until the user closes the file. */
  ideDiffBeforeByProject: Record<string, Record<string, string>>;
  /** Custom-model id used for git-commit-message generation, or null for
   *  built-in. Persisted in the settings table. */
  commitGenModel: string | null;
  /** Prompt template for commit-message generation. Persisted. Empty = use
   *  the built-in default (defined in the main-process handler). */
  commitGenPrompt: string;
  /** Custom-model id used for AI git-conflict resolution, or null for the
   *  built-in model. Stored as `"configId:roleKey"`. Persisted in the settings
   *  table; independent of commitGenModel so the two can use different models. */
  conflictResolveModel: string | null;
  /** Whether auto thread-title generation is enabled. When true, the main
   *  process fires a one-shot LLM call on a session's first user message to
   *  generate a short Chinese title. Persisted in the settings table. */
  titleGenEnabled: boolean;
  /** Custom-model id used for auto thread-title generation, or null for the
   *  built-in model. Stored as `"configId:roleKey"`. Persisted in the settings
   *  table; independent of the other gen models. */
  titleGenModel: string | null;
  /** Selected Claude output style name (built-in id or custom style name), or
   *  null = never configured → the CLI default style. Persisted in the
   *  settings table; injected per-turn by the Claude provider. */
  outputStyle: string | null;
  /** Per-repo collapsed state in the Git panel. Persisted in the settings
   *  table as a JSON-encoded Record<string, boolean>. */
  collapsedGitRepos: Record<string, boolean>;
  /** Monotonically-increasing counter bumped whenever something requests the
   *  right panel's attention (e.g. the 审查 button on a turn-files card).
   *  App.tsx watches this via effect and opens the panel if collapsed —
   *  decoupling the store (which can't reach into App's local state) from
   *  the visibility toggle. */
  ideFocusNonce: number;

  /** Pending "reveal in file tree" target — set by the turn-files card's
   *  定位到工作树 button. FileTree expands the target's ancestor dirs and
   *  scrolls it into view whenever this object's identity changes (the nonce
   *  makes every request a new object, like ideRevealNonce). Not
   *  consumed/cleared — the effect only reacts to change, a stale value is
   *  inert. Not persisted. */
  ideTreeReveal: { filePath: string; nonce: number } | null;

  /** Last file path copied from the file tree ("复制"). Held in the store so
   *  it survives tree refreshes and project switches (cross-project paste).
   *  Ephemeral — not persisted across app restarts. */
  ideCopiedFile: string | null;

  /** Pending goto-definition reveal target. When non-null, the EditPane for
   *  `filePath` should scroll to (line, column) and place the caret there on
   *  mount/nonce-bump, then clear this. Driven by `openFileInIde` line/col.
   *  `endLine` (chat file links' `#L133-L152` anchors) turns the reveal into
   *  a selected + highlighted range. */
  idePendingReveal: { filePath: string; line: number; column: number; endLine?: number } | null;
  /** Monotonic counter bumped whenever idePendingReveal is set, so an
   *  already-mounted EditPane re-runs its reveal effect. */
  ideRevealNonce: number;

  /** Per-project editor navigation-history BACK stack (Alt+←). Each entry is
   *  a location the user navigated AWAY from (goto-definition invocation,
   *  file switch). Ephemeral — NOT persisted; resets each session. */
  navBackByProject: Record<string, NavEntry[]>;
  /** Per-project editor navigation-history FORWARD stack (Alt+→). Filled by
   *  navigateBack (the location left behind), cleared by any new push. */
  navForwardByProject: Record<string, NavEntry[]>;

  /** Language server states, hydrated from `api.lsp.list()` in initDeferred.
   *  Empty array until first load completes. Not persisted (re-fetched each
   *  startup from the main process). */
  lspLanguages: LspLanguageState[];

  /** Agent runtime states (claude/codex/pi download-on-demand), hydrated
   *  lazily when the settings panel mounts. Empty until first load. Not
   *  persisted. Install progress merges in from `runtimes:event` pushes. */
  runtimes: RuntimeAgentState[];

  /** Software-update-style reminder: opened ONCE per app launch by
   *  `reloadRuntimes` when any agent's active runtime lags this build's
   *  expected version (the app itself updated; the managed copy under
   *  userData/runtimes is stale). See RuntimeUpdatePrompt. */
  runtimeUpdatePromptOpen: boolean;

  /** Language-server lifecycle phase per `${workspacePath}::${language}`,
   *  driven by `lsp:event` stateChanged pushes (see LspStateChangedPayload).
   *  The editor toolbar reads it to show a loading pill while a server starts
   *  and a failure notice when it couldn't start. Ephemeral. */
  lspPhasesByWorkspace: Record<string, { phase: "starting" | "running" | "stopped" | "importing"; error?: string; detail?: string }>;

  /** True once `init()` has started - guards against React StrictMode's
   *  double-effect in dev firing init twice. */
  _initStarted: boolean;

  /* ── Agent orchestration (docs/orchestration-plan.md) ── */
  /** Orchestration prefs (trigger mode / defaults). null until loaded. */
  orchRunsBySession: Record<string, never[]>;
  /** Worker sub-session rows fetched on demand (the DAG panel's "open worker"
   *  action) — the final findSession fallback so worker tabs resolve titles
   *  and config-sync. Keyed by worker session id. */
  orchWorkersById: Record<string, Session>;
  /** 定时任务列表(scheduled tasks)。首个消费者懒加载;此后每次
   *  `automation.event` 推送全量重拉(任务表小,整读整写最简单可靠)。 */
  automations: Automation[];
  /** true after the first successful `automation.list` (guards re-opens). */
  automationsLoaded: boolean;
  /** Fingerprint (FNV-1a hex of the card's raw JSON) of every 定时任务提案
   *  card the user has CONFIRMED. Persisted in the settings table so the
   *  card's「已创建」state survives restarts and is INDEPENDENT of the task
   *  row's existence — deleting the task never re-opens the proposal. */
  confirmedProposalFps: string[];
  /** true after the first confirmed-proposals load (guards re-fetch). */
  confirmedProposalFpsLoaded: boolean;
  /** 右栏「定时任务」tab 当前选中的任务(automation id);null = 列表首个。 */
  schedSelectedId: string | null;
  /** 左栏发起者徽标点击后进入的过滤:只看该会话发起的任务。null = 全部。 */
  schedFilterParent: string | null;
  /** Optional one-shot request to open the global Scheduled Tasks Center
   *  directly in its unified create/edit composer view (optionally seeded from
   *  an in-chat proposal card or an existing task). */
  schedEditorRequest: {
    mode: "create" | "edit";
    taskId?: string | null;
    draft?: {
      title?: string;
      prompt?: string;
      projectId?: string | null;
      parentSessionId?: string | null;
      providerId?: string;
      model?: string;
      customModelId?: string | null;
      antigravityAccountId?: string | null;
      effort?: string;
      permissionMode?: string;
      schedule?: AutomationSchedule;
      pluginRefs?: AutomationPluginRef[];
      filePaths?: string[];
      skillNames?: string[];
      webhookConfig?: AutomationWebhookConfig | null;
    };
  } | null;
  /** Orchestrator event subscription state; true after `initDeferred`
   *  subscribes (guards against double-subscription). */
  _orchSubscribed: boolean;
  /** 自动编排开关 per session:开启时,发送的想法在本会话内以编排规划者
   *  模式执行(orchestration 标记 → main 注入规划者提示与 orch_submit_plan
   *  工具 → 会话内产出画布)。历史照常累积,多轮调整天然携带上下文。
   *  内存态,默认关。 */
  orchAutoBySession: Record<string, boolean>;
  /** 画布/面板当前选中(右栏 orch 页签):taskId 非空 = 节点详情,
   *  taskId=null 且 edge 缺省 = 该 run 的运行总览(点画布空白进入),
   *  taskId=null 且 edge 存在 = 依赖连线详情(点画布连线进入)。
   *  null = 会话级 runs 列表(closeOrchSelection 退回)。 */
  orchNodeSelection: {
    runId: string;
    taskId: string | null;
    edge?: { upstream: string; downstream: string };
  } | null;

  // actions
  init: () => Promise<void>;
  /** Deferred (non-critical) hydration kicked off by `init()` after the
   *  first-paint essentials are done. Loads health-check, custom models,
   *  appearance extras, and IDE/git panel prefs - none of which are needed
   *  for the first visible frame. */
  initDeferred: () => Promise<void>;
  addProjectFromFolder: () => Promise<string | null>;
  selectProject: (projectId: string) => Promise<void>;
  toggleProjectExpanded: (projectId: string) => void;
  /** Flip a project's left-bar view between local threads and worktree
   *  groups (drives the project row's fork toggle). */
  setProjectWorktreeView: (projectId: string, on: boolean) => void;
  /** Toggle a worktree group node's expanded state in the left-bar tree
   *  (keyed by raw worktree path; normalized internally). */
  toggleWorktreeExpanded: (worktreePath: string) => void;
  /** Set (or clear, empty name) the left-bar display name for a worktree
   *  directory. Optimistic local patch + fire-and-forget settings write. */
  renameWorktree: (worktreePath: string, name: string) => Promise<void>;
  setArchivedViewOpen: (open: boolean) => void;
  /** Flip a group header's collapsed state in the "grouped" project view
   *  (absent key = expanded; the flip tests plain truthiness like
   *  `toggleWorktreeExpanded`). Explicit toggles persist. */
  toggleGroupCollapsed: (groupName: string) => void;
  /** Explicit open/close of the pinned-sessions / pinned-projects sections
   *  (the reveal effect force-opening them routes through here too — the
   *  section visibly opens, so persisting what's on screen is correct). */
  setPinnedSessionsOpen: (open: boolean) => void;
  setPinnedProjectsOpen: (open: boolean) => void;
  /** Fetch the next page of active sessions for a project and append it to
   *  `sessionsByProject[projectId]`. No-op when there are no more to load. */
  loadMoreSessions: (projectId: string) => Promise<void>;
  /** Fetch the next page of a project's ARCHIVED bin and append it to
   *  `archivedSessionsByProject[projectId]` (mobile only — the archived bin
   *  paginates over the network; desktop loads it unpaginated and this is a
   *  permanent no-op there). */
  loadMoreArchivedSessions: (projectId: string) => Promise<void>;
  /** Web transport only: fetch the session's FULL row (heavy payloads) via
   *  `session:get` and patch it into the list caches, so the sync hydrate
   *  path (todos / plan / subagents / context ring / transcripts) reads real
   *  data instead of the slimmed list row. No-op on desktop and after the
   *  first successful fetch per session. */
  ensureSessionDetail: (sessionId: string) => Promise<void>;
  /** (Re)fetch a project's worktree-bound threads in full and merge them into
   *  the cache's worktree section (local section untouched). A directory
   *  holds few threads, so this is unpaginated (capped well beyond realistic
   *  use). Fired on init, project expand and project selection; the
   *  `session.changed` reducer maintains the section incrementally in
   *  between. No-op when the project's cache isn't loaded (init brings both
   *  sections together). */
  loadWorktreeSessions: (projectId: string) => Promise<void>;
  startSession: (projectId?: string, overrides?: { providerId?: string; model?: string; customModelId?: string | null; worktreePath?: string; /** Force the working-environment intent (bypasses the composer's env chip — e.g. a conflict-resolution session must stay in the real checkout). */ envMode?: "local" | "worktree"; /** Explicit row title — bypasses auto-naming AND the fresh-"New session" row reuse (an explicitly titled session always creates a new row). */ title?: string; /** Initial permission mode for the session row — bypasses the composer slot (e.g. an AI-fix session starts in plan mode). */ permissionMode?: string }) => Promise<void>;
  /** Create a TERMINAL session (kind="terminal": a PTY running the user's
   *  own CLI in TTY mode) and open it as the active tab. `providerId` picks
   *  WHICH CLI the terminal runs (claude-sdk/pi-sdk/codex-sdk — recorded on
   *  the row, driving the init command, per-type icons and resume
   *  semantics; default claude-sdk). Much thinner than startSession — no
   *  composer slots, no worktree intent, no reuse: main always creates a
   *  fresh row (pre-generating the CLI session UUID for the resume
   *  machinery) and the session.changed broadcast populates the list
   *  caches. */
  startTerminalSession: (projectId?: string, providerId?: string) => Promise<void>;
  /** Terminal-session "model processing" flag → the shared runningBySession
   *  map, so the left-bar rows and session tabs show the SAME spinner a
   *  running chat turn does. `busy` is the TTY heuristic from
   *  lib/terminalBusy.ts (armed on Enter, ends on output quiet) — the CLI's
   *  in-flight state has no structured signal. Idempotent; cleared on pane
   *  unmount by the pane itself. */
  setTerminalBusy: (sessionId: string, busy: boolean) => void;
  /** Toggle one terminal-CLI type's enable state (设置 → Agent → 终端会话
   *  类型). Optimistic — the store flips immediately and the JSON map is
   *  persisted fire-and-forget; the NewTerminalMenu reads the live value. */
  setTerminalCliEnabled: (providerId: string, enabled: boolean) => void;
  /** Move a FRESH local session to a different project (the directory
   *  switcher in the new-session composer panel). Main-side guards reject
   *  anything that already started (messages / materialized worktree / bad
   *  target); the renderer caches migrate only after the IPC accepts. */
  moveSession: (sessionId: string, toProjectId: string) => Promise<void>;
  /** Switch the active session (and load its history if not cached).
   *  Always replaces the center pane content; used by the titlebar tab
   *  strip to flip between already-open tabs (and by split panes to focus
   *  a member). */
  selectSession: (sessionId: string, opts?: { splitRootId?: string | null }) => Promise<void>;
  /** Open a session as a tab. If it's already in `openTabs` this is a
   *  no-op except for the activeSessionId flip; otherwise it's appended
   *  to the end of the list. This is the LeftBar's "click a thread"
   *  entry point. */
  openTab: (sessionId: string) => Promise<void>;
  /** Open a Bot chat window while keeping a single global tab slot per Bot:
   *  replaces an existing `home`/`chat` tab belonging to `botId` (or
   *  `opts.replaceSessionId`) in-place instead of flooding the titlebar. */
  openBotTab: (
    botId: string,
    sessionId: string,
    opts?: { replaceSessionId?: string | null },
  ) => Promise<void>;
  /** Focus and hydrate a `kind === "bot-worker"` session WITHOUT adding it to
   *  `openTabs` (Worker inspection views live in `botStore.openWorkerTabsByBot`). */
  activateBotWorkerSession: (sessionId: string) => Promise<void>;
  /** Split-open gesture — see `splitGroupsBySession` for the membership
   *  model. Guards: unknown session → no-op; a 4-pane grid → silent
   *  reject; dropping a session already in the target grid → focus its
   *  pane. The split NEVER opens the dragged session as a tab — it
   *  happens inside the currently open tab. */
  addToSplit: (sessionId: string) => Promise<void>;
  removeFromSplit: (sessionId: string) => Promise<void>;
  /** Sidebar / palette session click. A session already visible inside a
   *  tab's split group focuses its pane; otherwise it's a plain openTab. */
  openSessionFromSidebar: (sessionId: string) => Promise<void>;
  /** Load a session's first page of persisted messages WITHOUT activating
   *  it. Used for hover-prefetch from the sidebar so that by the time the
   *  click lands the bucket is already warm (or in flight) and the center
   *  pane swaps in with content instead of a blank frame. No-op when the
   *  bucket exists or a fetch is already running. */
  prefetchSessionMessages: (sessionId: string) => Promise<void>;
  /** Fetch the next page of older messages for a session and prepend them.
   *  No-op when nothing more is available or a fetch is already in flight. */
  loadOlderMessages: (sessionId: string) => Promise<void>;
  /** Single-mode eviction: drop the session's heavy HISTORY buckets (loaded
   *  messages incl. base64 image blocks, turn-files cards, subagent
   *  transcripts, usage history, pagination state) after its pane left the
   *  keep-alive grace window. Deliberately narrow — live-state fields
   *  (running/unread/pending question/todos/capsule/composer draft/
   *  bookmarks) stay, because the session row still exists and the left-bar
   *  and activity UIs read them. Everything dropped here is re-fetched on
   *  the next activation: selectSession/openTab gate on historyLoadedBySession
   *  and the hydrate* helpers re-read the persisted row. */
  pruneSessionHistory: (sessionId: string) => void;
  /** Remove a session from the tab strip. If it was the active tab,
   *  focus shifts to the previous one (or the next, if there is no
   *  previous); running turns are NOT cancelled — they keep streaming
   *  in the background and the user can re-open the tab to see them. */
  closeTab: (sessionId: string) => void;
  /** Close/dismiss one or more sessions from the stream sidebar (drops from
   *  openTabs and split groups, clears stale error/unread badges, and marks
   *  them dismissed from the stream sidebar without cancelling background work). */
  dismissStreamSessions: (sessionIds: string[]) => void;
  /** Reorder the tab strip by moving the tab at `from` to index `to`.
   *  Pure order shuffle: activeSessionId is untouched, config sync is
   *  unaffected (it keys off the session row, not tab order), and the
   *  order is not persisted (openTabs is in-memory only). */
  reorderTab: (from: number, to: number) => void;
  /** Stable-group open session tabs by project (preserving each project's
   *  first-seen position and intra-project order). */
  groupTabsByProject: () => void;
  /** Step to the previous (-1) or next (+1) open session tab, wrapping
   *  around at both ends. Resolves split-group members to their owning tab. */
  stepSessionTab: (delta: -1 | 1) => void;
  /** Jump to the 1-based open session tab (`1..8` map 1:1; `9` jumps to the
   *  last open tab). No-op when fewer tabs are open. */
  selectSessionTabByIndex: (oneBasedIndex: number) => void;
  deleteProject: (id: string) => Promise<void>;
  archiveProject: (id: string, archived: boolean) => Promise<void>;
  /** Assign a project to a group (left-bar "grouped" view). Pass null to
   *  remove it from any group. */
  setProjectGroup: (id: string, group: string | null) => Promise<void>;
  /** Rename a project (display-only; the on-disk folder is untouched). The
   *  returned project replaces the stale copy in state. */
  renameProject: (id: string, name: string) => Promise<void>;
  /** Pin/unpin a project. Pinning MOVES the row: out of the flat list / its
   *  group and into the pinned section above the left bar's project tree
   *  (most recent pin first); unpinning returns it to its drag-order spot.
   *  Refetches the whole list afterwards — the row's position changes, and
   *  the DB's ordering is the single source of truth for it. */
  setProjectPinned: (id: string, pinned: boolean) => Promise<void>;
  /** Persist a drag-to-reorder. `orderedIds` is the full visible project id
   *  list in the new order. */
  reorderProjects: (orderedIds: string[]) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  archiveSession: (id: string, archived: boolean) => Promise<void>;
  /** Fork an existing session (optionally up to a specific messageId, optionally
   *  targeting a different provider) into a new session. */
  forkSession: (input: {
    sessionId: string;
    messageId?: string;
    title?: string;
    useWorktree?: boolean;
    inheritWorktree?: boolean;
    providerId?: string;
  }) => Promise<Session>;
  /** Rename a session (persist a user-edited title). Updates the row in
   *  `sessionsByProject` if it's in the loaded page slice, so the left bar
   *  + tab strip reflect the new title immediately. The store does NOT trim
   *  the title - the caller should pass a non-empty trimmed string. */
  renameSession: (id: string, title: string) => Promise<void>;
  /** Pin/unpin a session within its project (project-scoped: pinned sessions
   *  sort to the top of the project's session list). Persists via IPC, patches
   *  the cached row with the server-fresh copy, then re-sorts the project's
   *  loaded window so pinned rows float to the top immediately. */
  setSessionPinned: (id: string, pinned: boolean) => Promise<void>;
  /** Add a message bookmark (message-level anchor + display excerpt).
   *  Optimistically updates the per-session bucket (the fly-to-capsule
   *  animation needs instant feedback), persists the full list via IPC, and
   *  rolls the bucket back if the write fails. */
  addBookmark: (
    sessionId: string,
    bookmark: { messageId: string; excerpt: string; role: "user" | "assistant" },
  ) => Promise<void>;
  /** Remove a bookmark by id (same optimistic-then-persist flow as
   *  {@link addBookmark}). */
  removeBookmark: (sessionId: string, bookmarkId: string) => Promise<void>;
  /** Set a bookmark's user-defined display name. Empty/whitespace title
   *  clears the rename (lists fall back to the excerpt). The excerpt is
   *  never rewritten — it anchors the jump's precise text highlight. Same
   *  optimistic-then-persist flow as {@link removeBookmark}. */
  renameBookmark: (sessionId: string, bookmarkId: string, title: string) => Promise<void>;
  /** Apply a title update pushed from main (auto title-gen). Patches the
   *  in-memory session lists directly - the DB row is already updated by the
   *  main process, so no IPC round-trip. Mirrors renameSession's patching. */
  applySessionTitleUpdate: (sessionId: string, title: string) => void;
  sendPrompt: (
    prompt: string,
    attachments?: PromptAttachment[],
    /** Text shown in the user message's text block. Defaults to `prompt`,
     *  but when attachments are present the caller passes just the typed
     *  text (without the inlined attachment content) so the card + text
     *  don't duplicate the same payload. The full `prompt` (with
     *  attachments inlined) is still what gets sent to the SDK. */
    displayText?: string,
    /** Names of skill pills embedded inline in the text (for stream rendering
     *  — the Markdown renderer turns the matching `/name` occurrences into
     *  styled pills). Absent for plain-text messages. */
    skillsUsed?: string[],
    /** User-attached images (downsized base64 content blocks). Rendered as
     *  image blocks on the user message and inlined into the provider request.
     *  An image-only turn passes an empty `prompt`. */
    images?: PromptImage[],
    /** Rich blocks for the user bubble, replacing the default single text
     *  block. The plan handoff uses this to render "note + plan card" instead
     *  of dumping the raw kickoff prompt — `prompt` still carries the full
     *  text to the model. Absent for ordinary typed messages. */
    displayBlocks?: Block[],
    /** Explicit target session. Defaults to the global activeSessionId; the
     *  side-chat pane passes ITS own sessionId so its sends never leak into
     *  the foreground main session (and vice versa). */
    sessionId?: string,
  ) => Promise<boolean>;
  /** Resolves true when the prompt was accepted into the stream (the caller
   *  may then clear the composer), false when a guard blocked it (no session,
   *  session running, or the "尚未配置模型" dialog was raised — in which case
   *  the caller should keep the composer's input so nothing is lost). */
  /** Edit a previously-sent user message in place and resend it. Truncates
   *  the session's message history at the target message (removing it and
   *  everything after it - including the AI's reply), persists the
   *  truncated history, then sends the edited prompt as a fresh user
   *  message. The session must NOT be running when this is called.
   *
   *  `images` is the surviving image list from the inline editor (empty
   *  array = the user deleted them all). When omitted, the original
   *  message's images are preserved verbatim.
   *
   *  Takes an explicit `sessionId` (not activeSessionId) so it works
   *  correctly across multiple open tabs. */
  editAndResendMessage: (
    sessionId: string,
    messageId: string,
    newPrompt: string,
    attachments?: PromptAttachment[],
    displayText?: string,
    skillsUsed?: string[],
    images?: PromptImage[],
  ) => Promise<void>;
  /** Retract a sent user message (conversation-level revision): remove the
   *  message AND every later turn — the conversation rewinds to just before
   *  it was sent, in BOTH the GUI and the provider's own context (main runs
   *  the provider-native surgery, then DB row surgery, then echoes
   *  `session.revised` to every client). This action fires the IPC and
   *  applies the same idempotent local splice (the echo may land first —
   *  both orders converge). Throws surface as a toast. Returns whether the
   *  retract succeeded so the caller can restore the message into the composer. */
  retractMessage: (sessionId: string, messageId: string) => Promise<boolean>;
  interrupt: (sessionId?: string) => Promise<void>;
  /** Stop ONE running agent command (bash task) without aborting the turn —
   *  backed by the SDK's `stop_task` control request. The roster update
   *  arrives via the bash-tasks.update event stream; on failure surfaces a
   *  toast (e.g. the turn already finished, so nothing can stop the task). */
  stopBashTask: (sessionId: string, taskId: string) => Promise<void>;
  /** Clear settled (non-running) command or subagent records for a session.
   *  Running entries are preserved. Updates optimistically and notifies the
   *  main process so live adapters don't resurrect cleared ids. */
  clearSettledTasks: (sessionId: string, kind: "commands" | "subagents") => Promise<void>;
  /** Kill the process tree behind ONE discovered agent-started service —
   *  backed by the service scanner's `killProcessTree`. The roster update
   *  arrives via the scanner's immediate post-kill re-scan (services.update);
   *  on failure surfaces a toast (e.g. the socket already closed). */
  stopService: (sessionId: string, service: ServiceSnapshot) => Promise<void>;
  ingestEvent: (e: RuntimeEvent) => void;
  /** Update the window-focus flag. Called from useClaudeEvents on Electron
   *  `window:focusChanged` + `document.visibilitychange`. When the window
   *  regains focus, the active session's unread counter is cleared (the user
   *  is looking at it now). */
  setWindowFocused: (focused: boolean) => void;
  setSettingsOpen: (open: boolean, section?: string) => void;
  /** Remember the settings page's active section (persisted to the settings
   *  table). Called by SettingsPage on section switches and on deep-linked
   *  opens, so a plain re-open restores the last-viewed section. */
  setSettingsLastSection: (section: string) => void;
  /** Toggle the read-only 定时任务 viewer page. Opening it closes the settings
   *  page (mutual exclusion) and lazily loads the automations table. */
  setSchedPageOpen: (open: boolean) => void;
  /** Toggle the "尚未配置模型" dialog open/closed (send-time guard). */
  setModelConfigPromptOpen: (open: boolean) => void;
  /** Toggle the Cmd/Ctrl+K command palette open/closed. */
  setCommandPaletteOpen: (open: boolean) => void;
  /** Toggle the file search dialog open/closed. Opened from the Files panel
   *  search button, the `files.search` command, or the Cmd/Ctrl+Shift+F
   *  global hotkey. NOT persisted (pure in-memory, like the command palette). */
  setSearchDialogOpen: (open: boolean) => void;
  /** Toggle the left sidebar open/closed (direct set). NOT persisted. */
  setLeftOpen: (open: boolean) => void;
  /** Slide the left-panel hover-peek drawer in/out (only visible while
   *  leftOpen=false). NOT persisted. */
  setLeftPeekOpen: (open: boolean) => void;
  /** Shared "collapse the left panel" affordance for the sidebar footers:
   *  while the hover-peek drawer is showing (leftOpen is already false there),
   *  collapse means dismiss the peek; otherwise the classic toggle closed. */
  collapseLeftPanel: () => void;
  /** Toggle the right IDE panel open/closed (direct set). NOT persisted. */
  setRightOpen: (open: boolean) => void;
  /** Slide the right-panel hover-peek drawer in/out (only visible while
   *  rightOpen=false). NOT persisted. Mirror of setLeftPeekOpen. */
  setRightPeekOpen: (open: boolean) => void;
  /** Toggle the bottom terminal bar open/closed (direct set). NOT persisted. */
  setBottomTerminalOpen: (open: boolean) => void;
  /** Toggle the browser panel open/closed (direct set). NOT persisted. */
  setBrowserPanelOpen: (open: boolean) => void;
  /** Enter/exit wide-panel (3:7) mode. Entering hides the left sidebar + closes
   *  any open browser overlay and snapshots the pre-enter layout; exiting
   *  restores leftOpen / rightOpen / rightWidth from that snapshot. */
  setWidePanelOpen: (open: boolean) => void;
  /** Maximize/restore the right IDE panel. NOT persisted. */
  setRightPanelMaximized: (maximized: boolean) => void;
  toggleRightPanelMaximized: () => void;
  /** Apply an incremental delta to the wide-panel percentage (the right
   *  panel's share of the chat|right split). Divider sits left of the right
   *  column, so a right drag (positive delta) shrinks it — same sign convention
   *  as adjustEditorWidthPct. */
  adjustWidePanelPct: (deltaPx: number) => void;
  /** Reset the wide-panel split to the default 3:7 (double-click on divider). */
  resetWidePanelPct: () => void;
  /** Set the browser device-toolbar visibility (DevTools-style bar under the
   *  address bar). NOT persisted. */
  setBrowserDeviceToolbarOpen: (open: boolean) => void;
  /** Update the open-browser-tab count (drives the Titlebar badge). */
  setBrowserTabCount: (count: number) => void;
  /** Record an agent browser use for the rail's attention dot: appends the
   *  browserId to agentBrowsingByProject[projectId] unless that project's
   *  browser is currently visible. No-ops when the id is already listed. */
  markAgentBrowsing: (browserId: string, projectPath?: string) => void;
  /** Clear the agent-browsing attention list for a project (default active). */
  clearAgentBrowsing: (projectId?: string) => void;
  /** Replace the whole browser-tabs list (shared sidebar/overlay state). */
  setBrowserTabs: (tabs: BrowserTab[]) => void;
  /** Set the active browser tab id (optionally targeting a specific project). */
  setBrowserActiveTabId: (id: string | null, projectId?: string | null) => void;
  /** Increment/decrement the browser-view suppression counter. While > 0 the
   *  active WebContentsView is hidden so renderer-DOM overlays (image lightbox,
   *  etc.) can cover it. Call `suppressBrowserView(false)` in a cleanup to
   *  restore. NOT persisted. */
  suppressBrowserView: (suppressed: boolean) => void;
  /** Append a new browser tab (optionally targeting a specific project). */
  addBrowserTab: (tab: BrowserTab, projectId?: string | null) => void;
  /** Remove a browser tab by its renderer-local id; returns nothing. */
  removeBrowserTab: (id: string) => void;
  /** Patch one browser tab by its main-process browserId. */
  patchBrowserTab: (browserId: string, patch: Partial<BrowserTab>) => void;
  /** Patch one browser tab by its renderer-local id (works for lazy tabs without a browserId). */
  patchBrowserTabById: (id: string, patch: Partial<BrowserTab>, projectId?: string | null) => void;
  /** Append a captured page console error/warning to the owning tab (capped at 100). */
  appendBrowserConsoleError: (browserId: string, entry: BrowserConsoleErrorPayload) => void;
  /** Clear captured console errors for the given browserId. */
  clearBrowserConsoleErrors: (browserId: string) => void;
  /** Mark right-sidebar divider drag in progress so BrowserPanel freezes its native view. */
  setBrowserResizing: (resizing: boolean) => void;
  /** Upsert a download item in the store-level download bar list. */
  upsertBrowserDownload: (item: BrowserDownloadState) => void;
  /** Remove a download item by id. */
  removeBrowserDownload: (downloadId: string) => void;
  /** Set/clear pending HTTP Basic Auth request. */
  setBrowserAuthRequest: (req: BrowserAuthRequest | null) => void;
  /** Update & persist the default address-bar search engine. */
  setBrowserSearchEngine: (engine: BrowserSearchEngine) => void;
  /** Toggle & persist whether browser tabs restore across restarts. */
  setBrowserRestoreTabs: (restore: boolean) => void;
  /** Push a closed tab onto the per-project reopen stack (Ctrl+Shift+T). */
  pushClosedBrowserTab: (entry: ClosedBrowserTabEntry) => void;
  /** Pop the most recently closed tab for the active project. */
  popClosedBrowserTab: () => ClosedBrowserTabEntry | null;
  /** Open the browser sidebar and load `url` (a fully-qualified URL such as a
   *  `file://` path) into the active tab. If no tab exists yet, the URL is
   *  stashed as `pendingBrowserUrl` and loaded once BrowserPanel creates its
   *  first tab. */
  openUrlInBrowser: (url: string) => void;
  /** Adopt a browser view created by an agent tool (not by BrowserPanel's
   *  createTab) into the renderer's tab list, so BrowserPanel's show/hide/
   *  bounds logic can manage it. Idempotent: if a tab for this browserId
   *  already exists, just updates its url/title/device and activates it. */
  adoptAgentBrowserTab: (
    browserId: string,
    info: {
      url?: string;
      title?: string;
      loading?: boolean;
      device?: BrowserDevicePreset;
      orientation?: BrowserOrientation;
      projectPath?: string;
      projectId?: string;
    },
  ) => boolean;
  /** Apply an incremental delta (in percentage points of the window width) to
   *  the left sidebar share (clamped, then a debounced DB write). The caller
   *  converts the divider's px delta via the container width. */
  adjustLeftWidthPct: (deltaPct: number) => void;
  /** Apply an incremental delta to the right panel width. */
  adjustRightWidth: (deltaPx: number) => void;
  /** Apply an incremental delta to the bottom terminal height. */
  adjustBottomTerminalHeight: (deltaPx: number) => void;
  /** Apply an incremental delta (in percentage points of the center row width)
   *  to the split editor-column share. The caller converts the divider's px
   *  delta via the container width. */
  adjustEditorWidthPct: (deltaPct: number) => void;
  /** Apply an incremental delta (in percentage points) to the file-preview split share. */
  adjustFileTreeSplitPct: (deltaPct: number) => void;
  /** Apply an incremental delta (in percentage points) to the git-diff split share. */
  adjustGitDiffSplitPct: (deltaPct: number) => void;
  /** Reset a pane width to its default (double-click on the divider). */
  resetLeftWidthPct: () => void;
  resetRightWidth: () => void;
  resetBottomTerminalHeight: () => void;
  resetEditorWidthPct: () => void;
  resetFileTreeSplitPct: () => void;
  resetGitDiffSplitPct: () => void;
  setSelectedGitDiffFile: (target: SelectedGitDiffTarget | null) => void;
  bumpGitStatusNonce: () => void;

  /** Toggle multi-row tab wrapping for the center tab strips. Instant
   *  local flip + fire-and-forget persistence. */
  setTabBarMultiRow: (on: boolean) => void;
  /** Toggle inline `@<basename>` file-mention markers in the composer and
   * transcript (issue #22). Instant local flip + fire-and-forget
   * persistence (same pattern as setTabBarMultiRow). */
  setInlineFileMention: (on: boolean) => void;
  /** Toggle "pastes insert as plain text" — bypasses the paste-to-card
   *  promotion entirely (issue #23). Instant local flip + fire-and-forget
   *  persistence (same pattern as setTabBarMultiRow). */
  setPastePlainText: (on: boolean) => void;
  /** Update stream-tail quick-reply preferences / custom items. Instant local
   *  update + fire-and-forget JSON persistence. */
  setQuickRepliesConfig: (config: QuickRepliesConfig) => void;
  /** Switch the left-bar view between the project tree and the session
   *  stream. Instant local flip + fire-and-forget persistence (same
   *  pattern as setTabBarMultiRow). */
  setLeftBarMode: (mode: LeftBarMode) => Promise<void>;
  /** Switch the UI theme style (classic ↔ sketch). Instant local flip +
   *  fire-and-forget persistence; the `.sketch` class application reacts
   *  via useThemeStyle (lib/appearance.ts). */
  setThemeStyle: (style: ThemeStyle) => void;
  /** Switch the sketch color palette preset (`cotton` / `washi` / `stone`). */
  setSketchPalette: (palette: SketchPalette) => void;
  setUiFontFamily: (family: string) => void;
  /** Set the stream sidebar's project scope filter. Persists under
   *  `ui.streamScope` so the selection survives remounts and relaunches. */
  setStreamScope: (scope: string | null) => void;
  /** Promote a project id to the front of the stream sidebar's new-session
   *  picker MRU list and persist under `ui.streamRecentProjects`. */
  recordStreamRecentProject: (projectId: string) => void;
  /** Toggle a project section's collapsed state in the stream sidebar. */
  toggleStreamProjectCollapsed: (projectId: string) => void;
  /** Explicitly set a project section's collapsed state in the stream sidebar. */
  setStreamProjectCollapsed: (projectId: string, collapsed: boolean) => void;
  /** (Re)fetch the stream sidebar's aggregate first page. No-op when the
   *  cache is warm and clean; `reset` forces a refetch. */
  loadStreamSessions: (reset?: boolean) => Promise<void>;
  /** Append the next aggregate page to `streamSessions`. No-op when
   *  `streamHasMore` is false. */
  loadMoreStreamSessions: () => Promise<void>;
  /** Refresh `worktreeInfoByRepo[repoPath]` when its gitChangeVersion is
   *  newer than the cached entry (or nothing is cached). Cheap to call —
   *  a warm, current cache is a pure no-op. */
  ensureWorktreeInfo: (repoPath: string) => Promise<void>;
  /** Switch the unified center tab bar's focus (tabs displayMode) between
   *  the chat view and the editor view. Most flips flow through natural
   *  actions (selectSession / openFileInIde / setIdeActiveFile / ...);
   *  this is the direct escape hatch for chrome that toggles the view. */
  setCenterTabFocus: (focus: "chat" | "editor") => void;
  /** Update the UI language. Persists to the `settings` table so the
   *  choice survives restart; translated components re-render live. */
  setLocale: (locale: Locale) => Promise<void>;
  /** Update the session auto-archive rules. Persists to the `settings`
   *  table; the main-process AutoArchiver picks the change up on its next
   *  tick. */
  setAutoArchiveConfig: (config: AutoArchiveConfig) => Promise<void>;
  /** Update the chat message-stream density. Persists to the `settings`
   *  table so the choice survives restart. */
  setChatDensity: (mode: ChatDensity) => Promise<void>;
  /** Toggle the left-bar project view between flat and grouped. Persists
   *  to the `settings` table so the choice survives restart. */
  setProjectView: (mode: ProjectView) => Promise<void>;
  /** Set a group's color ("R G B" triplet or null for default). */
  setGroupColor: (name: string, rgb: string | null) => void;
  /** Set / clear a project's custom avatar color (new-session panel's
   *  manage menu). null falls back to the name-hash default. */
  setProjectColor: (id: string, hex: string | null) => void;
  /** Persist a new group order (full ordered name list). */
  setGroupOrder: (orderedNames: string[]) => void;
  /** Migrate group metadata when a group is renamed. */
  renameGroupMeta: (oldName: string, newName: string) => void;
  /** Write the current groupMeta to the settings blob. */
  persistGroupMeta: (meta: ProjectGroupsMeta) => void;
  /** Update the chat content font size (clamped to 12–20 px). Persists to
   *  the `settings` table. */
  setChatFontSize: (px: number) => Promise<void>;
  /** Update the right-panel base font size (clamped to 10–22 px). Persists
   *  to the `settings` table. */
  setRightPanelFontSize: (px: number) => Promise<void>;
  /** Update the paste-to-card threshold (clamped to 50–5000 chars). Persists
   *  to the `settings` table. */
  setPasteTagThresholdChars: (n: number) => Promise<void>;
  /** Re-check whether a voice model is selected AND downloaded
   *  (`voice.modelList` rescans disk) and update `voiceModelReady`. */
  refreshVoiceModelStatus: () => Promise<void>;
  /** Set the default speech-recognition language tag ("zh-CN" | "en-US"). */
  setVoiceLang: (lang: string) => Promise<void>;
  /** Set the preferred ASR engine ("zipformer" | "parakeet"). */
  setVoiceEngine: (engine: VoiceEngine) => Promise<void>;
  /** Cache the mic-permission outcome ("granted" | "denied" | ""). */
  setVoiceMicPermission: (perm: string) => Promise<void>;
  /** Set the user-selected local ASR model directory (absolute path). */
  setVoiceModelDir: (dir: string) => Promise<void>;
  /** Update the user-message background color (R G B triplet, or null =
   *  theme default). Persists to the `settings` table. */
  setUserMessageColor: (rgb: string | null) => Promise<void>;
  /** Set the global brand/accent color ("R G B" triplet, or null for the
   *  theme default). Persists to the `settings` table. */
  setAccentColor: (rgb: string | null) => Promise<void>;
  /** Set the Monaco editor color scheme for one app mode ("dark"|"light").
   *  The whole per-mode choice persists to the `settings` table as one JSON
   *  blob; mounted editors re-render live via useMonacoTheme(). */
  setEditorTheme: (mode: "dark" | "light", id: EditorThemeId) => Promise<void>;
  setTerminalTheme: (id: string) => Promise<void>;
  reloadPluginApps: () => Promise<void>;
  clearPluginAppLogs: (pluginKey: string) => void;
  openPluginPanelTab: (pluginKey: string, panelId: string) => void;
  closePluginPanelTab: (tabKey: string) => void;
  setActivePluginPanelTab: (tabKey: string | null) => void;
  selectRightPluginPanel: (tabKey: string) => void;
  setPluginPanelPlacement: (tabKey: string, placement: PluginAppPanelPlacement) => void;
  /** Update right-panel rail customization (partial patch or updater fn) and
   *  persist to SQLite settings under UI_RIGHT_PANEL_RAIL_CONFIG_SETTING_KEY. */
  updateRightPanelRailConfig: (
    patch:
      | Partial<RightPanelRailConfig>
      | ((prev: RightPanelRailConfig) => RightPanelRailConfig),
  ) => void;
  /** Reset right-panel rail customization back to defaults. */
  resetRightPanelRailConfig: () => void;
  /** Bind (or rebind) a keyboard shortcut for `commandId`. Pass `null` to
   *  clear the override and fall back to the compiled-in default. Persists
   *  the whole override map to the `settings` table as one JSON blob. */
  setShortcutOverride: (commandId: string, accel: Accelerator | null) => void;
  /** Clear every shortcut override, restoring all defaults. Persists. */
  resetAllShortcuts: () => void;
  /** True while the shortcut recorder is capturing a chord. The global
   *  keydown listener checks this to suppress dispatch (otherwise pressing
   *  a bound chord mid-recording would both record it AND fire its command). */
  shortcutRecording: boolean;
  setShortcutRecording: (recording: boolean) => void;
  /** Mouse-gesture settings (enabled / trigger button / binding overrides).
   *  Persisted as one JSON blob under `ui.gestures`; hydrated in
   *  initDeferred. Overrides-only, mirroring shortcutOverrides. */
  gestureSettings: GestureSettings;
  /** Bind (or rebind) a mouse gesture for `commandId`. Pass `null` to clear
   *  the override and fall back to the compiled-in default. Persists the
   *  whole settings blob. */
  setGestureOverride: (commandId: string, seq: GestureSequence | null) => void;
  setGestureEnabled: (enabled: boolean) => void;
  setGestureTrigger: (trigger: "right" | "middle") => void;
  /** Clear every gesture override, restoring all defaults. Persists. */
  resetAllGestures: () => void;
  /** The commandId whose gesture is being re-recorded in the settings panel,
   *  or null. The global gesture listener stands down while this is set so a
   *  captured stroke records instead of dispatching. */
  gestureRecording: string | null;
  setGestureRecording: (commandId: string | null) => void;
  setPermissionMode: (mode: PermissionMode) => void;
  /** Pick the working-environment chip. When the ACTIVE session is an
   *  un-materialized intent, the choice edits THAT session's envMode + wtStyle
   *  (updateSettings) instead of the global default — the chip reads as
   *  "this thread's environment" until the first turn locks it. Otherwise
   *  (local/absent/materialized sessions) it sets the persisted default for
   *  NEW sessions. */
  setEnvChoice: (choice: EnvChoice) => void;
  /** Switch the provider for the NEXT session (no effect once a session has
   *  messages — a session's provider is fixed at creation). */
  setProvider: (id: string) => void;
  /** Re-fetch the registered provider list from main. Called on init. */
  reloadProviders: () => Promise<void>;
  /** Re-fetch the list of models the pi SDK can authenticate with the
   *  currently-configured keys. Populates `piAvailableModels` (read by
   *  ModelDropdown when the active provider is pi-sdk) and `piModelMaps`
   *  (per-model thinkingLevelMap — the effort chip's 不支持-level filter).
   *  Called on init and after any PiModelsPanel save/delete. */
  reloadPiAvailableModels: () => Promise<void>;
  reloadCodexAvailableModels: () => Promise<void>;
  /** Re-fetch the OpenCode (v2) official model list (server-backed; starts
   *  the embedded server on first call). Populates `opencodeAvailableModels`
   *  and `opencodeModelVariants` (per-model effort ladder). Called on init,
   *  after settings-panel login/logout, and on manual refresh. */
  reloadOpencodeAvailableModels: () => Promise<void>;
  /** Re-fetch Antigravity models via `agy acp` / `agy models` and fold effort families. */
  reloadAntigravityAvailableModels: (force?: boolean, accountId?: string) => Promise<void>;
  /** Load a provider's model list on demand (the first time that provider is
   *  selected). Each non-Claude provider needs a heavyweight runtime to
   *  enumerate its models, so boot no longer starts all four. */
  ensureProviderModelsLoaded: (providerId: string, accountId?: string) => Promise<void>;
  /** Load saved Antigravity account profiles + activeAccountId. */
  reloadAntigravityAccounts: () => Promise<void>;
  /** Switch Antigravity account (bound to `sessionId` when given, or global default). */
  selectAntigravityAccount: (accountId: string, sessionId?: string) => Promise<{ ok: boolean; error?: string }>;
  /** Sync store state after main already activated an Antigravity account (e.g. in-app OAuth login). */
  syncAntigravityAccountActivated: (
    accountId: string,
    opts?: { sessionId?: string; reauthAccountId?: string },
  ) => Promise<void>;
  /** Delete a saved Antigravity account and refresh lists. */
  deleteAntigravityAccount: (accountId: string) => Promise<{ ok: boolean; error?: string }>;
  setModel: (model: string) => void;
  setEffort: (effort: EffortLevel) => void;
  setCustomModel: (id: string | null, model?: string, role?: ClaudeMenuRoleKey | null) => void;
  reloadCustomModels: () => Promise<void>;
  reloadClaudeCliConfig: () => Promise<void>;
  /** Synchronize store/composer state after saving, activating, or deleting a
   *  Claude custom-model provider in settings. */
  syncClaudeConfigUpdated: (
    models: CustomModelPublic[],
    opts?: { editedId?: string | null; activatedId?: string | null; activeProviderId?: string | null },
  ) => void;
  /** Re-fetch language server states from main. Called on init and after any
   *  lsp mutation (install/toggle/setPath). Best-effort; failures are logged
   *  and leave the existing state. Also re-applies the TS-Worker diagnostic
   *  suppression when the typescript server is enabled. */
  reloadLspLanguages: () => Promise<void>;
  /** Kick off the active project's Java server in the background
   *  (LspManager.prewarm): the one-time Maven/Gradle import then runs while
   *  the user browses instead of blocking the first Java file they open.
   *  No-op when java is disabled / no active project / on web. Main-side
   *  ensureServer is idempotent, so repeated calls are cheap. */
  prewarmJavaLspForActiveProject: () => void;
  /** Re-fetch the agent runtime states (claude/codex/pi) from main. Called
   *  when the settings panel mounts and after install/remove finishes. */
  reloadRuntimes: () => Promise<void>;
  /** Open/close the runtime-update reminder dialog (RuntimeUpdatePrompt). */
  setRuntimeUpdatePromptOpen: (open: boolean) => void;
  /** Merge one `runtimes:event` progress payload into `runtimes` (in-flight
   *  progress / done / error) without a full re-list. No-op when the panel
   *  hasn't loaded yet. */
  applyRuntimeProgress: (payload: RuntimeProgressPayload) => void;
  /** Re-fetch the skill list for the active project from main (scans
   *  ~/.claude/skills + the project's .claude/skills). Safe to call anytime;
   *  no-op silently when there is no active project. */
  reloadSkills: (opts?: { force?: boolean }) => Promise<void>;
  dismissQuestion: () => void;
  /** Session-targeted dismiss (worker sessions' questions from elsewhere,
   *  e.g. the orchestrator attention card). */
  dismissQuestionFor: (sessionId: string) => void;
  /** Submit answers to the head AskUserQuestion for the active session.
   *  Calls `claude:respondQuestion` which resolves the provider's pending
   *  user-input Deferred — the SAME turn then continues (the model receives
   *  the answers and proceeds). This is the correct path: it does NOT start
   *  a new turn. For sentinel-fallback requests (no Deferred), main composes
   *  the answers into a prompt and starts a follow-up turn itself. */
  submitQuestion: (
    answers: UserInputAnswers,
    /** Owning session; defaults to the global activeSessionId. The side-chat
     *  pane passes its own id so answering ITS question doesn't resolve the
     *  foreground session's pending card. */
    sessionId?: string,
  ) => Promise<void>;
  /** Approve or deny the head of the approval queue. Called by the
   *  composer overlay; resolves the matching canUseTool on the main side
   *  and shifts the head off. If the queue has more items, the next one
   *  auto-promotes. `scope` upgrades an approval into an always-allow
   *  grant — "session" (in-memory, this session) or "global" (persisted
   *  allowlist, every session across restarts). */
  decideApproval: (
    requestId: string,
    granted: boolean,
    scope?: "session" | "global",
  ) => Promise<void>;
  /** Submit the user's approve/reject decision on a pending ExitPlanMode
   *  plan. Resolves the provider's pending plan-approval Deferred via
   *  `claude:respondPlanApproval` so the SAME turn continues — approve →
   *  SDK exits plan mode and starts executing; reject → SDK stays in plan
   *  mode and the model can revise. On success the pending card clears;
   *  on IPC failure it stays so the user can retry. */
  submitPlanApproval: (requestId: string, approved: boolean, editedPlan?: string, reason?: string, feedback?: string) => Promise<void>;
  /** Hand a pending plan approval to a different executor instead of
   *  approving in place. "remodel" interrupts the blocked turn, rebinds this
   *  session's model, and fires the plan as a fresh turn in the same thread;
   *  "newSession" interrupts it and creates a new session (optionally another
   *  SDK) seeded with the plan as its first prompt. The pending ExitPlanMode
   *  dialog is never answered — the turn is aborted, so no request.resolved
   *  event will arrive and the local pending state is cleared here. Must run
   *  from the foreground tab (config-slot rebind + sendPrompt are
   *  active-session scoped). */
  handoffPlanApproval: (sessionId: string, requestId: string, target: PlanHandoffTarget, feedback?: string) => Promise<void>;
  /** Open a plan tab in the editor column for a session, showing the given
   *  plan markdown. Activates the plan tab (planTabActive = true). Called
   *  when the user clicks a plan card or a plan title in the activity
   *  popover. Ephemeral view state (not persisted). */
  openPlanDrawer: (sessionId: string, plan: string) => void;
  /** Open the mobile shell's fullscreen viewer (file / diff / plan). No-op
   *  target routing on the desktop shell — nothing consumes it there. */
  openMobileViewer: (target: MobileViewerTarget) => void;
  /** Close the mobile shell's fullscreen viewer. */
  closeMobileViewer: () => void;
  /** Close the plan tab for a session (removes the plan text entirely). */
  closePlanDrawer: (sessionId: string) => void;
  /** Set whether the plan tab is the active tab in the editor column. When
   *  true the editor shows PlanViewer; when false it shows the active file.
   *  Does NOT clear the plan text - the plan tab stays in the tab bar. */
  setPlanTabActive: (sessionId: string, active: boolean) => void;
  /** Stage an edited plan draft (from the Monaco editor) for a pending
   *  ExitPlanMode approval. PlanApprovalPrompt reads this as its initial
   *  draft so edits made in the editor flow back to the approval sheet
   *  without auto-approving. */
  setPlanApprovalDraft: (sessionId: string, draft: string) => void;
  /** Update the plan text shown in the plan tab (PlanViewer). For historical
   *  (already-frozen) plan edits this updates the local view model only - it
   *  does NOT rewrite the frozen message-stream block or persist. */
  updatePlanDrawerPlan: (sessionId: string, plan: string) => void;
  /** Rewind the most recent turn: restore all files Edit/Write touched
   *  to their pre-turn state. The IPC call returns the list of restored
   *  paths; we leave the UI state update to the `turn.rewound` event
   *  that main emits after restore completes (single source of truth
   *  for "files are back"). The call is fire-and-await; failures log
   *  to console and leave state untouched so the user can retry.
   *
   *  `targetFiles` (the requested path set) is forwarded to main so the
   *  `turn.rewound` event carries it. Before the IPC call the action pins
   *  the clicked card (`pendingRewind` — message id + isLatestTurn
   *  resolved from its own block), so the handler marks EXACTLY that card
   *  `rewound: true` in place, for both latest-turn and historical
   *  rewinds; other turns that touched the same file stay untouched. The
   *  card is never removed, so the stream keeps a trace. */
  rewindTurn: (files: TurnFileEntry[], targetFiles: string[]) => Promise<void>;

  /** Reveal a file in the IDE right panel's file tree: switches the panel to
   *  the files tab, unhides the tree if collapsed, bumps ideFocusNonce (App's
   *  effect opens the panel unless `preserveDrawer` keeps an active hover-peek
   *  drawer unpinned), and sets ideTreeReveal so the tree expands the file's
   *  ancestor dirs and scrolls to it. Desktop only — the mobile shell has no
   *  file tree. */
  revealInFileTree: (filePath: string, opts?: { preserveDrawer?: boolean }) => void;
  /** Clear a consumed tree-reveal request once FileTree has scrolled to it
   *  (guarded by `nonce` so a newer request is never clobbered). Prevents
   *  subsequent FileTree remounts (tab switch / refresh) from re-scrolling to
   *  a stale target. */
  clearIdeTreeReveal: (nonce: number) => void;
  setIdeCopiedFile: (filePath: string | null) => void;
  refreshClaudeHealth: () => Promise<void>;

  /** Enqueue a file path to be added to the active session's composer as a
   *  file-reference tag. The owning ChatPane drains its queue (see
   *  {@link drainChatFileQueue}) and converts the path to a tag. No-op if no
   *  active session. Duplicate paths within the queue are kept; the composer
   *  dedups by absolute path when materializing tags. */
  enqueueChatFile: (filePath: string) => void;
  /** Read and clear the active session's pending chat-file queue, returning
   *  the paths so the caller can turn them into tags. Returns an empty array
   *  if no active session or queue is empty. */
  drainChatFileQueue: (sessionId?: string) => string[];
  /** Enqueue a historical session reference into the active (or specified)
   *  session's composer as a session tag. */
  enqueueChatSessionRef: (ref: QueuedSessionReference, targetSessionId?: string) => void;
  /** Read and clear a session's pending session-reference queue. */
  drainChatSessionRefQueue: (sessionId?: string) => QueuedSessionReference[];

  /** Enqueue a DOM element picked from the embedded browser to be added to the
   *  active session's composer as an element tag. The owning ChatPane drains
   *  its queue (see {@link drainChatElementQueue}). No-op if no active session. */
  enqueueChatElement: (element: PickedElement) => void;
  /** Read and clear the active session's pending chat-element queue, returning
   *  the elements so the caller can turn them into tags. Empty array if no
   *  active session or queue is empty. */
  drainChatElementQueue: (sessionId?: string) => PickedElement[];

  /** Enqueue a batch of Markdown annotations into the active session's composer. */
  enqueueChatAnnotations: (annotations: MdAnnotation[]) => void;
  /** Read and clear pending annotation batches queued for a session. */
  drainChatAnnotationQueue: (sessionId?: string) => MdAnnotation[][];

  /** Staged browser element annotations CRUD + batch enqueue to chat. */
  addBrowserPickedElement: (element: PickedElement) => void;
  upsertBrowserPickedElement: (element: PickedElement) => void;
  updateBrowserPickedComment: (id: string, comment: string) => void;
  removeBrowserPickedElement: (id: string) => void;
  clearBrowserPickedElements: () => void;
  setActiveBrowserPickedId: (id: string | null) => void;
  setBrowserPickBehavior: (behavior: BrowserPickBehavior) => void;
  enqueueChatElementAnnotations: (items: BrowserElementAnnotation[]) => void;
  drainChatElementAnnotationQueue: (sessionId?: string) => BrowserElementAnnotation[][];

  /** Markdown preview annotation CRUD (scoped to active project). */
  addMdAnnotation: (filePath: string, anchor: SelectionAnchor, comment: string) => MdAnnotation | null;
  updateMdAnnotation: (id: string, patch: { comment?: string; status?: MdAnnotationStatus }) => void;
  removeMdAnnotation: (id: string) => void;
  clearMdAnnotations: (opts?: { filePath?: string; onlyResolved?: boolean }) => void;
  markMdAnnotationsStatus: (ids: readonly string[], status: MdAnnotationStatus) => void;
  jumpToMdAnnotation: (filePath: string, annotationId: string) => void;
  clearPendingAnnotationJump: (nonce: number) => void;
  setMdAnnotationRailOpen: (open: boolean) => void;
  toggleMdAnnotationRail: () => void;

  /** Append a prepared prompt to a session's FIFO queue. Called by the
   *  composer's "排队" action while the session is busy. Generates the id;
   *  the caller passes prompt/displayText/attachments. The head is drained
   *  automatically when the session next goes fully idle. */
  enqueuePrompt: (sessionId: string, item: Omit<QueuedPrompt, "id">) => void;
  /** Remove a single queued prompt by id (the ✕ on a queue chip). */
  removeQueuedPrompt: (sessionId: string, id: string) => void;
  /** Drop the entire queue for a session (the "清空" button). */
  clearPromptQueue: (sessionId: string) => void;
  /** If `sessionId` is fully idle (no running turn + no running background
   *  subagent) and its queue is non-empty, send the head prompt via
   *  `sendPrompt` and drop it from the queue. No-op otherwise. Called from
   *  the `turn.done` / `error` / sendTurn-failure paths so a queued prompt
   *  fires the moment the previous turn truly ends. Safe to call any time. */
  drainPromptQueueIfIdle: (sessionId: string) => void;
  /** Send a specific queued prompt immediately as a new turn. If the session
   *  is currently busy (running turn or running background subagent), it is
   *  interrupted first — `await interrupt()` clears `runningBySession` before
   *  sendPrompt runs. Only the targeted item is dropped; the rest stay queued.
   *  sendPrompt resets the interruptedBySession sentinel, so the old turn's
   *  late turn.done{interrupted} is filtered by the existing race guard. */
  sendQueuedPromptNow: (sessionId: string, id: string) => Promise<void>;
  /** Reorder a session's queue to match `newOrder` (a list of ids). Any ids
   *  present in the queue but missing from newOrder are appended at the end
   *  in their original order, so a malformed caller can't drop items. */
  reorderPromptQueue: (sessionId: string, newOrder: string[]) => void;

  /** Persist a session's composer draft (typed-but-unsent content) so it
   *  survives the ChatPane unmounting (thread switch / tab close). The owning
   *  ChatPane calls this on every content change (write-through). */
  saveComposerDraft: (sessionId: string, draft: ComposerDraft) => void;
  /** Drop a session's stored composer draft (empty composer / after send). */
  clearComposerDraft: (sessionId: string) => void;

  /* ── IDE right-panel actions ── */
  /** Switch the active GLOBAL right-panel tab. Persists to settings, and
   *  de-activates the active session's session-scoped tab (if any) so the
   *  panel actually shows the requested global tab. */
  setRightPanelTab: (tab: RightPanelGlobalTab) => void;
  /** Cycle the right panel's visible rail tabs (global + active session's
   *  opened session-scoped tabs) by -1 (prev) or +1 (next), wrapping around. */
  stepRightPanelTab: (delta: -1 | 1) => void;
  /** Open (or re-activate) a session-scoped right-panel tab ("turns" /
   *  "sidechat" / "browser") for the given session (default: the active
   *  one). Adds it to that session's open set and makes it the showing tab. */
  openSessionRightTab: (tab: SessionRightPanelTabId, sessionId?: string) => void;
  /** Close a session-scoped right-panel tab: removed from the open set; if it
   *  was the active one the panel falls back to the global tab. */
  closeSessionRightTab: (tab: SessionRightPanelTabId, sessionId?: string) => void;
  /** Set the terminal dock position ("right" | "bottom"). Persists to settings. */
  setTerminalPosition: (position: TerminalPosition) => void;

  /** 自动化(定时任务)页与任务动作。列表/运行历史都在 automation.event
   *  推送驱动下整页刷新;openAutomationRun 把运行会话塞进 orchWorkersById
   *  (「无列表会话」的 findSession 最终兜底,命名沿用历史)后 openTab。 */
  openSchedPanel: (filterParent?: string | null) => void;
  setSchedSelected: (automationId: string) => void;
  setSchedFilterParent: (parentSessionId: string | null) => void;
  openSchedCenterEditor: (req: SessionState["schedEditorRequest"]) => void;
  clearSchedEditorRequest: () => void;
  loadAutomations: () => Promise<void>;
  /** Load the confirmed-proposal fingerprint ledger (settings table) once per
   *  app run; cards call this on mount. */
  loadConfirmedProposals: () => Promise<void>;
  /** Record a proposal confirmation durably (optimistic append + settings
   *  write). */
  confirmProposal: (fp: string) => Promise<void>;
  saveAutomation: (input: AutomationSaveInput) => Promise<Automation | null>;
  deleteAutomation: (taskId: string, permanent?: boolean) => Promise<void>;
  restoreAutomation: (taskId: string) => Promise<void>;
  setAutomationEnabled: (taskId: string, enabled: boolean) => Promise<void>;
  runAutomationNow: (taskId: string) => Promise<Session | null>;
  stopAutomationRun: (taskId: string) => Promise<void>;
  ingestAutomationEvent: (automationId: string | null) => void;
  /** composer「定时任务」每会话草稿:配置后点发送即创建任务(而非普通回合)。 */
  taskScheduleBySession: Record<string, Automation["schedule"] | null>;
  setTaskSchedule: (sessionId: string, schedule: Automation["schedule"] | null) => void;
  /** 定时配置弹层开合(/schedule 内置命令可远程拉起;ScheduleChip 驱动)。 */
  taskScheduleEditorOpenBySession: Record<string, boolean>;
  setTaskScheduleEditorOpen: (sessionId: string, open: boolean) => void;
  /** 定时任务创建方式提示(显示在输入框 placeholder,弹层打开期间生效,输入即隐藏) */
  schedHintVisibleBySession: Record<string, boolean>;
  showSchedPromptHint: (sessionId: string) => void;
  hideSchedPromptHint: (sessionId: string) => void;
  /** Append a persisted context-divider message into the live chat stream and
   *  clear the session's cached context usage snapshot (Bot "New topic"). */
  applyContextReset: (sessionId: string, dividerMessage: MessageRecord) => void;
  /** Upsert listless external session rows (Bot contacts, Bot workers,
   *  automation runs, orch workers) into `orchWorkersById` so `getSessionById`
   *  and `findSession` resolve them immediately before/without project lists.
   *  Pass `{ isFullDetail: true }` ONLY for rows returned by full-row RPCs
   *  (e.g. `bot:openHomeChat`, `bot:startChat`), never slim list endpoints. */
  cacheExternalSessions: (sessions: Session[], opts?: { isFullDetail?: boolean }) => void;
  createScheduledTask: (input: AutomationSaveInput) => Promise<Automation | null>;
  getSessionById: (sessionId: string) => Session | undefined;

  /* ── Side chat (right-panel ask tab) actions ── */
  /** Reveal the right panel and focus the sidechat tab (the ask-tab entry
   *  point behind the rail button / global shortcut). Does NOT create a
   *  session — creation is an explicit "+ 新问答" in the panel's list view. */
  openSideChatPanel: () => void;
  /** Fetch a main session's side chats into sideChatsByParent (idempotent
   *  refresh — also re-syncs titles/status after background changes). */
  hydrateSideChats: (parentSessionId: string) => Promise<void>;
  /** Create (or reuse a fresh) side chat under the ACTIVE main session by
   *  forking its model context without copying parent UI messages. */
  createSideChat: (opts?: { messageId?: string }) => Promise<void>;
  /** Enter a side chat's chat view (lazy-loads its persisted history). */
  selectSideChat: (sessionId: string) => Promise<void>;
  /** Leave the chat view, back to the ask tab's list view. */
  closeSideChatView: () => void;
  /** Send a main-session text selection to the side chat: ensures an active
   *  side chat exists for the ACTIVE main session (forking one from the
   *  selected message's turn if needed), reveals the right panel's ask tab,
   *  and seeds the side chat's composer with the text. */
  askInSideChat: (text: string, messageId?: string) => Promise<void>;
  /** Clear a side chat's pending seed after its ChatPane consumed it. */
  drainSideChatSeed: (sessionId: string) => void;
  /** Open a subagent's read-only transcript in the right panel's sidechat
   *  tab (from the ActivityPopover's subagent row). Reveals the panel and
   *  posts a one-shot request SidePanel consumes to enter the view. */
  openSubagentTranscript: (sessionId: string, taskId: string) => void;
  /** Clear the one-shot subagent-view request after consumption. */
  clearPendingSubagentView: () => void;
  /** Queue a one-shot jump-to-bookmark for `sessionId`'s ChatPane (the
   *  palette's bookmark result). The caller is responsible for opening the
   *  session (selectProject/openTab) — this only stages the jump. */
  setPendingBookmarkJump: (jump: {
    sessionId: string;
    messageId: string;
    excerpt?: string;
  }) => void;
  /** Clear the one-shot bookmark jump (consumed, or abandoned as stale). */
  clearPendingBookmarkJump: () => void;

  /** Replace a single project's saved terminal quick-commands. Persists the
   *  whole per-project map (JSON-encoded) to settings. Both the terminal
   *  commands menu (quick-add) and the settings -> terminal panel call this.
   *  No-op if `projectId` is null (no active project). */
  setCustomCommandsByProject: (projectId: string, commands: CustomCommand[]) => void;
  /** Append a new command to a project's list. Generates a stable id. */
  addCustomCommand: (projectId: string, cmd: Omit<CustomCommand, "id">) => void;
  /** Replace an existing command (matched by id) within a project's list. */
  updateCustomCommand: (projectId: string, cmd: CustomCommand) => void;
  /** Remove a command (matched by id) from a project's list. */
  removeCustomCommand: (projectId: string, id: string) => void;
  /** Open a file in the Monaco editor (dedup + append to ideOpenFiles, set
   *  active). `opts.diff` opens it in diff mode (used by the 审查 button when
   *  a before-snapshot exists). `opts.line`/`opts.column` (1-based) request a
   *  goto-definition reveal once the editor mounts; `opts.endLine` extends
   *  that reveal into a selected + highlighted range (GitHub's `#L133-L152`
   *  anchor behavior). Plain opens bump ideFocusNonce so App opens the right
   *  panel if it's collapsed; diff opens don't — they render in the center
   *  editor and shouldn't drag the right panel (files tab + tree reveal) into
   *  view. `opts.viewMode` explicitly overrides the initial/remembered view mode
   *  when neither `diff` nor `line` is requested. */
  /** Remember the selected workspace id for a Bot's right-panel `FilesPanel`. */
  setBotFileWorkspace: (botId: string, workspaceId: string | null) => void;
  /** Reveal the right-hand `files` tab (or peek drawer when collapsed) without
   *  altering `centerTabFocus`. Used by Bot `@project` mentions & workspace jumps. */
  revealRightFilesPanel: () => void;
  openFileInIde: (
    filePath: string,
    opts?: {
      diff?: boolean;
      before?: string;
      line?: number;
      column?: number;
      endLine?: number;
      viewMode?: FileViewMode;
      /** Explicit bucket key override (reused project id, worktree bucket, or Bot-home bucket). */
      bucketKey?: string;
      /** Keep preview strictly inside the right sidebar/peek drawer without changing `centerTabFocus`. */
      forceSidebar?: boolean;
    },
  ) => void;
  /** Clear a consumed pending reveal (called by EditPane after applying it). */
  clearIdePendingReveal: () => void;
  /** Push a location onto the active project's editor navigation-history back
   *  stack (dedups a consecutive identical entry, clears the forward stack).
   *  Called by openFileInIde/setIdeActiveFile when the user navigates away,
   *  and by the LSP providers for same-file jumps (Monaco navigates those
   *  natively, bypassing the store). */
  pushNavHistory: (entry: NavEntry, bucketKey?: string) => void;
  /** Alt+← — go back to the previous editor location (cross-file or
   *  same-file). No-op when the back stack is empty. */
  navigateBack: (opts?: { bucketKey?: string; forceSidebar?: boolean }) => void;
  /** Alt+→ — go forward again after one or more navigateBack calls. No-op
   *  when the forward stack is empty. */
  navigateForward: (opts?: { bucketKey?: string; forceSidebar?: boolean }) => void;
  /** Remove a file from the editor's open list; active shifts to the
   *  previous file (or next, or null). */
  closeFileInIde: (filePath: string, opts?: { bucketKey?: string; forceSidebar?: boolean }) => void;
  /** Replace an open file with another one AT THE SAME TAB POSITION (used by
   *  the image preview's prev/next gallery stepping, so flipping through a
   *  folder's images doesn't litter one tab per image). The replaced file's
   *  view-mode / diff-before entries are cleaned up like closeFileInIde, the
   *  new file becomes active, and it is forced into preview mode — gallery
   *  stepping is an explicit viewing intent, so a stale per-file "edit" choice
   *  must not surface Monaco over binary image bytes. Navigation history is
   *  deliberately NOT pushed: stepping through a gallery shouldn't flood the
   *  Alt+← stack with one entry per image. Falls back to openFileInIde when
   *  prevPath isn't in the open list (e.g. opened through a path that never
   *  registered). */
  replaceIdeFile: (prevPath: string, nextPath: string, opts?: { bucketKey?: string; forceSidebar?: boolean }) => void;
  /** Remove every open file that lives under `dirPath` (prefix match), and
   *  drop expanded-dir records under it too. Used by the file-tree "删除"
   *  action when a directory is trashed, so stale editor tabs disappear. */
  closeFilesUnderDir: (dirPath: string, opts?: { bucketKey?: string; forceSidebar?: boolean }) => void;
  /** Migrate editor state after a rename. For a file, the single open path is
   *  rewritten oldPath -> newPath (active / view-mode / diff-before keys too).
   *  For a directory, every open path and expanded-dir record under it is
   *  re-prefixed. Used by the file-tree "重命名" action. */
  renamePathInIde: (oldPath: string, newPath: string, isDir: boolean, bucketKey?: string) => void;
  /** Close every open file EXCEPT the given one; the given file becomes
   *  active. Used by the tab context menu's "关闭其他". */
  closeOtherFilesInIde: (keepFilePath: string, bucketKey?: string) => void;
  /** Close all open files; active becomes null (editor column hides). Used
   *  by the tab context menu's "关闭全部". */
  closeAllFilesInIde: (opts?: { bucketKey?: string; forceSidebar?: boolean }) => void;
  /** Set the active file (must already be open). */
  setIdeActiveFile: (filePath: string, opts?: { bucketKey?: string; forceSidebar?: boolean }) => void;
  /** Hide the editor column by clearing the active file, WITHOUT removing it
   *  from the open-files list. The editor column disappears; re-opening any
   *  file restores it. Used by the toolbar's editor-column toggle button. */
  clearIdeActiveFile: (opts?: { bucketKey?: string; forceSidebar?: boolean }) => void;
  /** Move an open file within the editor's tab strip (drag-to-reorder).
   *  No-op for out-of-range / same index. Persists. */
  reorderIdeFile: (from: number, to: number, bucketKey?: string) => void;
  /** Set a file's view mode (edit/diff). */
  setIdeFileViewMode: (filePath: string, mode: FileViewMode, bucketKey?: string) => void;
  /** Switch the editor open-mode (tabs vs replace). Persists. When switching
   *  to "replace", if more than one file is open, keeps only the active one. */
  setIdeEditorMode: (mode: IdeEditorMode) => void;
  /** Set the git-diff open-mode (center vs dialog). Persists to settings. */
  setGitDiffOpenMode: (mode: GitDiffOpenMode) => void;
  /** Set whether line numbers are shown in diff views. Persists to settings. */
  setDiffShowLineNumbers: (show: boolean) => void;
  /** Open (or refresh) a diff tab in the Git diff dialog. Dedups by file path
   *  (re-clicking the same file refreshes its before/after and activates it),
   *  then opens the dialog. Ephemeral (not persisted). */
  openGitDiffDialogTab: (tab: GitDiffDialogTab) => void;
  /** Remove a diff tab from the Git diff dialog. If the active tab is closed,
   *  activation shifts to an adjacent tab; if none remain the dialog closes. */
  closeGitDiffDialogTab: (id: string) => void;
  /** Set the active diff tab in the Git diff dialog. */
  setGitDiffDialogActive: (id: string | null) => void;
  /** Show/hide the Git diff dialog. Closing keeps the tabs so they can be
   *  re-opened from the Git panel toolbar button. */
  setGitDiffDialogOpen: (open: boolean) => void;
  /** Set the Git diff dialog's view mode: "tabs" (tab strip + file list) or
   *  "single" (file list only, no tab strip). Ephemeral (not persisted). */
  setGitDiffDialogViewMode: (mode: "tabs" | "single") => void;
  /** Toggle a directory's expanded state in the file tree. Persists. */
  toggleDirExpanded: (dirPath: string, bucketKey?: string) => void;
  /** Explicitly set a directory's expanded state. Persists. */
  setDirExpanded: (dirPath: string, open: boolean, bucketKey?: string) => void;
  /** Write content to disk via file.writeFile. Returns ok. Does NOT touch
   *  editor state — the caller (FileEditor) keeps its own dirty tracking. */
  saveFileContent: (filePath: string, content: string) => Promise<boolean>;
  /** Save dirty editor files from their cached Monaco models (close-tab "save
   *  & close" flow). Returns the paths that were persisted successfully —
   *  the caller clears dirty flags and closes only when every path came back. */
  saveIdeFilesFromModels: (filePaths: string[]) => Promise<string[]>;
  /** Stash a git diff "before" content for a file so the center editor can
   *  show a Monaco diff against the working tree. Keyed by the active project.
   *  Ephemeral. Equivalent to `setGitDiffPair(path, { before })`. */
  setGitDiffBefore: (filePath: string, before: string) => void;
  /** Stash a before/after pair for Monaco diff. When `after` is set the
   *  DiffPane uses it directly (history commits); when omitted it reads disk. */
  setGitDiffPair: (filePath: string, pair: { before: string; after?: string }) => void;
  /** Clear a file's git diff pair (e.g. after the file is staged or discarded). */
  clearGitDiffBefore: (filePath: string) => void;
  /** Set the custom-model id used for commit-message generation. Persists. */
  setCommitGenModel: (modelId: string | null) => void;
  /** Set the prompt template for commit-message generation. Persists. */
  setCommitGenPrompt: (prompt: string) => void;
  /** Set the custom-model id used for AI git-conflict resolution. Persists. */
  setConflictResolveModel: (modelId: string | null) => void;
  /** Toggle auto thread-title generation on/off. Persists. */
  setTitleGenEnabled: (enabled: boolean) => void;
  /** Set the custom-model id used for auto thread-title generation. Persists. */
  setTitleGenModel: (modelId: string | null) => void;
  /** Set the Claude output style (null = CLI default). Persists. */
  setOutputStyle: (style: string | null) => void;
  /** Toggle a git repo card's collapsed state. Persists. */
  toggleCollapsedGitRepo: (repoPath: string) => void;
}

/** Map of messageId → msg for fast delta accumulation. */
function findMsg(list: ChatMessage[], messageId: string): ChatMessage | undefined {
  return list.find((m) => m.id === messageId);
}

/* ─── ChatMessage ↔ MessageRecord ───
 * The DB stores `content` as JSON. New rows store an object
 * `{ blocks, turnMeta? }`; legacy rows stored just the `blocks` array, which
 * we detect with Array.isArray for backward compatibility. Reloading a
 * session round-trips the exact blocks (and turn timing) the renderer built. */
function toRecords(sessionId: string, messages: ChatMessage[]): MessageRecord[] {
  return messages.map((m) => {
    // Whitespace-only text blocks are stream artifacts (see
    // pruneBlankTextBlocks) — assistant rows persist without them. User rows
    // persist verbatim: edit-resend round-trips their blocks as-is.
    const blocks = m.role === "assistant" ? pruneBlankTextBlocks(m.blocks) : m.blocks;
    return {
      id: m.id,
      sessionId,
      role: m.role,
      content:
        m.turnMeta || m.orchTag
          ? { blocks, ...(m.turnMeta ? { turnMeta: m.turnMeta } : {}), ...(m.orchTag ? { orchTag: m.orchTag } : {}) }
          : blocks,
      createdAt: m.createdAt,
    };
  });
}

/** Drop whitespace-only text blocks — blank lines that stream into the
 *  transcript when a model emits bare newlines around a reasoning section
 *  (the bridge's <think> segmenter forwards them, and each run isolated by a
 *  flush-window boundary became a standalone text block). Pruned on save AND
 *  at hydration (rows persisted before this fix carry them). Returns the
 *  input untouched when there is nothing to prune (cheap common path).
 *  Mirrors pruneUnchangedTurnFileBlocks. */
function pruneBlankTextBlocks(blocks: Block[]): Block[] {
  let changed = false;
  const next: Block[] = [];
  for (const b of blocks) {
    if (b.kind === "text" && b.text.trim() === "") {
      changed = true;
      continue;
    }
    next.push(b);
  }
  return changed ? next : blocks;
}

/** Drop net-zero entries (`adds === 0 && dels === 0`) from `turn-files`
 *  blocks, and the block itself when nothing remains. Such entries are noise:
 *  a byte-identical rewrite, or a created file that was deleted again before
 *  the turn ended. FileSnapshot.freeze() filters them at the source now, but
 *  blocks persisted BEFORE that fix still carry them — prune at hydration so
 *  historical cards read the same as newly recorded ones. Returns the input
 *  array untouched when there is nothing to prune (cheap path for the common
 *  case). */
function pruneUnchangedTurnFileBlocks(blocks: Block[]): Block[] {
  let changed = false;
  const next: Block[] = [];
  for (const b of blocks) {
    if (b.kind !== "turn-files") {
      next.push(b);
      continue;
    }
    const files = b.files.filter((f) => f.adds > 0 || f.dels > 0);
    if (files.length === b.files.length) {
      next.push(b);
      continue;
    }
    changed = true;
    if (files.length > 0) next.push({ ...b, files });
    // files.length === 0 → the whole card was noise; drop the block.
  }
  return changed ? next : blocks;
}

function fromRecords(records: MessageRecord[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const r of records) {
    // Legacy rows: content is the blocks array. New rows: content is
    // { blocks, turnMeta?, orchTag? }. Degrade gracefully on unknown shapes.
    let blocks: Block[] = [];
    let turnMeta: TurnMeta | undefined;
    let orchTag: ChatMessage["orchTag"] | undefined;
    if (Array.isArray(r.content)) {
      blocks = r.content as Block[];
    } else if (r.content && typeof r.content === "object") {
      const obj = r.content as { blocks?: Block[]; turnMeta?: TurnMeta; orchTag?: ChatMessage["orchTag"] };
      if (Array.isArray(obj.blocks)) blocks = obj.blocks;
      if (obj.turnMeta) turnMeta = obj.turnMeta;
      if (obj.orchTag) orchTag = obj.orchTag;
    }
    let pruned = pruneUnchangedTurnFileBlocks(blocks);
    // Historical assistant rows may carry whitespace-only text blocks (blank
    // lines the pre-fix stream persisted) — prune them like the turn-files
    // noise above. User rows keep their blocks verbatim.
    if (r.role !== "user") {
      const noBlank = pruneBlankTextBlocks(pruned);
      if (noBlank !== pruned) pruned = noBlank;
    }
    // A message that consisted ONLY of pruned-to-nothing turn-files card(s)
    // would linger as a blank row — drop it (mirrors the plan-block pruning
    // in freezeOrPrunePlanBlocks). Messages that were already empty stay as
    // they were (pre-existing shape, rendering handles them).
    if (pruned.length === 0 && blocks.length > 0) continue;
    out.push({
      id: r.id,
      sessionId: r.sessionId,
      role: r.role === "system" ? "system" : r.role === "user" ? "user" : "assistant",
      blocks: pruned,
      createdAt: r.createdAt,
      ...(turnMeta ? { turnMeta } : {}),
      ...(orchTag ? { orchTag } : {}),
    });
  }
  return out;
}

/** Repair turn boundaries in a freshly-hydrated transcript (pure; returns the
 *  SAME array when nothing needs fixing).
 *
 *  WHY: turnMeta — the per-turn grouping key the renderer stamps on a turn's
 *  OPENER and closes via turn.done's endedAt — only reaches the DB when a
 *  renderer persists the stamped rows. A turn whose terminal turn.done was
 *  lost (app killed mid-turn, the stop-race guard dropping a late
 *  turn.done{interrupted}, a mobile SSE flap) leaves persisted rows whose
 *  opener turnMeta never closes. On the next hydrate that phantom "open turn"
 *  poisons everything downstream:
 *  - flushDeltas' isNewTurn stays false for EVERY later turn, so their openers
 *    are never stamped → groupMessagesForRender renders those turns as orphan
 *    singles (bare thinking card + reply, no TurnPanel) — the "回答完了但过程
 *    数据不收缩" symptom, permanent across restarts;
 *  - the phantom itself renders as an eternally-running panel.
 *
 *  Two repairs, walking the list once:
 *  1. Close phantom open turns — any open turnMeta in DB rows is a phantom
 *     (a live turn's rows are never persisted before its terminal event).
 *     The real end is unknown; approximate it with the turn's own LAST
 *     content row (the turn ended when content stopped landing).
 *  2. Re-open orphaned runs — an assistant message with NO turnMeta directly
 *     after a user message was created while a phantom blocked isNewTurn.
 *     Synthesize its opener turnMeta so the turn groups and collapses like
 *     any other. Assistant messages that CONTINUE an open turn or follow
 *     another assistant message are members, not openers — untouched.
 *
 *  Callers gate on !runningBySession[sid]: a running session may legitimately
 *  hold an open opener in DB (turn.files persists it mid-turn) which must not
 *  be closed — the live bucket wins the merge instead.
 *
 *  Imported Pi-terminal sessions are excluded wholesale: their flat
 *  no-turnMeta shape is the intended rendering, not corruption. */
export function repairTurnBoundaries(sessionId: string, messages: ChatMessage[]): ChatMessage[] {
  if (sessionId.startsWith("piimp-")) return messages;
  let changed = false;
  const next = messages.slice();
  /** Index of the currently-open turn's opener, -1 when no turn is open. */
  let openIdx = -1;
  /** Whether the current turn (since the last user prompt) has already seen
   *  an opener carrying turnMeta. Prevents a turn from carrying multiple
   *  openers (which would render duplicate task headers). */
  let turnHasOpener = false;
  /** Last content arrival seen inside the open turn — the phantom's best
   *  known end (its terminal event was lost, so the exact instant isn't
   *  recoverable from rows alone). */
  let openLastAt = 0;
  /** Role of the previous row — a turn can only open after a user message
   *  (every turn starts with a user prompt; assistant-to-assistant
   *  transitions inside one turn are members). */
  let prevRole: "user" | "assistant" | null = null;
  const closeOpen = (): void => {
    if (openIdx < 0) return;
    const idx = openIdx;
    const op = next[idx];
    const lastAt = openLastAt;
    openIdx = -1;
    openLastAt = 0;
    if (!op.turnMeta || op.turnMeta.endedAt !== undefined) return;
    next[idx] = {
      ...op,
      turnMeta: { ...op.turnMeta, endedAt: Math.max(op.turnMeta.startedAt, lastAt) },
    };
    changed = true;
  };
  for (let i = 0; i < next.length; i++) {
    const m = next[i];
    if (m.role === "user") {
      closeOpen();
      turnHasOpener = false;
      prevRole = "user";
      continue;
    }
    if (m.role === "system") {
      // System cards (e.g. bot-worker cards, context dividers) sit outside turn
      // opener tracking and must not corrupt assistant turn repair.
      continue;
    }
    // Assistant row.
    if (!turnHasOpener) {
      if (m.turnMeta) {
        turnHasOpener = true;
        openIdx = m.turnMeta.endedAt === undefined ? i : -1;
        openLastAt = m.createdAt;
      } else if (prevRole === "user") {
        // Orphaned opener: the turn that should own this message lost its stamp
        // because a phantom open turn blocked isNewTurn when it streamed.
        next[i] = { ...m, turnMeta: { startedAt: m.createdAt } };
        turnHasOpener = true;
        openIdx = i;
        openLastAt = m.createdAt;
        changed = true;
      }
    } else if (m.turnMeta) {
      if (openIdx < 0) {
        // Previous turn already closed cleanly (e.g. Bot dispatched a worker in
        // Turn 1 and later woke up in Turn 2 with no intervening user row).
        // Preserve this opener as a distinct new assistant turn.
        openIdx = m.turnMeta.endedAt === undefined ? i : -1;
        openLastAt = m.createdAt;
      } else {
        // Duplicate opener within the same still-open turn (e.g. mid-turn error
        // or cross-client merge): strip the extra turnMeta so the turn renders
        // with a single header, and propagate its timestamps onto the turn.
        const dupMeta = m.turnMeta;
        const { turnMeta: _drop, ...rest } = m;
        next[i] = rest;
        changed = true;
        openLastAt = Math.max(openLastAt, dupMeta.endedAt ?? m.createdAt);
      }
    } else if (openIdx >= 0) {
      openLastAt = Math.max(openLastAt, m.createdAt);
    }
    prevRole = "assistant";
  }
  // Transcript ends mid-turn (its terminal event was lost): close with the
  // turn's own last content row.
  closeOpen();
  return changed ? next : messages;
}

/** Whether any assistant message in the list holds an open (unclosed)
 *  turnMeta — i.e. a turn is streaming right now. Gates the phantom-boundary
 *  hydration repair: an automation- or remote-client-driven turn is live even
 *  though runningBySession[sid] is false (the renderer never called
 *  sendPrompt), and its legitimately-open opener must not be closed. */
function hasOpenTurnMeta(messages: ChatMessage[] | undefined): boolean {
  if (!messages) return false;
  return messages.some((m) => m.role === "assistant" && m.turnMeta && m.turnMeta.endedAt === undefined);
}

/** Stable empty arrays so selectors never return a fresh [] (Zustand Object.is). */
export const EMPTY_MESSAGES: ChatMessage[] = [];
export const EMPTY_TODOS: TodoItem[] = [];
export const EMPTY_TURN_FILES: TurnFileEntry[] = [];
/** Stable empty chat-file queue reference (selector must return a stable array). */
export const EMPTY_CHAT_QUEUE: string[] = [];
export const EMPTY_SESSION_REF_QUEUE: QueuedSessionReference[] = [];
/** Stable empty chat-element queue reference (selector must return a stable array). */
export const EMPTY_ELEMENT_QUEUE: PickedElement[] = [];
export const EMPTY_ANNOTATION_QUEUE: MdAnnotation[][] = [];
export const EMPTY_ELEMENT_ANNOTATION_QUEUE: BrowserElementAnnotation[][] = [];
/** Stable empty prompt-queue reference (selector must return a stable array). */
export const EMPTY_PROMPT_QUEUE: QueuedPrompt[] = [];
const EMPTY_CUSTOM_MODELS: CustomModelPublic[] = [];
/** Stable empty map for lastModelByProvider (selector-stability rule). */
const EMPTY_LAST_MODEL_BY_PROVIDER: Record<string, { model: string; customModelId: string | null }> = {};
const EMPTY_PROVIDERS: ProviderInfo[] = [];
const EMPTY_PI_MODELS: BuiltinModelOption[] = [];
/** Module-level stable ref — Zustand selectors must not return fresh literals
 *  (infinite re-render; see the EMPTY_* family). */
const EMPTY_PI_MODEL_MAPS: Record<string, PiThinkingLevelMap> = {};
const EMPTY_CODEX_MODELS: BuiltinModelOption[] = [];
const EMPTY_OPENCODE_MODELS: OpenCodeModelOption[] = [];
const EMPTY_OPENCODE_VARIANTS: Record<string, string[]> = {};
const EMPTY_ANTIGRAVITY_MODELS: AntigravityModelOption[] = [];
const EMPTY_ANTIGRAVITY_ACCOUNTS: AntigravityAccountPublic[] = [];
const EMPTY_ANTIGRAVITY_VARIANTS: Record<string, string[]> = {};
/** Monotonic sequence guard so stale Antigravity model fetches never overwrite a newer account switch. */
let antigravityModelsReqSeq = 0;
const EMPTY_SKILLS: SkillInfo[] = [];
const EMPTY_SESSIONS: Session[] = [];
export const EMPTY_SUBAGENTS: SubagentSnapshot[] = [];
/** Stable empty bash-task roster (selector must return a stable array). */
export const EMPTY_BASH_TASKS: BashTaskSnapshot[] = [];
/** Stable empty service roster (selector must return a stable array). */
export const EMPTY_SERVICES: ServiceSnapshot[] = [];
/** Stable empty usage-history reference (selector must return a stable array). */
export const EMPTY_USAGE: TurnUsageRecord[] = [];
/** Stable empty bookmark-list reference (selector-stability rule). */
export const EMPTY_BOOKMARKS: SessionBookmark[] = [];

/**
 * Background-activity signature for ONE session, as a compact string —
 * the Zustand selector-stability pattern for per-session derived booleans
 * (a fresh Set per store write would loop; a string compares by value).
 * Format: "<bashRunning><subRunning>" ("10" = bash running, subs idle).
 *
 * "Background activity" = a running bash command (backgrounded rosters) or
 * a running subagent WHILE the turn itself is not running — i.e. work that
 * outlives the turn (Claude's backgrounded tasks / OpenCode's server-side
 * jobs). Surfaces: the in-stream background bar, sidebar status and tab dots.
 */
export function backgroundActivityKey(s: SessionState, sessionId: string): string {
  const bash =
    s.bashTasksBySession[sessionId]?.some((t) => t.status === "running") ||
    (s.servicesBySession[sessionId]?.length ?? 0) > 0
      ? "1"
      : "0";
  const subs = s.subagentsBySession[sessionId]?.some((a) => a.status === "running") ? "1" : "0";
  return `${bash}${subs}`;
}

/** True when the session has background work running while its turn is over.
 *  Call with `backgroundActivityKey`'s output. */
export function isBackgroundActive(sig: string, turnRunning: boolean): boolean {
  return !turnRunning && sig !== "00";
}

let bgSigBashRef: SessionState["bashTasksBySession"] | null = null;
let bgSigSubsRef: SessionState["subagentsBySession"] | null = null;
let bgSigSvcsRef: SessionState["servicesBySession"] | null = null;
let bgSigValue = "";

/** Primitive signature of ALL sessions with active background work (`id:xy|...`,
 *  omitting idle `"00"` entries). Reference-memoized on the 3 backing maps so
 *  60Hz streaming writes that don't touch bash/subagents/services return the
 *  cached primitive in O(1) with zero object spreads or array allocations. */
export function selectBackgroundActiveSig(s: SessionState): string {
  if (
    s.bashTasksBySession === bgSigBashRef &&
    s.subagentsBySession === bgSigSubsRef &&
    s.servicesBySession === bgSigSvcsRef
  ) {
    return bgSigValue;
  }
  bgSigBashRef = s.bashTasksBySession;
  bgSigSubsRef = s.subagentsBySession;
  bgSigSvcsRef = s.servicesBySession;
  const active: string[] = [];
  const seen = new Set<string>();
  for (const id in s.bashTasksBySession) {
    seen.add(id);
    const k = backgroundActivityKey(s, id);
    if (k !== "00") active.push(`${id}:${k}`);
  }
  for (const id in s.subagentsBySession) {
    if (seen.has(id)) continue;
    seen.add(id);
    const k = backgroundActivityKey(s, id);
    if (k !== "00") active.push(`${id}:${k}`);
  }
  for (const id in s.servicesBySession) {
    if (seen.has(id)) continue;
    seen.add(id);
    const k = backgroundActivityKey(s, id);
    if (k !== "00") active.push(`${id}:${k}`);
  }
  bgSigValue = active.join("|");
  return bgSigValue;
}
/** Stable cleared-plan reference — used both as the initial state and as
 *  the "not in plan mode" placeholder returned by selectors. */
export const EMPTY_PLAN: PlanDraft = { plan: "", phase: "cleared" };

/* ─── on-demand provider model lists ──────────────────────────────────
 * The four non-Claude providers each need a heavyweight runtime to enumerate
 * their models (the Pi SDK import costs ~60 MB and ~1.4 s; the embedded
 * `opencode serve` is a ~300 MB child process). Boot no longer starts all
 * four — a provider's list is fetched the first time that provider is
 * selected. These hold the in-flight loads so concurrent requests (the
 * provider switch plus a settings-panel refresh, say) share one start. */
let piModelsLoad: Promise<void> | null = null;
let codexModelsLoad: Promise<void> | null = null;
let opencodeModelsLoad: Promise<void> | null = null;
const antigravityModelsLoadByAccount = new Map<string, Promise<void>>();
const SKILLS_CACHE_TTL_MS = 2 * 60_000;
const skillsCacheByPath = new Map<string, { at: number; skills: SkillInfo[] }>();
const inFlightSkillsByPath = new Map<string, Promise<void>>();

/* ─── upstream-issue hint decay ──────────────────────────────────────
 * The bridge's retry statuses are transient by nature, but the happy-path
 * "ok" clear can be missed (the retried request belongs to a different
 * session sharing the bridge, or the SDK gave up before it). Each retry
 * (re)arms a decay timer so the hint can never linger forever. */
const upstreamIssueDecayTimers = new Map<string, ReturnType<typeof setTimeout>>();
const UPSTREAM_ISSUE_DECAY_MS = 30_000;

/** Drop a session's upstream-issue hint + its decay timer. Safe to call when
 *  neither exists. `set` is the store's setter — the helper builds the
 *  reference-preserving no-op patch when the bucket has nothing to clear. */
function clearUpstreamIssue(
  set: (partial: Partial<SessionState> | ((s: SessionState) => Partial<SessionState>)) => void,
  sid: string,
): void {
  const t = upstreamIssueDecayTimers.get(sid);
  if (t) {
    clearTimeout(t);
    upstreamIssueDecayTimers.delete(sid);
  }
  set((s) => {
    if (!(sid in s.upstreamIssueBySession)) return {};
    const bucket = { ...s.upstreamIssueBySession };
    delete bucket[sid];
    return { upstreamIssueBySession: bucket };
  });
}

/**
 * Persist the per-project IDE buckets (open files / active file / expanded
 * dirs) to the settings table. Each is stored as a JSON object keyed by
 * projectId. `viewMode` is NOT persisted here (it's ephemeral — see the field
 * doc).
 *
 * Every IDE action used to fire all THREE writes even when only one bucket
 * changed (a dir toggle also re-serialized openFiles + activeFile). Two fixes:
 * the flush is debounced (same pattern as the pane-width persist — bursts like
 * the reveal effect expanding several ancestor dirs coalesce), and each bucket
 * is diffed against the last value actually written so only changed buckets
 * hit the DB. Trailing debounce reads state at flush time, so the `get`
 * accessor is stashed rather than a snapshot.
 */
const IDE_BUCKETS_PERSIST_DEBOUNCE_MS = 400;
let ideBucketsPersistTimer: ReturnType<typeof setTimeout> | null = null;
let ideBucketsLastWritten: {
  openFiles: string;
  activeFile: string;
  expandedDirs: string;
} | null = null;
function stripEphemeralBuckets<T>(map: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(map)) {
    if (!isEphemeralWorkspaceBucketKey(k)) out[k] = v;
  }
  return out;
}

function persistIdeBuckets(get: () => SessionState): void {
  if (ideBucketsPersistTimer) clearTimeout(ideBucketsPersistTimer);
  ideBucketsPersistTimer = setTimeout(() => {
    ideBucketsPersistTimer = null;
    const s = get();
    const next = {
      openFiles: JSON.stringify(stripEphemeralBuckets(s.ideOpenFilesByProject)),
      activeFile: JSON.stringify(stripEphemeralBuckets(s.ideActiveFileByProject)),
      expandedDirs: JSON.stringify(stripEphemeralBuckets(s.ideExpandedDirsByProject)),
    };
    const last = ideBucketsLastWritten;
    if (last?.openFiles !== next.openFiles) {
      void api.setting
        .set({ key: UI_IDE_OPEN_FILES_SETTING_KEY, value: next.openFiles })
        .catch((err) => console.error("setting.set(ideOpenFiles) failed:", err));
    }
    if (last?.activeFile !== next.activeFile) {
      void api.setting
        .set({ key: UI_IDE_ACTIVE_FILE_SETTING_KEY, value: next.activeFile })
        .catch((err) => console.error("setting.set(ideActiveFile) failed:", err));
    }
    if (last?.expandedDirs !== next.expandedDirs) {
      void api.setting
        .set({ key: UI_IDE_EXPANDED_DIRS_SETTING_KEY, value: next.expandedDirs })
        .catch((err) => console.error("setting.set(ideExpandedDirs) failed:", err));
    }
    ideBucketsLastWritten = next;
  }, IDE_BUCKETS_PERSIST_DEBOUNCE_MS);
}

let mdAnnotationsPersistTimer: ReturnType<typeof setTimeout> | null = null;
let mdAnnotationsLastWritten: string | null = null;
function persistMdAnnotations(get: () => SessionState): void {
  if (mdAnnotationsPersistTimer) clearTimeout(mdAnnotationsPersistTimer);
  mdAnnotationsPersistTimer = setTimeout(() => {
    mdAnnotationsPersistTimer = null;
    const raw = JSON.stringify(get().mdAnnotationsByProject);
    if (mdAnnotationsLastWritten === raw) return;
    mdAnnotationsLastWritten = raw;
    void api.setting
      .set({ key: UI_IDE_MD_ANNOTATIONS_SETTING_KEY, value: raw })
      .catch((err) => console.error("setting.set(mdAnnotations) failed:", err));
  }, IDE_BUCKETS_PERSIST_DEBOUNCE_MS);
}

/** Parse a persisted leftbar expansion map ("leftbar.expandedProjects" /
 *  "leftbar.expandedWorktrees" values). Returns null for an absent or
 *  malformed blob — the caller then keeps the node-type defaults — and
 *  silently drops non-boolean entries so a hand-edited row can't poison the
 *  whole map. Exported for the headless store smoke. */
export function parseExpandedFlagMap(value: string | null | undefined): Record<string, boolean> | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return null;
  }
}

/** Parse a persisted MRU project-id list (`ui.streamRecentProjects`).
 *  Deduplicates while keeping the earliest (most recent) occurrence and drops
 *  malformed / empty entries. Exported for smoke checks. */
export function parseRecentProjectIds(value: string | null | undefined): string[] | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item === "string" && item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  } catch {
    return null;
  }
}

const STREAM_RECENT_PROJECTS_LIMIT = 50;

/** Promote `projectId` to the front of an MRU project-id list. Returns the
 *  same array reference when it is already first (or empty id). */
export function promoteRecentProjectId(list: string[], projectId: string): string[] {
  if (!projectId || list[0] === projectId) return list;
  return [projectId, ...list.filter((id) => id !== projectId)].slice(
    0,
    STREAM_RECENT_PROJECTS_LIMIT,
  );
}

/**
 * Persist the left-bar tree's expand/collapse state (issue #13) — same
 * shape as persistIdeBuckets above: trailing debounce (a burst of toggles,
 * or the reveal effect force-expanding ancestors, coalesces into one write)
 * and a per-key diff against the last written value. Only the three USER
 * actions call this; the auto-expand patches (landing project, session
 * activation) stay transient — on boot the landing/activation chain
 * re-applies them on top of whatever was persisted.
 */
const LEFTBAR_EXPANSION_PERSIST_DEBOUNCE_MS = 400;
let leftbarExpansionPersistTimer: ReturnType<typeof setTimeout> | null = null;
let leftbarExpansionLastWritten: {
  projects: string;
  worktrees: string;
  archivedOpen: string;
  groups: string;
  pinnedSessionsOpen: string;
  pinnedProjectsOpen: string;
  streamCollapsedProjects: string;
} | null = null;
function persistLeftbarExpansion(get: () => SessionState): void {
  if (leftbarExpansionPersistTimer) clearTimeout(leftbarExpansionPersistTimer);
  leftbarExpansionPersistTimer = setTimeout(() => {
    leftbarExpansionPersistTimer = null;
    const s = get();
    const next = {
      projects: JSON.stringify(s.expandedProjects),
      worktrees: JSON.stringify(s.expandedWorktrees),
      archivedOpen: s.archivedViewOpen ? "true" : "false",
      groups: JSON.stringify(s.collapsedGroups),
      pinnedSessionsOpen: s.pinnedSessionsOpen ? "true" : "false",
      pinnedProjectsOpen: s.pinnedProjectsOpen ? "true" : "false",
      streamCollapsedProjects: JSON.stringify(s.streamCollapsedProjects),
    };
    const last = leftbarExpansionLastWritten;
    if (last?.projects !== next.projects) {
      void api.setting
        .set({ key: LEFTBAR_EXPANDED_PROJECTS_SETTING_KEY, value: next.projects })
        .catch((err) => console.error("setting.set(leftbar.expandedProjects) failed:", err));
    }
    if (last?.worktrees !== next.worktrees) {
      void api.setting
        .set({ key: LEFTBAR_EXPANDED_WORKTREES_SETTING_KEY, value: next.worktrees })
        .catch((err) => console.error("setting.set(leftbar.expandedWorktrees) failed:", err));
    }
    if (last?.archivedOpen !== next.archivedOpen) {
      void api.setting
        .set({ key: LEFTBAR_ARCHIVED_OPEN_SETTING_KEY, value: next.archivedOpen })
        .catch((err) => console.error("setting.set(leftbar.archivedOpen) failed:", err));
    }
    if (last?.groups !== next.groups) {
      void api.setting
        .set({ key: LEFTBAR_COLLAPSED_GROUPS_SETTING_KEY, value: next.groups })
        .catch((err) => console.error("setting.set(leftbar.collapsedGroups) failed:", err));
    }
    if (last?.pinnedSessionsOpen !== next.pinnedSessionsOpen) {
      void api.setting
        .set({ key: LEFTBAR_PINNED_SESSIONS_OPEN_SETTING_KEY, value: next.pinnedSessionsOpen })
        .catch((err) => console.error("setting.set(leftbar.pinnedSessionsOpen) failed:", err));
    }
    if (last?.pinnedProjectsOpen !== next.pinnedProjectsOpen) {
      void api.setting
        .set({ key: LEFTBAR_PINNED_PROJECTS_OPEN_SETTING_KEY, value: next.pinnedProjectsOpen })
        .catch((err) => console.error("setting.set(leftbar.pinnedProjectsOpen) failed:", err));
    }
    if (last?.streamCollapsedProjects !== next.streamCollapsedProjects) {
      void api.setting
        .set({ key: UI_STREAM_COLLAPSED_PROJECTS_SETTING_KEY, value: next.streamCollapsedProjects })
        .catch((err) => console.error("setting.set(ui.streamCollapsedProjects) failed:", err));
    }
    leftbarExpansionLastWritten = next;
  }, LEFTBAR_EXPANSION_PERSIST_DEBOUNCE_MS);
}

/** Min/max chat content font size (px). The slider in Settings uses the
 *  same bounds; setChatFontSize clamps to this range defensively. */
export const CHAT_FONT_SIZE_MIN = 12;
export const CHAT_FONT_SIZE_MAX = 20;

/** Clamp a font-size value to the allowed slider range. */
export function clampFontSize(px: number): number {
  if (!Number.isFinite(px)) return 14;
  return Math.min(CHAT_FONT_SIZE_MAX, Math.max(CHAT_FONT_SIZE_MIN, Math.round(px)));
}

/** Min/max right-panel (files / git / terminal) base font size (px). The
 *  slider in Settings uses the same bounds; setRightPanelFontSize clamps to
 *  this range defensively. */
export const RIGHT_PANEL_FONT_SIZE_MIN = 10;
export const RIGHT_PANEL_FONT_SIZE_MAX = 22;

/** Clamp a right-panel font-size value to the allowed slider range. */
export function clampRightPanelFontSize(px: number): number {
  if (!Number.isFinite(px)) return 14;
  return Math.min(
    RIGHT_PANEL_FONT_SIZE_MAX,
    Math.max(RIGHT_PANEL_FONT_SIZE_MIN, Math.round(px)),
  );
}

/** Min/max paste-to-card promotion threshold (characters). Pasting more than
 *  this many chars (or spanning more than the hardcoded 3-line threshold)
 *  promotes the content to a chip above the composer. The Settings "常规"
 *  panel uses the same bounds; setPasteTagThresholdChars clamps to this
 *  range defensively. */
export const PASTE_TAG_THRESHOLD_CHARS_MIN = 50;
export const PASTE_TAG_THRESHOLD_CHARS_MAX = 5000;

/** Clamp a paste-tag threshold value to the allowed range. */
export function clampPasteTagThresholdChars(n: number): number {
  if (!Number.isFinite(n)) return 200;
  return Math.min(
    PASTE_TAG_THRESHOLD_CHARS_MAX,
    Math.max(PASTE_TAG_THRESHOLD_CHARS_MIN, Math.round(n)),
  );
}

/* ─── Draggable pane-width bounds + clamps ───
 * Each pane's width is persisted (UI_PANE_WIDTHS_SETTING_KEY) and re-clamped
 * on hydrate so a corrupted/out-of-range stored value can't collapse a pane
 * below its usable minimum or stretch it past the screen. */

/** Min 12 ≈ 259px on a 2160px window — the user-tuned compact floor. The
 *  default (20%) is the fresh-window starting width; users can drag it down
 *  to the floor and it persists. */
export const LEFT_WIDTH_PCT_MIN = 12;
export const LEFT_WIDTH_PCT_MAX = 40;
export const LEFT_WIDTH_PCT_DEFAULT = 20;
export const RIGHT_WIDTH_MIN = 240;
/** Absolute fallback cap for contexts without a measurable window (never in
 *  practice — both call sites pass the live row width). */
const RIGHT_WIDTH_ABS_MAX = 640;
/** Drag cap as a share of the center|right row: 2:8 — dragging the right
 *  divider fully left leaves the center pane 20% of the row. */
export const RIGHT_SHARE_MAX = 0.8;
export const BOTTOM_TERMINAL_HEIGHT_MIN = 80;
export const BOTTOM_TERMINAL_HEIGHT_MAX = 600;
export const EDITOR_WIDTH_PCT_MIN = 20;
export const EDITOR_WIDTH_PCT_MAX = 80;
/** Minimum width for the center chat panel in pixels. */
export const CENTER_CHAT_WIDTH_MIN = 600;

/** Clamp helper for the four persisted pane sizes. Falls back to defaults on
 *  any non-finite value so the layout never breaks. */
/** NOTE: the pct clamps deliberately do NOT round — percentage shares must
 *  stay fractional. A per-mousemove drag delta is a fraction of a percent
 *  (1px on a 2900px window ≈ 0.034%); rounding to integers turned every
 *  small delta into 0 (dead handle) until one big move jumped a whole
 *  percent (~29px) — the classic janky resizable. Fractional values keep
 *  the handle tracking the cursor pixel-for-pixel. */
export function clampLeftWidthPct(pct: number, windowWidth?: number): number {
  if (!Number.isFinite(pct)) return LEFT_WIDTH_PCT_DEFAULT;
  let maxPct = LEFT_WIDTH_PCT_MAX;
  if (windowWidth != null && windowWidth > 0) {
    const maxLeftPx = Math.max(0, windowWidth - CENTER_CHAT_WIDTH_MIN);
    const maxAllowedPct = (maxLeftPx / windowWidth) * 100;
    maxPct = Math.min(maxPct, maxAllowedPct);
  }
  const minPct = Math.min(LEFT_WIDTH_PCT_MIN, maxPct);
  return Math.min(maxPct, Math.max(minPct, pct));
}
export function clampRightWidth(px: number, availablePx?: number): number {
  if (!Number.isFinite(px)) return 250;
  if (availablePx != null && availablePx > 0) {
    const allowedForRight = Math.max(0, availablePx - CENTER_CHAT_WIDTH_MIN);
    const max = Math.min(
      Math.round(availablePx * RIGHT_SHARE_MAX),
      allowedForRight,
    );
    const min = Math.min(RIGHT_WIDTH_MIN, max);
    return Math.min(max, Math.max(min, Math.round(px)));
  }
  return Math.min(RIGHT_WIDTH_ABS_MAX, Math.max(RIGHT_WIDTH_MIN, Math.round(px)));
}

export function clampBottomTerminalHeight(px: number): number {
  if (!Number.isFinite(px)) return 280;
  return Math.min(
    BOTTOM_TERMINAL_HEIGHT_MAX,
    Math.max(BOTTOM_TERMINAL_HEIGHT_MIN, Math.round(px)),
  );
}
export function clampEditorWidthPct(pct: number): number {
  // No rounding — see clampLeftWidthPct for why fractional pcts matter.
  if (!Number.isFinite(pct)) return 50;
  return Math.min(EDITOR_WIDTH_PCT_MAX, Math.max(EDITOR_WIDTH_PCT_MIN, pct));
}
export const FILE_TREE_SPLIT_PCT_MIN = 20;
export const FILE_TREE_SPLIT_PCT_MAX = 85;
export const FILE_TREE_SPLIT_PCT_DEFAULT = (700 / 950) * 100;
export function clampFileTreeSplitPct(pct: number): number {
  if (!Number.isFinite(pct)) return FILE_TREE_SPLIT_PCT_DEFAULT;
  return Math.min(FILE_TREE_SPLIT_PCT_MAX, Math.max(FILE_TREE_SPLIT_PCT_MIN, pct));
}

export const GIT_DIFF_SPLIT_PCT_MIN = 20;
export const GIT_DIFF_SPLIT_PCT_MAX = 80;
export const GIT_DIFF_SPLIT_PCT_DEFAULT = 60;
export function clampGitDiffSplitPct(pct: number): number {
  if (!Number.isFinite(pct)) return GIT_DIFF_SPLIT_PCT_DEFAULT;
  return Math.min(GIT_DIFF_SPLIT_PCT_MAX, Math.max(GIT_DIFF_SPLIT_PCT_MIN, pct));
}


/** Width the center|right pair shares: the window minus the left sidebar's
 *  percentage share (the sidebar is hidden in wide-panel mode, where this
 *  pair spans the full window). Feeds the right panel's 2:8 drag cap. */
function centerRightRowWidth(leftOpen: boolean, leftWidthPct: number): number {
  if (typeof window === "undefined") return 0;
  const win = window.innerWidth;
  const leftPx = leftOpen ? win * (leftWidthPct / 100) : 0;
  return Math.max(0, win - leftPx);
}
/** Wide-panel split bounds. widePanelPct is the right panel's share of the
 *  chat|right split; DEFAULT 70 gives the requested 3:7. The bounds keep the
 *  chat column usable (min 20% at the 2:8 drag cap) and the right panel
 *  dominant. In-memory (not persisted). */
export const WIDE_PANEL_PCT_MIN = 40;
export const WIDE_PANEL_PCT_MAX = 80;
export const WIDE_PANEL_PCT_DEFAULT = 70;

export function clampWidePanelPct(pct: number, windowWidth?: number): number {
  // No rounding — see clampLeftWidthPct for why fractional pcts matter.
  if (!Number.isFinite(pct)) return WIDE_PANEL_PCT_DEFAULT;
  let maxPct = WIDE_PANEL_PCT_MAX;
  if (windowWidth != null && windowWidth > 0) {
    const maxRightPx = Math.max(0, windowWidth - CENTER_CHAT_WIDTH_MIN);
    const maxAllowedPct = (maxRightPx / windowWidth) * 100;
    maxPct = Math.min(maxPct, maxAllowedPct);
  }
  const minPct = Math.min(WIDE_PANEL_PCT_MIN, maxPct);
  return Math.min(maxPct, Math.max(minPct, pct));
}

/** Matches a well-formed space-separated "R G B" triplet (0–255 each),
 *  e.g. "124 58 237". Used to validate the user-message color setting
 *  (which feeds the --user-bubble CSS var). */
const RGB_TRIPLET_RE = /^\s*(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})\s*$/;

/** Normalize a filesystem path for cross-platform IDE tree lookup/comparison:
 *  collapse backslashes to forward slashes, strip trailing slashes, and
 *  lowercase Windows drive-letter paths so `d:/proj/A` matches `D:\proj\a`.
 *  Shared with FileTree so membership checks and toggles agree. */
export function normalizeIdePathKey(p: string): string {
  const norm = p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:(\/|$)/.test(norm) ? norm.toLowerCase() : norm;
}

/** True if `abs` is inside `root` (prefix match on path segments, not a raw
 *  string prefix — so "/foo/bar" doesn't match root "/foo/ba"). Renderer-side
 *  mirror of main's `safeResolveOk`: used to filter persisted IDE paths at
 *  hydration time. Handles the root === abs case (a file/dir AT the root). */
function isPathWithinRoot(root: string, abs: string): boolean {
  if (abs === root) return true;
  // Ensure the root is a directory boundary in the comparison.
  const r = root.endsWith("/") || root.endsWith("\\") ? root : root + "/";
  return abs.startsWith(r);
}

/** Page size for the left-bar thread list. The first page is fetched on
 *  init / project expand; further pages are appended on "加载更多". The list
 *  counts LOCAL threads only — worktree threads are fetched separately so a
 *  worktree-heavy project never eats into these 5 rows. */
const SESSION_PAGE_SIZE = 5;

/** Hard cap for a project's full worktree-section fetch. A worktree
 *  directory holds few threads by design, so this is not pagination — just a
 *  sanity bound far beyond realistic use. */
const WORKTREE_SESSIONS_FETCH_LIMIT = 50;

/** Page size for the mobile archived bin. The desktop IPC handler lists the
 *  archived bin unpaginated; over the network a full bin is exactly the
 *  boot-latency the mobile server-side pagination (MOBILE_ARCHIVED_PAGE_SIZE)
 *  exists to avoid — the drawer appends further pages on "加载更多". */
const ARCHIVED_PAGE_SIZE = 30;

/** Page size for the stream sidebar's cross-project aggregate (rich cards
 *  are ~3x taller than tree rows, so the page is only 2x). */
const STREAM_PAGE_SIZE = 10;

/** Monotonic token guarding the stream cache against overlapping fetches.
 *  A scope switch (or init's landing set re-dirtying) can start a new first
 *  page fetch while an earlier one is still in flight — the earlier
 *  response, resolving late, must not clobber the newer scope's pages (the
 *  "切了项目列表又跳回去" race). */
let streamFetchSeq = 0;

/** Bumped by every mutation that touches the stream aggregate's membership
 *  or order (delete / archive / pin / rename / turn activity / remote echo).
 *  loadStreamSessions captures it before its IPC and discards the response
 *  when it changed mid-flight — otherwise a snapshot that predates the
 *  mutation would wholesale-replace the cache and resurrect rows the
 *  in-place patches below had already removed (the stream view "ghost row"
 *  when deleting several sessions in quick succession). */
let streamMutateSeq = 0;

/** Remove a row from the stream aggregate; same array ref when absent so
 *  set() patches stay no-op-cheap for untouched caches. */
function removeFromStreamList(list: Session[], id: string): Session[] {
  return list.some((x) => x.id === id) ? list.filter((x) => x.id !== id) : list;
}

/** Upsert a row into the stream aggregate in `session.listAll` shape
 *  (updatedAt DESC). Merge-over-cached-row when present (keeps heavy
 *  payloads), otherwise insert before the first strictly-older row. */
function upsertStreamRow(list: Session[], session: Session): Session[] {
  const idx = list.findIndex((x) => x.id === session.id);
  if (idx !== -1) {
    return list.map((x) => (x.id === session.id ? { ...x, ...session } : x));
  }
  const at = list.findIndex((x) => x.updatedAt < session.updatedAt);
  return at === -1 ? [...list, session] : [...list.slice(0, at), session, ...list.slice(at)];
}

/** Per-project in-flight guard for loadWorktreeSessions — only the latest
 *  fetch for a project may apply, so a slow response can't clobber a newer
 *  one (expand → collapse → expand fires overlapping fetches). */
const worktreeFetchSeq: Record<string, number> = {};

/** Resolve the stream sidebar's scope into `session.listAll` filter params.
 *  Applies the same staleness validation the sidebar renders with (a deleted
 *  / archived project or a dissolved group degrades to the unfiltered view),
 *  so the fetched pages always match what the scope chip says it's showing.
 *  Group scopes resolve to their member ids here — the server filters by
 *  project_id; worktree scopes pass their normalized key through for the
 *  main-side normPathKey comparison. */
function streamScopeQuery(
  scope: string | null,
  projects: Project[],
): { projectIds?: string[]; worktreeKey?: string } {
  if (scope == null) return {};
  if (scope.startsWith("g:")) {
    const name = scope.slice(2);
    const ids = projects.filter((p) => !p.archived && p.group === name).map((p) => p.id);
    return ids.length > 0 ? { projectIds: ids } : {};
  }
  if (scope.startsWith("wt:")) return { worktreeKey: scope.slice(3) };
  const project = projects.find((p) => p.id === scope);
  return project && !project.archived ? { projectIds: [scope] } : {};
}

/** Messages per page when lazily loading session history. Large enough that a
 *  typical conversation fills the viewport in one fetch, small enough that
 *  very long threads (thousands of rows) stay snappy on first open. */
const MESSAGE_PAGE_SIZE = 200;

/** Web transport (phone) page sizes. Every page crosses the network — often
 *  an off-LAN tunnel at a few Mbps — and long sessions carry heavy tool_use
 *  blocks, so even a single page can run to megabytes. The FIRST page is
 *  deliberately tiny: the user lands at the bottom and wants the recent tail
 *  visible fast; older pages are fetched as they scroll up (ChatPane's
 *  near-top trigger) at a larger size to amortize round trips during active
 *  reading. 2026-10-28: halved 40/100 → 20/40 — real-world relay reports had
 *  40-row first pages stalling past the RPC deadline on slow links, which
 *  left a running thread showing ONLY its live SSE tail and an idle one the
 *  empty welcome screen (see prefetchSessionMessages's bounded retry and
 *  webApi's dedicated session:messages deadline). Desktop keeps the
 *  IPC-sized 200 for both. */
const DESKTOP_FIRST_MESSAGE_PAGE_SIZE = 40;
const MOBILE_FIRST_MESSAGE_PAGE_SIZE = 20;
const MOBILE_OLDER_MESSAGE_PAGE_SIZE = 40;
const FIRST_MESSAGE_PAGE_SIZE = isWebTransport
  ? MOBILE_FIRST_MESSAGE_PAGE_SIZE
  : DESKTOP_FIRST_MESSAGE_PAGE_SIZE;
const OLDER_MESSAGE_PAGE_SIZE = isWebTransport ? MOBILE_OLDER_MESSAGE_PAGE_SIZE : MESSAGE_PAGE_SIZE;

/** Bounded auto-retry bookkeeping for `prefetchSessionMessages` (module-level:
 * transient bookkeeping, deliberately not store state). On flaky phone links
 * the first-page fetch dies at the transport level often enough that a silent
 * one-shot attempt strands the thread — and a retry STORM after a hard
 * outage (PC asleep) is just as bad, hence the burst window: failures older
 * than the window reset the budget, so a later manual reopen retries fresh. */
interface PrefetchRetryState {
  count: number;
  lastAt: number;
}
const prefetchRetries: Record<string, PrefetchRetryState> = {};
const PREFETCH_RETRY_DELAY_MS = 2_000;
const PREFETCH_MAX_RETRIES = 2;
const PREFETCH_RETRY_WINDOW_MS = 60_000;

/** SSE (re)connect tail catch-up (mobile only). The mobile event bus is
 *  UNBUFFERED: turns that started AND finished while this client was
 *  disconnected (a backgrounded phone, a tunnel flap) exist only in the DB —
 *  their events are never replayed, `turn.done` included. Threads already
 *  hydrated here never re-fetch (historyLoadedBySession gates the first-page
 *  prefetch), so their buckets silently go stale. The server pushes
 *  `session.runningSnapshot` as the FIRST frame of every (re)connect — the
 *  perfect hook to union-merge a fresh first page into every loaded thread
 *  (same merge semantics as prefetchSessionMessages: live copy wins on id
 *  conflicts, additions append, (createdAt,id) order). Throttled + in-flight
 *  guarded: EventSource auto-reconnects on every network blip and the
 *  catch-up must not become a fetch storm. */
let sseTailRefreshInFlight = false;
let sseTailRefreshAt = 0;
const SSE_TAIL_REFRESH_MIN_INTERVAL_MS = 10_000;

/** Rough content weight for deciding whether an in-flight local streaming
 *  message is ahead of the DB snapshot on the same message id. */
function messageContentWeight(m: ChatMessage): number {
  let weight = m.blocks.length * 10;
  for (const b of m.blocks) {
    if ("text" in b && typeof b.text === "string") weight += b.text.length;
    else if ("content" in b && typeof b.content === "string") weight += b.content.length;
    else if ("output" in b && typeof b.output === "string") weight += b.output.length;
  }
  return weight;
}

async function refreshLoadedTailsOnReconnect(
  set: (partial: Partial<SessionState> | ((s: SessionState) => Partial<SessionState>)) => void,
  get: () => SessionState,
): Promise<void> {
  if (!isWebTransport) return; // defensive: the snapshot only rides SSE anyway
  const now = Date.now();
  if (sseTailRefreshInFlight) return;
  if (now - sseTailRefreshAt < SSE_TAIL_REFRESH_MIN_INTERVAL_MS) return;
  sseTailRefreshInFlight = true;
  let allSucceeded = true;
  try {
    const state = get();
    const idSet = new Set(
      Object.keys(state.historyLoadedBySession).filter(
        (id) => state.historyLoadedBySession[id] === true,
      ),
    );
    // Always include the currently active session even if it was previously empty.
    if (state.activeSessionId) idSet.add(state.activeSessionId);
    const ids = [...idSet];
    await Promise.all(
      ids.map(async (sessionId) => {
        try {
          const { messages } = await api.session.messages({
            sessionId,
            limit: FIRST_MESSAGE_PAGE_SIZE,
            stripTurnFileBefore: true,
          });
          const live = get().messagesBySession[sessionId] ?? EMPTY_MESSAGES;
          const fetchedRaw = fromRecords(messages);
          // Phantom-boundary heal, same rationale as prefetchSessionMessages
          // (a turn that finished while this client was disconnected has its
          // turn.done replayed by nobody — unclosed openers block all later
          // turns from grouping). Skipped while a turn is streaming.
          const fetched =
            !!get().runningBySession[sessionId] || hasOpenTurnMeta(live)
              ? fetchedRaw
              : repairTurnBoundaries(sessionId, fetchedRaw);
          if (fetched.length === 0 && live.length === 0) return;
          const isRunning = !!get().runningBySession[sessionId];
          const byId = new Map(fetched.map((m) => [m.id, m]));
          const extras: ChatMessage[] = [];
          for (const m of live) {
            const serverCopy = byId.get(m.id);
            if (serverCopy) {
              // Server DB record is authoritative for completed turns — never
              // overwrite a finished 100% reply with a stale 20% pre-disconnect
              // streaming copy. Only keep the local copy while the session is
              // actively running and the local stream is strictly ahead.
              if (isRunning && m.role === "assistant" && messageContentWeight(m) > messageContentWeight(serverCopy)) {
                byId.set(m.id, m);
              }
            } else {
              extras.push(m);
            }
          }
          const merged = [...byId.values(), ...extras].sort(
            (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          );
          if (merged.length === live.length && merged.every((m, i) => m === live[i])) return;
          set((s) => ({
            messagesBySession: { ...s.messagesBySession, [sessionId]: merged },
          }));
        } catch {
          allSucceeded = false;
        }
      }),
    );
    if (allSucceeded) {
      sseTailRefreshAt = Date.now();
    }
  } finally {
    sseTailRefreshInFlight = false;
  }
}

/** Find a session across the active per-project caches, the archived bin,
 *  the global pinned bucket, and the stream sidebar's cross-project
 *  aggregate by id. The archived cache is consulted so that config
 *  hydration still finds a session a user just restored (and so
 *  deleted/restored fallbacks don't miss rows that were moved between
 *  caches); the pinned bucket because pinned rows LEAVE their project's
 *  active list and live in the global pinned section instead; the stream
 *  aggregate because the stream view pages through `session.listAll`, so a
 *  page-2+ row exists ONLY there — without this fallback its tab renders
 *  "(unknown)" and config hydration silently no-ops. */
/**
 * 编排运行中的会话 → loading 起始锚点(该 run 最早一个未结束派发的
 * injectedAt,尚未派发时兜底 run.updatedAt)。供左栏会话行 / tab 栏把
 * 编排运行展示成与普通回合运行同款的 loading 指示 —— 纯读函数,消费方
 * 以 orchRunsBySession 为依赖做 memo,run.updated 推送自然驱动刷新。
 * 返回空对象 = 没有任何编排运行在执行。 */
export function orchRunningAnchors(_runsBySession: Record<string, unknown[]>): Record<string, number> {
  return {};
}

function findAnySessionById(
  s: Pick<
    SessionState,
    | "sessionsByProject"
    | "archivedSessionsByProject"
    | "pinnedSessions"
    | "streamSessions"
    | "orchWorkersById"
    | "sideChatsByParent"
  >,
  sessionId: string,
): Session | undefined {
  const main = findSession(
    s.sessionsByProject,
    s.archivedSessionsByProject,
    s.pinnedSessions,
    s.streamSessions,
    sessionId,
    s.orchWorkersById,
  );
  if (main) return main;
  for (const list of Object.values(s.sideChatsByParent)) {
    const hit = list?.find((x) => x.id === sessionId);
    if (hit) return hit;
  }
  return undefined;
}

/** Canonical Antigravity account precedence shared across renderer resolvers
 *  and main process:
 *    1. explicit session/controller binding
 *    2. real project preference (never `BOT_HOME_PROJECT_ID`, which is shared
 *       by every Bot and would otherwise hijack Bots following activeAccountId)
 *    3. global active account
 *    4. `"default"`
 *
 *  When `accountsLoaded` is true and `accounts` is non-empty, any non-existent
 *  candidate id is skipped so callers fall back to a live account instead of
 *  missing the model cache and showing "Select model". */
export function resolveEffectiveAntigravityAccountId(params: {
  sessionAccountId?: string | null;
  projectId?: string | null;
  projectAccounts: Readonly<Record<string, string>>;
  activeAccountId?: string | null;
  accounts?: ReadonlyArray<{ id: string }>;
  accountsLoaded?: boolean;
}): string {
  const {
    sessionAccountId,
    projectId,
    projectAccounts,
    activeAccountId,
    accounts,
    accountsLoaded,
  } = params;
  const shouldValidate = Boolean(accountsLoaded && accounts && accounts.length > 0);
  const isUsable = (raw?: string | null): raw is string => {
    const id = raw?.trim();
    if (!id) return false;
    if (!shouldValidate) return true;
    return id === "default" || accounts!.some((a) => a.id === id);
  };

  if (isUsable(sessionAccountId)) return sessionAccountId.trim();
  const pid = projectId?.trim();
  if (pid && pid !== BOT_HOME_PROJECT_ID && isUsable(projectAccounts[pid])) {
    return projectAccounts[pid]!.trim();
  }
  if (isUsable(activeAccountId)) return activeAccountId.trim();
  return "default";
}

/** Resolve the Antigravity account id bound to `sessionId`, falling back to
 *  the real project's preference and then the global active Antigravity account. */
export function resolveSessionAntigravityAccountId(
  s: Pick<
    SessionState,
    | "antigravityActiveAccountId"
    | "antigravityAccountByProject"
    | "antigravityAccounts"
    | "antigravityAccountsLoaded"
    | "activeProjectId"
    | "sessionsByProject"
    | "archivedSessionsByProject"
    | "pinnedSessions"
    | "streamSessions"
    | "orchWorkersById"
    | "sideChatsByParent"
  >,
  sessionId?: string | null,
  projectIdOverride?: string | null,
): string {
  const row = sessionId ? findAnySessionById(s, sessionId) : undefined;
  return resolveEffectiveAntigravityAccountId({
    sessionAccountId: row?.antigravityAccountId,
    projectId: row?.projectId ?? projectIdOverride ?? s.activeProjectId,
    projectAccounts: s.antigravityAccountByProject,
    activeAccountId: s.antigravityActiveAccountId,
    accounts: s.antigravityAccounts,
    accountsLoaded: s.antigravityAccountsLoaded,
  });
}

function patchSessionAntigravityAccount(
  partialSet: (patch: (s: SessionState) => Partial<SessionState>) => void,
  sessionId: string,
  accountId: string,
): void {
  partialSet((s) => {
    const row = findAnySessionById(s, sessionId);
    if (!row || row.antigravityAccountId === accountId) return {};
    const updated: Session = { ...row, antigravityAccountId: accountId };
    const swap = (list: Session[] | undefined): Session[] | undefined =>
      list && list.some((x) => x.id === sessionId)
        ? list.map((x) => (x.id === sessionId ? updated : x))
        : list;
    const patch: Partial<SessionState> = {};
    const sessionsByProject: Record<string, Session[]> = {};
    let touchedProj = false;
    for (const [pid, list] of Object.entries(s.sessionsByProject)) {
      const next = swap(list);
      if (next && next !== list) {
        sessionsByProject[pid] = next;
        touchedProj = true;
      }
    }
    if (touchedProj) {
      patch.sessionsByProject = { ...s.sessionsByProject, ...sessionsByProject };
      const activeList = patch.sessionsByProject[s.activeProjectId ?? ""];
      if (activeList) patch.sessions = activeList;
    }
    const archivedByProject: Record<string, Session[]> = {};
    let touchedArch = false;
    for (const [pid, list] of Object.entries(s.archivedSessionsByProject)) {
      const next = swap(list);
      if (next && next !== list) {
        archivedByProject[pid] = next;
        touchedArch = true;
      }
    }
    if (touchedArch) {
      patch.archivedSessionsByProject = { ...s.archivedSessionsByProject, ...archivedByProject };
    }
    const nextPinned = swap(s.pinnedSessions);
    if (nextPinned && nextPinned !== s.pinnedSessions) patch.pinnedSessions = nextPinned;
    const nextStream = swap(s.streamSessions);
    if (nextStream && nextStream !== s.streamSessions) patch.streamSessions = nextStream;
    if (s.orchWorkersById[sessionId]) {
      patch.orchWorkersById = { ...s.orchWorkersById, [sessionId]: updated };
    }
    const sideNext: Record<string, Session[]> = {};
    let touchedSide = false;
    for (const [parent, list] of Object.entries(s.sideChatsByParent)) {
      const next = swap(list);
      if (next && next !== list) {
        sideNext[parent] = next;
        touchedSide = true;
      }
    }
    if (touchedSide) {
      patch.sideChatsByParent = { ...s.sideChatsByParent, ...sideNext };
    }
    return patch;
  });
}

function findSession(
  sessionsByProject: Record<string, Session[]>,
  archivedByProject: Record<string, Session[]>,
  pinnedSessions: Session[],
  streamSessions: Session[],
  id: string,
  workersById?: Record<string, Session>,
): Session | undefined {
  // O(1) lookup first: Bot chats, Bot workers, and orch workers all live in
  // `orchWorkersById` (never in `sessionsByProject`). Checking it first avoids
  // 4 linear scans + 2 `Object.values()` allocations on every 60Hz selector run.
  const workerHit = workersById?.[id];
  if (workerHit) return workerHit;
  for (const list of Object.values(sessionsByProject)) {
    const hit = list?.find((s) => s.id === id);
    if (hit) return hit;
  }
  const pinnedHit = pinnedSessions.find((s) => s.id === id);
  if (pinnedHit) return pinnedHit;
  for (const list of Object.values(archivedByProject)) {
    const hit = list?.find((s) => s.id === id);
    if (hit) return hit;
  }
  return streamSessions.find((s) => s.id === id);
}

/** Minimum width (px) a split pane must keep — the defining invariant of
 *  the width-adaptive split: how many panes the grid accepts is decided by
 *  the measured area width divided by this floor. */
export const SPLIT_PANE_MIN_WIDTH = 360;

/** Adaptive split capacity (2..4) for a measured grid-area width: how many
 *  panes fit side-by-side while every pane keeps ≥ SPLIT_PANE_MIN_WIDTH.
 *  Unknown/unmeasured width (the grid hasn't rendered yet — e.g. the very
 *  first drop starts from the plain single view) → optimistic 4; a narrow
 *  area floors at 2 (a split is ≥ 2 by definition; the two panes may run
 *  below the floor at extreme narrowness — graceful degradation). Existing
 *  members are NEVER evicted when the width shrinks: the capacity only
 *  gates new additions while the layout recomputes its column count. */
export function splitCapacityForWidth(width: number | null | undefined): number {
  if (width == null || width <= 0) return 4;
  return Math.max(2, Math.min(4, Math.floor(width / SPLIT_PANE_MIN_WIDTH)));
}

/** Column count for N panes in a measured area: as many equal columns as
 *  fit while keeping the pane floor (clamped to N — no empty columns).
 *  Unmeasured width falls back to the legacy 2-column grid. */
export function splitColumnsForWidth(n: number, width: number | null | undefined): number {
  if (width == null || width <= 0) return Math.min(n, 2);
  const fit = Math.max(1, Math.floor(width / SPLIT_PANE_MIN_WIDTH));
  return Math.max(1, Math.min(n, fit));
}

/** Look up a session's kind across every list cache (project windows, pinned,
 *  archived, stream, orch workers). Returns undefined for unknown ids —
 *  callers treat that as "not a terminal session". Exported for App.tsx's
 *  per-tab surface branching (ChatPane vs TerminalSessionPane). */
export function selectSessionKind(
  s: Pick<SessionState, "sessionsByProject" | "archivedSessionsByProject" | "pinnedSessions" | "streamSessions" | "orchWorkersById">,
  id: string | null,
): Session["kind"] | undefined {
  if (!id) return undefined;
  return findSession(
    s.sessionsByProject,
    s.archivedSessionsByProject,
    s.pinnedSessions,
    s.streamSessions,
    id,
    s.orchWorkersById,
  )?.kind;
}

/** The per-project thread cache is a TWO-SECTION array: local threads first
 *  (the paginated, worktree-excluding list — the only section the pagination
 *  math counts), worktree-bound threads after (fetched in full, ordered among
 *  themselves, never part of the local list's page math). Every incremental
 *  write to the cache must preserve this invariant — these two helpers are
 *  the canonical split / reassemble. */
function splitSessionSections(list: Session[]): { local: Session[]; worktree: Session[] } {
  const local: Session[] = [];
  const worktree: Session[] = [];
  for (const s of list) (s.worktreePath ? worktree : local).push(s);
  return { local, worktree };
}

/** Immutably patch a single cached session row (looked up by id across both
 *  the active and archived per-project caches) with a partial update, and
 *  return a new `sessionsByProject` (or archived) map reflecting the change.
 *
 *  Used to keep the in-memory session cache in sync with live updates that
 *  arrive via events (e.g. `token-usage.updated` refreshing a row's
 *  `contextSnapshot`) without reloading the whole list. Returns the original
 *  map reference when the session isn't cached (no-op), so callers can spread
 *  it unconditionally. */
function patchSessionInCache(
  byProject: Record<string, Session[]>,
  projectId: string,
  sessionId: string,
  patchFields: Partial<Session>,
): Record<string, Session[]> {
  const list = byProject[projectId];
  if (!list) return byProject;
  const idx = list.findIndex((s) => s.id === sessionId);
  if (idx === -1) return byProject;
  const nextList = list.slice();
  nextList[idx] = { ...nextList[idx], ...patchFields };
  return { ...byProject, [projectId]: nextList };
}

/** Keep the global pinned bucket ordered by pin recency (most recent pin
 *  first). The server already returns this order (`listPinned` orders by
 *  pinned_at DESC), so this only matters after local mutations. */
function sortPinnedByRecency(list: Session[]): Session[] {
  return list.slice().sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
}

/** Insert a session into an unpinned active list at its `updated_at` position
 *  (server order is updated_at DESC, ties created_at DESC). Used when a
 *  session returns from the pinned section to its project's loaded window. */
function insertByActivity(list: Session[], session: Session): Session[] {
  const i = list.findIndex((x) => x.updatedAt < session.updatedAt);
  return i === -1 ? [...list, session] : [...list.slice(0, i), session, ...list.slice(i)];
}

/** In-memory move for a pin toggle (shared by the local action and — via the
 *  `session.changed` reducer's idempotent echo — other clients' pin toggles):
 *  the server-fresh row moves between the owning project's active window and
 *  the global pinned bucket. Pinning takes the row OUT of sessionsByProject
 *  (totals shrink accordingly); unpinning re-inserts it at its updated_at
 *  position. If the owning project's window isn't loaded, the active list is
 *  untouched — loadSessions will fetch the row with the right filters. */
function applySessionPinnedState(s: SessionState, session: Session): Partial<SessionState> {
  const patch: Partial<SessionState> = {};
  const projectId = session.projectId;
  const isPinned = !session.archived && session.pinnedAt != null;

  // Stream aggregate mirrors the listAll shape (active + unpinned only): the
  // toggled row leaves/enters it immediately — the dirty-flag refetch must
  // not be the only mechanism, or a snapshot already in flight re-applies
  // the pre-toggle list over this patch.
  patch.streamSessions = isPinned || session.archived
    ? removeFromStreamList(s.streamSessions, session.id)
    : upsertStreamRow(s.streamSessions, session);
  streamMutateSeq++;

  // Global pinned bucket — upsert or evict, kept sorted by pin recency.
  const withoutPinned = s.pinnedSessions.filter((x) => x.id !== session.id);
  patch.pinnedSessions = isPinned
    ? sortPinnedByRecency([session, ...withoutPinned])
    : withoutPinned;

  // Project active window (if loaded) — a TWO-SECTION array (see
  // splitSessionSections): local threads (the paginated list, the only one
  // the totals count) then worktree-bound threads.
  const activeList = s.sessionsByProject[projectId];
  if (activeList) {
    const { local, worktree } = splitSessionSections(activeList);
    let next: Session[];
    let totalDelta = 0;
    if (isPinned || session.archived) {
      // Leaving the active window — pinned rows render in the global pinned
      // section, archived rows in the bin. A worktree-bound row leaves the
      // worktree section, which the LOCAL total never counted.
      const wasLocal = local.some((x) => x.id === session.id);
      next = [
        ...local.filter((x) => x.id !== session.id),
        ...worktree.filter((x) => x.id !== session.id),
      ];
      if (wasLocal) totalDelta = -1;
    } else if (session.worktreePath) {
      // A worktree-bound row returns into the worktree section (newest-first
      // within it) — never into the paginated local list.
      next = [
        ...local.filter((x) => x.id !== session.id),
        ...(worktree.some((x) => x.id === session.id)
          ? worktree.map((x) => (x.id === session.id ? { ...x, ...session } : x))
          : insertByActivity(worktree, session)),
      ];
    } else if (local.some((x) => x.id === session.id)) {
      next = [...local.map((x) => (x.id === session.id ? { ...x, ...session } : x)), ...worktree];
    } else {
      next = [...insertByActivity(local, session), ...worktree];
      totalDelta = 1;
    }
    patch.sessionsByProject = { ...s.sessionsByProject, [projectId]: next };
    if (totalDelta !== 0) {
      const total = Math.max((s.sessionsTotalByProject[projectId] ?? 0) + totalDelta, 0);
      patch.sessionsTotalByProject = { ...s.sessionsTotalByProject, [projectId]: total };
      patch.sessionsHasMoreByProject = {
        ...s.sessionsHasMoreByProject,
        [projectId]: total > next.filter((x) => !x.worktreePath).length,
      };
    }
  }

  // Archived bin row (a pinned-then-archived row still lives there) — keep
  // the cached copy fresh.
  const archivedList = s.archivedSessionsByProject[projectId];
  if (archivedList && archivedList.some((x) => x.id === session.id)) {
    patch.archivedSessionsByProject = {
      ...s.archivedSessionsByProject,
      [projectId]: archivedList.map((x) => (x.id === session.id ? { ...x, ...session } : x)),
    };
  }

  if (s.activeProjectId === projectId && patch.sessionsByProject) {
    patch.sessions = patch.sessionsByProject[projectId] ?? s.sessions;
  }
  return patch;
}

/** Materialize a full {@link Session} row from a slim list-sync entry. Heavy
 *  per-session payloads are null on a fresh row — a freshly-created session
 *  has them null anyway; updates merge the entry OVER the cached row instead
 *  (see the `session.changed` reducer). */
function materializeSessionEntry(entry: SessionListEntry): Session {
  return {
    ...entry,
    contextSnapshot: null,
    todos: null,
    subagents: null,
    planDraft: null,
    usageHistory: null,
    turnFiles: null,
    bookmarks: null,
    subagentTranscripts: null,
  };
}

/** In-flight guard for `ensureSessionDetail` — rapid tab flips must not
 * stack duplicate session:get fetches for the same row. */
const pendingSessionDetail = new Set<string>();
/** In-flight guard for `ensureWorktreeInfo` keyed by `${repoPath}\0${version}`
 *  so rapid `projects` / `gitChangeVersionByRepo` updates never stampede
 *  duplicate `git:worktreeList` calls. */
const inFlightWorktreeInfo = new Map<string, Promise<void>>();

/** Merge incoming slim list rows against cached rows so heavy payloads of
 *  already-hydrated sessions (`sessionDetailLoadedBySession[id]`) are never
 *  clobbered by subsequent list refreshes. */
function preserveSessionDetails(
  prevList: Session[] | undefined,
  incomingList: Session[],
  loadedMap: Record<string, boolean>,
): Session[] {
  if (!prevList || prevList.length === 0 || incomingList.length === 0) return incomingList;
  let existingById: Map<string, Session> | null = null;
  let changed = false;
  const out = incomingList.map((row) => {
    if (!loadedMap[row.id]) return row;
    if (!existingById) {
      existingById = new Map<string, Session>();
      for (const item of prevList) {
        if (loadedMap[item.id]) existingById.set(item.id, item);
      }
    }
    const existing = existingById.get(row.id);
    if (!existing) return row;
    changed = true;
    return {
      ...row,
      contextSnapshot: existing.contextSnapshot,
      todos: existing.todos,
      subagents: existing.subagents,
      planDraft: existing.planDraft,
      usageHistory: existing.usageHistory,
      turnFiles: existing.turnFiles,
      bookmarks: existing.bookmarks,
      subagentTranscripts: existing.subagentTranscripts,
    };
  });
  return changed ? out : incomingList;
}

/** Replace a session row by id in every findSession-visible bucket. Used by
 * `ensureSessionDetail` to drop the fetched full row over its slim twin — a
 * plain id-swap is safe because the routing keys (archived / pinnedAt /
 * worktreePath) are light fields identical on both shapes; only the heavy
 * payloads differ. Keeps `sessions` (the active project's flat mirror) in
 * sync with `sessionsByProject` per the established discipline. */
function patchSessionRowBuckets(
  partialSet: (patch: (s: SessionState) => Partial<SessionState>) => void,
  row: Session,
): void {
  partialSet((s) => {
    const swap = (list: Session[] | undefined): Session[] | undefined =>
      list && list.some((x) => x.id === row.id)
        ? list.map((x) => (x.id === row.id ? row : x))
        : list;

    let touched = false;
    const mark = <T>(next: T, prev: T): T | undefined =>
      next === prev ? undefined : ((touched = true), next);

    const sessionsByProject: Record<string, Session[]> = {};
    for (const [pid, list] of Object.entries(s.sessionsByProject)) {
      const next = mark(swap(list), list);
      if (next !== undefined) sessionsByProject[pid] = next;
    }
    const archivedByProject: Record<string, Session[]> = {};
    for (const [pid, list] of Object.entries(s.archivedSessionsByProject)) {
      const next = mark(swap(list), list);
      if (next !== undefined) archivedByProject[pid] = next;
    }
    const pinned = mark(swap(s.pinnedSessions), s.pinnedSessions);
    const stream = mark(swap(s.streamSessions), s.streamSessions);
    const orchEntries = Object.entries(s.orchWorkersById);
    const orchNext: Record<string, Session> = {};
    for (const [id, sess] of orchEntries) {
      if (sess.id === row.id) {
        orchNext[id] = row;
        touched = true;
      }
    }
    // Listless sessions (Bot contacts, Bot workers, orch workers, automation
    // runs) never live in sessionsByProject / streamSessions; when fetched on
    // demand via session:get (e.g. openTab / cold-start restore), upsert them
    // into orchWorkersById so getSessionById / ChatPane / SessionTabs resolve
    // their kind, botId, title, and config immediately.
    if (
      !touched &&
      (row.kind === "bot" ||
        row.kind === "bot-worker" ||
        row.kind === "orch-worker" ||
        row.kind === "automation")
    ) {
      orchNext[row.id] = row;
      touched = true;
    }

    if (!touched) return {};
    const patch: Partial<SessionState> = {};
    if (Object.keys(sessionsByProject).length > 0) {
      patch.sessionsByProject = { ...s.sessionsByProject, ...sessionsByProject };
      // The flat active-project mirror must follow its bucket twin.
      const activeList = patch.sessionsByProject[s.activeProjectId ?? ""];
      if (activeList) patch.sessions = activeList;
    }
    if (Object.keys(archivedByProject).length > 0) {
      patch.archivedSessionsByProject = { ...s.archivedSessionsByProject, ...archivedByProject };
    }
    if (pinned !== undefined) patch.pinnedSessions = pinned;
    if (stream !== undefined) patch.streamSessions = stream;
    if (Object.keys(orchNext).length > 0) {
      patch.orchWorkersById = { ...s.orchWorkersById, ...orchNext };
    }
    return patch;
  });
}

/** Per-session buckets + queues to drop when ANY session is hard-deleted —
 *  shared verbatim by the main-session and side-chat paths of
 *  applySessionDeletedState. Pure: copies every touched bucket, removes the
 *  id's entry (and any timers / queue rows keyed by it), returns the patch
 *  fragment. Runs synchronously inside set() callbacks. */
function dropSessionBuckets(s: SessionState, id: string) {
  const messagesBySession = { ...s.messagesBySession };
  delete messagesBySession[id];
  const hasMoreMessagesBySession = { ...s.hasMoreMessagesBySession };
  delete hasMoreMessagesBySession[id];
  const loadingMessagesBySession = { ...s.loadingMessagesBySession };
  delete loadingMessagesBySession[id];
  const loadingOlderBySession = { ...s.loadingOlderBySession };
  delete loadingOlderBySession[id];
  const historyLoadedBySession = { ...s.historyLoadedBySession };
  delete historyLoadedBySession[id];
  const runningBySession = { ...s.runningBySession };
  delete runningBySession[id];
  const runningTurnStartedAt = { ...s.runningTurnStartedAt };
  delete runningTurnStartedAt[id];
  const runningTurnModelBySession = { ...s.runningTurnModelBySession };
  delete runningTurnModelBySession[id];
  const runningTurnReplyToBySession = { ...s.runningTurnReplyToBySession };
  delete runningTurnReplyToBySession[id];
  const turnErrorBySession = { ...s.turnErrorBySession };
  delete turnErrorBySession[id];
  const streamDismissedBySession = { ...s.streamDismissedBySession };
  delete streamDismissedBySession[id];
  const interruptedBySession = { ...s.interruptedBySession };
  delete interruptedBySession[id];
  const upstreamIssueBySession = { ...s.upstreamIssueBySession };
  delete upstreamIssueBySession[id];
  const streamRateBySession = { ...s.streamRateBySession };
  delete streamRateBySession[id];
  clearStreamRate(id);
  // Also drop the hint's decay timer (module-level side effect — idempotent).
  const issueTimer = upstreamIssueDecayTimers.get(id);
  if (issueTimer) {
    clearTimeout(issueTimer);
    upstreamIssueDecayTimers.delete(id);
  }
  const unreadBySession = { ...s.unreadBySession };
  delete unreadBySession[id];
  const todosBySession = { ...s.todosBySession };
  delete todosBySession[id];
  const planBySession = { ...s.planBySession };
  delete planBySession[id];
  const prePlanPermissionModeBySession = { ...s.prePlanPermissionModeBySession };
  delete prePlanPermissionModeBySession[id];
  const subagentsBySession = { ...s.subagentsBySession };
  delete subagentsBySession[id];
  const subagentTranscriptsBySession = { ...s.subagentTranscriptsBySession };
  delete subagentTranscriptsBySession[id];
  const bashTasksBySession = { ...s.bashTasksBySession };
  delete bashTasksBySession[id];
  const servicesBySession = { ...s.servicesBySession };
  delete servicesBySession[id];
  const pendingQuestionBySession = { ...s.pendingQuestionBySession };
  delete pendingQuestionBySession[id];
  const turnFilesBySession = { ...s.turnFilesBySession };
  delete turnFilesBySession[id];
  const liveBeforeBySession = { ...s.liveBeforeBySession };
  delete liveBeforeBySession[id];
  const bookmarksBySession = { ...s.bookmarksBySession };
  delete bookmarksBySession[id];
  const chatFileQueueBySession = { ...s.chatFileQueueBySession };
  delete chatFileQueueBySession[id];
  const chatSessionRefQueueBySession = { ...s.chatSessionRefQueueBySession };
  delete chatSessionRefQueueBySession[id];
  const chatElementQueueBySession = { ...s.chatElementQueueBySession };
  delete chatElementQueueBySession[id];
  const chatAnnotationQueueBySession = { ...s.chatAnnotationQueueBySession };
  delete chatAnnotationQueueBySession[id];
  const chatElementAnnotationQueueBySession = { ...s.chatElementAnnotationQueueBySession };
  delete chatElementAnnotationQueueBySession[id];
  const contextSnapshotBySession = { ...s.contextSnapshotBySession };
  delete contextSnapshotBySession[id];
  const usageHistoryBySession = { ...s.usageHistoryBySession };
  delete usageHistoryBySession[id];
  const pendingPlanApprovalBySession = { ...s.pendingPlanApprovalBySession };
  delete pendingPlanApprovalBySession[id];
  const planDrawerPlanBySession = { ...s.planDrawerPlanBySession };
  delete planDrawerPlanBySession[id];
  const planTabActiveBySession = { ...s.planTabActiveBySession };
  delete planTabActiveBySession[id];
  const planApprovalDraftBySession = { ...s.planApprovalDraftBySession };
  delete planApprovalDraftBySession[id];
  const composerDraftBySession = { ...s.composerDraftBySession };
  delete composerDraftBySession[id];
  const sideChatSeedBySession = { ...s.sideChatSeedBySession };
  delete sideChatSeedBySession[id];
  const sessionRightTabsBySession = { ...s.sessionRightTabsBySession };
  delete sessionRightTabsBySession[id];
  // Orchestration per-session buckets (coordinator toggle, @agent targets,
  // runs list view). Main keeps the runs themselves — the panel re-fetches on
  // demand if the session somehow returns.
  const orchRunsBySession = { ...s.orchRunsBySession };
  delete orchRunsBySession[id];
  const orchWorkersById = { ...s.orchWorkersById };
  delete orchWorkersById[id];
  // Web transport: forget that this session's full row was fetched — a
  // re-created session with the same id must re-fetch its detail.
  const sessionDetailLoadedBySession = { ...s.sessionDetailLoadedBySession };
  delete sessionDetailLoadedBySession[id];
  const pendingApprovals = s.pendingApprovals.filter((p) => p.sessionId !== id);
  return {
    messagesBySession,
    hasMoreMessagesBySession,
    loadingMessagesBySession,
    loadingOlderBySession,
    historyLoadedBySession,
    runningBySession,
    runningTurnStartedAt,
    runningTurnModelBySession,
    runningTurnReplyToBySession,
    turnErrorBySession,
    streamDismissedBySession,
    interruptedBySession,
    upstreamIssueBySession,
    streamRateBySession,
    unreadBySession,
    todosBySession,
    planBySession,
    prePlanPermissionModeBySession,
    subagentsBySession,
    subagentTranscriptsBySession,
    bashTasksBySession,
    servicesBySession,
    pendingQuestionBySession,
    turnFilesBySession,
    liveBeforeBySession,
    bookmarksBySession,
    chatFileQueueBySession,
    chatSessionRefQueueBySession,
    chatElementQueueBySession,
    chatAnnotationQueueBySession,
    chatElementAnnotationQueueBySession,
    contextSnapshotBySession,
    usageHistoryBySession,
    pendingPlanApprovalBySession,
    planDrawerPlanBySession,
    planTabActiveBySession,
    planApprovalDraftBySession,
    composerDraftBySession,
    sideChatSeedBySession,
    sessionRightTabsBySession,
    orchRunsBySession,
    orchWorkersById,
    sessionDetailLoadedBySession,
    pendingApprovals,
  };
}

/** In-memory cleanup for a hard-deleted session — shared by the local
 *  `deleteSession` action and the remote `session.deleted` event reducer, so a
 *  phone deleting a thread cleans the desktop's lists/tabs/buckets exactly
 *  like a local delete. Covers side chats too: kind="side" rows live outside
 *  the left-bar caches, in their parent's sideChatsByParent bucket. Pure:
 *  takes the current state, returns the patch. */
function applySessionDeletedState(s: SessionState, id: string): Partial<SessionState> {
  // Membership change — any first-page fetch in flight must not apply its
  // (pre-delete) snapshot over this patch.
  streamMutateSeq++;
  // Find which project + cache owns this session.
  let projectId: string | undefined;
  let inArchived = false;
  let inPinned = false;
  // True when the deleted row lived ONLY in the stream aggregate (a page-2+
  // session.listAll row, or any row whose project's per-project window was
  // never loaded) — the patch below then removes it from `streamSessions`
  // and shrinks the owning project's totals without touching per-project
  // caches. Without this branch the function returned an empty patch for
  // such rows: no streamDirty, no removal — the stream view kept rendering
  // the deleted session until a view remount (the "ghost row" bug).
  let inStream = false;
  // True when the deleted row sat in the cache's worktree SECTION — the
  // LOCAL total (which the worktree section never counts) must stay put.
  let deletedWasWorktree = false;
  for (const [pid, list] of Object.entries(s.sessionsByProject)) {
    const hit = list?.find((sess) => sess.id === id);
    if (hit) {
      projectId = pid;
      inArchived = false;
      deletedWasWorktree = !!hit.worktreePath;
      break;
    }
  }
  // Pinned rows aren't in the per-project caches — they live in the global
  // pinned bucket, so look there before the archived bin.
  if (!projectId) {
    const pinnedRow = s.pinnedSessions.find((sess) => sess.id === id);
    if (pinnedRow) { projectId = pinnedRow.projectId; inPinned = true; }
  }
  if (!projectId) {
    for (const [pid, list] of Object.entries(s.archivedSessionsByProject)) {
      if (list?.some((sess) => sess.id === id)) { projectId = pid; inArchived = true; break; }
    }
  }
  if (!projectId) {
    const streamRow = s.streamSessions.find((sess) => sess.id === id);
    if (streamRow) {
      projectId = streamRow.projectId;
      inStream = true;
      deletedWasWorktree = !!streamRow.worktreePath;
    }
  }
  // The aggregate may hold a duplicate of a row found in another cache too
  // (page-1 rows live in both) — every return path below strips it.
  const nextStream = removeFromStreamList(s.streamSessions, id);
  if (!projectId) {
    // Not in the left-bar caches — check the ask-tab buckets. Side chats
    // (kind="side") hang off their parent under sideChatsByParent and are
    // invisible everywhere else. Hard-deleting one removes it from that
    // list; if it was open, the panel falls back to the list view (the
    // derived view switch needs no explicit reset beyond clearing the id).
    const parent = Object.keys(s.sideChatsByParent).find((key) =>
      s.sideChatsByParent[key]?.some((x) => x.id === id),
    );
    if (!parent) {
      if (s.orchWorkersById[id]) {
        const dropped = dropSessionBuckets(s, id);
        const idx = s.openTabs.indexOf(id);
        const openTabs = idx === -1 ? s.openTabs : s.openTabs.filter((sid) => sid !== id);
        const wasActive = s.activeSessionId === id;
        const nextActive = wasActive
          ? openTabs.length > 0
            ? idx > 0
              ? openTabs[idx - 1]
              : openTabs[0]
            : null
          : s.activeSessionId;
        if (nextActive) delete dropped.unreadBySession[nextActive];
        const nextActiveRow = nextActive
          ? findSession(
              s.sessionsByProject,
              s.archivedSessionsByProject,
              s.pinnedSessions,
              nextStream,
              nextActive,
              dropped.orchWorkersById,
            )
          : undefined;
        return {
          ...dropped,
          openTabs,
          ...(wasActive
            ? {
                activeSessionId: nextActive,
                activeSplitRootId:
                  nextActive && s.splitGroupsBySession[nextActive] ? nextActive : null,
                ...(nextActiveRow ? buildSessionConfigPatch(s, nextActiveRow) : {}),
              }
            : {}),
          ...(nextStream !== s.streamSessions ? { streamSessions: nextStream } : {}),
        };
      }
      return nextStream === s.streamSessions
        ? {}
        : { streamSessions: nextStream, streamDirty: true };
    }
    const list = s.sideChatsByParent[parent] ?? [];
    return {
      sideChatsByParent: { ...s.sideChatsByParent, [parent]: list.filter((x) => x.id !== id) },
      ...dropSessionBuckets(s, id),
      ...(s.activeSideChatId === id ? { activeSideChatId: null } : {}),
      ...(nextStream !== s.streamSessions ? { streamSessions: nextStream } : {}),
    };
  }
  const prevList = inStream
    ? s.streamSessions
    : inPinned
      ? s.pinnedSessions
      : (inArchived ? s.archivedSessionsByProject : s.sessionsByProject)[projectId] ?? [];
  const nextList = prevList.filter((sess) => sess.id !== id);
  // For a pinned row the project's active window is untouched; all
  // total/hasMore math below must reference it rather than the pinned bucket.
  // Same for a stream-only row: the window is whatever the project cache has.
  const activeWindowLen = inPinned || inStream
    ? (s.sessionsByProject[projectId]?.length ?? 0)
    : nextList.length;
  const sessionsByProject = { ...s.sessionsByProject };
  const archivedByProject = { ...s.archivedSessionsByProject };
  // Replace the touched cache. Empty archived cache entries are dropped
  // so the "已归档" bin doesn't render empty project groups.
  if (inPinned) {
    // Row leaves the pinned bucket only; project caches are untouched.
  } else if (inArchived) {
    if (nextList.length > 0) archivedByProject[projectId] = nextList;
    else delete archivedByProject[projectId];
  } else if (!inStream) {
    sessionsByProject[projectId] = nextList;
  }
  // Active-thread totals only move when an active (non-archived, non-pinned,
  // non-worktree-section) row is deleted; archived / pinned / worktree rows
  // aren't part of the active count.
  const totalActive = inArchived || inPinned || deletedWasWorktree
    ? (s.sessionsTotalByProject[projectId] ?? 0)
    : Math.max((s.sessionsTotalByProject[projectId] ?? 0) - 1, 0);
  const hasMoreActive = inPinned || deletedWasWorktree
    ? (s.sessionsHasMoreByProject[projectId] ?? false)
    : totalActive > activeWindowLen;
  // Drop all per-session buckets for this id (helper above). The session is
  // gone for good; no point keeping its messages / running flag / question
  // / approval queue / files in memory. The ask-tab list goes too: deleting
  // a main session orphans its side chats in the DB (delete() nulls their
  // parent_session_id), so the in-memory bucket would only go stale — and
  // an open side chat of the deleted parent falls back to the list view.
  const dropped = dropSessionBuckets(s, id);
  const hadSideChats = id in s.sideChatsByParent;
  const sideChatsByParent = { ...s.sideChatsByParent };
  let activeSideChatId = s.activeSideChatId;
  if (hadSideChats) {
    if ((sideChatsByParent[id] ?? []).some((x) => x.id === activeSideChatId)) {
      activeSideChatId = null;
    }
    delete sideChatsByParent[id];
  }
  // Drop the session from the tab strip too. If it was the active tab,
  // the focus jumps to the previous tab (openTab logic replicated
  // inline since we're already inside a `set` callback).
  const idx = s.openTabs.indexOf(id);
  const baseOpenTabs = idx === -1 ? s.openTabs : s.openTabs.filter((sid) => sid !== id);
  const wasActive = s.activeSessionId === id;
  // Split-view cleanup: the pane leaves its per-tab group; a group losing
  // its root or dropping below 2 members dissolves entirely (the tab
  // reverts to its plain pane).
  let nextGroups: Record<string, string[]> | null = null;
  let deletedGroupSuccessor: string | null = null;
  for (const [root, members] of Object.entries(s.splitGroupsBySession)) {
    if (!members.includes(id)) continue;
    if (!nextGroups) nextGroups = { ...s.splitGroupsBySession };
    const idx = members.indexOf(id);
    const next = members.filter((m) => m !== id);
    if (next.length < 2 || !next.includes(root)) {
      delete nextGroups[root];
      // A dissolved group hands focus to a surviving member (else the root).
      if (s.activeSessionId === id) {
        deletedGroupSuccessor = next[idx] ?? next[idx - 1] ?? root;
      }
    } else {
      nextGroups[root] = next;
      if (s.activeSessionId === id) {
        deletedGroupSuccessor = next[idx] ?? next[idx - 1] ?? root;
      }
    }
  }
  const groupsPatch = nextGroups ? { splitGroupsBySession: nextGroups } : {};
  // A dissolved tabs-mode group hands focus to `deletedGroupSuccessor`, which
  // may be a non-tab member (split members never join the strip) — promote it
  // to a real tab in the same pass so the focused session actually has a
  // mounted surface (sync reducer; mirrors removeFromSplit's openTab
  // promotion). deletedGroupSuccessor is only set when the deleted row was
  // the active session, so the !wasActive return below is unaffected.
  let openTabs = baseOpenTabs;
  if (deletedGroupSuccessor != null && !openTabs.includes(deletedGroupSuccessor)) {
    openTabs = [...openTabs, deletedGroupSuccessor];
  }
  if (!wasActive) {
    const activeSplitRootId =
      s.activeSplitRootId && (nextGroups?.[s.activeSplitRootId] ?? s.splitGroupsBySession[s.activeSplitRootId])
        ? s.activeSplitRootId
        : null;
    return {
      sessionsByProject,
      archivedSessionsByProject: archivedByProject,
      ...(inPinned ? { pinnedSessions: nextList } : {}),
      sessionsTotalByProject: { ...s.sessionsTotalByProject, [projectId]: totalActive },
      sessionsHasMoreByProject: { ...s.sessionsHasMoreByProject, [projectId]: hasMoreActive },
      streamSessions: nextStream,
      ...dropped,
      ...(hadSideChats ? { sideChatsByParent } : {}),
      ...(activeSideChatId !== s.activeSideChatId ? { activeSideChatId } : {}),
      openTabs,
      streamDirty: true,
      ...groupsPatch,
      ...(activeSplitRootId !== s.activeSplitRootId ? { activeSplitRootId } : {}),
    };
  }
  // Was the active tab. Land on the previous tab if any, otherwise the
  // new tail, otherwise null (empty-state placeholder).
  let nextActive: string | null = null;
  if (deletedGroupSuccessor) {
    // The tabs-mode group survives (or dissolved onto its root): focus a
    // neighboring pane / the root instead of a background tab.
    nextActive = deletedGroupSuccessor;
  } else if (openTabs.length > 0) {
    nextActive = idx > 0 ? openTabs[idx - 1] : openTabs[0];
  }
  const isActiveProject = projectId === s.activeProjectId;
  // For a pinned (or stream-only) row the fallback candidate comes from the
  // project's active window (unchanged by this delete), not from the bucket
  // the row was removed from.
  const nextInProject = isActiveProject
    ? (inPinned || inStream ? (s.sessionsByProject[projectId] ?? []) : nextList).find((sess) => !sess.archived)
    : null;
  // If the new active session is the fallback one, sync its config
  // into the global slots so the composer chips show the right
  // model/effort/permission.
  const finalActive = nextActive ?? nextInProject?.id ?? null;
  const sess = finalActive
    ? findSession(
        sessionsByProject,
        archivedByProject,
        inPinned ? nextList : s.pinnedSessions,
        nextStream,
        finalActive,
        s.orchWorkersById,
      )
    : undefined;
  // Clear the new active session's unread badge - it's now visible.
  if (finalActive) delete dropped.unreadBySession[finalActive];
  const configPatch = sess ? buildSessionConfigPatch(s, sess) : {};
  const projectSwitched = sess != null && sess.projectId !== s.activeProjectId;
  return {
    sessionsByProject,
    archivedSessionsByProject: archivedByProject,
    ...(inPinned ? { pinnedSessions: nextList } : {}),
    sessionsTotalByProject: { ...s.sessionsTotalByProject, [projectId]: totalActive },
    sessionsHasMoreByProject: { ...s.sessionsHasMoreByProject, [projectId]: hasMoreActive },
    streamSessions: nextStream,
    ...dropped,
    ...(hadSideChats ? { sideChatsByParent } : {}),
    ...(activeSideChatId !== s.activeSideChatId ? { activeSideChatId } : {}),
    openTabs,
    ...groupsPatch,
    activeSplitRootId:
      finalActive && (nextGroups ?? s.splitGroupsBySession)[finalActive]
        ? finalActive
        : s.activeSplitRootId &&
            (nextGroups ?? s.splitGroupsBySession)[s.activeSplitRootId]?.includes(finalActive ?? "")
          ? s.activeSplitRootId
          : null,
    // `sessions` aliases the ACTIVE PROJECT's list — never assign a bucket
    // the row was removed from (stream aggregate / pinned) into it; those
    // rows weren't part of the project window, which stays untouched.
    ...(projectSwitched
      ? {
          activeProjectId: sess.projectId,
          sessions: sessionsByProject[sess.projectId] ?? EMPTY_SESSIONS,
          ...projectBrowserSwitchPatch(s, sess.projectId),
        }
      : {
          sessions: isActiveProject && !inStream && !inPinned ? nextList : s.sessions,
        }),
    activeSessionId: finalActive,
    ...configPatch,
    streamDirty: true,
  };
}

/** Return the Antigravity model-variant map for `accountId` ONLY when that
 *  exact account's catalog is loaded (either active in the top-level slot or
 *  cached in `antigravityModelsByAccount`). Returning `undefined` when the
 *  target account isn't loaded yet prevents `coerceSlotsForProvider` from
 *  validating a session's model against ANOTHER account's catalog (which may
 *  lack that model — e.g. Neon vs Hydrogen-only accounts — and would otherwise
 *  coerce a valid persisted effort back to `"default"`). */
function resolveAntigravityVariantsForAccount(
  s: Pick<
    SessionState,
    | "antigravityModelsLoaded"
    | "antigravityModelsAccountId"
    | "antigravityModelVariants"
    | "antigravityModelsByAccount"
  >,
  accountId: string,
): Record<string, string[]> | undefined {
  if (s.antigravityModelsLoaded && s.antigravityModelsAccountId === accountId) {
    return s.antigravityModelVariants;
  }
  const cached = s.antigravityModelsByAccount[accountId];
  if (cached && cached.models.length > 0 && !cached.error) {
    return cached.variants;
  }
  return undefined;
}

/** Coerce the composer's effort / permissionMode view slots onto a provider's
 *  declared option lists. Level/mode ids are provider-namespaced exactly like
 *  model ids — claude's acceptEdits/plan/bypassPermissions are not codex
 *  modes, pi's "off" is not a claude level — so a value left over from the
 *  outgoing provider renders as a raw id in the chip and gets sent to an SDK
 *  that can't interpret it. Values the target provider doesn't declare snap
 *  to its neutral slot ("default" when declared — Claude/Codex; "medium" for
 *  pi, whose list is the SDK's raw off..max ladder — see coerceEffortValue);
 *  values valid for both providers pass through untouched. Callers apply this
 *  on every provider switch (setProvider) and on re-syncs that can surface a
 *  stale persisted value (syncConfigFromSession, reloadProviders, model
 *  switches — the level list is additionally MODEL-scoped on OpenAI-protocol
 *  custom endpoints). */
function coerceSlotsForProvider(
  s: Pick<
    SessionState,
    | "providers"
    | "effort"
    | "permissionMode"
    | "customModels"
    | "customModelId"
    | "model"
    | "piModelMaps"
    | "opencodeModelVariants"
  > & { antigravityModelVariants?: Record<string, string[]> },
  providerId: string,
  /** The model binding the coercion is FOR. Pass the incoming binding when it
   *  differs from the store slots (syncConfigFromSession coerces a session's
   *  persisted effort BEFORE applying that session's model patch; setProvider
   *  coerces the restored binding). Omit to use the store's current slots. */
  binding?: { customModelId: string | null; model: string },
): { effort: SessionState["effort"]; permissionMode: SessionState["permissionMode"] } {
  const provider = s.providers.find((p) => p.id === providerId);
  // Same resolution the effort chip renders with: provider-declared levels,
  // filtered by the selected model's thinking declaration on OpenAI-protocol
  // custom endpoints, by the pi model's settings-panel mapping (null =
  // 不支持 → hidden), and by the opencode model's variant ladder. A model
  // whose thinking isn't controllable (empty list) snaps any non-default
  // effort back to the neutral slot.
  const levels = resolveEffortLevels({
    providerLevels: provider?.capabilities.thinkingLevels,
    customModels: s.customModels,
    customModelId: binding?.customModelId ?? s.customModelId,
    model: binding?.model ?? s.model,
    providerId,
    piModelMaps: s.piModelMaps,
    opencodeModelVariants: s.opencodeModelVariants,
    antigravityModelVariants: s.antigravityModelVariants,
  });
  const modes = provider?.capabilities.permissionModes;
  return {
    effort: coerceEffortValue(s.effort, levels),
    permissionMode:
      modes && modes.length > 0 && !modes.some((m) => m.value === s.permissionMode)
        ? "default"
        : s.permissionMode,
  };
}

/** Pure config-slot projection for activating `sess`.
 *  Shared by `syncConfigFromSession` and inline `set((s) => ...)` transitions
 *  (closeTab / archiveSession / applySessionDeletedState / deleteProject /
 *  archiveProject) so every activation path keeps `providerId`, `model`,
 *  `effort`, `permissionMode`, and `customModelId` (including provider-scoped
 *  coercion and customModelId sanitization) in lockstep. */
function buildSessionConfigPatch(
  s: SessionState,
  sess: Session,
): Pick<
  SessionState,
  "providerId" | "model" | "effort" | "permissionMode" | "customModelId"
> {
  const bindingCustomModelId = sanitizeBinding(s, sess.providerId, sess.customModelId);
  const antigravityModelVariants =
    sess.providerId === "antigravity-acp"
      ? resolveAntigravityVariantsForAccount(
          s,
          resolveSessionAntigravityAccountId(s, sess.id, sess.projectId),
        )
      : s.antigravityModelVariants;
  const coerced = coerceSlotsForProvider(
    { ...s, effort: sess.effort, permissionMode: sess.permissionMode, antigravityModelVariants },
    sess.providerId,
    {
      customModelId: bindingCustomModelId,
      model: sess.model,
    },
  );
  return {
    providerId: sess.providerId,
    model: sess.model,
    effort: coerced.effort,
    permissionMode: coerced.permissionMode,
    customModelId: bindingCustomModelId,
  };
}

/** Last active session/project persisted to `settings` via `syncConfigFromSession`,
 *  used to skip redundant `setting:set` IPCs on repeated tab switches. */
let lastPersistedActiveSessionId: string | null = null;
let lastPersistedActiveProjectId: string | null = null;

/** Read a session's persisted config (providerId / model / effort /
 *  permissionMode / customModelId) into the global view slots so the composer
 *  renders the active thread's choices. Returns whether the session row was
 *  found and synced; callers whose target wasn't in the paginated in-memory
 *  caches can fall back to `syncMissingSessionConfig`. */
function syncConfigFromSession(
  set: (partial: Partial<SessionState> | ((s: SessionState) => Partial<SessionState>)) => void,
  get: () => SessionState,
  sessionId: string,
  resolvedSession?: Session,
): boolean {
  const s = get();
  const sess =
    resolvedSession ??
    findSession(
      s.sessionsByProject,
      s.archivedSessionsByProject,
      s.pinnedSessions,
      s.streamSessions,
      sessionId,
      s.orchWorkersById,
    );
  if (!sess) return false;
  // Keep activeProjectId in lockstep with the active session's owning project.
  // Without this, switching to a thread in project B while activeProjectId
  // still points at project A would leave the IDE file tree (and any
  // project-scoped UI) showing the wrong project. Every entry point that
  // activates a session (selectSession / openTab / rewindTurn) routes through
  // this helper, so this single sync covers all of them.
  const prevPid = s.activeProjectId;
  const patch: Partial<SessionState> = {
    ...buildSessionConfigPatch(s, sess),
    activeProjectId: sess.projectId,
  };
  // The `sessions` field is a derived view of the ACTIVE project's session
  // list (see its field doc). selectProject refreshes it, but selectSession /
  // openTab do NOT - so activating a thread in a different project left
  // `sessions` pointing at the old project's list. Titlebar resolves the
  // active thread's title via `sessions.find(activeSessionId)`, which then
  // missed (the thread isn't in the old list) and the title chip vanished.
  // Refresh the alias whenever the owning project changes.
  if (prevPid !== sess.projectId) {
    patch.sessions = get().sessionsByProject[sess.projectId] ?? EMPTY_SESSIONS;
    Object.assign(patch, projectBrowserSwitchPatch(s, sess.projectId));
  }
  // Auto-expand the session's owning project whenever a session is activated.
  // selectSession (tab click) and openTab (left-bar click) both route through
  // here; without this, switching to a thread in a collapsed project leaves the
  // left bar showing the project row but not the thread under it, so the user
  // can't see which thread became active. Other projects' expand state is
  // preserved.
  if (!get().expandedProjects[sess.projectId]) {
    patch.expandedProjects = { ...get().expandedProjects, [sess.projectId]: true };
  }
  // Same idea for the session's worktree group: activating a thread bound to
  // an isolated checkout must reveal the group node it buckets under,
  // otherwise the newly-active row stays invisible inside a collapsed group.
  // Groups are COLLAPSED by default, so this reveal is the "where am I" cue —
  // it opens only the group the user just landed in, never the others.
  if (sess.worktreePath && !get().expandedWorktrees[normWorktreeKey(sess.worktreePath)]) {
    patch.expandedWorktrees = {
      ...get().expandedWorktrees,
      [normWorktreeKey(sess.worktreePath)]: true,
    };
  }
  // ...and the project's left-bar VIEW must show the side the active thread
  // lives on: a worktree thread while the project shows local-only would be
  // invisible. Only flips toward worktrees — activating a local thread never
  // yanks the user out of a worktree view they opened deliberately.
  if (sess.worktreePath && !get().worktreeViewByProject[sess.projectId]) {
    patch.worktreeViewByProject = { ...get().worktreeViewByProject, [sess.projectId]: true };
  }
  set(patch);

  // Remember the last-activated project + session so the next launch can
  // restore the user's landing spot instead of always opening the first
  // project. Fire-and-forget and deduplicated against the last values we sent
  // so rapid tab switches within the same project avoid redundant SQLite writes.
  if (lastPersistedActiveSessionId !== sessionId) {
    lastPersistedActiveSessionId = sessionId;
    void api.setting.set({ key: UI_LAST_SESSION_SETTING_KEY, value: sessionId });
  }
  if (lastPersistedActiveProjectId !== sess.projectId) {
    lastPersistedActiveProjectId = sess.projectId;
    void api.setting.set({ key: UI_LAST_PROJECT_SETTING_KEY, value: sess.projectId });
  }

  // When switching between projects, refresh the composer `/` skills menu
  // so project-scoped drop-in skills (.claude/skills and .agent/skills) match
  // the activated session's project.
  if (prevPid !== sess.projectId) {
    void get().reloadSkills();
  }
  // The restored session may belong to a non-Claude provider — its model list
  // is loaded on demand (see ensureProviderModelsLoaded), so make sure it is
  // on its way; otherwise the composer would show an empty model list for a
  // thread that is perfectly usable.
  const targetAgyAccountId =
    sess.providerId === "antigravity-acp"
      ? resolveSessionAntigravityAccountId(get(), sessionId, sess.projectId)
      : undefined;
  void get().ensureProviderModelsLoaded(sess.providerId, targetAgyAccountId);
  return true;
}

/** Fallback when `syncConfigFromSession` missed the in-memory caches (e.g. a
 *  session outside the project's first page after collapsing the project, or
 *  jumped to from search/toast/automation). Fetches the row via `session:get`
 *  and applies its config if the session is still active. */
async function syncMissingSessionConfig(
  set: (partial: Partial<SessionState> | ((s: SessionState) => Partial<SessionState>)) => void,
  get: () => SessionState,
  sessionId: string,
): Promise<void> {
  try {
    const { session } = await api.session.get({ sessionId });
    if (!session) return;
    patchSessionRowBuckets(set, session);
    set((s) =>
      s.sessionDetailLoadedBySession[sessionId]
        ? {}
        : { sessionDetailLoadedBySession: { ...s.sessionDetailLoadedBySession, [sessionId]: true } },
    );
    if (get().activeSessionId === sessionId) {
      syncConfigFromSession(set, get, sessionId, session);
    }
  } catch {
    // Session may have been deleted or transport unavailable; leave current slots.
  }
}

/**
 * Resolve the model a send should actually use.
 *
 * Only an EXPLICIT selection passes through: `model !== "default"` and still
 * resolvable against the active provider's model surface (claude and pi have
 * no default model — the user must pick one). For pi the id must resolve
 * against `piAvailableModels` (the picker's only surface): a stale id
 * (provider deleted mid-session, or a builtin-catalog id like "anthropic/…"
 * picked before the list was filtered to user-configured providers) is not
 * sent — it was never actually configured.
 *
 * "default" (nothing picked — the chip shows "选择模型") returns null, as
 * does a provider with nothing selectable at all. The caller then blocks the
 * send: it toasts a "select a model" nudge when the provider HAS selectable
 * models (`hasSelectableModel`), or opens the config dialog when it has
 * none — never silently falls back to a first/implicit model.
 */
function resolveSendModel(
  s: Pick<SessionState, "model" | "customModelId" | "providerId" | "providers" | "customModels" | "claudeCliConfig" | "piAvailableModels" | "codexAvailableModels" | "opencodeAvailableModels" | "antigravityAvailableModels">,
): { model: string; customModelId: string | null } | null {
  const provider = s.providers.find((p) => p.id === s.providerId);
  if (provider?.id === "pi-sdk") {
    if (s.model !== "default" && s.piAvailableModels.some((m) => m.id === s.model)) {
      return { model: s.model, customModelId: null };
    }
    return null;
  }
  if (provider?.id === "codex-sdk") {
    if (s.model !== "default" && s.codexAvailableModels.some((m) => m.id === s.model)) {
      return { model: s.model, customModelId: null };
    }
    return null;
  }
  if (provider?.id === "opencode-sdk") {
    if (s.model !== "default" && s.opencodeAvailableModels.some((m) => m.id === s.model)) {
      return { model: s.model, customModelId: null };
    }
    return null;
  }
  if (provider?.id === "antigravity-acp") {
    if (s.model !== "default" && s.antigravityAvailableModels.some((m) => m.id === s.model)) {
      return { model: s.model, customModelId: null };
    }
    return null;
  }
  if (provider?.id === "claude-sdk" && s.customModelId === CLAUDE_CLI_CONFIG_ID) {
    if (!s.claudeCliConfig) return null;
    return { model: s.model !== "default" ? s.model : s.claudeCliConfig.defaultModel, customModelId: CLAUDE_CLI_CONFIG_ID };
  }
  if (s.model !== "default") return { model: s.model, customModelId: s.customModelId };
  if (!provider || provider.id === "claude-sdk") return null;
  // Other providers may declare usable built-ins (Auto placeholder skipped):
  // "default" keeps resolving to the first concrete entry for them.
  const builtins = provider.capabilities.builtinModels ?? [];
  const first = builtins.find((b) => b.id !== "default") ?? builtins[0];
  return first ? { model: first.id, customModelId: null } : null;
}

/** Split-view correctness helper: for a send whose explicit target is a
 *  session OTHER than the active one (queued-prompt drain, edit-and-resend
 *  from a background pane), return that session's row — the send must carry
 *  the ROW's own model/effort/permission/provider binding, because the
 *  global composer slots describe the FOCUSED session and the chips can
 *  only ever edit the active one. Undefined (= use the global slots) for
 *  the active session, for default-target sends, and for unknown ids. */
function findNonActiveSendRow(
  s: Pick<SessionState, "activeSessionId" | "sessionsByProject" | "archivedSessionsByProject" | "pinnedSessions" | "streamSessions" | "orchWorkersById">,
  sessionIdArg: string | null | undefined,
): Session | undefined {
  if (!sessionIdArg || sessionIdArg === s.activeSessionId) return undefined;
  return findSession(
    s.sessionsByProject,
    s.archivedSessionsByProject,
    s.pinnedSessions,
    s.streamSessions,
    sessionIdArg,
    s.orchWorkersById,
  );
}

/** Row-scoped `resolveSendModel` variant: resolves the binding a NON-active
 *  target session would send with, by projecting its row fields onto the
 *  resolver's slot shape. Pure reuse of resolveSendModel's branch table. */
function resolveSendModelForRow(
  s: Pick<SessionState, "providers" | "customModels" | "claudeCliConfig" | "piAvailableModels" | "codexAvailableModels" | "opencodeAvailableModels" | "antigravityAvailableModels">,
  row: Session,
): { model: string; customModelId: string | null } | null {
  return resolveSendModel({
    model: row.model,
    customModelId: row.customModelId,
    providerId: row.providerId,
    providers: s.providers,
    customModels: s.customModels,
    claudeCliConfig: s.claudeCliConfig,
    piAvailableModels: s.piAvailableModels,
    codexAvailableModels: s.codexAvailableModels,
    opencodeAvailableModels: s.opencodeAvailableModels,
    antigravityAvailableModels: s.antigravityAvailableModels,
  });
}

/** Whether the active provider has ANY selectable model (regardless of
 *  whether one is picked) — mirrors the ModelDropdown's selectable surface
 *  per provider. Distinguishes the send-guard outcomes: nothing selectable →
 *  the config dialog is the only way out; selectable-but-unpicked → a light
 *  toast nudge to pick one. */
function hasSelectableModel(
  s: Pick<SessionState, "providerId" | "providers" | "customModels" | "claudeCliConfig" | "piAvailableModels" | "codexAvailableModels" | "opencodeAvailableModels" | "antigravityAvailableModels">,
): boolean {
  const provider = s.providers.find((p) => p.id === s.providerId);
  if (provider?.id === "pi-sdk") return s.piAvailableModels.length > 0;
  if (provider?.id === "codex-sdk") return s.codexAvailableModels.length > 0;
  if (provider?.id === "opencode-sdk") return s.opencodeAvailableModels.length > 0;
  if (provider?.id === "antigravity-acp") return s.antigravityAvailableModels.length > 0;
  if (provider?.id === "claude-sdk") {
    return (
      Boolean(s.claudeCliConfig && s.claudeCliConfig.models.length > 0) ||
      s.customModels.some(
        (cfg) =>
          cfg.models.some((m) => m.id.trim()) ||
          (cfg.tierModels ? CLAUDE_MENU_ROLE_KEYS.some((r) => Boolean(cfg.tierModels?.[r]?.trim())) : false),
      )
    );
  }
  return (provider?.capabilities.builtinModels?.length ?? 0) > 0;
}

/** Raise the send-time model guard UI after resolveSendModel returned null:
 *  selectable-but-unpicked → bump `modelGuardPulse` so the ModelDropdown chip
 *  nudges in place (shake + floating hint — far lighter than a global toast);
 *  nothing selectable → the config dialog (the only way out). Shared by
 *  sendPrompt / editAndResendMessage / drainPromptQueueIfIdle / createSideChat. */
function raiseModelGuard(): void {
  const s = useSessionStore.getState();
  if (hasSelectableModel(s)) {
    useSessionStore.setState({ modelGuardPulse: s.modelGuardPulse + 1 });
  } else {
    useSessionStore.setState({ modelConfigPromptOpen: true });
  }
}

/** Resolve a session row's provider id across every bucket the store keeps
 *  (per-project slices, pinned, stream view, side chats). Mirrors the
 *  component-level scans (ChatPane's sessionProviderId). */
function lookupSessionProviderId(
  s: Pick<SessionState, "sessionsByProject" | "pinnedSessions" | "streamSessions" | "sideChatsByParent">,
  sessionId: string,
): string | null {
  for (const list of Object.values(s.sessionsByProject)) {
    const found = list?.find((x) => x.id === sessionId);
    if (found) return found.providerId;
  }
  const pinned = s.pinnedSessions.find((x) => x.id === sessionId);
  if (pinned) return pinned.providerId;
  const streamed = s.streamSessions.find((x) => x.id === sessionId);
  if (streamed) return streamed.providerId;
  for (const list of Object.values(s.sideChatsByParent)) {
    const found = list.find((x) => x.id === sessionId);
    if (found) return found.providerId;
  }
  return null;
}

/** Whether the SESSION's provider supports conversation-level revision
 *  (provider transcript surgery). Gates the any-message edit affordance and
 *  the retract button; providers without it keep the legacy tail-only edit. */
function providerSupportsRevision(
  s: Pick<SessionState, "sessionsByProject" | "pinnedSessions" | "streamSessions" | "sideChatsByParent" | "providers">,
  sessionId: string,
): boolean {
  const pid = lookupSessionProviderId(s, sessionId);
  if (!pid) return false;
  return s.providers.some((p) => p.id === pid && !!p.capabilities.supportsConversationRevision);
}

/** Local splice mirroring main's reviseConversation bounds — applied by the
 *  `session.revised` broadcast handler (every client) AND the initiating
 *  action (immediately after the IPC resolves), both idempotently: a second
 *  pass finds the message gone and no-ops. `nextUserMessageId` is the
 *  exclusive end anchor for the single-exchange scope (null = ran to the
 *  tail); returned `reachedTail` tells the caller whether the session's
 *  LATEST turn was removed (per-turn buckets like turnFiles need clearing). */
function spliceRevisedMessages(
  list: ChatMessage[],
  messageId: string,
): { next: ChatMessage[]; removed: number; reachedTail: boolean } | null {
  const start = list.findIndex((m) => m.id === messageId);
  if (start < 0) return null;
  return {
    next: list.slice(0, start),
    removed: list.length - start,
    reachedTail: true,
  };
}

/** Resolve the turn's active/producing model:
 *  1. Uses runningTurnModelBySession[sid] if set and non-default.
 *  2. Looks up the session row (via findSession) for its configured model.
 *  3. If it's an automation task session, checks the automation task's configured model.
 *  4. If bound to a customModelId, checks the first model of that custom endpoint.
 *  5. Falls back to any non-empty string or undefined. */
export function resolveTurnModel(s: SessionState, sid: string): string | undefined {
  const running = s.runningTurnModelBySession[sid];
  if (running && running !== "default") return running;
  const sess = findSession(
    s.sessionsByProject,
    s.archivedSessionsByProject,
    s.pinnedSessions,
    s.streamSessions,
    sid,
    s.orchWorkersById,
  );
  if (sess?.model && sess.model !== "default" && sess.model !== CLAUDE_CLI_DEFAULT_MODEL) {
    return sess.model;
  }
  const auto = s.automations.find((a) => a.taskSessionId === sid);
  if (auto?.model && auto.model !== "default" && auto.model !== CLAUDE_CLI_DEFAULT_MODEL) {
    return auto.model;
  }
  const customId = sess?.customModelId ?? auto?.customModelId;
  if (customId === CLAUDE_CLI_CONFIG_ID) {
    const m = s.claudeCliConfig?.models.find(
      (item) => item.id.trim() && item.id !== CLAUDE_CLI_DEFAULT_MODEL,
    )?.id;
    return m;
  }
  if (customId) {
    const cfg = s.customModels.find((c) => c.id === customId);
    const m = cfg?.models.find((item) => item.id.trim())?.id;
    if (m) return m;
  }
  const raw = running ?? sess?.model ?? auto?.model;
  return raw === CLAUDE_CLI_DEFAULT_MODEL ? undefined : raw ?? undefined;
}

/** Snapshot of the composer's per-provider remembered config — the value
 *  shape of `lastModelByProvider`. Every writer (setModel / setCustomModel /
 *  setEffort / setPermissionMode / setProvider's outgoing stash) builds this
 *  from the CURRENT view slots — but the slots are NOT a reliable "standing
 *  pick" (syncConfigFromSession re-seeds them from the visited row, and
 *  placeholder/unselected rows carry model "default"), so writers pass the
 *  snapshot through `mergeRememberedEntry` (see composerMemory.ts): a default
 *  binding never downgrades the remembered binding, effort/permissionMode
 *  always take the incoming values. */
function rememberedEntryOf(
  s: Pick<SessionState, "model" | "customModelId" | "effort" | "permissionMode">,
): { model: string; customModelId: string | null; effort: EffortLevel; permissionMode: PermissionMode } {
  return {
    model: s.model,
    customModelId: s.customModelId,
    effort: s.effort,
    permissionMode: s.permissionMode,
  };
}

/** Persist the composer's current provider/model choice — the "next session"
 *  defaults — so the next launch pre-selects the same SDK + model the user
 *  last picked (setProvider / setModel / setCustomModel call this). Fire-and-
 *  forget, like the other setting.set callers. */
function persistComposerSelection(
  s: Pick<SessionState, "providerId" | "model" | "customModelId" | "activeClaudeRole" | "lastModelByProvider">,
): void {
  void api.setting
    .set({
      key: UI_COMPOSER_MODEL_SETTING_KEY,
      value: JSON.stringify({
        providerId: s.providerId,
        model: s.model,
        customModelId: s.customModelId,
        activeClaudeRole: s.activeClaudeRole,
        lastModelByProvider: s.lastModelByProvider,
      }),
    })
    .catch((err) => {
      console.error("setting.set(composerModel) failed:", err);
    });
}

const CLAUDE_MENU_ROLE_KEYS: readonly ClaudeMenuRoleKey[] = ["sonnet", "opus", "fable", "haiku"];

function isClaudeModelInConfig(cfg: CustomModelPublic | undefined, model: string): boolean {
  if (!cfg || !model || model === "default") return false;
  if (cfg.models.some((m) => m.id === model && m.id.trim())) return true;
  if (cfg.tierModels) {
    for (const r of CLAUDE_MENU_ROLE_KEYS) {
      const raw = cfg.tierModels[r];
      if (raw && raw.replace(/(\[1m\])+$/i, "").trim() === model) return true;
    }
  }
  return false;
}

/** Validate a remembered {model, customModelId} pair against the CURRENT
 *  provider + model lists — same rules as validateComposerSelection. Returns
 *  the entry when still valid, null when the model was deleted (caller then
 *  falls back to "default"). */
function isValidRememberedModel(
  s: Pick<SessionState, "providers" | "customModels" | "claudeCliConfig" | "piAvailableModels" | "codexAvailableModels" | "opencodeAvailableModels" | "antigravityAvailableModels">,
  providerId: string,
  entry: { model: string; customModelId: string | null } | undefined,
): entry is { model: string; customModelId: string | null } {
  if (!entry || entry.model === "default") return !!entry;
  const provider = s.providers.find((p) => p.id === providerId);
  if (!provider) return false;
  if (provider.id === "pi-sdk") {
    // A binding under pi is stale by definition (pi picks never set one) —
    // reject so the restore falls back to a clean "default".
    return !entry.customModelId && s.piAvailableModels.some((m) => m.id === entry.model);
  }
  if (provider.id === "codex-sdk") {
    return !entry.customModelId && s.codexAvailableModels.some((m) => m.id === entry.model);
  }
  if (provider.id === "opencode-sdk") {
    return !entry.customModelId && s.opencodeAvailableModels.some((m) => m.id === entry.model);
  }
  if (provider.id === "antigravity-acp") {
    return !entry.customModelId && s.antigravityAvailableModels.some((m) => m.id === entry.model);
  }
  if (provider.id === "claude-sdk") {
    if (entry.customModelId === CLAUDE_CLI_CONFIG_ID) {
      return Boolean(s.claudeCliConfig && s.claudeCliConfig.models.some((m) => m.id === entry.model));
    }
    if (entry.customModelId) {
      const cfg = s.customModels.find((m) => m.id === entry.customModelId);
      return isClaudeModelInConfig(cfg, entry.model);
    }
    return (provider.capabilities.builtinModels ?? []).some((b) => b.id === entry.model);
  }
  return (provider.capabilities.builtinModels ?? []).some((b) => b.id === entry.model);
}

/** `customModelId` is a Claude-only concept (custom endpoints are the only
 *  `supportsCustomEndpoint`). Pi/Codex pick plain model refs, and not every
 *  writer clears the slot (pi picks ride `setModel`, which leaves it alone),
 *  so a binding left over from a Claude custom pick must be stripped wherever
 *  it would re-enter the slots. resolveSendModel already forces null at send
 *  time — the VIEW slots must agree too, or the effort chip resolves Claude's
 *  model-scoped ladder for a pi session. */
function sanitizeBinding(
  s: Pick<SessionState, "providers" | "providersLoaded">,
  providerId: string,
  customModelId: string | null,
): string | null {
  // Boot race guard: during init(), selectSession(landingSession.id) runs
  // BEFORE initDeferred() populates `providers`. Treating an unloaded list as
  // "no custom endpoint support" would wipe the landing session's persisted
  // customModelId to null on every cold start. Keep the persisted binding
  // until reloadProviders() lands and sanitizes against real capabilities.
  if (!s.providersLoaded) return customModelId;
  const provider = s.providers.find((p) => p.id === providerId);
  return provider?.capabilities.supportsCustomEndpoint ? customModelId : null;
}

/**
 * Drop a stale persisted composer choice back to auto. Runs after the model
 * lists reload (providers / custom endpoints / pi models): if the persisted
 * provider no longer exists, or the chosen model was deleted (custom config
 * removed / pi model gone), the selection falls back to the default provider
 * + "default" (auto) — and the reset is persisted so it doesn't reapply a
 * stale choice on the next launch. Sessions that already have messages are
 * skipped: their config is row-authoritative and re-synced on select.
 */function validateComposerSelection(
  set: (partial: Partial<SessionState> | ((s: SessionState) => Partial<SessionState>)) => void,
  get: () => SessionState,
): void {
  const s = get();
  // Boot race guard: the config lists hydrate concurrently (initDeferred)
  // and each completion validates. Until every list is in, an empty list means
  // "not loaded yet", not "the pick was deleted" — validating early would wipe
  // a legitimate choice and persist the wipe. Whichever reload lands LAST
  // still runs the full validation against complete data, so skipping here
  // loses nothing.
  if (!s.providersLoaded || !s.customModelsLoaded || !s.claudeCliLoaded || !s.piModelsLoaded || !s.codexModelsLoaded || !s.opencodeModelsLoaded || !s.antigravityModelsLoaded) {
    return;
  }
  const activeId = s.activeSessionId;
  if (activeId) {
    // Wait until the active session's history has hydrated before deciding it
    // is an empty session — prefetchSessionMessages runs concurrently with
    // initDeferred, so an unloaded bucket must not be mistaken for a blank draft.
    if (!s.historyLoadedBySession[activeId]) return;
    const bucket = s.messagesBySession[activeId];
    if (bucket && bucket.length > 0) return;
  }
  // Already auto with no custom config → nothing to validate.
  if (s.model === "default" && !s.customModelId) return;

  const provider = s.providers.find((p) => p.id === s.providerId);
  let patch: Partial<SessionState> | null = null;
  if (!provider) {
    // The SDK itself is gone (unregistered) — reset to the default provider.
    patch = { providerId: DEFAULT_PROVIDER_ID, model: "default", customModelId: null };
  } else if (provider.id === "pi-sdk") {
    const ok = s.piAvailableModels.some((m) => m.id === s.model);
    if (!ok) patch = { model: "default", customModelId: null };
  } else if (provider.id === "codex-sdk") {
    const ok = s.codexAvailableModels.some((m) => m.id === s.model);
    if (!ok) patch = { model: "default", customModelId: null };
  } else if (provider.id === "opencode-sdk") {
    const ok = s.opencodeAvailableModels.some((m) => m.id === s.model);
    if (!ok) patch = { model: "default", customModelId: null };
  } else if (provider.id === "antigravity-acp") {
    const ok = s.antigravityAvailableModels.some((m) => m.id === s.model);
    if (!ok) patch = { model: "default", customModelId: null };
  } else if (provider.id === "claude-sdk") {
    const ok =
      s.customModelId === CLAUDE_CLI_CONFIG_ID
        ? Boolean(s.claudeCliConfig && s.claudeCliConfig.models.some((m) => m.id === s.model))
        : s.customModelId
          ? isClaudeModelInConfig(
              s.customModels.find((m) => m.id === s.customModelId),
              s.model,
            )
          : (provider.capabilities.builtinModels ?? []).some((b) => b.id === s.model);
    if (!ok) patch = { model: "default", customModelId: null };
  } else {
    const ok = (provider.capabilities.builtinModels ?? []).some((b) => b.id === s.model);
    if (!ok) patch = { model: "default", customModelId: null };
  }
  if (!patch) return;
  // Also drop the stale remembered model for the current provider so a later
  // SDK switch back doesn't restore a deleted model — while preserving the
  // provider's remembered effort / permissionMode preferences.
  if (s.providerId in s.lastModelByProvider) {
    const prev = s.lastModelByProvider[s.providerId];
    patch = {
      ...patch,
      lastModelByProvider: {
        ...s.lastModelByProvider,
        [s.providerId]: {
          ...prev,
          model: "default",
          customModelId: null,
        },
      },
    };
  }
  set(patch);
  persistComposerSelection(get());
}

/**
 * When the user has no Mcode custom endpoints configured yet, but already has
 * a usable Claude CLI setup (`~/.claude/settings.json`, OAuth login, or env
 * auth), automatically bind an unselected Claude composer to `Claude CLI` so
 * they can chat out of the box instead of hitting "未配置模型".
 */
function maybeAutoSelectClaudeCli(get: () => SessionState): void {
  const s = get();
  if (!s.customModelsLoaded || !s.claudeCliLoaded) return;
  if (s.providerId !== "claude-sdk") return;
  if (s.customModels.length > 0 || !s.claudeCliConfig || s.claudeCliConfig.models.length === 0) return;
  if (s.customModelId || s.model !== "default") return;
  const activeId = s.activeSessionId;
  if (activeId) {
    if (!s.historyLoadedBySession[activeId]) return;
    if ((s.messagesBySession[activeId]?.length ?? 0) > 0) return;
  }
  const targetModel = s.claudeCliConfig.defaultModel || s.claudeCliConfig.models[0].id;
  s.setCustomModel(CLAUDE_CLI_CONFIG_ID, targetModel, null);
}

/** Hydrate the per-session context-window snapshot from the session row.
 *  The snapshot is persisted by main on every `token-usage.updated` event
 *  (RuntimeManager.emit), so on select/open-tab we can restore the last
 *  known occupancy without waiting for the next event. Pre-refactor rows
 *  may hold a stale raw-usage object (no `usedTokens` / `pct` / …) -
 *  `isValidSnapshot` guards against those so the chip doesn't render NaN.
 *
 *  When the row carries no valid snapshot we leave any existing
 *  `contextSnapshotBySession[sid]` slot untouched rather than clearing it.
 *  The slot may already hold a fresher value pushed by a live
 *  `token-usage.updated` event (e.g. re-entering a still-running thread),
 *  and clobbering it with `delete` here is what made the context ring
 *  disappear on re-entry until the next event happened to arrive. An empty
 *  row genuinely never had a snapshot, in which case the slot is already
 *  undefined and the ring correctly stays hidden until the first event. */
function hydrateContextSnapshot(
  set: (partial: Partial<SessionState> | ((s: SessionState) => Partial<SessionState>)) => void,
  get: () => SessionState,
  sessionId: string,
): void {
  const sess = findSession(get().sessionsByProject, get().archivedSessionsByProject, get().pinnedSessions, get().streamSessions, sessionId, get().orchWorkersById);
  const snapshot = sess?.contextSnapshot;
  if (!snapshot || !isValidSnapshot(snapshot)) {
    // No usable snapshot on the row - leave any existing slot as-is so we
    // don't wipe a fresher live value. (Switching to a session that truly
    // has no snapshot still shows no ring, since the slot is undefined.)
    return;
  }
  set((s) => {
    const prev = s.contextSnapshotBySession[sessionId];
    // Skip the write if we already hold a live valid snapshot (mid-turn
    // token-usage.updated updates contextSnapshotBySession directly without
    // churning sessionsByProject) or if it's the exact same reference.
    if (prev === snapshot || (prev && isValidSnapshot(prev))) return {};
    return {
      contextSnapshotBySession: { ...s.contextSnapshotBySession, [sessionId]: snapshot },
    };
  });
}

/** Hydrate the capsule state slices (todos / subagents / plan draft) from
 *  the session row. Each slice is restored independently — a session may
 *  have todos but no subagents, etc. Slices absent on the row are cleared
 *  so switching FROM a session with data TO one without doesn't leave the
 *  previous capsule stale. Mirrors hydrateContextSnapshot's pattern. */

/** Drop legacy non-agent entries from a persisted subagent roster. Rosters
 *  written before the adapter's NON_AGENT_TASK_TYPES filter could contain
 *  CLI bash tasks (`sleep` waits etc.) stuck on "running" — the CLI doesn't
 *  emit a closing task_updated for them mid-turn, so they poisoned both the
 *  capsule and the busy/queue gate. A non-backgrounded "running" entry
 *  cannot exist at rest in clean data (flushFinal completes them at turn
 *  end), so dropping is safe. Memoized per raw-array reference so the
 *  "already matches" guard in hydrateCapsule stays reference-stable. */
const sanitizeSubagentRoster = (() => {
  const cache = new WeakMap<SubagentSnapshot[], SubagentSnapshot[]>();
  return (list: SubagentSnapshot[]): SubagentSnapshot[] => {
    const hit = cache.get(list);
    if (hit) return hit;
    const dirty = list.some((a) => a.status === "running" && !a.isBackgrounded);
    const out = dirty ? list.filter((a) => !(a.status === "running" && !a.isBackgrounded)) : list;
    cache.set(list, out);
    return out;
  };
})();

function hydrateCapsule(
  set: (partial: Partial<SessionState> | ((s: SessionState) => Partial<SessionState>)) => void,
  get: () => SessionState,
  sessionId: string,
): void {
  const sess = findSession(get().sessionsByProject, get().archivedSessionsByProject, get().pinnedSessions, get().streamSessions, sessionId, get().orchWorkersById);
  const todos = sess?.todos ?? null;
  const subagents = sess?.subagents ?? null;
  const planDraft = sess?.planDraft ?? null;
  set((s) => {
    // Sanitize before the has/same checks: a legacy roster whose entries
    // are ALL stale running bash tasks sanitizes to empty and must clear
    // the capsule slice, not keep the raw array.
    const cleanSubagents =
      subagents && Array.isArray(subagents) && subagents.length > 0
        ? sanitizeSubagentRoster(subagents)
        : null;
    // A RUNNING turn owns the roster — its event stream is fresher than the
    // cached row (which predates the turn), so hydrating from it would clobber
    // live subagents. The turn.done row-patch syncs the terminal state; only
    // an at-rest session hydrates from the row.
    const running = s.runningBySession[sessionId] === true;
    const hasTodos = !!(todos && Array.isArray(todos) && todos.length > 0);
    const hasSubagents = !!cleanSubagents;
    const hasPlan = !!(planDraft && planDraft.phase !== "cleared" && planDraft.plan);
    // If this session was manually interrupted, the persisted roster may
    // still carry `running` subagents (the abort's flushFinal runs async and
    // can race this hydration). Demote any `running` entry to `killed` so
    // re-entering the thread can't resurrect "运行中" subagents the user
    // already stopped. Mirrors the late-event guard in the subagent.update
    // handler below. The rewrite always yields a fresh array, so an
    // interrupted session is treated as always-changed (rare edge).
    const interrupted = !!s.interruptedBySession[sessionId];
    // Per-slice "already matches" guards — re-switching to an already-loaded
    // tab used to clone all three maps unconditionally, tripping subscriber
    // re-renders even when nothing changed. While a turn is RUNNING, live
    // todos / subagents / planDraft in store are fresher than the cached
    // session row (which predates the turn), so never overwrite or delete live
    // slices from the stale row (only hydrate if the live slice is absent and
    // the row has persisted data, e.g. cold re-attach to a running session).
    const todosSame = running
      ? sessionId in s.todosBySession || !hasTodos
      : hasTodos
        ? s.todosBySession[sessionId] === todos
        : !(sessionId in s.todosBySession);
    // Running turn: skip the roster slice entirely (see `running` above).
    const subagentsSame = running
      ? true
      : interrupted
        ? false
        : hasSubagents
          ? s.subagentsBySession[sessionId] === cleanSubagents
          : !(sessionId in s.subagentsBySession);
    const planSame = running
      ? sessionId in s.planBySession || !hasPlan
      : hasPlan
        ? s.planBySession[sessionId] === planDraft
        : !(sessionId in s.planBySession);
    if (todosSame && subagentsSame && planSame) return {};

    // Clone + patch only the slices that actually changed.
    const patch: Partial<
      Pick<SessionState, "todosBySession" | "subagentsBySession" | "planBySession">
    > = {};
    if (!todosSame) {
      const todosBySession = { ...s.todosBySession };
      if (hasTodos) todosBySession[sessionId] = todos as TodoItem[];
      else delete todosBySession[sessionId];
      patch.todosBySession = todosBySession;
    }
    if (!subagentsSame) {
      const subagentsBySession = { ...s.subagentsBySession };
      if (cleanSubagents) {
        subagentsBySession[sessionId] = interrupted
          ? cleanSubagents.map((a) =>
              a.status === "running" ? { ...a, status: "killed" as const } : a,
            )
          : cleanSubagents;
      } else {
        delete subagentsBySession[sessionId];
      }
      patch.subagentsBySession = subagentsBySession;
    }
    if (!planSame) {
      const planBySession = { ...s.planBySession };
      if (planDraft && planDraft.phase !== "cleared" && planDraft.plan) {
        planBySession[sessionId] = planDraft as PlanDraft;
      } else {
        delete planBySession[sessionId];
      }
      patch.planBySession = planBySession;
    }
    return patch;
  });
}

/** Hydrate the per-turn modified-files card from the session row. The card is
 *  persisted so it survives a session reopen. An absent/empty turnFiles on the
 *  row is cleared so switching FROM a session with a card TO one without
 *  doesn't leave the old card up. Mirrors hydrateCapsule's pattern. */
function hydrateTurnFiles(
  set: (partial: Partial<SessionState> | ((s: SessionState) => Partial<SessionState>)) => void,
  get: () => SessionState,
  sessionId: string,
): void {
  const sess = findSession(get().sessionsByProject, get().archivedSessionsByProject, get().pinnedSessions, get().streamSessions, sessionId, get().orchWorkersById);
  const turnFiles = sess?.turnFiles ?? null;
  set((s) => {
    const hasValue = !!(turnFiles && Array.isArray(turnFiles) && turnFiles.length > 0);
    const hadValue = sessionId in s.turnFilesBySession;
    // Skip the write when the cached row's value is already the reference we
    // have, or both sides are empty — otherwise re-switching to an
    // already-loaded tab clones the map and trips a subscriber re-render for
    // nothing. Mirrors hydrateContextSnapshot's prev===snapshot guard.
    if (hasValue ? s.turnFilesBySession[sessionId] === turnFiles : !hadValue) return {};
    const next = { ...s.turnFilesBySession };
    if (turnFiles && Array.isArray(turnFiles) && turnFiles.length > 0) {
      next[sessionId] = turnFiles;
    } else {
      delete next[sessionId];
    }
    return { turnFilesBySession: next };
  });
}

/** Hydrate the per-session bookmark list from the session row. Persisted on
 *  the row so the capsule segment + timeline markers survive a reopen. An
 *  absent/empty list on the row clears the bucket so switching sessions
 *  doesn't leave the previous thread's bookmarks up. Mirrors
 *  hydrateTurnFiles's pattern (including the reference-equality guard). */
function hydrateBookmarks(
  set: (partial: Partial<SessionState> | ((s: SessionState) => Partial<SessionState>)) => void,
  get: () => SessionState,
  sessionId: string,
): void {
  const sess = findSession(get().sessionsByProject, get().archivedSessionsByProject, get().pinnedSessions, get().streamSessions, sessionId, get().orchWorkersById);
  const bookmarks = sess?.bookmarks ?? null;
  set((s) => {
    const hasValue = !!(bookmarks && Array.isArray(bookmarks) && bookmarks.length > 0);
    const hadValue = sessionId in s.bookmarksBySession;
    // Same skip-write guard as hydrateTurnFiles: avoid cloning the map (and
    // tripping subscribers) when nothing actually changed.
    if (hasValue ? s.bookmarksBySession[sessionId] === bookmarks : !hadValue) return {};
    const next = { ...s.bookmarksBySession };
    if (bookmarks && Array.isArray(bookmarks) && bookmarks.length > 0) {
      next[sessionId] = bookmarks;
    } else {
      delete next[sessionId];
    }
    return { bookmarksBySession: next };
  });
}

/** Hydrate the per-session subagent transcripts from the session row (the
 *  side-panel subagent viewer's data source). Persisted by main after every
 *  transcript update; absent/empty on the row clears the bucket so switching
 *  sessions doesn't leave the previous thread's transcripts up. Mirrors
 *  hydrateBookmarks's pattern (including the reference-equality guard). */
function hydrateSubagentTranscripts(
  set: (partial: Partial<SessionState> | ((s: SessionState) => Partial<SessionState>)) => void,
  get: () => SessionState,
  sessionId: string,
): void {
  const sess = findSession(get().sessionsByProject, get().archivedSessionsByProject, get().pinnedSessions, get().streamSessions, sessionId, get().orchWorkersById);
  const transcripts = sess?.subagentTranscripts ?? null;
  set((s) => {
    // A running turn owns the transcripts — its event stream is fresher than
    // the cached row (which predates the turn); hydrating from it would
    // clobber live subagent content. turn.done's row-patch syncs the final
    // state; only an at-rest session hydrates from the row.
    if (s.runningBySession[sessionId] === true) return {};
    const hasValue = !!(transcripts && Object.keys(transcripts).length > 0);
    const hadValue = sessionId in s.subagentTranscriptsBySession;
    if (hasValue ? s.subagentTranscriptsBySession[sessionId] === transcripts : !hadValue) return {};
    const next = { ...s.subagentTranscriptsBySession };
    if (hasValue) next[sessionId] = transcripts;
    else delete next[sessionId];
    return { subagentTranscriptsBySession: next };
  });
}

/** Patch ONLY the bookmarks field on the cached session row(s), keeping the
 *  caller's array reference so a follow-up hydrateBookmarks hits its
 *  reference-equality guard and skips the write. Unlike
 *  applySessionPinnedState this must NOT re-sort or move the row — a bookmark
 *  write must not re-order the session list. No-op when no cache holds the
 *  row (e.g. a side chat, which the caches don't track). */
function patchSessionRowBookmarks(
  s: SessionState,
  sessionId: string,
  projectId: string,
  bookmarks: SessionBookmark[],
): Partial<SessionState> {
  const patch: Partial<SessionState> = {};
  const mapRow = (x: Session) => (x.id === sessionId ? { ...x, bookmarks } : x);
  const activeList = s.sessionsByProject[projectId];
  if (activeList?.some((x) => x.id === sessionId)) {
    patch.sessionsByProject = { ...s.sessionsByProject, [projectId]: activeList.map(mapRow) };
  }
  const archivedList = s.archivedSessionsByProject[projectId];
  if (archivedList?.some((x) => x.id === sessionId)) {
    patch.archivedSessionsByProject = {
      ...s.archivedSessionsByProject,
      [projectId]: archivedList.map(mapRow),
    };
  }
  if (s.pinnedSessions.some((x) => x.id === sessionId)) {
    patch.pinnedSessions = s.pinnedSessions.map(mapRow);
  }
  return patch;
}

/** Hydrate the per-turn usage history from the session row. The history is
 *  persisted at each turn-end (main process), so it survives restart. Absent
 *  history on the row is cleared so switching FROM a session with history TO
 *  one without doesn't leave the previous thread's rows up. */
function hydrateUsageHistory(
  set: (partial: Partial<SessionState> | ((s: SessionState) => Partial<SessionState>)) => void,
  get: () => SessionState,
  sessionId: string,
): void {
  const sess = findSession(get().sessionsByProject, get().archivedSessionsByProject, get().pinnedSessions, get().streamSessions, sessionId, get().orchWorkersById);
  const history = sess?.usageHistory ?? null;
  set((s) => {
    const hasValue = !!(history && Array.isArray(history) && history.length > 0);
    const hadValue = sessionId in s.usageHistoryBySession;
    // Skip the write when the cached row's history is already the reference we
    // have, or both sides are empty — otherwise re-switching to an
    // already-loaded tab clones the map and trips a subscriber re-render.
    if (hasValue ? s.usageHistoryBySession[sessionId] === history : !hadValue) return {};
    // Defensive: a live bucket can be AHEAD of the row cache — the turn.done
    // append mirrors into the row, but that mirror is best-effort (archived
    // rows aren't patched; any future append path that misses it would
    // regress the same way). Hydration reads the ROW; it must never shrink a
    // bucket that holds strictly more records than the row knows about.
    const live = s.usageHistoryBySession[sessionId];
    if (live && live.length > (history?.length ?? 0)) return {};
    const next = { ...s.usageHistoryBySession };
    if (history && Array.isArray(history) && history.length > 0) {
      next[sessionId] = history;
    } else {
      delete next[sessionId];
    }
    return { usageHistoryBySession: next };
  });
}

/** Hydrate all 6 per-session row slices (contextSnapshot / capsule / turnFiles /
 *  usageHistory / bookmarks / subagentTranscripts) in a SINGLE `findSession`
 *  lookup and a SINGLE Zustand `set()` commit, skipping writes when every slice
 *  already matches by reference. */
function hydrateAllSessionSlices(
  set: (partial: Partial<SessionState> | ((s: SessionState) => Partial<SessionState>)) => void,
  get: () => SessionState,
  sessionId: string,
): void {
  const cur = get();
  const sess = findSession(
    cur.sessionsByProject,
    cur.archivedSessionsByProject,
    cur.pinnedSessions,
    cur.streamSessions,
    sessionId,
    cur.orchWorkersById,
  );
  const snapshot = sess?.contextSnapshot;
  const todos = sess?.todos ?? null;
  const subagents = sess?.subagents ?? null;
  const planDraft = sess?.planDraft ?? null;
  const turnFiles = sess?.turnFiles ?? null;
  const history = sess?.usageHistory ?? null;
  const bookmarks = sess?.bookmarks ?? null;
  const transcripts = sess?.subagentTranscripts ?? null;

  set((s) => {
    const patch: Partial<SessionState> = {};
    let changed = false;

    // 1. contextSnapshot
    if (snapshot && isValidSnapshot(snapshot)) {
      const prevSnap = s.contextSnapshotBySession[sessionId];
      if (prevSnap !== snapshot && !(prevSnap && isValidSnapshot(prevSnap))) {
        patch.contextSnapshotBySession = { ...s.contextSnapshotBySession, [sessionId]: snapshot };
        changed = true;
      }
    }

    // 2. capsule (todos / subagents / planDraft)
    const cleanSubagents =
      subagents && Array.isArray(subagents) && subagents.length > 0
        ? sanitizeSubagentRoster(subagents)
        : null;
    const running = s.runningBySession[sessionId] === true;
    const hasTodos = !!(todos && Array.isArray(todos) && todos.length > 0);
    const hasSubagents = !!cleanSubagents;
    const hasPlan = !!(planDraft && planDraft.phase !== "cleared" && planDraft.plan);
    const interrupted = !!s.interruptedBySession[sessionId];

    const todosSame = running
      ? sessionId in s.todosBySession || !hasTodos
      : hasTodos
        ? s.todosBySession[sessionId] === todos
        : !(sessionId in s.todosBySession);
    const subagentsSame = running
      ? true
      : interrupted
        ? false
        : hasSubagents
          ? s.subagentsBySession[sessionId] === cleanSubagents
          : !(sessionId in s.subagentsBySession);
    const planSame = running
      ? sessionId in s.planBySession || !hasPlan
      : hasPlan
        ? s.planBySession[sessionId] === planDraft
        : !(sessionId in s.planBySession);

    if (!todosSame) {
      const todosBySession = { ...s.todosBySession };
      if (hasTodos) todosBySession[sessionId] = todos as TodoItem[];
      else delete todosBySession[sessionId];
      patch.todosBySession = todosBySession;
      changed = true;
    }
    if (!subagentsSame) {
      const subagentsBySession = { ...s.subagentsBySession };
      if (cleanSubagents) {
        subagentsBySession[sessionId] = interrupted
          ? cleanSubagents.map((a) =>
              a.status === "running" ? { ...a, status: "killed" as const } : a,
            )
          : cleanSubagents;
      } else {
        delete subagentsBySession[sessionId];
      }
      patch.subagentsBySession = subagentsBySession;
      changed = true;
    }
    if (!planSame) {
      const planBySession = { ...s.planBySession };
      if (planDraft && planDraft.phase !== "cleared" && planDraft.plan) {
        planBySession[sessionId] = planDraft as PlanDraft;
      } else {
        delete planBySession[sessionId];
      }
      patch.planBySession = planBySession;
      changed = true;
    }

    // 3. turnFiles
    const hasTurnFiles = !!(turnFiles && Array.isArray(turnFiles) && turnFiles.length > 0);
    const hadTurnFiles = sessionId in s.turnFilesBySession;
    if (!(hasTurnFiles ? s.turnFilesBySession[sessionId] === turnFiles : !hadTurnFiles)) {
      const next = { ...s.turnFilesBySession };
      if (hasTurnFiles) next[sessionId] = turnFiles!;
      else delete next[sessionId];
      patch.turnFilesBySession = next;
      changed = true;
    }

    // 4. usageHistory
    const hasHistory = !!(history && Array.isArray(history) && history.length > 0);
    const hadHistory = sessionId in s.usageHistoryBySession;
    if (!(hasHistory ? s.usageHistoryBySession[sessionId] === history : !hadHistory)) {
      const live = s.usageHistoryBySession[sessionId];
      if (!(live && live.length > (history?.length ?? 0))) {
        const next = { ...s.usageHistoryBySession };
        if (hasHistory) next[sessionId] = history!;
        else delete next[sessionId];
        patch.usageHistoryBySession = next;
        changed = true;
      }
    }

    // 5. bookmarks
    const hasBookmarks = !!(bookmarks && Array.isArray(bookmarks) && bookmarks.length > 0);
    const hadBookmarks = sessionId in s.bookmarksBySession;
    if (!(hasBookmarks ? s.bookmarksBySession[sessionId] === bookmarks : !hadBookmarks)) {
      const next = { ...s.bookmarksBySession };
      if (hasBookmarks) next[sessionId] = bookmarks!;
      else delete next[sessionId];
      patch.bookmarksBySession = next;
      changed = true;
    }

    // 6. subagentTranscripts
    if (!running) {
      const hasTranscripts = !!(transcripts && Object.keys(transcripts).length > 0);
      const hadTranscripts = sessionId in s.subagentTranscriptsBySession;
      if (!(hasTranscripts ? s.subagentTranscriptsBySession[sessionId] === transcripts : !hadTranscripts)) {
        const next = { ...s.subagentTranscriptsBySession };
        if (hasTranscripts) next[sessionId] = transcripts!;
        else delete next[sessionId];
        patch.subagentTranscriptsBySession = next;
        changed = true;
      }
    }

    return changed ? patch : {};
  });
}

/* ──────────────── Plan block helpers (inline plan in the message stream) ────────────────
 *
 * The plan is rendered as a `kind: "plan"` block attached to the CURRENT
 * turn's trailing assistant message, rather than a session-global footer card.
 * This keeps each turn's plan frozen in its place in history — different turns
 * produce different plans, none overwriting another.
 *
 * All four plan-aware code paths (plan.update, plan.approval_request,
 * turn.done, submitPlanApproval) funnel through `upsertLivePlanBlock` /
 * `freezeOrPrunePlanBlocks` so the message-array surgery stays in one place.
 */

/** Find the index of the trailing assistant message of the currently-open
 *  turn (the LAST assistant message whose turnMeta has no endedAt), or -1 if
 *  no open-turn assistant message exists. Used to locate where the live plan
 *  block should be attached / removed.
 *
 *  NOTE: only a turn's OPENER carries turnMeta, so this actually resolves to
 *  the opener — the right anchor for plan/turn-files cards (the render layer
 *  re-pins those footers to the turn's end regardless of host message). For
 *  append-order-sensitive content (tool_use fallback) use
 *  {@link findOpenTurnLastAssistant} instead, which returns the turn's
 *  chronologically-LAST assistant message. */
/** Whether the current turn (messages after the last user prompt) already has
 *  an assistant opener carrying turnMeta. Prevents stamping a second turnMeta
 *  (which would split one turn into duplicate task headers). */
function currentTurnHasOpener(messages: readonly ChatMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") return false;
    // Only an OPEN (not-yet-ended) opener counts as the current turn's opener.
    // Once a prior turn finishes (`endedAt !== undefined`), a subsequent
    // system-triggered turn (e.g. Bot worker-completion wakeup with no user row
    // in between) must open a brand-new turn with its own fresh `turnMeta`.
    if (m.role === "assistant" && m.turnMeta) return m.turnMeta.endedAt === undefined;
  }
  return false;
}

function findOpenTurnTrailingAssistant(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === "assistant" && m.turnMeta && m.turnMeta.endedAt === undefined) {
      return i;
    }
  }
  return -1;
}

/** Find the chronologically-LAST assistant message of the currently-open
 *  turn, or -1 if the turn has no assistant messages yet. Only the opener
 *  carries turnMeta (later messages of the same turn don't), so this walks
 *  forward from the opener to the end of the list — appending here keeps the
 *  flattened message timeline in ARRIVAL order. The tool.use fallback MUST
 *  use this, not the opener: appending a tool to the opener while later
 *  narration messages exist places the tool BEFORE text that had already
 *  streamed, and the renderer's completed-turn split ("everything up to the
 *  last tool call is process") then misclassifies that narration as the
 *  final reply — the "process data leaks below the panel" bug. */
function findOpenTurnLastAssistant(messages: ChatMessage[]): number {
  const openerIdx = findOpenTurnTrailingAssistant(messages);
  if (openerIdx === -1) return -1;
  for (let i = messages.length - 1; i > openerIdx; i--) {
    const m = messages[i];
    if (m && m.role === "assistant") return i;
  }
  return openerIdx;
}

/** The planId used for the single "live" plan block within the current turn.
 *  There is at most one live plan per turn at a time (the model calls
 *  EnterPlanMode once, drafts, then ExitPlanMode). Frozen historical blocks
 *  retain this same id — it only needs to be unique within a message, and a
 *  frozen turn's trailing assistant message carries at most one plan block. */
const LIVE_PLAN_ID = "current";

/** Upsert (or remove) the live plan block on the current turn's trailing
 *  assistant message. Used while the turn is streaming:
 *  - phase "cleared" → remove any live plan block (plan mode exited / denied).
 *  - empty plan text → same as cleared: the EnterPlanMode placeholder has no
 *    content yet, and a blank plan card is noise — only once real plan text
 *    exists does the card appear (see the guard below).
 *  - otherwise → insert-or-replace the live plan block with the given text /
 *    phase / hasApproval.
 *
 *  If the current turn has no assistant message yet (plan.update often
 *  arrives before any text/tool block), a new trailing assistant message is
 *  created and stamped with the current turn's `turnMeta` — mirroring the
 *  tool.use branch's "new turn" detection so we don't double-open a turn.
 *
 *  Returns the new messages array; pure (no store mutation). */
function upsertLivePlanBlock(
  messages: ChatMessage[],
  plan: string,
  phase: PlanUpdateEvent["phase"],
  hasApproval: boolean,
  /** Send-time anchor (runningTurnStartedAt) to stamp on a newly-opened
   *  turn's turnMeta, so the real row continues the synthesized pendingTurn
   *  row's timing seamlessly. Omitted on the cleared-phase path. */
  startedAtAnchor?: number,
  /** Send-time model anchor (runningTurnModelBySession) stamped alongside the
   *  timing, so a plan-first turn still records which model ran it. */
  modelAnchor?: string,
): ChatMessage[] {
  if (phase === "cleared") {
    // Remove any live plan block from the current turn's trailing assistant
    // message. Frozen blocks (on closed turns) are untouched.
    return removeLivePlanBlock(messages);
  }
  // No real plan content yet — EnterPlanMode emits a placeholder `plan: ""`
  // in phase "drafting", and an empty plan card (0 字 / "计划为空") is noise.
  // The plan panel only appears once the model has actually produced plan
  // text: the final payload arrives on ExitPlanMode ("ready") and the
  // approval_request re-syncs it. So treat an empty draft like "cleared":
  // drop any live block instead of rendering a blank card.
  if (plan.trim().length === 0) {
    return removeLivePlanBlock(messages);
  }
  const block: Block = {
    kind: "plan",
    planId: LIVE_PLAN_ID,
    plan,
    phase,
    hasApproval,
  };
  let next = messages;
  const targetIndex = findOpenTurnTrailingAssistant(next);
  if (targetIndex === -1) {
    // No open-turn assistant message exists yet. Only open a new turn if the
    // current turn (since the last user message) doesn't already have an opener.
    const isNewTurn = !currentTurnHasOpener(next);
    const msg: ChatMessage = {
      id: `plan_${Date.now()}`,
      sessionId: "",
      role: "assistant",
      blocks: [block],
      createdAt: Date.now(),
      // Prefer the send-time anchor so timing is continuous with the
      // synthesized pendingTurn row; fall back to now if none was passed.
      ...(isNewTurn
        ? { turnMeta: { startedAt: startedAtAnchor ?? Date.now(), model: modelAnchor } }
        : {}),
    };
    next = [...next, msg];
    // A new plan-mode turn is opening → demote any prior latest turn-files
    // card to read-only (mirrors upsertLiveTurnFilesBlock's new-turn branch).
    if (isNewTurn) next = demotePreviousLatestTurnFiles(next);
    return next;
  }
  const target = next[targetIndex];
  const existingIdx = target.blocks.findIndex(
    (b) => b.kind === "plan" && b.planId === LIVE_PLAN_ID,
  );
  let blocks: Block[];
  if (existingIdx >= 0) {
    blocks = target.blocks.map((b, i) => (i === existingIdx ? block : b));
  } else {
    // Insert the plan block BEFORE any existing turn-files block so the plan
    // card always renders above the "本轮修改文件" card in the stream,
    // regardless of event arrival order (turn.files can land first when a
    // plan.update arrives after turn.done in edge cases).
    const turnFilesIdx = target.blocks.findIndex((b) => b.kind === "turn-files");
    if (turnFilesIdx >= 0) {
      blocks = [
        ...target.blocks.slice(0, turnFilesIdx),
        block,
        ...target.blocks.slice(turnFilesIdx),
      ];
    } else {
      blocks = [...target.blocks, block];
    }
  }
  next = next.map((m, i) => (i === targetIndex ? { ...m, blocks } : m));
  return next;
}

/** Remove the live plan block from the current turn's trailing assistant
 *  message. Drops the assistant message too if it would end up empty (no
 *  other blocks), so a plan-only message doesn't linger as a blank row. */
function removeLivePlanBlock(messages: ChatMessage[]): ChatMessage[] {
  let next = messages;
  const targetIndex = findOpenTurnTrailingAssistant(next);
  if (targetIndex === -1) return next;
  const target = next[targetIndex];
  const filtered = target.blocks.filter(
    (b) => !(b.kind === "plan" && b.planId === LIVE_PLAN_ID),
  );
  if (filtered.length === target.blocks.length) return next; // nothing to remove
  if (filtered.length === 0) {
    // Drop the now-empty assistant message entirely.
    next = next.filter((_, i) => i !== targetIndex);
  } else {
    next = next.map((m, i) => (i === targetIndex ? { ...m, blocks: filtered } : m));
  }
  return next;
}

/** Called from turn.done: freeze or prune plan blocks on the JUST-cLOSED turn.
 *  The closing turn's assistant messages were just stamped with endedAt, so we
 *  can't use the "open turn" heuristic — we key off messages whose turnMeta
 *  endedAt matches `endedAt`.
 *
 *  - A plan block with phase "ready" and non-empty text is KEPT (frozen as a
 *    historical card) — the user approved this plan; it stays in the stream.
 *  - Any other plan block (drafting / cleared / empty) is REMOVED — these are
 *    in-progress or rejected drafts that shouldn't leave a trace.
 *  - An assistant message left with zero blocks after pruning is dropped. */
function freezeOrPrunePlanBlocks(messages: ChatMessage[], endedAt: number): ChatMessage[] {
  let next = messages.map((m) => {
    if (!m.turnMeta || m.turnMeta.endedAt !== endedAt) return m;
    if (!m.blocks.some((b) => b.kind === "plan")) return m;
    const kept = m.blocks.filter((b) => {
      if (b.kind !== "plan") return true;
      return b.phase === "ready" && b.plan.trim().length > 0;
    });
    return { ...m, blocks: kept };
  });
  // Drop any assistant messages that became empty (a plan-only message whose
  // plan was pruned). Keep user / non-empty messages untouched.
  next = next.filter(
    (m) => m.role !== "assistant" || m.blocks.length > 0,
  );
  return next;
}

/* ──────────────── Turn-files block helpers (inline "本轮修改" card) ────────────────
 *
 * Mirrors the plan-block pattern: the per-turn modified-files card renders as
 * a `kind: "turn-files"` block attached to its turn's trailing assistant
 * message, frozen in place when the turn ends. Each turn that touched files
 * keeps its own card in history — new turns add new cards, old cards are
 * never deleted (only demoted to read-only once a newer turn supersedes them
 * as "the latest rewindable turn").
 *
 * Only the LATEST turn's card is rewindable (`isLatestTurn === true`); the
 * rewind itself still goes through the in-memory FileSnapshot (cleared per
 * turn), so older turns are display-only snapshots. Historical cards persist
 * to the messages table via the normal blocks round-trip (toRecords /
 * fromRecords) — no DB schema change.
 */

/** The filesId used for the single "live" turn-files block within the current
 *  turn. Same rationale as LIVE_PLAN_ID: at most one live block per turn. */
const LIVE_FILES_ID = "current";

/** Upsert the live turn-files block on the current turn's trailing assistant
 *  message. Called from the turn.files handler.
 *
 *  Attach target resolution (in priority order):
 *  1. The trailing assistant message of the currently-OPEN turn (turnMeta with
 *     no endedAt) - the normal end-of-turn case: flushFinal emits turn.files
 *     BEFORE its turn.done, so the turn is still open when the card lands.
 *  2. The most recent assistant message - the interrupted-turn case. After a
 *     user stop, interrupt() stamps endedAt on every open turn locally, and
 *     the aborted turn's flushFinal (running while the SDK generator unwinds)
 *     emits its turn.files only afterwards - the turn is closed by then and
 *     (1) finds nothing. The file list still belongs to that just-stopped
 *     turn, so we attach it to the most recent assistant message WITHOUT
 *     opening a new turn. Opening a new turn here would spawn a phantom
 *     "开始 · 用时 <1s" stat row that never finalizes.
 *  3. A brand-new assistant message (no turnMeta) - defensive fallback when no
 *     assistant message exists at all.
 *
 *  In every case the block becomes the latest rewindable card
 *  (isLatestTurn=true) and every other turn's card is demoted to read-only.
 *
 *  Returns the new messages array; pure (no store mutation). */
function upsertLiveTurnFilesBlock(messages: ChatMessage[], files: TurnFileEntry[]): ChatMessage[] {
  // Defensive mirror of FileSnapshot.freeze's net-zero filter: entries with
  // no actual change are pure noise on the card, and filtering them at RENDER
  // time instead would break the path-set equality the `turn.rewound` matcher
  // relies on (card files vs echoed targetFiles). No-op for events emitted by
  // the fixed freeze(); keeps the card honest for any other source.
  const visible = files.filter((f) => f.adds > 0 || f.dels > 0);
  if (visible.length === 0) return messages;
  const block: Block = {
    kind: "turn-files",
    filesId: LIVE_FILES_ID,
    files: visible,
    isLatestTurn: true,
  };
  let next = messages;
  let targetIndex = findOpenTurnTrailingAssistant(next);
  if (targetIndex === -1) {
    // Normal end-of-turn arrival finds the turn still open (flushFinal emits
    // turn.files BEFORE its turn.done). Reaching here means the turn was
    // closed locally already - the interrupted-turn path, where interrupt()
    // stamped endedAt on every open turn while the aborted turn's
    // flushFinal() was still unwinding. The file list still belongs to THAT
    // turn, so fall back to the most recent assistant message and attach the
    // block there - WITHOUT opening a new turn (a phantom "开始 · 用时" stat
    // row would never finalize).
    for (let i = next.length - 1; i >= 0; i--) {
      const m = next[i];
      if (m && m.role === "assistant") {
        targetIndex = i;
        break;
      }
    }
  }
  if (targetIndex === -1) {
    // Truly no assistant message at all (shouldn't happen for a turn that
    // touched files, but stay defensive): create one WITHOUT a turnMeta so we
    // don't spawn a phantom "开始 · 用时" stat row for an already-ended turn.
    const msg: ChatMessage = {
      id: `files_${Date.now()}`,
      sessionId: "",
      role: "assistant",
      blocks: [block],
      createdAt: Date.now(),
    };
    next = [...next, msg];
    next = demotePreviousLatestTurnFiles(next);
    return next;
  }
  const target = next[targetIndex];
  const existingIdx = target.blocks.findIndex(
    (b) => b.kind === "turn-files" && b.filesId === LIVE_FILES_ID,
  );
  let blocks: Block[];
  if (existingIdx >= 0) {
    blocks = target.blocks.map((b, i) => (i === existingIdx ? block : b));
  } else {
    // Always insert the turn-files block at the VERY END of the blocks array
    // so the "本轮修改了 N 个文件" card renders below all text/plan content.
    blocks = [...target.blocks, block];
  }
  next = next.map((m, i) => (i === targetIndex ? { ...m, blocks } : m));
  // This turn's card is now the latest → demote every OTHER turn's card to
  // read-only. (Without this, a brief window between turn.files and turn.done
  // would show two cards with the rewind button: the previous turn's frozen
  // card and this turn's new one.) The current turn's block stays true because
  // demotePreviousLatestTurnFiles runs BEFORE we re-stamped it above — but to
  // be safe we re-stamp the target's own block as true after demoting.
  next = demotePreviousLatestTurnFiles(next);
  next = next.map((m, i) => {
    if (i !== targetIndex) return m;
    if (!m.blocks.some((b) => b.kind === "turn-files")) return m;
    return {
      ...m,
      blocks: m.blocks.map((b) =>
        b.kind === "turn-files" ? { ...b, isLatestTurn: true } : b,
      ),
    };
  });
  return next;
}

/** Append a `compact-summary` block to the current turn's trailing assistant
 *  message. If no open-turn assistant message exists yet (compact_boundary
 *  arrives before any model text), create one WITH a turnMeta so it opens a
 *  proper turn in the stream - mirroring how tool.use creates a turn opener.
 *  Without the turnMeta the card would either attach to the PREVIOUS turn's
 *  message (wrong position) or float as an orphan (no stat row). */
function appendCompactSummaryBlock(
  messages: ChatMessage[],
  block: Block,
  startedAt: number,
  /** Send-time model anchor (see upsertLivePlanBlock.modelAnchor). */
  model?: string,
): ChatMessage[] {
  // Look for an OPEN turn's trailing assistant message (turnMeta present,
  // endedAt undefined = turn.done hasn't landed). If the current turn already
  // has an opener (e.g. closed early), append to its last assistant message
  // without stamping a duplicate turnMeta.
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === "assistant" && m.turnMeta && m.turnMeta.endedAt === undefined) {
      const next = messages.slice();
      next[i] = { ...m, blocks: [...m.blocks, block] };
      return next;
    }
  }
  const hasOpener = currentTurnHasOpener(messages);
  const opener: ChatMessage = {
    id: `compact_${Date.now()}`,
    sessionId: "",
    role: "assistant",
    blocks: [block],
    createdAt: Date.now(),
    ...(hasOpener ? {} : { turnMeta: { startedAt, model } }),
  };
  return [...messages, opener];
}

/** Demote EVERY turn-files block's `isLatestTurn` to false. Called when a new
 *  turn opens (the previous "latest" card is no longer the latest — only the
 *  most recent completed turn is rewindable). The new turn's own card, once it
 *  arrives via turn.files, sets isLatestTurn=true on insert. */
function demotePreviousLatestTurnFiles(messages: ChatMessage[]): ChatMessage[] {
  let changed = false;
  const next = messages.map((m) => {
    if (!m.blocks.some((b) => b.kind === "turn-files" && b.isLatestTurn)) return m;
    changed = true;
    return {
      ...m,
      blocks: m.blocks.map((b) =>
        b.kind === "turn-files" && b.isLatestTurn ? { ...b, isLatestTurn: false } : b,
      ),
    };
  });
  return changed ? next : messages;
}

/** The rewind card the user just clicked, pinned at click time by the
 *  `rewindTurn` action. Path-set equality alone cannot identify a
 *  `turn-files` card — rounds 1/2/3 may all have touched the same file, and
 *  the legacy scan marked EVERY matching card `rewound` when the user
 *  rewound only one (rewind round 3 of "write → edit → edit hello.py" used
 *  to also dim rounds 1/2). The `turn.rewound` handler consumes the marker
 *  (same session only) and falls back to the legacy path-set scan when it
 *  is absent (rewind started by another client) or stale (its message no
 *  longer holds a matching block). */
let pendingRewind: { sessionId: string; messageId: string } | null = null;

/** Locate the message holding the turn-files block the user is rewinding.
 *  Pass 1 matches by REFERENCE: the card's `files` prop IS the store
 *  block's array (React forwards it unchanged), so identity pins the
 *  message exactly. Pass 2 falls back to deep equality for any block
 *  rebuilt between render and click — entries include the `before`
 *  content, which differs between turns except in the pathological case
 *  of byte-identical pre-turn content AND identical change shape (there
 *  the last match wins as the least-surprising tiebreak). Never matches
 *  already-rewound blocks: the clicked card's button is hidden then. */
function findRewindTargetBlock(
  messages: ChatMessage[],
  files: TurnFileEntry[],
): { messageId: string; isLatestTurn: boolean } | null {
  const deepEqualFiles = (a: TurnFileEntry[], b: TurnFileEntry[]) =>
    a.length === b.length &&
    a.every((ea, i) => {
      const eb = b[i];
      return (
        eb !== undefined &&
        ea.filePath === eb.filePath &&
        ea.kind === eb.kind &&
        ea.adds === eb.adds &&
        ea.dels === eb.dels &&
        ea.before === eb.before
      );
    });
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.kind === "turn-files" && !b.rewound && b.files === files) {
        return { messageId: m.id, isLatestTurn: !!b.isLatestTurn };
      }
    }
  }
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.kind === "turn-files" && !b.rewound && deepEqualFiles(b.files, files)) {
        return { messageId: m.id, isLatestTurn: !!b.isLatestTurn };
      }
    }
  }
  return null;
}

/** Called from turn.done: finalize the just-closed turn's turn-files block.
 *  The block is already attached (turn.files arrived just before turn.done);
 *  here we only need to ensure it's marked isLatestTurn=true (it IS the latest
 *  completed turn now) and demote all earlier turns' cards to read-only.
 *
 *  Unlike plan blocks, turn-files blocks are NEVER pruned — every turn that
 *  touched files keeps its card in history. (Empty turns never produced a
 *  block in the first place, so there's nothing to clean up.) Keyed off
 *  endedAt so we only touch THIS turn's messages. */
function freezeLatestTurnFilesBlock(messages: ChatMessage[], endedAt: number): ChatMessage[] {
  // First demote all older turn-files cards to read-only.
  let next = demotePreviousLatestTurnFiles(messages);
  // Then mark this turn's turn-files block(s) as the latest (rewindable).
  // There is at most one live block per turn; a turn's assistant messages all
  // share the same endedAt stamp, so keying off endedAt catches them all.
  next = next.map((m) => {
    if (!m.turnMeta || m.turnMeta.endedAt !== endedAt) return m;
    if (!m.blocks.some((b) => b.kind === "turn-files")) return m;
    return {
      ...m,
      blocks: m.blocks.map((b) =>
        b.kind === "turn-files" ? { ...b, isLatestTurn: true } : b,
      ),
    };
  });
  return next;
}

/* ──────────────── Delta buffer (performance: batch text.delta per rAF) ────────────────
 *
 * Each `text.delta` / `thinking` event from the stream triggers a full `setState`
 * that rebuilds the messages array. During a long output this can happen thousands
 * of times per second. The buffer accumulates raw deltas and flushes them on a
 * `requestAnimationFrame` boundary (~60 Hz), collapsing many single-character
 * deltas into one `setState` per frame.
 *
 * Terminal events (turn.done, error) force an immediate flush so no content is
 * lost before the turn closes. The buffer is module-scoped, *not* inside the
 * Zustand store, so it doesn't trigger React re-renders on accumulation.
 */

type DeltaSeg = { k: "text" | "thinking"; text: string };

type DeltaEntry = {
  sessionId: string;
  messageId: string;
  /** Content segments in TRUE arrival order. A flush window routinely
   *  straddles a text↔thinking boundary (the bridge's <think> segmenter
   *  interleaves the two every few chunks) — the segments must then apply in
   *  stream order. The old two-slot shape (`text` + `thinking` strings,
   *  always applied text-first) swapped the blocks across the boundary:
   *  prose landed before the reasoning that preceded it. */
  segs: DeltaSeg[];
};

/** Append one delta to an entry, preserving order: consecutive chunks of the
 *  same kind merge into the trailing segment; a kind switch opens a new one. */
function appendDelta(entry: DeltaEntry, k: "text" | "thinking", text: string): void {
  if (!text) return;
  const last = entry.segs[entry.segs.length - 1];
  if (last && last.k === k) last.text += text;
  else entry.segs.push({ k, text });
}

const deltaBuf = new Map<string, DeltaEntry>();

/* ─── Live generation-rate tracking (tokens/s estimate) ───
 *
 * The API never reports token counts while a message streams (Anthropic's
 * `message_delta` carries usage only at message END), so the live "12.5 tok/s"
 * readout is estimated from streamed text/thinking deltas plus lightweight
 * `stream.activity` heartbeats for non-rendered output (tool-call JSON args).
 *
 * Uses a sliding-window tracker (`@contracts/streamRate`):
 *  - The burst's anchor (first delta) establishes the time origin without
 *    entering the numerator, preventing buffered initial chunks from inflating
 *    early readings.
 *  - A 4s sliding window surfaces mid-turn slowdowns/speedups promptly instead
 *    of freezing on a whole-burst cumulative average.
 *  - Gaps > STREAM_GAP_RESET_MS reset the burst so tool-execution idle time
 *    never dilutes active generation speed. */
export { STREAM_RATE_STALE_MS, type StreamRateSnapshot };

const streamRateTracker = new StreamRateTracker();
/** Sessions currently replaying historical in-flight turn events via
 *  `session.turnReplay` (mobile SSE reconnect). Deltas fed during synchronous
 *  replay are historical content, not live tokens, and must never pollute the
 *  rate window. */
const replayingTurnSessions = new Set<string>();

/** Feed one text/thinking delta into the session's rate tracker (pure math,
 *  no setState; the store publish happens at flush time). */
function noteStreamDelta(sessionId: string, text: string): void {
  if (replayingTurnSessions.has(sessionId)) return;
  streamRateTracker.noteText(sessionId, text);
}

/** Feed pre-estimated tokens from a `stream.activity` heartbeat (e.g.
 *  tool-call `input_json_delta` / `toolcall_delta`). */
function noteStreamTokens(sessionId: string, tokens: number): void {
  if (replayingTurnSessions.has(sessionId)) return;
  streamRateTracker.noteTokens(sessionId, tokens);
}

/** Compute the displayable sliding-window rate snapshot for a session, or null
 *  while the window is too short / token count too small to be meaningful. */
function streamRateSnapshot(sessionId: string): StreamRateSnapshot | null {
  return streamRateTracker.snapshot(sessionId);
}

/** Drop a session's rate accumulator (turn end / error / interrupt / replay /
 *  session start / session delete) — module-side companion to removing the
 *  store bucket entry. */
function clearStreamRate(sessionId: string): void {
  streamRateTracker.clear(sessionId);
}

/** Remove `sid` from `streamRateBySession` without cloning when absent. */
function omitStreamRate(
  map: Record<string, StreamRateSnapshot>,
  sid: string,
): Record<string, StreamRateSnapshot> {
  if (!map[sid]) return map;
  const next = { ...map };
  delete next[sid];
  return next;
}

/** Throttled publish (~4 Hz) of a single session's latest rate snapshot, used
 *  by `stream.activity` events which bypass `deltaBuf` / `flushDeltas`. */
function publishStreamRateNow(sid: string): void {
  const snap = streamRateSnapshot(sid);
  const prevSnap = useSessionStore.getState().streamRateBySession[sid];
  if (!snap) {
    if (!prevSnap) return;
    useSessionStore.setState((s) => {
      const next = omitStreamRate(s.streamRateBySession, sid);
      return next === s.streamRateBySession ? {} : { streamRateBySession: next };
    });
    return;
  }
  if (!prevSnap || snap.lastDeltaAt - prevSnap.lastDeltaAt >= STREAM_RATE_PUBLISH_INTERVAL_MS) {
    useSessionStore.setState((s) => ({
      streamRateBySession: { ...s.streamRateBySession, [sid]: snap },
    }));
  }
}

let flushScheduled = false;
let flushRafId: number | null = null;
let flushTimerId: ReturnType<typeof setTimeout> | null = null;
let lastDeltaFlushAt = 0;

/** Minimum interval between paced store commits (~60 Hz ceiling).
 *  14 ms keeps 60 Hz panels running smoothly at native 60 fps (~16.7 ms)
 *  while capping 120/144/240 Hz panels to ~48–60 Hz so high-refresh displays
 *  don't run 2–4× redundant React + Markdown passes per second. */
const PACED_MIN_FRAME_MS = 14;

function nowPerfMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function cancelScheduledDeltaFlush(): void {
  flushScheduled = false;
  if (flushRafId !== null && typeof cancelAnimationFrame !== "undefined") {
    cancelAnimationFrame(flushRafId);
  }
  flushRafId = null;
  if (flushTimerId !== null) {
    clearTimeout(flushTimerId);
    flushTimerId = null;
  }
}

/* ─── Smooth streaming flush scheduling ───
 *
 * Balance high throughput (batching within display frames) vs. responsiveness
 * (near-immediate when sparse).
 *
 * - Sparse deltas (>100ms interval): microtask for zero-latency first-character arrival.
 * - Continuous streaming: requestAnimationFrame capped at ~60 Hz with time-scaled
 *   pacing budget and syntax-boundary-aware slicing for silky, flicker-free output.
 */
const deltaArrivals: number[] = [];
const MAX_WINDOW = 5;

function avgIntervalMs(): number {
  if (deltaArrivals.length < 2) return 0;
  const min = deltaArrivals[0];
  const max = deltaArrivals[deltaArrivals.length - 1];
  return (max - min) / (deltaArrivals.length - 1);
}

function recordDeltaArrival(): void {
  const now = nowPerfMs();
  deltaArrivals.push(now);
  if (deltaArrivals.length > MAX_WINDOW) deltaArrivals.shift();
}

const MD_SYNTAX_CHAR = new Set(["*", "_", "`", "$", "~", "[", "]", "\\", ":"]);

/** Slice `text` at roughly `maxUnits` UTF-16 code units without splitting a
 *  surrogate pair (e.g. emoji) or bisecting short Markdown delimiter runs
 *  (`**`, `` ``` ``, `$$`, `::`), returning `[taken, rest]`. */
function sliceCodeUnitsSafe(text: string, maxUnits: number): [string, string] {
  if (text.length <= maxUnits) return [text, ""];
  let cut = maxUnits;

  // If the cut lands mid-run of repeated Markdown delimiter chars, consume up
  // to 4 extra units to avoid emitting a half-open token (e.g. lone `*` that
  // flashes raw before turning bold on the next frame).
  const prevCh = text[cut - 1];
  if (MD_SYNTAX_CHAR.has(prevCh)) {
    const limit = Math.min(text.length, cut + 4);
    while (cut < limit && MD_SYNTAX_CHAR.has(text[cut])) {
      cut += 1;
    }
  } else {
    // Prefer snapping cleanly to a newline right after `cut` (within +2 chars)
    // so paragraph / code-line boundaries land intact.
    const snapLimit = Math.min(text.length, cut + 2);
    for (let i = cut; i < snapLimit; i++) {
      if (text[i] === "\n") {
        cut = i + 1;
        break;
      }
    }
  }

  if (cut >= text.length) return [text, ""];
  const lastCode = text.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && cut < text.length) {
    cut += 1;
  }
  return [text.slice(0, cut), text.slice(cut)];
}

/** Time-scaled adaptive per-frame character budget for smooth pacing.
 *  - Tiny backlogs (<= 6 chars) drain in one shot instead of spinning 6 full
 *    React + Markdown commits for 1 char each.
 *  - Medium backlogs release >= 4 chars per ~16.7ms frame (~240 chars/s).
 *  - Large bursts scale proportionally with `dtMs` to catch up in ~100–160ms. */
function smoothPacingBudget(backlog: number, dtMs: number): number {
  if (backlog <= 6) return backlog;
  const scale = Math.min(3, Math.max(0.85, dtMs / 16.67));
  if (backlog <= 24) return Math.max(4, Math.round(4 * scale));
  return Math.max(6, Math.ceil((backlog / 6) * scale));
}

/** Take a paced slice from `entry.segs` for one display frame. Non-text
 *  segments (thinking) drain immediately so reasoning folds aren't slowed;
 *  text segments release up to the adaptive budget and leave any remainder. */
function takePacedSegments(segs: DeltaSeg[], dtMs: number): { emit: DeltaSeg[]; rest: DeltaSeg[] } {
  let textBacklog = 0;
  for (const seg of segs) {
    if (seg.k === "text") textBacklog += seg.text.length;
  }
  if (textBacklog === 0) return { emit: segs, rest: [] };

  let budget = smoothPacingBudget(textBacklog, dtMs);
  const emit: DeltaSeg[] = [];
  const rest: DeltaSeg[] = [];

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (budget <= 0) {
      rest.push(seg);
      continue;
    }
    if (seg.k !== "text") {
      emit.push(seg);
      continue;
    }
    if (seg.text.length <= budget) {
      emit.push(seg);
      budget -= seg.text.length;
    } else {
      const [head, tail] = sliceCodeUnitsSafe(seg.text, budget);
      if (head) emit.push({ k: "text", text: head });
      if (tail) rest.push({ k: "text", text: tail });
      budget = 0;
    }
  }
  return { emit, rest };
}

function scheduleNextPacedFrame(): void {
  if (flushScheduled) return;
  flushScheduled = true;
  if (typeof requestAnimationFrame !== "undefined") {
    flushRafId = requestAnimationFrame(() => {
      flushRafId = null;
      flushDeltas(false);
    });
  } else {
    flushTimerId = setTimeout(() => {
      flushTimerId = null;
      flushDeltas(false);
    }, 16);
  }
}

function scheduleDeltaFlush(): void {
  recordDeltaArrival();
  if (flushScheduled) return;
  flushScheduled = true;

  const avg = avgIntervalMs();
  if (avg > 100 && deltaArrivals.length >= 2) {
    // Sparse deltas: flush on next microtask (near-immediate).
    queueMicrotask(() => flushDeltas(false));
  } else {
    // Continuous streaming: natural rAF batching capped to ~60 Hz.
    if (typeof requestAnimationFrame !== "undefined") {
      flushRafId = requestAnimationFrame(() => {
        flushRafId = null;
        flushDeltas(false);
      });
    } else {
      flushTimerId = setTimeout(() => {
        flushTimerId = null;
        flushDeltas(false);
      }, 16);
    }
  }
}

function flushDeltas(drainAll = false, onlySessionId?: string): void {
  if (!onlySessionId) {
    flushScheduled = false;
    flushRafId = null;
    flushTimerId = null;
  }
  if (deltaBuf.size === 0) return;

  const now = nowPerfMs();
  if (!drainAll && !onlySessionId && lastDeltaFlushAt > 0 && now - lastDeltaFlushAt < PACED_MIN_FRAME_MS) {
    // High-refresh display (120/144/240 Hz): skip intermediate rAF ticks so
    // store commits stay capped at ~60 Hz without dropping 60 Hz frames.
    scheduleNextPacedFrame();
    return;
  }
  const dtMs = lastDeltaFlushAt > 0 ? Math.min(64, Math.max(14, now - lastDeltaFlushAt)) : 16.67;
  if (!onlySessionId) {
    lastDeltaFlushAt = now;
  }

  // Snapshot the target slice and remove it from deltaBuf atomically so new
  // deltas that arrive during this flush start a fresh accumulation rather
  // than being lost. When `onlySessionId` is provided (e.g. one session's
  // tool.use or turn.done), other sessions' buffered deltas stay intact on
  // their normal rAF cadence instead of breaking global batching.
  const rawEntries: Array<[string, DeltaEntry]> = [];
  if (onlySessionId) {
    for (const [key, entry] of deltaBuf) {
      if (entry.sessionId === onlySessionId) {
        rawEntries.push([key, entry]);
        deltaBuf.delete(key);
      }
    }
    if (rawEntries.length === 0) return;
  } else {
    for (const pair of deltaBuf.entries()) rawEntries.push(pair);
    deltaBuf.clear();
  }

  const state = useSessionStore.getState();
  const entries: DeltaEntry[] = [];
  for (const [key, entry] of rawEntries) {
    const visible =
      entry.sessionId === state.activeSideChatId ||
      isSessionChatOnScreen(entry.sessionId, state);
    if (!drainAll && visible) {
      const { emit, rest } = takePacedSegments(entry.segs, dtMs);
      if (emit.length > 0) {
        entries.push({ sessionId: entry.sessionId, messageId: entry.messageId, segs: emit });
      }
      if (rest.length > 0) {
        deltaBuf.set(key, { sessionId: entry.sessionId, messageId: entry.messageId, segs: rest });
      }
    } else {
      entries.push(entry);
    }
  }
  if (entries.length === 0) {
    if (deltaBuf.size > 0) scheduleNextPacedFrame();
    return;
  }
  // Sessions that just received stream content are provably "hot" — stamp the
  // eviction activity clock and let the debounced check ride along. (Function
  // is declared later in the module; hoisting makes the order irrelevant.)
  for (const e of entries) evictActivityAt.set(e.sessionId, Date.now());
  scheduleEvictionCheck();

  useSessionStore.setState((s) => {
    // Group entries by sessionId so we only iterate each session's messages
    // once per flush cycle.
    const bySession = new Map<string, DeltaEntry[]>();
    for (const e of entries) {
      const arr = bySession.get(e.sessionId);
      if (arr) arr.push(e);
      else bySession.set(e.sessionId, [e]);
    }

    let nextMessagesBySession = s.messagesBySession;
    for (const [sid, sessionEntries] of bySession) {
      const list = nextMessagesBySession[sid] ?? [];
      let next: typeof list = list;

      for (const e of sessionEntries) {
        let msg = findMsg(next, e.messageId);
        // Never append streamed content onto a message whose turn already
        // ended — happens only with straggler deltas from an aborted turn
        // (e.g. a stop→resend race where the sentinel got cleared). The
        // transcript must freeze where the user stopped it.
        if (msg && msg.turnMeta && msg.turnMeta.endedAt !== undefined) {
          continue;
        }
        if (!msg) {
          // First delta for this message — create a new assistant message.
          // Only stamp turnMeta if the current turn doesn't already have an opener.
          const isNewTurn = !currentTurnHasOpener(next);
          // Prefer the send-time anchor (stamped in sendPrompt) so the real
          // turnMeta continues the synthesized pendingTurn row's timing
          // seamlessly - otherwise the duration would jump (the anchor is
          // earlier than this first-delta arrival). Falls back to now if the
          // anchor is missing (e.g. a resumed/legacy turn with no anchor).
          const startedAt =
            (isNewTurn && s.runningTurnStartedAt[sid]) || Date.now();
          msg = {
            id: e.messageId,
            sessionId: sid,
            role: "assistant",
            blocks: [],
            createdAt: Date.now(),
            ...(isNewTurn
              ? {
                  turnMeta: {
                    startedAt,
                    model: resolveTurnModel(s, sid),
                    ...(s.runningTurnReplyToBySession[sid]?.length
                      ? { replyTo: s.runningTurnReplyToBySession[sid] }
                      : {}),
                  },
                }
              : {}),
          };
          next = [...next, msg];
          // A new turn is opening → demote the previous "latest" turn-files
          // card to read-only (it's no longer the latest rewindable turn).
          // The new turn's own card, if any, sets isLatestTurn=true on insert
          // and gets re-promoted at turn.done via freezeLatestTurnFilesBlock.
          if (isNewTurn) next = demotePreviousLatestTurnFiles(next);
        }

        // Apply all buffered segments in arrival order in a single batch,
        // avoiding repeated full-array maps for every segment.
        const msgIndex = next.findIndex((m) => m.id === e.messageId);
        if (msgIndex === -1) continue;
        const cur = next[msgIndex];
        const blocks = [...cur.blocks];
        for (const seg of e.segs) {
          const lastBlock = blocks[blocks.length - 1];
          if (seg.k === "text") {
            if (lastBlock && lastBlock.kind === "text") {
              blocks[blocks.length - 1] = { ...lastBlock, text: lastBlock.text + seg.text };
            } else {
              blocks.push({ kind: "text", text: seg.text } as Block);
            }
          } else {
            if (lastBlock && lastBlock.kind === "thinking") {
              blocks[blocks.length - 1] = { ...lastBlock, text: lastBlock.text + seg.text };
            } else {
              blocks.push({ kind: "thinking", text: seg.text } as Block);
            }
          }
        }
        const updatedMsg: ChatMessage = { ...cur, blocks };
        next =
          msgIndex === next.length - 1
            ? [...next.slice(0, -1), updatedMsg]
            : [...next.slice(0, msgIndex), updatedMsg, ...next.slice(msgIndex + 1)];
      }

      // Write back only if the session changed — avoid touching unrelated sessions.
      if (next !== list) {
        if (nextMessagesBySession === s.messagesBySession) {
          nextMessagesBySession = { ...s.messagesBySession };
        }
        nextMessagesBySession[sid] = next;
      }
    }

    // The stream-rate snapshot rides the same flush: sessions that received
    // deltas in this window get their (possibly null — below display
    // threshold) rate recomputed; others keep their previous value.
    let streamRateBySession = s.streamRateBySession;
    for (const sid of bySession.keys()) {
      const snap = streamRateSnapshot(sid);
      const prevSnap = streamRateBySession[sid];
      if (!snap) {
        if (prevSnap) {
          if (streamRateBySession === s.streamRateBySession) streamRateBySession = { ...s.streamRateBySession };
          delete streamRateBySession[sid];
        }
        continue;
      }
      // Throttle published tok/s snapshots to ~4 Hz so multiple outputting
      // sessions don't churn rate objects at 60 Hz.
      if (
        !prevSnap ||
        snap.lastDeltaAt - prevSnap.lastDeltaAt >= STREAM_RATE_PUBLISH_INTERVAL_MS
      ) {
        if (streamRateBySession === s.streamRateBySession) streamRateBySession = { ...s.streamRateBySession };
        streamRateBySession[sid] = snap;
      }
    }
    if (
      nextMessagesBySession === s.messagesBySession &&
      streamRateBySession === s.streamRateBySession
    ) {
      return {};
    }
    return {
      ...(nextMessagesBySession !== s.messagesBySession ? { messagesBySession: nextMessagesBySession } : {}),
      ...(streamRateBySession !== s.streamRateBySession ? { streamRateBySession } : {}),
    };
  });

  // If smooth pacing left remaining characters in the buffer, schedule the
  // next display frame to keep draining smoothly.
  if (deltaBuf.size > 0) {
    scheduleNextPacedFrame();
  }
}

/** Flush buffered deltas immediately (called before terminal / tool.use events).
 *  Pass `sessionId` to flush ONLY that session so a background session's tool
 *  call doesn't disrupt the active session's rAF pacing or force unrelated
 *  sessions through a synchronous setState. */
function forceDeltaFlush(sessionId?: string): void {
  if (deltaBuf.size === 0) return;
  if (!sessionId) {
    cancelScheduledDeltaFlush();
    deltaArrivals.length = 0; // Reset the adaptive window.
    flushDeltas(true);
    return;
  }
  flushDeltas(true, sessionId);
  if (deltaBuf.size === 0) {
    cancelScheduledDeltaFlush();
  }
}

/** Drop all buffered deltas for a session. Called on interrupt so the aborted
 *  turn's straggler deltas (flushFinal emits them while the SDK generator
 *  unwinds) never reach the transcript — the user asked to STOP, so content
 *  freezes exactly where it was. */
function clearSessionDeltas(sessionId: string): void {
  if (deltaBuf.size === 0) return;
  for (const [key, entry] of deltaBuf) {
    if (entry.sessionId === sessionId) deltaBuf.delete(key);
  }
}

/* ─── Transcript memory eviction ─────────────────────────────────────────────
 *
 * messagesBySession holds the PARSED transcript of every session opened this
 * uptime, forever. Long-running installs accumulate: single sessions reach
 * 55MB+ of raw text (≈100-250MB as JS objects — strings, blocks, tool inputs),
 * and dozens of them push the renderer heap past the V8 cap set in main
 * (window.ts rendererHeapCapMb) — near the cap GC pressure degrades the UI,
 * past it V8 dies. Transcripts are DB-backed at turn boundaries, so the parsed
 * copy of an idle, off-screen session is a cache — and caches can be dropped.
 *
 * evictColdSessions walks all buckets, and when the estimated total exceeds
 * EVICT_BUDGET_BYTES drops the biggest COLD sessions until under
 * EVICT_TARGET_BYTES (hysteresis keeps the sweep from thrashing). "Cold" = the
 * intersection of every guard below; the drop goes through the SAME
 * pruneSessionHistory action the tab-close and single-mode drivers use, so
 * eviction semantics stay identical everywhere. Re-entry is the normal
 * first-page path: clearing historyLoadedBySession makes
 * selectSession/openTab/selectSideChat re-fetch (prefetchSessionMessages
 * merges any live-only partial bucket back in), and ChatPane's on-screen
 * effect re-fetches for panes that re-appear WITHOUT an activation action
 * (editor-focus overlay exit, split-grid re-show).
 *
 * Relationship to the existing drivers: closeTab prunes immediately and the
 * single-mode grace window prunes on every switch — but OPEN TABS (their
 * buckets grow unbounded across a long uptime: streaming + loadOlder merges),
 * side chats and background partial buckets had no bound at all. This sweep
 * is the byte-budget backstop over all of them. */

const EVICT_BUDGET_BYTES = 192 * 1024 * 1024;
const EVICT_TARGET_BYTES = 128 * 1024 * 1024;
/** Maximum number of recently active transcripts kept warm across session
 *  switches under single-tab mode. Older idle buckets are dropped immediately
 *  on switch (no 10-minute wait) while active / pending / split sessions stay
 *  strictly protected. */
const EVICT_MAX_WARM_SESSIONS = 4;
/** Idle grace: a session this recently active is never evicted, even
 *  off-screen — covers the "turn just ended, user is about to rewind/read"
 *  window and the transient chat-hidden states (editor overlay). */
const EVICT_IDLE_MS = 10 * 60_000;
const EVICT_CHECK_MIN_INTERVAL_MS = 5_000;
const EVICT_SWEEP_INTERVAL_MS = 60_000;

/** sessionId → wall-clock ms of the last stream/turn/load activity. Absence
 *  means "cold since forever" (eligible once off-screen). Written by
 *  flushDeltas (delta application), the ingest turn-end block, and the
 *  first-page/older fetches — the moments a bucket provably has a consumer. */
const evictActivityAt = new Map<string, number>();

let evictCheckTimer: ReturnType<typeof setTimeout> | null = null;
let evictLastCheckAt = 0;
let evictSweepTimer: ReturnType<typeof setInterval> | null = null;

/** Weak cache mapping immutable message arrays to their computed byte footprint.
 *  Avoids re-measuring thousands of blocks on cold sessions across sweeps. */
const sessionBytesCache = new WeakMap<ChatMessage[], number>();

/** Fast, non-recursive size estimate for tool_use `input`/`result` payloads.
 *  Large footprints in tool blocks come from strings (diffs, command output,
 *  file dumps). A single-level property scan captures >98% of payload weight
 *  without deep recursion, object allocations, or main-thread stalls. */
function estimateUnknownBytes(v: unknown): number {
  if (v == null) return 0;
  const t = typeof v;
  if (t === "string") return (v as string).length * 2 + 24;
  if (t === "number" || t === "boolean") return 8;
  if (t === "object") {
    if (Array.isArray(v)) {
      let n = 40;
      for (const item of v) {
        if (typeof item === "string") n += item.length * 2 + 24;
        else if (item && typeof item === "object") n += 48;
        else n += 8;
      }
      return n;
    }
    let n = 48;
    const obj = v as Record<string, unknown>;
    for (const k in obj) {
      n += k.length * 2;
      const val = obj[k];
      if (typeof val === "string") n += val.length * 2 + 24;
      else if (Array.isArray(val)) n += val.length * 32;
      else if (val && typeof val === "object") n += 48;
      else n += 8;
    }
    return n;
  }
  return 0;
}

/** Heap-ish footprint of one transcript block. Strings count as length×2 —
 *  the UTF-16 upper bound (V8 stores ASCII-only strings one-byte, so this
 *  over-estimates ASCII-heavy content ~2×). Over-estimating is the SAFE
 *  direction for a budget: it evicts earlier, never later. */
function estimateBlockBytes(b: Block): number {
  switch (b.kind) {
    case "text":
      return b.text.length * 2 + (b.skillNames?.length ?? 0) * 32 + 64;
    case "thinking":
      return b.text.length * 2 + 64;
    case "tool_use":
      return estimateUnknownBytes(b.input) + estimateUnknownBytes(b.result) + 96;
    case "error":
      return b.message.length * 2 + 48;
    case "turn-incomplete":
      return 96;
    case "attachment":
      return (b.preview.length + b.content.length) * 2 + 64;
    case "plan":
      return b.plan.length * 2 + 96;
    case "turn-files":
      return b.files.length * 256 + 64;
    case "compact-summary":
    case "context-divider":
      return 64;
    case "bot-worker":
    case "bot-delegation":
      return (b.report?.length ?? 0) * 2 + 256;
    case "image":
      return b.data.length * 2 + 64;
    case "video":
      return b.filePath.length * 2 + 64;
    case "orch-canvas":
    case "orch-synth":
      return 192;
  }
}

function estimateMessagesBytes(messages: ChatMessage[] | undefined): number {
  if (!messages || messages.length === 0) return 0;
  const cached = sessionBytesCache.get(messages);
  if (cached !== undefined) return cached;
  let n = 0;
  for (const m of messages) {
    n += 96; // message shell (id/sessionId/role/createdAt/turnMeta ≈ flat)
    for (const b of m.blocks) n += estimateBlockBytes(b);
  }
  sessionBytesCache.set(messages, n);
  return n;
}

/** Live-safety guards shared by both LRU count eviction and byte-budget
 *  eviction: never drop a session with active work, pending prompts, visible
 *  UI, active split-pane membership, buffered deltas, or an in-flight fetch. */
function isEvictionSafe(sid: string, s: SessionState): boolean {
  if (s.runningBySession[sid] === true) return false;
  if (s.pendingQuestionBySession[sid]) return false;
  if (s.pendingPlanApprovalBySession[sid]) return false;
  if (s.pendingApprovals.some((a) => a.sessionId === sid)) return false;
  if (isSessionChatOnScreen(sid, s)) return false;
  if (s.activeSideChatId === sid) return false;
  if (s.activeSplitRootId && s.splitGroupsBySession[s.activeSplitRootId]?.includes(sid)) {
    return false;
  }
  if (s.loadingMessagesBySession[sid] || s.loadingOlderBySession[sid]) return false;
  if (s.streamRateBySession[sid]) return false;
  for (const entry of deltaBuf.values()) {
    if (entry.sessionId === sid) return false;
  }
  return true;
}

/** A bucket is eligible for byte-budget eviction when it passes all live
 *  safety guards AND has been idle beyond EVICT_IDLE_MS. */
function isEvictionEligible(sid: string, s: SessionState, now: number): boolean {
  if (!isEvictionSafe(sid, s)) return false;
  const lastActive = evictActivityAt.get(sid);
  if (lastActive !== undefined && now - lastActive < EVICT_IDLE_MS) return false;
  return true;
}

function evictColdSessions(): void {
  const s = useSessionStore.getState();
  const buckets = s.messagesBySession;
  const ids = Object.keys(buckets);
  if (ids.length === 0) return;

  const sizes = new Map<string, number>();
  let total = 0;
  for (const id of ids) {
    const n = estimateMessagesBytes(buckets[id]);
    sizes.set(id, n);
    total += n;
  }

  const dropped = new Set<string>();
  const drop: string[] = [];
  let freed = 0;

  // Pass 1 (LRU count cap): keep only the N most recently active sessions warm
  // in memory so single-tab switching across many Bots/sessions releases old
  // transcripts promptly instead of waiting for the 192MB byte ceiling.
  if (ids.length > EVICT_MAX_WARM_SESSIONS) {
    const byRecency = [...ids].sort(
      (a, b) => (evictActivityAt.get(b) ?? 0) - (evictActivityAt.get(a) ?? 0),
    );
    for (let i = EVICT_MAX_WARM_SESSIONS; i < byRecency.length; i++) {
      const id = byRecency[i]!;
      if (!isEvictionSafe(id, s)) continue;
      dropped.add(id);
      drop.push(id);
      freed += sizes.get(id) ?? 0;
    }
  }

  // Pass 2 (byte-budget backstop): if remaining resident transcripts still
  // exceed EVICT_BUDGET_BYTES, drop the largest remaining cold sessions until
  // under EVICT_TARGET_BYTES.
  if (total - freed > EVICT_BUDGET_BYTES) {
    const now = Date.now();
    const candidates = ids
      .filter((id) => !dropped.has(id) && isEvictionEligible(id, s, now))
      .sort((a, b) => (sizes.get(b) ?? 0) - (sizes.get(a) ?? 0));
    for (const id of candidates) {
      if (total - freed <= EVICT_TARGET_BYTES) break;
      dropped.add(id);
      drop.push(id);
      freed += sizes.get(id) ?? 0;
    }
  }

  if (drop.length === 0) return;

  // console.warn (not info) so the console-message bridge persists the event
  // into main.log — this line is the forensic anchor when diagnosing a past
  // memory episode ("was eviction running, and what did it drop?").
  const mb = (n: number) => `${(n / 1048576).toFixed(1)}MB`;
  console.warn(
    `[sessionStore] transcript eviction: dropping ${drop.length} cold session(s) ` +
      `(~${mb(freed)} of ~${mb(total)} resident): ` +
      drop.map((id) => `${id} (${mb(sizes.get(id) ?? 0)})`).join(", "),
  );

  // Reuse the same drop action the tab-close / single-mode drivers use, so
  // eviction semantics stay identical (turn-files cards, usage history and
  // subagent transcripts all re-hydrate from the session row on next open).
  const prune = useSessionStore.getState().pruneSessionHistory;
  for (const id of drop) {
    prune(id);
    delete prefetchRetries[id];
  }
}

/** Trigger-based check, debounced to at most one sweep per interval. Also
 *  arms the periodic safety-net sweep on first use (no import-time timers). */
function scheduleEvictionCheck(): void {
  if (!evictSweepTimer) {
    evictSweepTimer = setInterval(() => {
      try {
        evictColdSessions();
      } catch (err) {
        console.error("eviction sweep failed:", err);
      }
    }, EVICT_SWEEP_INTERVAL_MS);
  }
  if (evictCheckTimer) return;
  const elapsed = Date.now() - evictLastCheckAt;
  const delay = elapsed >= EVICT_CHECK_MIN_INTERVAL_MS ? 0 : EVICT_CHECK_MIN_INTERVAL_MS - elapsed;
  evictCheckTimer = setTimeout(() => {
    evictCheckTimer = null;
    evictLastCheckAt = Date.now();
    try {
      evictColdSessions();
    } catch (err) {
      console.error("eviction check failed:", err);
    }
  }, delay);
}

/** Stamp recent activity (defers eviction) and schedule a check. Called from
 *  the transcript's consumer moments: delta flush, turn end, history fetch. */
function noteTranscriptActivity(sessionId: string): void {
  evictActivityAt.set(sessionId, Date.now());
  scheduleEvictionCheck();
}

/* ─── Orchestrator planner stream(已退役) ───
 * 自动拆解改为会话内回合(orchestration 标记 + orch_submit_plan 工具,
 * 见 main/orchestrator/planTool.ts):planner 的输出就是普通回合流,不再有
 * 无头 query 的旁路增量。任务图经 plan.proposed 事件落成画布块(见
 * ingestOrchEvent)。 */

/** Event types that append visible content to the transcript. While a session
 *  is interrupted these are ignored so the aborted turn's late events can't
 *  keep rendering text / tools / images after the Stop click. Status events
 *  (turn.done / error / subagent.update / turn.files ...) are NOT in this set
 *  — they still flow so state cleanup proceeds normally. */
const CONTENT_FROZEN_EVENTS = new Set<RuntimeEvent["type"]>([
  "text.delta",
  "thinking",
  "stream.activity",
  "tool.use",
  "tool.use.update",
  "tool.result",
  "browser.image",
  "tool.media",
]);

/** Count of local interrupt() calls whose matching late turn.done{interrupted}
 *  has not yet arrived. Distinguishes a stale interrupt event (after stop ->
 *  fast resend cleared interruptedBySession) from a genuine main-side abort. */
const pendingInterruptCount = new Map<string, number>();

/** Per-session active count of `sendQueuedPromptNow` calls. Prevents
 *  `drainPromptQueueIfIdle` from auto-draining another queued item while
 *  `sendQueuedPromptNow` is interrupting the current turn. */
const sendingQueuedNowCount = new Map<string, number>();

/* ─── Pane-width persistence (debounced) ───
 * A drag fires many mousemove events; each calls an adjust* action that
 * updates the store synchronously (instant UI). The DB write is debounced so
 * the settings table only gets hit once, ~400ms after the last move. The
 * timer is module-scoped so successive adjust calls reset the same timer. */
let paneWidthPersistTimer: ReturnType<typeof setTimeout> | null = null;
function schedulePaneWidthPersist(get: () => SessionState): void {
  if (paneWidthPersistTimer) clearTimeout(paneWidthPersistTimer);
  paneWidthPersistTimer = setTimeout(async () => {
    paneWidthPersistTimer = null;
    const s = get();
    try {
      await api.setting.set({
        key: UI_PANE_WIDTHS_SETTING_KEY,
        value: JSON.stringify({
          leftPct: s.leftWidthPct,
          right:
            s.isRightPreviewExpanded || s.rightPanelTab === "browser"
              ? s.normalRightWidth
              : s.rightWidth,
          browserRight: s.browserRightWidth,
          bottomTerminal: s.bottomTerminalHeight,
          editor: s.editorWidthPct,
          previewRight: s.previewRightWidth,
          fileTreeSplitPct: s.fileTreeSplitPct,
          gitDiffSplitPct: s.gitDiffSplitPct,
        }),

      });
    } catch (err) {
      console.error("setting.set(paneWidths) failed:", err);
    }
  }, 400);
}

let browserTabsPersistTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleBrowserTabsPersist(get: () => SessionState): void {
  if (!get().browserRestoreTabs) return;
  if (browserTabsPersistTimer) clearTimeout(browserTabsPersistTimer);
  browserTabsPersistTimer = setTimeout(async () => {
    browserTabsPersistTimer = null;
    const s = get();
    if (!s.browserRestoreTabs) return;
    const payload: Record<string, Array<{ url: string; title: string; favicon?: string }>> = {};
    for (const [pid, list] of Object.entries(s.browserTabsByProject)) {
      const keep = list
        .filter((t) => t.url && t.url.trim() !== "" && t.url.trim() !== "about:blank")
        .slice(0, 12)
        .map((t) => ({
          url: t.url,
          title: t.title,
          ...(t.favicon ? { favicon: t.favicon } : {}),
        }));
      if (keep.length > 0) payload[pid] = keep;
    }
    try {
      await api.setting.set({
        key: BROWSER_SAVED_TABS_SETTING_KEY,
        value: JSON.stringify(payload),
      });
    } catch (err) {
      console.error("setting.set(browser.savedTabs) failed:", err);
    }
  }, 600);
}

/** The effective working-environment root of the ACTIVE session: the thread's
 *  materialized worktree when it runs isolated, the project root otherwise.
 *  Drives the IDE surfaces (file tree / git panel / terminal / LSP
 *  workspace) so they follow the session's environment instead of always
 *  showing the project checkout. Returns a stable string|null. */
export function selectActiveEnvPath(s: {
  activeProjectId: string | null;
  activeSessionId: string | null;
  sessions: Session[];
  pinnedSessions: Session[];
  sessionsByProject: Record<string, Session[]>;
  orchWorkersById?: Record<string, Session>;
  projects: { id: string; path: string }[];
}): string | null {
  const pid = s.activeProjectId;
  if (!pid) return null;
  const sid = s.activeSessionId;
  if (sid) {
    let sess = s.sessions.find((x) => x.id === sid);
    if (!sess) sess = s.pinnedSessions.find((x) => x.id === sid);
    if (!sess && s.orchWorkersById) sess = s.orchWorkersById[sid];
    if (!sess) {
      for (const list of Object.values(s.sessionsByProject)) {
        const hit = list?.find((x) => x.id === sid);
        if (hit) { sess = hit; break; }
      }
    }
    if (sess?.worktreePath) return sess.worktreePath;
  }
  return s.projects.find((p) => p.id === pid)?.path ?? null;
}

/** Whether the git panel's "changes" sub-tab uses the two-column layout
 *  (left live-diff stage + right repo list). Mirrors FilesPanel's split
 *  layout: tabs mode with the file preview placed in the sidebar — the
 *  right pane runs wide there. With "center" preview placement files open
 *  in the center tabs and the right pane tends to be resized narrow, so
 *  the git panel falls back to the classic single-column card list.
 *  (The `single` display mode this used to OR-in was removed — the tab
 *  bar is the only center layout.) */
export function selectGitPanelSplitLayout(s: {
  tabsFilePreviewPlacement: TabsFilePreviewPlacement;
}): boolean {
  return s.tabsFilePreviewPlacement === "sidebar";
}

export const useSessionStore = create<SessionState>((set, get) => ({
  projects: [],
  activeProjectId: null,
  sessionsByProject: {},
  sessionsHasMoreByProject: {},
  sessionsTotalByProject: {},
  archivedSessionsByProject: {},
  archivedHasMoreByProject: {},
  loadingArchivedByProject: {},
  sessionDetailLoadedBySession: {},
  pinnedSessions: [],
  gitChangeVersionByRepo: {},
  sessions: [],
  activeSessionId: null,
  expandedProjects: {},
  worktreeViewByProject: {},
  expandedWorktrees: {},
  worktreeNames: {},
  projectColors: {},
  archivedViewOpen: false,
  collapsedGroups: {},
  pinnedProjectsOpen: true,
  pinnedSessionsOpen: true,
  // openTabs is filled by `init` (lands on the first non-archived session,
  // if any) and by `startSession`. Defaulting to [] here means there's no
  // phantom active tab before hydration completes.
  openTabs: [],
  // The `single` display mode was removed (2026-10-31) — the tab bar is the
  // only center layout, so this is a constant. The settings key is no
  // longer read or written; a stale `ui.displayMode` blob in the DB is
  // simply ignored.
  displayMode: "tabs",
  // Per-tab split groups (tabs displayMode) — see the field docs. Empty
  // until the user drags a session onto an open tab; in-memory only.
  splitGroupsBySession: {},
  activeSplitRootId: null,
  // Measured split-grid area width (adaptive pane capacity) — null until
  // SplitChatArea's first ResizeObserver report.
  splitAreaWidth: null,
  tabsFilePreviewPlacement: "center",
  // Files tab tree visibility (2026-11-17): default false = tree shown.
  // Persisted under `ui.fileTreeHidden`; init() overwrites from the DB.
  fileTreeHidden: false,
  // Tab strips wrap onto multiple rows instead of horizontal scrolling.
  // Persisted under `ui.tabBarMultiRow`; init() overwrites from the DB.
  // Default false = the classic single scrolling row.
  tabBarMultiRow: false,
  // Inline `@<basename>` file-mention pills (issue #22). Default true =
  // references live inline in the composer (atomic pill, one Backspace
  // removes the whole reference); init() overwrites from the DB.
  inlineFileMention: true,
  // Stream-tail quick-reply bar config (enabled + custom phrases or null for
  // locale defaults). Hydrated in deferred getMany.
  quickRepliesConfig: DEFAULT_QUICK_REPLIES_CONFIG,
  // Left-bar view: session-first stream ("动态") is the default; init()
  // overwrites from the persisted ui.leftBarMode preference.
  leftBarMode: "stream",
  // UI theme style (orthogonal to light/dark). Default "classic"; init()
  // overwrites from the persisted ui.themeStyle preference.
  themeStyle: "classic",
  sketchPalette: "cotton",
  // Custom UI font family ("" = stylesheet default). Persisted under
  // ui.uiFontFamily; init() overwrites from the DB.
  uiFontFamily: "",
  // Center focus for the unified tab bar (`tabs` displayMode). UI-only.
  centerTabFocus: "chat",
  // UI language. Persisted in `settings` table; init() overwrites from the
  // DB. "zh" is the default (and the pre-i18n behavior) so existing users see
  // no change until they opt into English.
  locale: "zh",
  // Session auto-archive rules. Persisted as JSON in `settings`; initDeferred
  // hydrates. Disabled by default so existing users opt in.
  autoArchiveConfig: { ...DEFAULT_AUTO_ARCHIVE_CONFIG, overrides: {} },
  // Persisted in `settings` table; init() overwrites from the DB. Default
  // "comfortable" so existing users see no change until they opt in.
  chatDensity: "comfortable",
  // Persisted in `settings` table; init() overwrites from the DB. Default
  // "flat" so existing users see no change until they opt into grouping.
  projectView: "flat",
  // Per-group metadata (color + order). Empty until init() hydrates from the
  // `ui.projectGroups` JSON blob; groups not present here fall back to default
  // color and first-appearance order.
  groupMeta: {},
  // Persisted in `settings` table; init() overwrites from the DB. Defaults
  // mirror the CSS var defaults in styles.css (14px = text-sm).
  chatFontSize: 14,
  // Persisted in `settings` table; init() overwrites from the DB. Default
  // 14px mirrors the --right-panel-font-size CSS var in styles.css.
  rightPanelFontSize: 14,
  // Persisted in `settings` table; init() overwrites from the DB. Default
  // 200 mirrors the previous hardcoded TAG_THRESHOLD_CHARS in contentTag.ts.
  pasteTagThresholdChars: 200,
  // Persisted in `settings` table; init() overwrites from the DB. Default
  // true — pastes insert inline as plain text; the paste-to-card promotion
  // (and the threshold above) applies only when the user opts back out.
  pastePlainText: true,
  // Default voice input: Chinese, streaming zipformer. Dictation itself is
  // click-to-toggle — there is no capture mode to persist.
  voiceLang: "zh-CN",
  voiceEngine: "zipformer" as const,
  voiceMicPermission: "",
  voiceModelDir: "",
  voiceModelReady: false,
  userMessageColor: null,
  accentColor: null,
  editorTheme: DEFAULT_EDITOR_THEME_CHOICE,
  terminalTheme: DEFAULT_TERMINAL_THEME_ID,
  pluginApps: [],
  pluginAppDevFolders: [],
  pluginAppsRevision: 0,
  pluginFrameReloadNonceByKey: {},
  pluginAppLogsByKey: {},
  openPluginPanelTabs: [],
  activePluginPanelTab: null,
  activeRightPluginPanelKey: null,
  pluginPanelPlacementOverrides: {},
  shortcutOverrides: {},
  shortcutRecording: false,
  gestureSettings: DEFAULT_GESTURE_SETTINGS,
  gestureRecording: null,
    messagesBySession: {},
    hasMoreMessagesBySession: {},
    loadingMessagesBySession: {},
    loadingOlderBySession: {},
    historyLoadedBySession: {},
  runningBySession: {},
  runningTurnStartedAt: {},
  runningTurnModelBySession: {},
  runningTurnReplyToBySession: {},
  turnErrorBySession: {},
  streamDismissedBySession: {},
  // Stream sidebar cache: empty + dirty so the first mount fetches.
  streamSessions: [],
  streamHasMore: false,
  streamTotal: 0,
  streamDirty: true,
  // Stream scope filter: unfiltered until init() hydrates the persisted
  // ui.streamScope choice.
  streamScope: null,
  streamCollapsedProjects: {},
  streamRecentProjectIds: [],
  worktreeInfoByRepo: {},
  interruptedBySession: {},
  turnIncompleteBySession: {},
  upstreamIssueBySession: {},
  streamRateBySession: {},
  unreadBySession: {},
  isWindowFocused: true,
  claudeInstalled: null,
  settingsOpen: false,
  schedPageOpen: false,
  settingsSection: null,
  // Hydrated from the settings table (ui.settingsSection) in the deferred
  // getMany pass; null until then / when never visited.
  settingsLastSection: null,
  modelConfigPromptOpen: false,
  modelGuardPulse: 0,
  commandPaletteOpen: false,
  // File search dialog (opened from the Files panel search button / Cmd+Shift+F
  // / command palette). Pure in-memory, mirrors commandPaletteOpen.
  searchDialogOpen: false,
  // Layout panel visibility — lifted from App.tsx useState. Both sidebars
  // start open by default (the titlebar toggle / command palette hides or
  // reopens them). NOT persisted.
  leftOpen: true,
  // Hover-peek drawer starts parked (the aside is either in-flow or hidden).
  leftPeekOpen: false,
  rightPeekOpen: false,
  rightOpen: true,
  bottomTerminalOpen: false,
  terminalPosition: "right",
  // Terminal-CLI enable map — empty = all enabled (absent key semantics).
  terminalCliEnabled: {} as Record<string, boolean>,
  // Browser panel overlay - closed by default. NOT persisted.
  browserPanelOpen: false,
  // Wide-panel (3:7) mode - off by default; transient like browserPanelOpen.
  widePanelOpen: false,
  widePanelPct: WIDE_PANEL_PCT_DEFAULT,
  widePanelSnapshot: null,
  rightPanelMaximized: false,
  rightPanelMaximizedSnapshot: null,
  // Mobile-shell fullscreen viewer (file/diff/plan) - closed by default.
  mobileViewer: null,
  mobileFilesRevealNonce: 0,
  browserTabCount: 0,
  agentBrowsingByProject: {},
  browserDeviceToolbarOpen: false,
  browserTabs: [],
  browserActiveTabId: null,
  browserTabsByProject: {},
  browserActiveTabIdByProject: {},
  pendingBrowserUrl: null,
  browserViewSuppressed: 0,
  browserResizing: false,
  browserDownloads: [],
  browserAuthRequest: null,
  browserSearchEngine: "bing",
  browserRestoreTabs: true,
  closedBrowserTabsByProject: {},
  browserLastGlobalTab: "files",
  browserRightWidth: 560,
  // Draggable pane sizes. Persisted as one JSON blob (UI_PANE_WIDTHS_SETTING_KEY);
  // init() hydrates + clamps. These defaults match the original hardcoded
  // widths so the first-run layout is unchanged.
  leftWidthPct: LEFT_WIDTH_PCT_DEFAULT,
  rightWidth: 250,
  normalRightWidth: 250,
  previewRightWidth: 950,
  isRightPreviewExpanded: false,
  fileTreeSplitPct: FILE_TREE_SPLIT_PCT_DEFAULT,
  gitDiffSplitPct: GIT_DIFF_SPLIT_PCT_DEFAULT,
  selectedGitDiffFile: null,
  gitStatusNonce: 0,
  bottomTerminalHeight: 280,
  editorWidthPct: 50,


  permissionMode: "default",
    envChoice: "local",
  providerId: DEFAULT_PROVIDER_ID,
  model: "default",
  customModelId: null,
  lastModelByProvider: EMPTY_LAST_MODEL_BY_PROVIDER,
  customModels: EMPTY_CUSTOM_MODELS,
  claudeCliConfig: null,
  activeClaudeProviderId: null,
  activeClaudeRole: null,
  providers: EMPTY_PROVIDERS,
  piAvailableModels: EMPTY_PI_MODELS,
  piModelMaps: EMPTY_PI_MODEL_MAPS,
  codexAvailableModels: EMPTY_CODEX_MODELS,
  opencodeAvailableModels: EMPTY_OPENCODE_MODELS,
  opencodeModelVariants: EMPTY_OPENCODE_VARIANTS,
  antigravityAvailableModels: EMPTY_ANTIGRAVITY_MODELS,
  antigravityModelVariants: EMPTY_ANTIGRAVITY_VARIANTS,
  antigravityModelsLoading: false,
  antigravityModelsError: null,
  antigravityModelsAccountId: null,
  antigravityModelsByAccount: {},
  antigravityAccounts: EMPTY_ANTIGRAVITY_ACCOUNTS,
  antigravityAccountsLoaded: false,
  antigravityActiveAccountId: "default",
  antigravityAccountByProject: {},
  antigravityAccountVersion: 0,
  providersLoaded: false,
  customModelsLoaded: false,
  claudeCliLoaded: false,
  piModelsLoaded: false,
  codexModelsLoaded: false,
  opencodeModelsLoaded: false,
  antigravityModelsLoaded: false,
  skills: EMPTY_SKILLS,
  effort: "high",
  todosBySession: {},
  planBySession: {},
  prePlanPermissionModeBySession: {},
  planDrawerPlanBySession: {},
  planTabActiveBySession: {},
  planApprovalDraftBySession: {},
  subagentsBySession: {},
  subagentTranscriptsBySession: {},
  bashTasksBySession: {},
  servicesBySession: {},
  contextSnapshotBySession: {},
  usageHistoryBySession: {},
  pendingQuestionBySession: {},
  pendingApprovals: [],
  pendingPlanApprovalBySession: {},
  turnFilesBySession: {},
  liveBeforeBySession: {},
  bookmarksBySession: {},
  chatFileQueueBySession: {},
  chatSessionRefQueueBySession: {},
  chatElementQueueBySession: {},
  chatAnnotationQueueBySession: {},
  browserPickedElements: [],
  activeBrowserPickedId: null,
  browserPickBehavior: (() => {
    try {
      const raw = localStorage.getItem("mcode.browser.pickBehavior");
      return raw === "instant" ? "instant" : "annotate";
    } catch {
      return "annotate";
    }
  })(),
  chatElementAnnotationQueueBySession: {},
  promptQueueBySession: {},
  composerDraftBySession: {},
  // Side chat (right-panel ask tab). Lists hydrate on demand per parent.
  sideChatsByParent: {},
  activeSideChatId: null,
  sideChatSeedBySession: {},
  pendingSubagentView: null,
  pendingBookmarkJump: null,
  // Agent orchestration (docs/orchestration-plan.md). Lists hydrate on
  // demand (settings panel / wizard / composer picker); runs arrive via
  // `orchestrator:event` pushes and initial listRuns loads.
  orchSettings: null,
  orchRunsBySession: {},
  orchWorkersById: {},
  automations: [],
  automationsLoaded: false,
  confirmedProposalFps: [],
  confirmedProposalFpsLoaded: false,
  schedSelectedId: null,
  schedFilterParent: null,
  schedEditorRequest: null,
  taskScheduleBySession: {},
  taskScheduleEditorOpenBySession: {},
  schedHintVisibleBySession: {},
  orchAutoBySession: {},
  orchNodeSelection: null,
  _orchSubscribed: false,
  // IDE right-panel. Editor state is per-project (keyed by projectId);
  // init() hydrates from the settings table. rightPanelTab / ideEditorMode
  // are global user prefs.
  rightPanelTab: "files",
  rightPanelRailConfig: DEFAULT_RIGHT_PANEL_RAIL_CONFIG,
  sessionRightTabsBySession: {},
  customCommandsByProject: {},
  botFileWorkspaceByBot: {},
  ideOpenFilesByProject: {},
  ideActiveFileByProject: {},
  ideFileViewModeByProject: {},
  mdAnnotationsByProject: {},
  mdAnnotationRailOpen: false,
  pendingAnnotationJump: null,
  ideEditorMode: "tabs",
  gitDiffOpenMode: "center",
  diffShowLineNumbers: true,
  gitDiffDialogTabs: [],
  gitDiffDialogActiveId: null,
  gitDiffDialogOpen: false,
  gitDiffDialogViewMode: "single",
  ideExpandedDirsByProject: {},
  gitDiffByProject: {},
  ideDiffBeforeByProject: {},
  commitGenModel: null,
  commitGenPrompt: "",
  conflictResolveModel: null,
  titleGenEnabled: false,
  titleGenModel: null,
  outputStyle: null,
  collapsedGitRepos: {} as Record<string, boolean>,
  ideFocusNonce: 0,
  ideTreeReveal: null,
  ideCopiedFile: null,
  idePendingReveal: null,
  ideRevealNonce: 0,
  navBackByProject: {},
  navForwardByProject: {},
  lspLanguages: [] as LspLanguageState[],
  runtimes: [] as RuntimeAgentState[],
  runtimeUpdatePromptOpen: false,
  lspPhasesByWorkspace: {} as Record<string, { phase: "starting" | "running" | "stopped" | "importing"; error?: string; detail?: string }>,

  /** True once `init()` has started, to guard against React StrictMode's
   *  double-effect in dev (which would otherwise fire init twice). */
  _initStarted: false,

  init: async () => {
    // StrictMode guard: dev runs effects twice. The second call would re-fetch
    // everything and (worse) race with the first. Bail out silently.
    if (get()._initStarted) return;
    set({ _initStarted: true });

    // IDE hydration staging: parsed from deferred settings, applied after the
    // project list loads so we can drop paths that belong to no project.
    let ideHydrationPending: {
      open: Record<string, string[]>;
      active: Record<string, string | null>;
      dirs: Record<string, string[]>;
    } | null = null;

    // ── First-paint essentials ──
    // Only what the user sees on the very first frame: the center-pane layout
    // mode, the chat font size (avoids a font flash), and the project + session
    // list. Everything else (health check, appearance extras, IDE/git prefs) is
    // deferred to `initDeferred()` after this resolves.

    // First-paint settings: one bulk read instead of N serial round-trips.
    // Each value is applied in its own try/catch so a malformed blob for one
    // key can't poison the rest (same isolation as the old per-key reads).
    const fp = await api.setting
      .getMany({
        keys: [
          TABS_FILE_PREVIEW_PLACEMENT_SETTING_KEY,
          TAB_BAR_MULTI_ROW_SETTING_KEY,
          FILE_TREE_HIDDEN_SETTING_KEY,
          INLINE_FILE_MENTION_SETTING_KEY,
          PASTE_PLAIN_TEXT_SETTING_KEY,
          LEFTBAR_MODE_SETTING_KEY,
          THEME_STYLE_SETTING_KEY,
          SKETCH_PALETTE_SETTING_KEY,
  SKETCH_PALETTE_SETTING_KEY,
          UI_FONT_FAMILY_SETTING_KEY,
          UI_LOCALE_SETTING_KEY,
          UI_CHAT_DENSITY_SETTING_KEY,
          UI_PROJECT_VIEW_SETTING_KEY,
          UI_PROJECT_GROUPS_SETTING_KEY,
          UI_LAST_PROJECT_SETTING_KEY,
          UI_LAST_SESSION_SETTING_KEY,
          UI_STREAM_SCOPE_SETTING_KEY,
  UI_STREAM_COLLAPSED_PROJECTS_SETTING_KEY,
          UI_STREAM_RECENT_PROJECTS_SETTING_KEY,
          UI_COMPOSER_MODEL_SETTING_KEY,
          SESSION_WORKTREE_DEFAULT_SETTING_KEY,
          WORKTREE_NAMES_SETTING_KEY,
          PROJECT_COLORS_SETTING_KEY,
          ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY,
          LEFTBAR_EXPANDED_PROJECTS_SETTING_KEY,
          LEFTBAR_EXPANDED_WORKTREES_SETTING_KEY,
          LEFTBAR_ARCHIVED_OPEN_SETTING_KEY,
          LEFTBAR_COLLAPSED_GROUPS_SETTING_KEY,
          LEFTBAR_PINNED_SESSIONS_OPEN_SETTING_KEY,
          LEFTBAR_PINNED_PROJECTS_OPEN_SETTING_KEY,
        ],
      })
      .catch((err) => {
        console.error("setting.getMany(first-paint) failed:", err);
        return {} as Record<string, string | null>;
      });

    // Composer's default working environment for new sessions. Folded into
    // the first-paint batch so the chip renders correctly on frame one.
    // Only the EnvChoice strings hydrate; anything else (including the
    // legacy boolean era's "true"/"false") is ignored and the factory
    // default "local" stands — new sessions start in the project root.
    try {
      const value = fp[SESSION_WORKTREE_DEFAULT_SETTING_KEY];
      if (value === "local" || value === "wt-detached" || value === "wt-branch") {
        set({ envChoice: value });
      }
    } catch (err) {
      console.error("apply(envChoice) failed:", err);
    }

    // Left-bar display names for worktree directories. Cosmetic — a failed
    // parse just falls back to directory basenames for every group.
    try {
      const value = fp[WORKTREE_NAMES_SETTING_KEY];
      if (value) set({ worktreeNames: JSON.parse(value) as Record<string, string> });
    } catch (err) {
      console.error("apply(worktreeNames) failed:", err);
    }

    // Per-project avatar color overrides. Cosmetic — a failed parse just
    // falls back to the name-hash defaults everywhere.
    try {
      const value = fp[PROJECT_COLORS_SETTING_KEY];
      if (value) set({ projectColors: JSON.parse(value) as Record<string, string> });
    } catch (err) {
      console.error("apply(projectColors) failed:", err);
    }

    // Per-project Antigravity account preferences (`projectId → accountId`).
    try {
      const value = fp[ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY];
      if (value) {
        const parsed = JSON.parse(value) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          set({ antigravityAccountByProject: parsed as Record<string, string> });
        }
      }
    } catch (err) {
      console.error("apply(antigravityAccountByProject) failed:", err);
    }

    // Left-bar tree expansion state (issue #13): restore the exact
    // expand/collapse view the user left behind. A malformed blob (or
    // non-boolean entries) just falls back to the node-type defaults. The
    // landing-project auto-expand below merges on top of this.
    try {
      const map = parseExpandedFlagMap(fp[LEFTBAR_EXPANDED_PROJECTS_SETTING_KEY]);
      if (map) set({ expandedProjects: map });
    } catch (err) {
      console.error("apply(leftbar.expandedProjects) failed:", err);
    }
    try {
      const map = parseExpandedFlagMap(fp[LEFTBAR_EXPANDED_WORKTREES_SETTING_KEY]);
      if (map) set({ expandedWorktrees: map });
    } catch (err) {
      console.error("apply(leftbar.expandedWorktrees) failed:", err);
    }
    try {
      const value = fp[LEFTBAR_ARCHIVED_OPEN_SETTING_KEY];
      if (value === "true" || value === "false") set({ archivedViewOpen: value === "true" });
    } catch (err) {
      console.error("apply(leftbar.archivedOpen) failed:", err);
    }
    try {
      const map = parseExpandedFlagMap(fp[LEFTBAR_COLLAPSED_GROUPS_SETTING_KEY]);
      if (map) set({ collapsedGroups: map });
    } catch (err) {
      console.error("apply(leftbar.collapsedGroups) failed:", err);
    }
    try {
      const value = fp[LEFTBAR_PINNED_SESSIONS_OPEN_SETTING_KEY];
      if (value === "true" || value === "false") set({ pinnedSessionsOpen: value === "true" });
    } catch (err) {
      console.error("apply(leftbar.pinnedSessionsOpen) failed:", err);
    }
    try {
      const value = fp[LEFTBAR_PINNED_PROJECTS_OPEN_SETTING_KEY];
      if (value === "true" || value === "false") set({ pinnedProjectsOpen: value === "true" });
    } catch (err) {
      console.error("apply(leftbar.pinnedProjectsOpen) failed:", err);
    }

    // File preview/editor placement ("center" | "center-split" | "sidebar")
    try {
      const value = fp[TABS_FILE_PREVIEW_PLACEMENT_SETTING_KEY];
      if (value === "center" || value === "center-split" || value === "sidebar") {
        set({ tabsFilePreviewPlacement: value });
      }
    } catch (err) {
      console.error("apply(tabsFilePreviewPlacement) failed:", err);
    }

    // Files tab tree hidden (editor full-width) — default false; only a
    // stored "true" (the user explicitly hid it) flips it on.
    try {
      const value = fp[FILE_TREE_HIDDEN_SETTING_KEY];
      if (value === "true") set({ fileTreeHidden: true });
    } catch (err) {
      console.error("apply(fileTreeHidden) failed:", err);
    }

    // Multi-row tab wrapping — must land before the bars' first render so
    // they don't flash the single-row layout.
    try {
      const value = fp[TAB_BAR_MULTI_ROW_SETTING_KEY];
      if (value === "true") set({ tabBarMultiRow: true });
    } catch (err) {
      console.error("apply(tabBarMultiRow) failed:", err);
    }

    // Inline @-mention pills (issue #22) — default ON; a stored "false" (the
    // user explicitly opted out) flips it back off.
    try {
      const value = fp[INLINE_FILE_MENTION_SETTING_KEY];
      if (value === "false") set({ inlineFileMention: false });
    } catch (err) {
      console.error("apply(inlineFileMention) failed:", err);
    }

    // Plain-text paste (issue #23) — default ON; a stored "false" (the user
    // explicitly opted out) restores the paste-to-card behavior.
    try {
      const value = fp[PASTE_PLAIN_TEXT_SETTING_KEY];
      if (value === "false") set({ pastePlainText: false });
    } catch (err) {
      console.error("apply(pastePlainText) failed:", err);
    }

    // leftBarMode determines which sidebar component mounts on frame one.
    try {
      const value = fp[LEFTBAR_MODE_SETTING_KEY];
      if (value === "tree" || value === "stream") set({ leftBarMode: value });
    } catch (err) {
      console.error("apply(leftBarMode) failed:", err);
    }

    // Theme style (classic ↔ sketch): reconciles the FOUC guard's
    // localStorage guess against the SQLite source of truth. Values other
    // than the two enum members (corrupt row) are ignored → classic stands.
    try {
      const value = fp[THEME_STYLE_SETTING_KEY];
      if (value === "classic" || value === "sketch") set({ themeStyle: value });
    } catch (err) {
      console.error("apply(themeStyle) failed:", err);
    }

    try {
      const value = fp[SKETCH_PALETTE_SETTING_KEY];
      if (value === "cotton" || value === "washi" || value === "stone") set({ sketchPalette: value });
    } catch (err) {
      console.error("apply(sketchPalette) failed:", err);
    }

    // Custom UI font. Anything non-string (corrupt row) is ignored → the
    // stylesheet default stands; a sanitize pass strips quotes/backslashes
    // (the value is interpolated into a CSS font-family string at apply
    // time) and caps the length. The FOUC guard in initFoucGuard already
    // applied the localStorage-cached value before React mounted; this
    // reconciles against the SQLite source of truth.
    try {
      const value = fp[UI_FONT_FAMILY_SETTING_KEY];
      if (typeof value === "string") set({ uiFontFamily: sanitizeFontFamily(value) });
    } catch (err) {
      console.error("apply(uiFontFamily) failed:", err);
    }

    // Stream sidebar scope filter. "" = the unfiltered "全部项目" view
    // (setStreamScope's null encoding); a stale project/group id is NOT
    // dropped here — the sidebar degrades it to the unfiltered view once
    // the live project list is known, which also keeps an early hydration
    // (projects still empty) from discarding a valid scope.
    try {
      const value = fp[UI_STREAM_SCOPE_SETTING_KEY];
      if (value != null) set({ streamScope: value === "" ? null : value });
    } catch (err) {
      console.error("apply(streamScope) failed:", err);
    }
    try {
      const map = parseExpandedFlagMap(fp[UI_STREAM_COLLAPSED_PROJECTS_SETTING_KEY]);
      if (map) set({ streamCollapsedProjects: map });
    } catch (err) {
      console.error("apply(ui.streamCollapsedProjects) failed:", err);
    }
    try {
      const ids = parseRecentProjectIds(fp[UI_STREAM_RECENT_PROJECTS_SETTING_KEY]);
      if (ids) set({ streamRecentProjectIds: ids });
    } catch (err) {
      console.error("apply(ui.streamRecentProjects) failed:", err);
    }

    // locale drives every translated string — must land before first paint so
    // the UI never flashes the wrong language. Also mirror onto <html lang>.
    try {
      const value = fp[UI_LOCALE_SETTING_KEY];
      if (value === "zh" || value === "en") {
        set({ locale: value });
        document.documentElement.lang = value === "en" ? "en" : "zh-CN";
      }
    } catch (err) {
      console.error("apply(locale) failed:", err);
    }

    // chatDensity controls message-stream vertical rhythm (row + block gaps).
    // Applied to <html> as CSS vars by useChatAppearance; read here so the
    // first paint already reflects the saved preference.
    try {
      const value = fp[UI_CHAT_DENSITY_SETTING_KEY];
      if (value === "compact" || value === "comfortable" || value === "cozy") {
        set({ chatDensity: value });
      }
    } catch (err) {
      console.error("apply(chatDensity) failed:", err);
    }

    // projectView determines whether the left bar renders projects as a flat
    // list or clustered under group headers. Needed before first paint so the
    // tree mounts in the right shape.
    try {
      const value = fp[UI_PROJECT_VIEW_SETTING_KEY];
      if (value === "flat" || value === "grouped") set({ projectView: value });
    } catch (err) {
      console.error("apply(projectView) failed:", err);
    }

    // groupMeta (per-group color + order) — parsed from the ui.projectGroups
    // JSON blob. Defensive parse: a malformed blob leaves the default {}.
    try {
      const value = fp[UI_PROJECT_GROUPS_SETTING_KEY];
      if (value) {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          set({ groupMeta: parsed as ProjectGroupsMeta });
        }
      }
    } catch (err) {
      console.error("apply(projectGroups) failed:", err);
    }

    // Composer's persisted provider/model choice — the "next session" defaults
    // written by setProvider / setModel / setCustomModel. Restored so the last
    // SDK + model pick is pre-selected at boot. Validity against the CURRENT
    // model lists is checked once reloadProviders / reloadCustomModels /
    // reloadPiAvailableModels resolve (a deleted model falls back to auto via
    // validateComposerSelection).
    try {
      const value = fp[UI_COMPOSER_MODEL_SETTING_KEY];
      if (value) {
        const parsed = JSON.parse(value) as {
          providerId?: unknown;
          model?: unknown;
          customModelId?: unknown;
          activeClaudeRole?: unknown;
          lastModelByProvider?: unknown;
        };
        if (parsed && typeof parsed === "object" && typeof parsed.providerId === "string") {
          // Per-provider remembered models (newer format). Guarded shape check;
          // malformed entries are simply ignored.
          let lastMap: SessionState["lastModelByProvider"] = {};
          if (parsed.lastModelByProvider && typeof parsed.lastModelByProvider === "object") {
            for (const [k, v] of Object.entries(
              parsed.lastModelByProvider as Record<string, unknown>,
            )) {
              if (
                v &&
                typeof v === "object" &&
                typeof (v as { model?: unknown }).model === "string"
              ) {
                const rec = v as { model: string; customModelId?: unknown; effort?: unknown; permissionMode?: unknown };
                const cid = rec.customModelId;
                lastMap[k] = {
                  model: rec.model,
                  customModelId: typeof cid === "string" ? cid : null,
                  // Optional slots (older entries carry only the model
                  // binding). String-typed only; validity against the
                  // provider's declared options is enforced by
                  // coerceSlotsForProvider once reloadProviders resolves.
                  ...(typeof rec.effort === "string" ? { effort: rec.effort as EffortLevel } : {}),
                  ...(typeof rec.permissionMode === "string"
                    ? { permissionMode: rec.permissionMode as PermissionMode }
                    : {}),
                };
              }
            }
          }
          // Top-level model/customModelId come from the legacy (pre-map) format;
          // a remembered entry for the restored provider takes precedence.
          const remembered = lastMap[parsed.providerId];
          const rawRole = parsed.activeClaudeRole;
          const restoredRole: ClaudeMenuRoleKey | null =
            rawRole === "sonnet" || rawRole === "opus" || rawRole === "fable" || rawRole === "haiku"
              ? rawRole
              : null;
          set({
            providerId: parsed.providerId,
            model:
              remembered?.model ??
              (typeof parsed.model === "string" ? parsed.model : "default"),
            customModelId: remembered
              ? remembered.customModelId
              : typeof parsed.customModelId === "string"
                ? parsed.customModelId
                : null,
            activeClaudeRole: restoredRole,
            // Remembered thinking/permission slots ride along with the model
            // restore; without an entry the boot defaults stand (effort
            // "high", permission "default") until a session re-syncs.
            ...(remembered?.effort !== undefined ? { effort: remembered.effort } : {}),
            ...(remembered?.permissionMode !== undefined
              ? { permissionMode: remembered.permissionMode }
              : {}),
            lastModelByProvider: lastMap,
          });
        }
      }
    } catch (err) {
      console.error("apply(composerModel) failed:", err);
    }

    // Fetch the project list, chat font size, and the global pinned bucket in
    // parallel - all three are needed for the first frame (session tree + chat
    // text size + pinned section above the tree).
    const [projectListRes, fontRes, pinnedRes] = await Promise.allSettled([
      api.project.list(),
      api.setting.get({ key: UI_CHAT_FONT_SIZE_SETTING_KEY }),
      api.session.listPinned(),
    ]);

    // Apply chat font size (best-effort - missing/invalid leaves the default).
    if (fontRes.status === "fulfilled" && fontRes.value.value != null) {
      const px = Number(fontRes.value.value);
      if (Number.isFinite(px)) set({ chatFontSize: clampFontSize(px) });
    }

    if (projectListRes.status !== "fulfilled") {
      // project.list failed - can't proceed with session loading. Show empty
      // state rather than crashing into a blank screen.
      console.error("project.list failed:", projectListRes.reason);
      // Kick off deferred work even on failure (health check etc. still useful).
      queueMicrotask(() => void get().initDeferred());
      return;
    }
    const { projects } = projectListRes.value;
    set({ projects });

    if (projects.length === 0) {
      queueMicrotask(() => void get().initDeferred());
      return;
    }

    // Eagerly load the FIRST page of active sessions for every project so
    // the tree renders without a round-trip per expand. The paginated list
    // counts LOCAL threads only; worktree-bound threads are fetched in full
    // alongside (a directory holds few) and parked AFTER the local section,
    // so a project heavy with worktree threads still shows its first 5 local
    // rows without pressing "load more". The archived bin is also pre-fetched
    // (grouped by project) so the bottom section is ready.
    const byProject: Record<string, Session[]> = {};
    const hasMoreByProject: Record<string, boolean> = {};
    const totalByProject: Record<string, number> = {};
    const archivedByProject: Record<string, Session[]> = {};
    const archivedHasMoreByProject: Record<string, boolean> = {};
    try {
      await Promise.all(
        projects.map(async (p) => {
          // All three pages in parallel — over a high-RTT external network
          // the old serialized archived leg doubled the boot waterfall for
          // every project.
          const [active, worktreePage, archived] = await Promise.all([
            api.project.sessions({
              projectId: p.id,
              limit: SESSION_PAGE_SIZE,
              offset: 0,
              archived: false,
              worktree: "exclude",
            }),
            api.project.sessions({
              projectId: p.id,
              archived: false,
              worktree: "only",
              limit: WORKTREE_SESSIONS_FETCH_LIMIT,
            }),
            // First page only — both desktop and mobile paginate the archived
            // drawer on demand (ArchivedDialogButton / MobileSessionDrawer)
            // so startup never drags every historical archived row into RAM.
            api.project.sessions({
              projectId: p.id,
              archived: true,
              limit: ARCHIVED_PAGE_SIZE,
            }),
          ]);
          byProject[p.id] = [...active.sessions, ...worktreePage.sessions];
          hasMoreByProject[p.id] = active.hasMore;
          totalByProject[p.id] = active.total;
          if (archived.sessions.length > 0) {
            archivedByProject[p.id] = archived.sessions;
            if (archived.hasMore) archivedHasMoreByProject[p.id] = true;
          }
        }),
      );
    } catch (err) {
      console.error("project.sessions failed:", err);
    }

    // Pick the first non-archived project (fall back to the first project) and
    // its latest non-archived session as the landing target.
    const firstActive =
      projects.find((p) => !p.archived) ?? projects[0];
    const firstSessions = byProject[firstActive.id] ?? [];
    const firstSession = firstSessions.find((s) => !s.archived);

    // Restore the last-opened project/session (persisted on every session
    // activation) instead of always landing on the first project — so a restart
    // puts the user back where they left off. Validated against the CURRENT
    // project/session lists: a saved id that was deleted or archived since is
    // silently dropped and we fall back to the default first-project target.
    let landingProject = firstActive;
    let landingSession = firstSession;
    const lastProjectId =
      typeof fp[UI_LAST_PROJECT_SETTING_KEY] === "string" ? fp[UI_LAST_PROJECT_SETTING_KEY] : null;
    const lastSessionId =
      typeof fp[UI_LAST_SESSION_SETTING_KEY] === "string" ? fp[UI_LAST_SESSION_SETTING_KEY] : null;
    if (lastProjectId) {
      const savedProject = projects.find((p) => p.id === lastProjectId);
      if (savedProject) {
        landingProject = savedProject;
        const savedSessions = byProject[savedProject.id] ?? [];
        landingSession =
          savedSessions.find((s) => s.id === lastSessionId) ??
          savedSessions.find((s) => !s.archived);
      }
    }

    set({
      sessionsByProject: byProject,
      sessionsHasMoreByProject: hasMoreByProject,
      sessionsTotalByProject: totalByProject,
      archivedSessionsByProject: archivedByProject,
      archivedHasMoreByProject,
      pinnedSessions: pinnedRes.status === "fulfilled" ? pinnedRes.value.sessions : [],
      sessions: byProject[landingProject.id] ?? [],
      activeProjectId: landingProject.id,
      // Auto-expand the active project so its threads are visible on load —
      // merged on top of the hydrated expansion map above, not replacing it
      // (the hydration block ran earlier in this function).
      expandedProjects: { ...get().expandedProjects, [landingProject.id]: true },
      // Seed the tab list with the landing session (if any). In `single`
      // mode this is informational; in `tabs` mode it shows the initial
      // open tab. Either way the user starts with a coherent state.
      openTabs: landingSession ? [landingSession.id] : [],
      // The project list only NOW exists — an early-mounted stream sidebar
      // (leftBarMode hydrates before this) may have fetched its first page
      // unfiltered, because the persisted scope couldn't resolve against an
      // empty project list. Re-dirty so the scope-aware fetch supersedes it.
      streamDirty: true,
    });

    if (landingSession) {
      try {
        await get().selectSession(landingSession.id);
      } catch (err) {
        console.error("selectSession failed:", err);
      }
    }

    // Kick off deferred (non-critical) hydration after first paint.
    queueMicrotask(() => void get().initDeferred());
  },

  initDeferred: async () => {
    // Health check: spawn the claude binary to verify it works. This is the
    // single slowest IPC in init (~seconds), so it's fully fire-and-forget -
    // claudeInstalled stays null (UI shows a loading state) until it resolves.
    void api.claudeHealthCheck().then(
      (health) => set({ claudeInstalled: health.installed }),
      (err) => {
        console.error("healthCheck failed:", err);
        set({ claudeInstalled: false });
      },
    );

    // Custom-model configs for the model dropdown + auto-discovered Claude CLI config.
    void get().reloadCustomModels();
    void get().reloadClaudeCliConfig();

    // Registered AI backends for the provider picker.
    void get().reloadProviders();

    // Pi SDK models the user can pick from in the model dropdown. Lazy/async
    // — may take a moment on first run while the SDK loads; the dropdown
    // shows an empty state until it resolves.
    //
    // ON-DEMAND: the four non-Claude providers each cost a heavyweight
    // runtime to enumerate (measured: importing the Pi SDK is +60 MB and
    // ~1.4 s; starting the embedded `opencode serve` is a ~300 MB child
    // process). Loading all four on every boot paid that cost for providers
    // the user may never touch. They are loaded when the provider is first
    // selected instead (see `ensureProviderModelsLoaded`), and the
    // `*ModelsLoaded` flags keep "not loaded yet" distinguishable from
    // "loaded and genuinely empty" — the send guard and the pick validator
    // both need that distinction.
    void get().reloadAntigravityAccounts();

    // Skill list for the composer `/` menu (scans ~/.claude/skills + the
    // active project's .claude/skills).
    void get().reloadSkills();

    if (!get()._orchSubscribed) {
      set({ _orchSubscribed: true });
      // 自动化生命周期推送:任务行变化(运行开始/结束/状态翻转/清理)。
      // 桌面端走 Electron IPC，移动端/远程窗口走 SSE `event: automation`。
      api.on.automationEvent((msg) => {
        get().ingestAutomationEvent(msg.automationId);
      });
    }

    // Language server states (install/running) for the settings panel + Monaco.
    // Desktop-only: the web shim exposes no `api.lsp` surface (no editor /
    // settings panel on mobile), so skip it to avoid a spurious load error.
    if (isElectron) {
      void get().reloadLspLanguages();
      // Track the language-server lifecycle per (workspace, language) so the
      // editor toolbar can show a loading indicator while a server starts
      // (Java's jdtls can take minutes to import a project) and a failure
      // notice when it couldn't start. App-lifetime subscription — no teardown.
      api.on.lspEvent((msg) => {
        if (msg.type !== "stateChanged") return;
        const p = msg.payload as LspStateChangedPayload;
        if (
          !p ||
          (p.phase !== "starting" &&
            p.phase !== "running" &&
            p.phase !== "stopped" &&
            p.phase !== "importing")
        )
          return;
        set((s) => ({
          lspPhasesByWorkspace: {
            ...s.lspPhasesByWorkspace,
            [`${msg.workspacePath}::${msg.language}`]: { phase: p.phase, error: p.error, detail: p.detail },
          },
        }));
      });
    }

    // Deferred settings: one bulk read for everything non-critical-paint
    // (appearance, pane widths, IDE/git prefs). One IPC instead of four
    // sequential awaits that each did their own Promise.all internally.
    const ds = await api.setting
      .getMany({
        keys: [
          UI_RIGHT_PANEL_FONT_SIZE_SETTING_KEY,
          UI_USER_MSG_COLOR_SETTING_KEY,
          UI_ACCENT_COLOR_SETTING_KEY,
          UI_EDITOR_THEME_SETTING_KEY,
          UI_TERMINAL_THEME_SETTING_KEY,
          PLUGIN_APPS_PANEL_PLACEMENTS_SETTING_KEY,
          UI_SHORTCUTS_SETTING_KEY,
          UI_PANE_WIDTHS_SETTING_KEY,
          UI_RIGHT_PANEL_TAB_SETTING_KEY,
          UI_RIGHT_PANEL_RAIL_CONFIG_SETTING_KEY,
          UI_SETTINGS_SECTION_SETTING_KEY,
          UI_IDE_OPEN_FILES_SETTING_KEY,
          UI_IDE_ACTIVE_FILE_SETTING_KEY,
          UI_IDE_EXPANDED_DIRS_SETTING_KEY,
          UI_IDE_MD_ANNOTATIONS_SETTING_KEY,
          UI_IDE_EDITOR_MODE_SETTING_KEY,
          UI_GIT_DIFF_OPEN_MODE_SETTING_KEY,
          UI_DIFF_SHOW_LINE_NUMBERS_SETTING_KEY,
          UI_COMMIT_GEN_MODEL_SETTING_KEY,
          UI_COMMIT_GEN_PROMPT_SETTING_KEY,
          UI_CUSTOM_COMMANDS_BY_PROJECT_SETTING_KEY,
          UI_CONFLICT_RESOLVE_MODEL_SETTING_KEY,
          UI_TITLE_GEN_ENABLED_SETTING_KEY,
          UI_TITLE_GEN_MODEL_SETTING_KEY,
          AGENT_OUTPUT_STYLE_SETTING_KEY,
          UI_GIT_COLLAPSED_REPOS_SETTING_KEY,
          UI_PASTE_TAG_THRESHOLD_CHARS_SETTING_KEY,
          UI_VOICE_LANG_SETTING_KEY,
          UI_VOICE_ENGINE_SETTING_KEY,
          UI_VOICE_MIC_PERMISSION_SETTING_KEY,
          UI_VOICE_MODEL_DIR_SETTING_KEY,
          AUTO_ARCHIVE_SETTING_KEY,
          UI_GESTURES_SETTING_KEY,
          TERMINAL_POSITION_SETTING_KEY,
          TERMINAL_CLI_ENABLED_SETTING_KEY,
          UI_QUICK_REPLIES_SETTING_KEY,
          BROWSER_SEARCH_ENGINE_SETTING_KEY,
          BROWSER_RESTORE_TABS_SETTING_KEY,
          BROWSER_SAVED_TABS_SETTING_KEY,
        ],
      })
      .catch((err) => {
        console.error("setting.getMany(deferred) failed:", err);
        return {} as Record<string, string | null>;
      });

    // Appearance extras (right-panel font size, user-message bg, accent color).
    // chatFontSize was already loaded in init() - only the rest here.
    try {
      const rpFontRaw = ds[UI_RIGHT_PANEL_FONT_SIZE_SETTING_KEY];
      if (rpFontRaw != null) {
        const px = Number(rpFontRaw);
        if (Number.isFinite(px)) set({ rightPanelFontSize: clampRightPanelFontSize(px) });
      }
      const pasteThresholdRaw = ds[UI_PASTE_TAG_THRESHOLD_CHARS_SETTING_KEY];
      if (pasteThresholdRaw != null) {
        const n = Number(pasteThresholdRaw);
        if (Number.isFinite(n)) set({ pasteTagThresholdChars: clampPasteTagThresholdChars(n) });
      }
      const colorRaw = ds[UI_USER_MSG_COLOR_SETTING_KEY];
      if (colorRaw && RGB_TRIPLET_RE.test(colorRaw)) set({ userMessageColor: colorRaw });
      // accentColor is unified across the system (built into styles.css); custom overrides are ignored.
      // Editor color scheme (per-mode Monaco theme ids; unknown ids inside a
      // corrupt row fall back to the defaults field-by-field).
      if (ds[UI_EDITOR_THEME_SETTING_KEY] != null) {
        lastRawEditorThemeSetting = ds[UI_EDITOR_THEME_SETTING_KEY];
        set({ editorTheme: parseEditorThemeChoice(ds[UI_EDITOR_THEME_SETTING_KEY]) });
      }
      if (ds[UI_TERMINAL_THEME_SETTING_KEY]) {
        set({ terminalTheme: ds[UI_TERMINAL_THEME_SETTING_KEY] });
      }
      if (ds[PLUGIN_APPS_PANEL_PLACEMENTS_SETTING_KEY] != null) {
        set({
          pluginPanelPlacementOverrides: parsePluginPanelPlacements(
            ds[PLUGIN_APPS_PANEL_PLACEMENTS_SETTING_KEY],
          ),
        });
      }
      if (ds[UI_RIGHT_PANEL_RAIL_CONFIG_SETTING_KEY] != null) {
        try {
          const parsed = RightPanelRailConfigSchema.safeParse(
            JSON.parse(ds[UI_RIGHT_PANEL_RAIL_CONFIG_SETTING_KEY]!),
          );
          if (parsed.success) {
            set({ rightPanelRailConfig: parsed.data });
          }
        } catch {
          // Ignore malformed persisted blob — defaults stay in place.
        }
      }
      if (isElectron && !pluginAppsEventSubscribed) {
        pluginAppsEventSubscribed = true;
        api.on.pluginAppsEvent((msg) => {
          const ev = msg.event;
          if (ev.kind === "changed") {
            void get().reloadPluginApps();
          } else if (ev.kind === "reloadFrame") {
            set((s) => ({
              pluginFrameReloadNonceByKey: {
                ...s.pluginFrameReloadNonceByKey,
                [ev.pluginKey]: (s.pluginFrameReloadNonceByKey[ev.pluginKey] ?? 0) + 1,
              },
            }));
          } else if (ev.kind === "log") {
            set((s) => {
              const prev = s.pluginAppLogsByKey[ev.entry.pluginKey] ?? [];
              const next = [...prev, ev.entry].slice(-100);
              return {
                pluginAppLogsByKey: {
                  ...s.pluginAppLogsByKey,
                  [ev.entry.pluginKey]: next,
                },
              };
            });
          } else if (ev.kind === "workerStatus") {
            set((s) => ({
              pluginApps: s.pluginApps.map((p) =>
                p.key === ev.pluginKey ? { ...p, workerStatus: ev.status } : p,
              ),
            }));
          } else if (ev.kind === "revealPanel") {
            const st = get();
            const plugin = st.pluginApps.find((p) => p.key === ev.pluginKey);
            const panel = plugin?.panels.find((pl) => pl.id === ev.panelId);
            const tabKey = makePluginPanelTabKey(ev.pluginKey, ev.panelId);
            const preferredPlacement = st.pluginPanelPlacementOverrides[tabKey];
            const targetPlacement =
              ev.placement ?? preferredPlacement ?? panel?.defaultPlacement ?? "sidebar";
            if (targetPlacement === "mainTab" && panel?.allowMainTab) {
              st.openPluginPanelTab(ev.pluginKey, ev.panelId);
            } else {
              if (st.openPluginPanelTabs.includes(tabKey)) {
                st.closePluginPanelTab(tabKey);
              }
              st.selectRightPluginPanel(tabKey);
            }
          }
        });
      }
      if (isElectron) {
        void get().reloadPluginApps();
      }
      // Voice-input prefs. Validate against the schemas so a corrupt row can't
      // crash the store; keep defaults otherwise.
      const voiceLangRaw = ds[UI_VOICE_LANG_SETTING_KEY];
      if (voiceLangRaw && voiceLangRaw.length <= 20) set({ voiceLang: voiceLangRaw });
      const voiceEngineRaw = ds[UI_VOICE_ENGINE_SETTING_KEY];
      if (voiceEngineRaw === "zipformer" || voiceEngineRaw === "parakeet") {
        set({ voiceEngine: voiceEngineRaw });
      }
      const voiceMicRaw = ds[UI_VOICE_MIC_PERMISSION_SETTING_KEY];
      if (voiceMicRaw === "granted" || voiceMicRaw === "denied") set({ voiceMicPermission: voiceMicRaw });
      const voiceModelDirRaw = ds[UI_VOICE_MODEL_DIR_SETTING_KEY];
      if (voiceModelDirRaw) set({ voiceModelDir: voiceModelDirRaw });
      // Mic visibility: a model must be selected AND on disk — modelList
      // rescans the root, so this is authoritative, not just the setting row.
      void get().refreshVoiceModelStatus();
      // Shortcut overrides — parsed from the ui.shortcuts JSON blob.
      // safeParse rejects malformed blobs so a corrupt row can't crash the
      // store; on failure we keep the empty default (all defaults apply).
      const shortcutsRaw = ds[UI_SHORTCUTS_SETTING_KEY];
      if (shortcutsRaw) {
        const parsed = ShortcutBindingsSchema.safeParse(JSON.parse(shortcutsRaw));
        if (parsed.success) set({ shortcutOverrides: parsed.data });
      }
      // Mouse gestures — same overrides-only pattern as shortcuts; safeParse
      // rejects malformed blobs so a corrupt row can't crash the store.
      const gesturesRaw = ds[UI_GESTURES_SETTING_KEY];
      if (gesturesRaw) {
        const parsed = GestureSettingsSchema.safeParse(JSON.parse(gesturesRaw));
        if (parsed.success) set({ gestureSettings: parsed.data });
      }
    } catch (err) {
      console.error("apply(appearance deferred) failed:", err);
    }

    // Session auto-archive rules (JSON blob). parseAutoArchiveConfig never
    // throws — malformed rows fall back to the disabled default.
    const autoArchiveRaw = ds[AUTO_ARCHIVE_SETTING_KEY];
    if (autoArchiveRaw) set({ autoArchiveConfig: parseAutoArchiveConfig(autoArchiveRaw) });

    // Stream-tail quick-reply bar config (JSON blob). Never throws.
    const quickRepliesRaw = ds[UI_QUICK_REPLIES_SETTING_KEY];
    if (quickRepliesRaw) set({ quickRepliesConfig: parseQuickRepliesConfig(quickRepliesRaw) });

    // Draggable pane widths (one JSON blob).
    try {
      const paneRaw = ds[UI_PANE_WIDTHS_SETTING_KEY];
      if (paneRaw) {
        const parsed = JSON.parse(paneRaw) as Partial<{
          leftPct: number;
          right: number;
          browserRight: number;
          bottomTerminal: number;
          editor: number;
          previewRight: number;
          fileTreeSplitPct: number;
          gitDiffSplitPct: number;
        }>;

        const patch: Partial<SessionState> = {};
        if (parsed && typeof parsed === "object") {
          // Only `leftPct` is read — the legacy `left` (px) field from the old
          // fixed-width layout is deliberately dropped; the redesigned 3:7
          // layout starts everyone at the percentage default.
          if (Number.isFinite(parsed.leftPct)) patch.leftWidthPct = clampLeftWidthPct(parsed.leftPct!);
          if (Number.isFinite(parsed.right)) {
            // Clamp against the live row width so a width dragged up to the
            // 2:8 cap survives a restart (the fixed 640px cap is gone).
            const leftPct = Number.isFinite(parsed.leftPct)
              ? parsed.leftPct!
              : get().leftWidthPct;
            patch.rightWidth = clampRightWidth(
              parsed.right!,
              centerRightRowWidth(get().leftOpen, leftPct),
            );
          }
          if (Number.isFinite(parsed.bottomTerminal)) {
            patch.bottomTerminalHeight = clampBottomTerminalHeight(parsed.bottomTerminal!);
          }
          if (Number.isFinite(parsed.editor)) patch.editorWidthPct = clampEditorWidthPct(parsed.editor!);
          if (patch.rightWidth != null) patch.normalRightWidth = patch.rightWidth;
          if (Number.isFinite(parsed.previewRight)) {
            const leftPct = Number.isFinite(parsed.leftPct) ? parsed.leftPct! : get().leftWidthPct;
            patch.previewRightWidth = clampRightWidth(parsed.previewRight!, centerRightRowWidth(get().leftOpen, leftPct));
          }
          if (Number.isFinite(parsed.browserRight)) {
            const leftPct = Number.isFinite(parsed.leftPct) ? parsed.leftPct! : get().leftWidthPct;
            patch.browserRightWidth = clampRightWidth(parsed.browserRight!, centerRightRowWidth(get().leftOpen, leftPct));
          }
          if (Number.isFinite(parsed.fileTreeSplitPct)) {
            patch.fileTreeSplitPct = clampFileTreeSplitPct(parsed.fileTreeSplitPct!);
          }
          if (Number.isFinite(parsed.gitDiffSplitPct)) {
            patch.gitDiffSplitPct = clampGitDiffSplitPct(parsed.gitDiffSplitPct!);
          }
          if (Object.keys(patch).length > 0) set(patch);

        }

        // tabs mode + sidebar preview placement: the right pane IS the
        // preview stage, but the width snapshot above stores the COLLAPSED
        // width (see schedulePaneWidthPersist) and the expanded flag is
        // never hydrated — re-expand to preview width so a restart doesn't
        // squeeze the dual-column FilesPanel into a 250px strip. Mirrors
        // what setTabsFilePreviewPlacement("sidebar") does on click.
        if (
          get().tabsFilePreviewPlacement === "sidebar" &&
          !get().isRightPreviewExpanded
        ) {
          const s = get();
          set({
            rightWidth: clampRightWidth(
              Math.max(s.previewRightWidth, 950),
              centerRightRowWidth(s.leftOpen, s.leftWidthPct),
            ),
            isRightPreviewExpanded: true,
          });
        }
      }
    } catch (err) {
      console.error("apply(paneWidths) failed:", err);
    }

    // Settings modal: restore the last-viewed section. Kept as a raw string —
    // SettingsPage validates it against its nav table when the modal opens
    // (unknown ids from an older build fall back to the first nav item).
    const settingsSectionRaw = ds[UI_SETTINGS_SECTION_SETTING_KEY];
    if (settingsSectionRaw) set({ settingsLastSection: settingsSectionRaw });

    // IDE right-panel prefs (active tab, open files, active file, expanded tree
    // dirs, editor mode, diff mode, commit-gen model/prompt, custom commands,
    // conflict-resolve model). All optional JSON-in-settings.
    try {
      const tabRaw = ds[UI_RIGHT_PANEL_TAB_SETTING_KEY];
      const openRaw = ds[UI_IDE_OPEN_FILES_SETTING_KEY];
      const activeRaw = ds[UI_IDE_ACTIVE_FILE_SETTING_KEY];
      const dirsRaw = ds[UI_IDE_EXPANDED_DIRS_SETTING_KEY];
      const modeRaw = ds[UI_IDE_EDITOR_MODE_SETTING_KEY];
      const diffModeRaw = ds[UI_GIT_DIFF_OPEN_MODE_SETTING_KEY];
      const commitModelRaw = ds[UI_COMMIT_GEN_MODEL_SETTING_KEY];
      const commitPromptRaw = ds[UI_COMMIT_GEN_PROMPT_SETTING_KEY];
      const commandsByProjectRaw = ds[UI_CUSTOM_COMMANDS_BY_PROJECT_SETTING_KEY];
      const conflictModelRaw = ds[UI_CONFLICT_RESOLVE_MODEL_SETTING_KEY];
      const titleGenEnabledRaw = ds[UI_TITLE_GEN_ENABLED_SETTING_KEY];
      const titleGenModelRaw = ds[UI_TITLE_GEN_MODEL_SETTING_KEY];

      if (tabRaw === "files" || tabRaw === "git" || tabRaw === "browser") {
        if (tabRaw === "browser" && !get().isRightPreviewExpanded) {
          const s = get();
          set({
            rightPanelTab: "browser",
            rightWidth: clampRightWidth(
              s.browserRightWidth,
              centerRightRowWidth(s.leftOpen, s.leftWidthPct),
            ),
          });
        } else {
          set({ rightPanelTab: tabRaw });
        }
      }
      const searchEngineRaw = ds[BROWSER_SEARCH_ENGINE_SETTING_KEY];
      if (
        searchEngineRaw === "bing" ||
        searchEngineRaw === "baidu" ||
        searchEngineRaw === "google" ||
        searchEngineRaw === "duckduckgo"
      ) {
        set({ browserSearchEngine: searchEngineRaw });
      }
      const restoreTabsRaw = ds[BROWSER_RESTORE_TABS_SETTING_KEY];
      const restoreTabsEnabled = restoreTabsRaw !== "0";
      set({ browserRestoreTabs: restoreTabsEnabled });
      if (restoreTabsEnabled) {
        const savedTabsRaw = ds[BROWSER_SAVED_TABS_SETTING_KEY];
        if (savedTabsRaw) {
          try {
            const parsed = JSON.parse(savedTabsRaw) as Record<
              string,
              Array<{ url?: string; title?: string; favicon?: string }>
            >;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              const restoredByProject: Record<string, BrowserTab[]> = {};
              const restoredActiveByProject: Record<string, string | null> = {};
              for (const [pid, entries] of Object.entries(parsed)) {
                if (!Array.isArray(entries)) continue;
                const tabs: BrowserTab[] = entries
                  .filter((e) => e && typeof e.url === "string" && e.url.trim().length > 0)
                  .slice(0, 12)
                  .map((e, idx) => ({
                    id: `restored-${pid}-${idx}-${Date.now()}`,
                    browserId: "",
                    url: e.url!,
                    title: typeof e.title === "string" ? e.title : "",
                    favicon: typeof e.favicon === "string" ? e.favicon : undefined,
                    loading: false,
                    canGoBack: false,
                    canGoForward: false,
                    pickMode: false,
                    device: "desktop" as const,
                    lazy: true,
                  }));
                if (tabs.length > 0) {
                  restoredByProject[pid] = tabs;
                  restoredActiveByProject[pid] = tabs[0].id;
                }
              }
              if (Object.keys(restoredByProject).length > 0) {
                set((s) => {
                  const curPid = s.activeProjectId;
                  const mergedByProject = { ...s.browserTabsByProject };
                  const mergedActiveByProject = { ...s.browserActiveTabIdByProject };
                  for (const [pid, tabs] of Object.entries(restoredByProject)) {
                    if (isOnlyBlankStartTabs(mergedByProject[pid])) {
                      mergedByProject[pid] = tabs;
                      mergedActiveByProject[pid] = restoredActiveByProject[pid] ?? tabs[0].id;
                    }
                  }
                  const activeTabs = curPid ? (restoredByProject[curPid] ?? []) : [];
                  const replaceCurrent = isOnlyBlankStartTabs(s.browserTabs) && activeTabs.length > 0;
                  return {
                    browserTabsByProject: mergedByProject,
                    browserActiveTabIdByProject: mergedActiveByProject,
                    ...(replaceCurrent
                      ? {
                          browserTabs: activeTabs,
                          browserActiveTabId: activeTabs[0].id,
                          browserTabCount: activeTabs.length,
                        }
                      : {}),
                  };
                });
              }
            }
          } catch {
            /* malformed saved tabs — ignore */
          }
        }
      }
      const termPosRaw = ds[TERMINAL_POSITION_SETTING_KEY];
      if (termPosRaw === "bottom" || termPosRaw === "right") {
        set({ terminalPosition: termPosRaw });
        if (termPosRaw === "bottom" && get().rightPanelTab === "terminal") {
          set({ rightPanelTab: "files" });
        }
      }
      // Terminal-CLI enable map — unknown/garbage values keep the factory
      // default (all enabled); the map only records explicit toggles.
      const termCliRaw = ds[TERMINAL_CLI_ENABLED_SETTING_KEY];
      if (termCliRaw) {
        try {
          const obj = JSON.parse(termCliRaw);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            const map: Record<string, boolean> = {};
            for (const [k, v] of Object.entries(obj)) {
              if (typeof v === "boolean") map[k] = v;
            }
            set({ terminalCliEnabled: map });
          }
        } catch {
          /* malformed JSON — leave the all-enabled default */
        }
      }
      if (modeRaw === "tabs" || modeRaw === "replace") set({ ideEditorMode: modeRaw });
      if (diffModeRaw === "center" || diffModeRaw === "dialog") set({ gitDiffOpenMode: diffModeRaw });
      const diffLineNumbersRaw = ds[UI_DIFF_SHOW_LINE_NUMBERS_SETTING_KEY];
      if (diffLineNumbersRaw != null) {
        set({ diffShowLineNumbers: diffLineNumbersRaw === "true" });
      }
      set({ commitGenModel: commitModelRaw || null });
      if (commitPromptRaw) set({ commitGenPrompt: commitPromptRaw });
      set({ conflictResolveModel: conflictModelRaw || null });
      set({ titleGenEnabled: titleGenEnabledRaw === "on" });
      set({ titleGenModel: titleGenModelRaw || null });
      const outputStyleRaw = ds[AGENT_OUTPUT_STYLE_SETTING_KEY];
      set({ outputStyle: outputStyleRaw || null });
      const parseBucket = <T>(raw: string | null): Record<string, T> => {
        if (!raw) return {};
        try {
          const obj = JSON.parse(raw);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj as Record<string, T>;
        } catch {
          /* malformed JSON - leave empty */
        }
        return {};
      };
      const parsedOpen = parseBucket<string[]>(openRaw);
      const parsedActive = parseBucket<string | null>(activeRaw);
      const parsedDirs = parseBucket<string[]>(dirsRaw);
      // Apply IDE file/dir state, dropping paths that belong to no project.
      const projects = get().projects;
      const projectById = new Map(projects.map((p) => [p.id, p]));
      const filterProjectPaths = (pid: string, paths: string[]) => {
        const proj = projectById.get(pid);
        if (!proj) return [];
        return paths.filter((p) => isPathWithinRoot(proj.path, p));
      };
      const openByProject: Record<string, string[]> = {};
      const activeByProject: Record<string, string | null> = {};
      const dirsByProject: Record<string, string[]> = {};
      for (const pid of Object.keys(parsedOpen)) {
        const filtered = filterProjectPaths(pid, parsedOpen[pid] ?? []);
        if (filtered.length > 0) openByProject[pid] = filtered;
      }
      for (const pid of Object.keys(parsedActive)) {
        const proj = projectById.get(pid);
        const active = parsedActive[pid];
        if (proj && active && isPathWithinRoot(proj.path, active)) {
          const open = openByProject[pid] ?? [];
          activeByProject[pid] = open.includes(active) ? active : (open[0] ?? null);
        }
      }
      for (const pid of Object.keys(parsedDirs)) {
        const filtered = filterProjectPaths(pid, parsedDirs[pid] ?? []);
        if (filtered.length > 0) dirsByProject[pid] = filtered;
      }
      const parsedAnnotations = parseMdAnnotationsMap(ds[UI_IDE_MD_ANNOTATIONS_SETTING_KEY]);
      const annotationsByProject: Record<string, MdAnnotation[]> = {};
      for (const pid of Object.keys(parsedAnnotations)) {
        const proj = projectById.get(pid);
        if (!proj) continue;
        const filtered = parsedAnnotations[pid].filter((a) => isPathWithinRoot(proj.path, a.filePath));
        if (filtered.length > 0) annotationsByProject[pid] = filtered;
      }
      set({
        ideOpenFilesByProject: openByProject,
        ideActiveFileByProject: activeByProject,
        ideExpandedDirsByProject: dirsByProject,
        mdAnnotationsByProject: annotationsByProject,
      });
      // Per-project terminal quick-commands.
      {
        const rawMap = parseBucket<unknown>(commandsByProjectRaw);
        const validated: Record<string, CustomCommand[]> = {};
        for (const [pid, rawList] of Object.entries(rawMap)) {
          if (!Array.isArray(rawList)) continue;
          const valid = rawList.filter(
            (c): c is CustomCommand =>
              !!c &&
              typeof c === "object" &&
              typeof c.id === "string" &&
              typeof c.name === "string" &&
              typeof c.command === "string",
          );
          validated[pid] = valid;
        }
        set({ customCommandsByProject: validated });
      }
    } catch (err) {
      console.error("apply(ide deferred) failed:", err);
    }

    // Collapsed git repo card states.
    try {
      const raw = ds[UI_GIT_COLLAPSED_REPOS_SETTING_KEY];
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          set({ collapsedGitRepos: parsed as Record<string, boolean> });
        }
      }
    } catch (err) {
      console.error("apply(gitCollapsedRepos) failed:", err);
    }
  },

  addProjectFromFolder: async () => {
    const { path } = await api.pickFolder();
    if (!path) return null;

    // Normalize the chosen path so the same folder isn't imported twice under
    // different surface forms (drive-letter case, forward vs. back slashes,
    // trailing separator). Comparison is case-insensitive on Windows/macOS
    // where the filesystem is case-insensitive; on Linux paths stay as-is
    // (toLowerCase on a Linux path would wrongly merge distinct folders, but
    // it's harmless there because the only difference is the slashes).
    const normalize = (p: string) =>
      p
        .replace(/\\/g, "/")
        .replace(/\/+$/, "")
        .toLowerCase();
    const normalized = normalize(path);

    // An existing project already points at this folder. Don't create a
    // duplicate - just activate it (restoring if it was archived) so the user
    // lands on the folder they picked without a second entry.
    const existing = get().projects.find((p) => normalize(p.path) === normalized);
    if (existing) {
      if (existing.archived) {
        await get().archiveProject(existing.id, false);
      }
      await get().selectProject(existing.id);
      return existing.id;
    }

    const name = path.replace(/\\/g, "/").split("/").pop() ?? path;
    const { project } = await api.project.create({ name, path });
    set((s) => ({
      projects: [...s.projects, project],
      sessionsByProject: { ...s.sessionsByProject, [project.id]: [] },
      sessionsHasMoreByProject: { ...s.sessionsHasMoreByProject, [project.id]: false },
      sessionsTotalByProject: { ...s.sessionsTotalByProject, [project.id]: 0 },
      activeProjectId: project.id,
      sessions: [],
      activeSessionId: null,
      // Expand the newly added project.
      expandedProjects: { ...s.expandedProjects, [project.id]: true },
      ...projectBrowserSwitchPatch(s, project.id),
    }));
    // Load skills for the freshly activated project's `/` menu.
    void get().reloadSkills();
    // Fresh Java workspace → start its import immediately in the background.
    get().prewarmJavaLspForActiveProject();
    return project.id;
  },

  /** Switch the active project and (re)load its session list from cache. */
  selectProject: async (projectId) => {
    const sessions = get().sessionsByProject[projectId] ?? [];
    // Pick the latest non-archived session of this project to land on.
    // Pinned rows aren't in the project's list (they render in the global
    // pinned section) — fall back to the project's most recent pinned row
    // so a project whose threads are ALL pinned still lands on one instead
    // of the empty state.
    const next =
      sessions.find((s) => !s.archived) ??
      get().pinnedSessions.find((s) => s.projectId === projectId && !s.archived);

    set((s) => ({
      activeProjectId: projectId,
      sessions,
      activeSessionId: next?.id ?? null,
      expandedProjects: { ...s.expandedProjects, [projectId]: true },
      // Switching projects is a hard reset of the tab strip — tabs belong to
      // a project, so we don't carry them across. The new project lands on
      // its own first session.
      openTabs: next ? [next.id] : [],
      ...projectBrowserSwitchPatch(s, projectId),
    }));
    // Catch up the worktree section for the newly selected project (see
    // toggleProjectExpanded — incremental echoes in between, refetch here).
    void get().loadWorktreeSessions(projectId);
    // An explicit project selection is the new "where I am" — remember it as
    // the next launch's landing project. A project WITH sessions persists via
    // selectSession → syncConfigFromSession below; an EMPTY project otherwise
    // silently fell back to the first project on restart.
    void api.setting.set({ key: UI_LAST_PROJECT_SETTING_KEY, value: projectId });
    if (next) {
      await get().selectSession(next.id);
    } else if (get().providerId === "antigravity-acp") {
      const targetAccountId = resolveSessionAntigravityAccountId(get(), null, projectId);
      void get().ensureProviderModelsLoaded("antigravity-acp", targetAccountId);
    }
    // Skills are project-scoped (project's .claude/skills overlays the global
    // dir), so refresh the composer `/` menu for the newly active project.
    void get().reloadSkills();
    // Start the Java import for the newly active project in the background
    // so opening a Java file later doesn't wait behind it.
    get().prewarmJavaLspForActiveProject();
  },

  toggleProjectExpanded: (projectId) => {
    const wasExpanded = !!get().expandedProjects[projectId];
    set((s) => {
      // Collapsing resets the per-project pagination cache back to the first
      // page so the next expand shows the initial slice again (instead of the
      // full list accumulated by "加载更多"). The server-side total is
      // unchanged, so `hasMore` is recomputed from it; the list is trimmed in
      // place — no IPC, no flicker. The trim keeps the array head, i.e. the
      // LOCAL section; worktree rows past the page may linger until the
      // expand-path refetch below restores the full section.
      if (!wasExpanded) {
        return {
          expandedProjects: { ...s.expandedProjects, [projectId]: true },
        };
      }
      const prevList = s.sessionsByProject[projectId] ?? EMPTY_SESSIONS;
      const total = s.sessionsTotalByProject[projectId] ?? prevList.length;
      // Reset ONLY the local section's pagination cache — the worktree
      // section is not paginated, so there is nothing to reset there, and
      // trimming it away would evict OPEN worktree threads from the cache:
      // tab / toolbar titles resolve by id against these caches (the stream
      // fallback is stale or empty in tree mode), so a trimmed row renders
      // "(unknown)" and syncConfigFromSession silently no-ops (reproduced:
      // open a worktree thread → collapse its project).
      const { local, worktree } = splitSessionSections(prevList);
      const trimmed = [...local.slice(0, SESSION_PAGE_SIZE), ...worktree];
      const isActive = projectId === s.activeProjectId;
      return {
        expandedProjects: { ...s.expandedProjects, [projectId]: false },
        sessionsByProject: { ...s.sessionsByProject, [projectId]: trimmed },
        sessionsHasMoreByProject: {
          ...s.sessionsHasMoreByProject,
          [projectId]: total > SESSION_PAGE_SIZE,
        },
        sessions: isActive ? trimmed : s.sessions,
      };
    });
    // Expanding refreshes the worktree section: `session.changed` echoes
    // maintain it incrementally in between, and this is the cheap catch-up
    // that also re-syncs its updated_at order after local mutations.
    if (!wasExpanded) void get().loadWorktreeSessions(projectId);
    persistLeftbarExpansion(get);
  },

  // Worktree group nodes hold few sessions (one directory, few threads), so
  // unlike toggleProjectExpanded there is no pagination cache to reset — a
  // pure expand-state flip. Groups render COLLAPSED by default (absent key),
  // so the flip tests plain truthiness: flipping an untouched (undefined)
  // group OPENS it, flipping an open one folds it back.
  toggleWorktreeExpanded: (worktreePath) => {
    set((s) => {
      const key = normWorktreeKey(worktreePath);
      return {
        expandedWorktrees: { ...s.expandedWorktrees, [key]: !s.expandedWorktrees[key] },
      };
    });
    persistLeftbarExpansion(get);
  },

  setProjectWorktreeView: (projectId, on) =>
    set((s) => {
      if (!!s.worktreeViewByProject[projectId] === on) return s;
      return { worktreeViewByProject: { ...s.worktreeViewByProject, [projectId]: on } };
    }),

  renameWorktree: async (worktreePath, name) => {
    const key = normWorktreeKey(worktreePath);
    const trimmed = name.trim();
    const next = { ...get().worktreeNames };
    if (trimmed) next[key] = trimmed;
    else delete next[key];
    // Optimistic local patch — the group header renames immediately; the
    // settings write is fire-and-forget (a failed write costs the name on
    // next boot, same trade-off as the other cosmetic settings).
    set({ worktreeNames: next });
    try {
      await api.setting.set({ key: WORKTREE_NAMES_SETTING_KEY, value: JSON.stringify(next) });
    } catch (err) {
      console.error("setting.set(worktreeNames) failed:", err);
    }
  },

  setArchivedViewOpen: (open) => {
    set({ archivedViewOpen: open });
    persistLeftbarExpansion(get);
  },

  // Group headers (grouped project view) default OPEN, so this map stores
  // the collapsed ones — the flip mirrors toggleWorktreeExpanded's plain
  // truthiness test: flipping an untouched (undefined) group folds it.
  toggleGroupCollapsed: (groupName) => {
    set((s) => {
      return {
        collapsedGroups: { ...s.collapsedGroups, [groupName]: !s.collapsedGroups[groupName] },
      };
    });
    persistLeftbarExpansion(get);
  },

  setPinnedSessionsOpen: (open) => {
    set({ pinnedSessionsOpen: open });
    persistLeftbarExpansion(get);
  },

  setPinnedProjectsOpen: (open) => {
    set({ pinnedProjectsOpen: open });
    persistLeftbarExpansion(get);
  },

  /** Fetch the next page of active LOCAL sessions for a project and append
   *  to the cached list's local section (the worktree section parked after
   *  it is untouched). Updates `hasMore` / `total` from the server response
   *  so the "加载更多" affordance reflects the truth. No-op when nothing
   *  more to load. */
  loadMoreSessions: async (projectId) => {
    if (!get().sessionsHasMoreByProject[projectId]) return;
    // The offset counts LOCAL rows only — the worktree section after them is
    // not part of this list's pagination.
    const offset = splitSessionSections(get().sessionsByProject[projectId] ?? []).local.length;
    const page = await api.project.sessions({
      projectId,
      limit: SESSION_PAGE_SIZE,
      offset,
      archived: false,
      worktree: "exclude",
    });
    set((s) => {
      const { local, worktree } = splitSessionSections(s.sessionsByProject[projectId] ?? []);
      // De-dup in case a session was created mid-fetch (newest-first means
      // newly-created rows would slide in ahead of the next page; we drop
      // any overlap by id rather than risk showing a row twice).
      const seen = new Set(local.map((x) => x.id));
      const merged = [...local, ...page.sessions.filter((x) => !seen.has(x.id)), ...worktree];
      const isActive = projectId === s.activeProjectId;
      return {
        sessionsByProject: { ...s.sessionsByProject, [projectId]: merged },
        sessionsHasMoreByProject: { ...s.sessionsHasMoreByProject, [projectId]: page.hasMore },
        sessionsTotalByProject: { ...s.sessionsTotalByProject, [projectId]: page.total },
        sessions: isActive ? merged : s.sessions,
      };
    });
  },

  loadMoreArchivedSessions: async (projectId) => {
    if (!get().archivedHasMoreByProject[projectId]) return;
    if (get().loadingArchivedByProject[projectId]) return;
    const offset = (get().archivedSessionsByProject[projectId] ?? []).length;
    set((s) => ({
      loadingArchivedByProject: { ...s.loadingArchivedByProject, [projectId]: true },
    }));
    try {
      const page = await api.project.sessions({
        projectId,
        archived: true,
        limit: ARCHIVED_PAGE_SIZE,
        offset,
      });
      set((s) => {
        const prev = s.archivedSessionsByProject[projectId] ?? [];
        // De-dup by id — a row archived mid-fetch lands in the bin via the
        // session.changed reducer and would otherwise appear twice.
        const seen = new Set(prev.map((x) => x.id));
        const merged = [...prev, ...page.sessions.filter((x) => !seen.has(x.id))];
        const hasMoreByProject = { ...s.archivedHasMoreByProject };
        if (page.hasMore) hasMoreByProject[projectId] = true;
        else delete hasMoreByProject[projectId];
        return {
          archivedSessionsByProject: { ...s.archivedSessionsByProject, [projectId]: merged },
          archivedHasMoreByProject: hasMoreByProject,
          loadingArchivedByProject: { ...s.loadingArchivedByProject, [projectId]: false },
        };
      });
    } catch {
      // Leave hasMore as-is so the user can retry by tapping the row again.
      set((s) => ({
        loadingArchivedByProject: { ...s.loadingArchivedByProject, [projectId]: false },
      }));
    }
  },

  ensureSessionDetail: async (sessionId) => {
    // Both desktop and mobile list endpoints now return slim rows (nulling the
    // 8 heavy JSON columns), so fetch the full row once on demand before
    // hydrating turn-files / transcripts / usage history.
    if (get().sessionDetailLoadedBySession[sessionId]) return;
    if (pendingSessionDetail.has(sessionId)) return;
    pendingSessionDetail.add(sessionId);
    try {
      const { session } = await api.session.get({ sessionId });
      if (session) patchSessionRowBuckets(set, session);
      // Mark loaded even when the row is gone (deleted on another client) —
      // a missing row can never gain a payload, and re-fetching on every tab
      // flip would just burn a round trip.
      set((s) => ({
        sessionDetailLoadedBySession: {
          ...s.sessionDetailLoadedBySession,
          [sessionId]: true,
        },
      }));
    } catch {
      // Network hiccup — leave the flag unset so the next open retries.
    } finally {
      pendingSessionDetail.delete(sessionId);
    }
  },

  loadWorktreeSessions: async (projectId) => {
    const seq = (worktreeFetchSeq[projectId] ?? 0) + 1;
    worktreeFetchSeq[projectId] = seq;
    const res = await api.project.sessions({
      projectId,
      archived: false,
      worktree: "only",
      limit: WORKTREE_SESSIONS_FETCH_LIMIT,
    });
    set((s) => {
      // A newer fetch for this project superseded us — applying would revert it.
      if (worktreeFetchSeq[projectId] !== seq) return {};
      const prev = s.sessionsByProject[projectId];
      if (!prev) return {}; // cache not loaded yet — init brings both sections
      const { local, worktree } = splitSessionSections(prev);
      // Union with rows that landed in the section while this fetch was in
      // flight (echo-inserted after the server snapshot) — the next full
      // fetch prunes them for real if they no longer belong.
      const fetchedIds = new Set(res.sessions.map((x) => x.id));
      const strays = worktree.filter((x) => !fetchedIds.has(x.id));
      const safeWt = preserveSessionDetails(worktree, res.sessions, s.sessionDetailLoadedBySession);
      const merged = [...local, ...safeWt, ...strays];
      if (merged.length === prev.length && merged.every((x, i) => x === prev[i])) return {};
      const isActive = projectId === s.activeProjectId;
      return {
        sessionsByProject: { ...s.sessionsByProject, [projectId]: merged },
        sessions: isActive ? merged : s.sessions,
      };
    });
  },

  startSession: async (projectIdArg, overrides) => {
    const projectId = projectIdArg ?? get().activeProjectId;
    if (!projectId) return;
    // `overrides` (plan handoff) replaces the composer-slot defaults for this
    // creation only — the slots themselves are re-synced from the new session
    // row below, so the foreground chips match the thread the user lands on.
    const s0 = get();
    // Per-provider remembered config — the last model / effort / permission
    // the user picked with THIS SDK (lastModelByProvider; every chip writer
    // records the full snapshot). The raw view slots are NOT a reliable
    // "what I want next": selecting an existing thread re-seeds them from
    // that row's config (syncConfigFromSession), so a plain "+" would clone
    // the visited thread's stale config instead of the user's standing pick.
    // Precedence: explicit `overrides` (plan handoff / GitHub AI-fix — flows
    // with their own config intent) > remembered entry > view slots; a
    // provider with no remembered entry keeps the old view-slot behavior.
    const hasConfigOverride =
      overrides?.providerId !== undefined ||
      overrides?.model !== undefined ||
      overrides?.customModelId !== undefined ||
      overrides?.permissionMode !== undefined;
    const remembered = hasConfigOverride ? undefined : s0.lastModelByProvider[s0.providerId];
    const rememberedValid =
      remembered && isValidRememberedModel(s0, s0.providerId, remembered) ? remembered : undefined;
    const model = overrides?.model ?? rememberedValid?.model ?? s0.model;
    const customModelId =
      overrides?.customModelId !== undefined
        ? overrides.customModelId
        : rememberedValid
          ? sanitizeBinding(s0, s0.providerId, rememberedValid.customModelId)
          : s0.customModelId;
    // effort / permissionMode are provider-namespaced — coerce the applied
    // config against the provider's declared lists, scoped to the APPLIED
    // model binding (model-scoped thinking ladders on OpenAI-protocol
    // endpoints included), so a stale remembered value snaps to the neutral
    // slot instead of being sent raw to an SDK that can't read it.
    const coercedStart = remembered
      ? coerceSlotsForProvider(
          {
            providers: s0.providers,
            customModels: s0.customModels,
            customModelId,
            model,
            effort: remembered.effort ?? s0.effort,
            permissionMode: remembered.permissionMode ?? s0.permissionMode,
            piModelMaps: s0.piModelMaps,
            opencodeModelVariants: s0.opencodeModelVariants,
            antigravityModelVariants:
              s0.providerId === "antigravity-acp"
                ? resolveAntigravityVariantsForAccount(
                    s0,
                    resolveSessionAntigravityAccountId(s0, null, projectId),
                  )
                : s0.antigravityModelVariants,
          },
          s0.providerId,
          { customModelId, model },
        )
      : undefined;
    const effort = coercedStart?.effort ?? s0.effort;
    const permissionMode =
      overrides?.permissionMode ?? coercedStart?.permissionMode ?? s0.permissionMode;
    const effectiveProviderId = overrides?.providerId ?? s0.providerId;
    const { session } = await api.claude.startSession({
      projectId,
      kind: "chat",
      providerId: effectiveProviderId,
      model: model !== "default" ? model : undefined,
      effort,
      title: overrides?.title,
      permissionMode,
      ...(effectiveProviderId === "antigravity-acp"
        ? { antigravityAccountId: resolveSessionAntigravityAccountId(s0, null, projectId) }
        : {}),
      // Working-environment intent from the composer chip — materialized on
      // the first turn (see sendTurn's resolveSessionCwd), never here. An
      // explicit worktreePath (LeftBar "在此工作树中新建会话") BINDS the new
      // session to an existing managed checkout instead of creating one (the
      // checkout's own form applies; wtStyle is moot for binds). `envMode`
      // override wins over the chip (conflict-resolution sessions force
      // "local" — the agent must work in the real checkout, not a worktree).
      envMode:
        overrides?.envMode ??
        (overrides?.worktreePath || get().envChoice !== "local" ? "worktree" : "local"),
      wtStyle:
        !overrides?.envMode &&
        !overrides?.worktreePath &&
        get().envChoice !== "local"
          ? get().envChoice === "wt-branch" ? "branch" : "detached"
          : undefined,
      worktreePath: overrides?.worktreePath,
      customModelId,
    });
    set((s) => {
      // Worktree-bound thread (LeftBar "在此工作树中新建会话" bind): it lands
      // in the cache's worktree SECTION, and the LOCAL list's pagination is
      // untouched — no total / hasMore churn, the 5 local rows the user is
      // looking at stay put. The `session.changed` echo may have inserted the
      // slim row into the section ahead of this resolve (events deliver ahead
      // of invoke responses) — merge, don't duplicate.
      if (session.worktreePath) {
        const { local, worktree } = splitSessionSections(s.sessionsByProject[projectId] ?? []);
        const existsWt = worktree.some((x) => x.id === session.id);
        const nextWorktree = existsWt
          ? worktree.map((x) => (x.id === session.id ? { ...x, ...session } : x))
          : [session, ...worktree];
        const merged = [...local, ...nextWorktree];
        return {
          sessionsByProject: { ...s.sessionsByProject, [projectId]: merged },
          sessions: merged,
          activeProjectId: projectId,
          activeSessionId: session.id,
          expandedProjects: { ...s.expandedProjects, [projectId]: true },
          // The new thread's group must be visible: groups render collapsed by
          // default, so this explicit true is what opens the group the freshly
          // created thread landed in (a "+" on a folded worktree header must
          // not spawn an invisible thread).
          expandedWorktrees: {
            ...s.expandedWorktrees,
            [normWorktreeKey(session.worktreePath)]: true,
          },
          messagesBySession: { ...s.messagesBySession, [session.id]: [] },
          hasMoreMessagesBySession: { ...s.hasMoreMessagesBySession, [session.id]: false },
          // Locally-created session: the empty bucket IS the full history —
          // mark it hydrated so selectSession/openTab never re-fetch for it.
          historyLoadedBySession: { ...s.historyLoadedBySession, [session.id]: true },
          openTabs: insertTabGroupedByProject(s, session.id, projectId),
          activeSplitRootId: null,
          centerTabFocus: "chat" as const,
          ...projectBrowserSwitchPatch(s, projectId),
        };
      }
      const prevList = s.sessionsByProject[projectId] ?? [];
      // The IPC handler broadcasts a `session.changed` event for cross-client
      // list sync BEFORE returning the invoke response, and Electron delivers
      // that event ahead of the invoke resolution — so by the time we reach
      // here the session may ALREADY be in the cache (inserted by the
      // `session.changed` reducer below). A blind prepend would then yield two
      // list entries with the same id — a duplicate-keyed phantom row React
      // renders but can't cleanly target for delete ("新建会话 生成了两个、删不掉一个").
      // Upsert instead: merge over an existing row, else prepend; and only bump
      // the total when the row is genuinely new (the event reducer already
      // counted it in that case). The merge HOISTS the row to the head: a
      // brand-new row has the newest `updated_at`, and a REUSED fresh row
      // (createOrReuseSession bumps an existing "New session" row instead of
      // creating another) may sit mid-list — leaving it there would contradict
      // the updated_at-desc order a fresh fetch would show.
      const exists = prevList.some((x) => x.id === session.id);
      const upserted = exists
        ? [
            // Merge over the cached row so heavy fields the slim `session`
            // payload lacks (contextSnapshot / turnFiles / …) survive.
            { ...(prevList.find((x) => x.id === session.id) as Session), ...session },
            ...prevList.filter((x) => x.id !== session.id),
          ]
        : [session, ...prevList];
      // New sessions are never pinned — the active list holds unpinned rows
      // only (pinned ones live in the global pinned bucket), and a new
      // session is the newest row so it lands at the head.
      const nextByProject = {
        ...s.sessionsByProject,
        [projectId]: upserted,
      };
      const prevTotal = s.sessionsTotalByProject[projectId] ?? 0;
      const nextTotal = exists ? prevTotal : prevTotal + 1;
      return {
        sessionsByProject: nextByProject,
        // A brand-new session sits at the head (newest created_at) and bumps
        // the active-thread total by one. `hasMore` flips on if the page now
        // exceeds SESSION_PAGE_SIZE — the load-more button reveals to fetch
        // the next page rather than growing the cache unbounded. Both are
        // no-ops when the row was already inserted by the ahead-of-response
        // `session.changed` event (so the count isn't double-bumped).
        sessionsTotalByProject: {
          ...s.sessionsTotalByProject,
          [projectId]: nextTotal,
        },
        sessionsHasMoreByProject: {
          ...s.sessionsHasMoreByProject,
          [projectId]: nextTotal > SESSION_PAGE_SIZE,
        },
        sessions: nextByProject[projectId],
        activeProjectId: projectId,
        activeSessionId: session.id,
        expandedProjects: { ...s.expandedProjects, [projectId]: true },
        // The new thread's side of the project view must be the visible one:
        // a worktree-bound session needs the fork view, a local one the
        // default list — otherwise the freshly activated row is invisible.
        worktreeViewByProject: {
          ...s.worktreeViewByProject,
          [projectId]: !!session.worktreePath,
        },
        // A worktree-bound new session must land inside a VISIBLE group node.
        expandedWorktrees: session.worktreePath
          ? { ...s.expandedWorktrees, [normWorktreeKey(session.worktreePath)]: true }
          : s.expandedWorktrees,
        messagesBySession: { ...s.messagesBySession, [session.id]: [] },
        hasMoreMessagesBySession: { ...s.hasMoreMessagesBySession, [session.id]: false },
        // Locally-created session: the empty bucket IS the full history — mark
        // it hydrated so selectSession/openTab never re-fetch for it.
        historyLoadedBySession: { ...s.historyLoadedBySession, [session.id]: true },
        // New session lands next to its owning project's open tabs (or at the
        // tail when that project has no open tabs yet).
        openTabs: insertTabGroupedByProject(s, session.id, projectId),
        activeSplitRootId: null,
        // A brand-new session is a chat view by definition.
        centerTabFocus: "chat" as const,
        ...projectBrowserSwitchPatch(s, projectId),
      };
    });
    // Always sync composer slots from the returned session row — covers
    // explicit overrides, remembered per-provider configs, and server-side
    // reuse of an existing blank session that may carry another provider/model.
    syncConfigFromSession(set, get, session.id, session);
  },

  /** Terminal session (see the interface doc). The session.changed broadcast
   *  emitted by main lands ahead of the invoke response and upserts the row
   *  into the project cache — but ONLY into loaded buckets; the explicit
   *  patch below mirrors startSession's local create path (expand the
   *  project, seed the empty message buckets so selectSession never fetches,
   *  open the tab) for the case where the project window isn't loaded. */
  startTerminalSession: async (projectIdArg, providerIdArg) => {
    const projectId = projectIdArg ?? get().activeProjectId;
    if (!projectId) return;
    const providerId = providerIdArg ?? "claude-sdk";
    const { session } = await api.claude.startSession({
      projectId,
      kind: "terminal",
      providerId,
      effort: "default",
      permissionMode: "default",
      // Localized default title (store context has the live locale; main's
      // own fallback is the English "Terminal" for API-only callers).
      title: translate(get().locale, "layout.terminalSession"),
    });
    set((s) => {
      const prevList = s.sessionsByProject[projectId];
      // Only patch caches the broadcast echo can't reach.
      const nextByProject =
        prevList && !prevList.some((x) => x.id === session.id)
          ? { ...s.sessionsByProject, [projectId]: [session, ...prevList] }
          : prevList
            ? {
                ...s.sessionsByProject,
                [projectId]: prevList.map((x) => (x.id === session.id ? { ...x, ...session } : x)),
              }
            : s.sessionsByProject;
      return {
        sessionsByProject: nextByProject,
        sessions: nextByProject[projectId] ?? s.sessions,
        activeProjectId: projectId,
        activeSessionId: session.id,
        expandedProjects: { ...s.expandedProjects, [projectId]: true },
        messagesBySession: { ...s.messagesBySession, [session.id]: [] },
        hasMoreMessagesBySession: { ...s.hasMoreMessagesBySession, [session.id]: false },
        historyLoadedBySession: { ...s.historyLoadedBySession, [session.id]: true },
        openTabs: insertTabGroupedByProject(s, session.id, projectId),
        centerTabFocus: "chat" as const,
        ...projectBrowserSwitchPatch(s, projectId),
      };
    });
  },

  /** Terminal busy flag → runningBySession (see the interface doc). */
  setTerminalBusy: (sessionId, busy) => {
    set((s) => {
      if (!!s.runningBySession[sessionId] === busy) return {};
      const runningBySession = { ...s.runningBySession };
      if (busy) runningBySession[sessionId] = true;
      else delete runningBySession[sessionId];
      return { runningBySession };
    });
  },

  setTerminalCliEnabled: (providerId, enabled) => {
    set((s) => ({ terminalCliEnabled: { ...s.terminalCliEnabled, [providerId]: enabled } }));
    void api.setting
      .set({
        key: TERMINAL_CLI_ENABLED_SETTING_KEY,
        value: JSON.stringify(get().terminalCliEnabled),
      })
      .catch((err) => {
        console.error("setting.set(terminalCliEnabled) failed:", err);
      });
  },

  /** Re-aim a fresh local session at another project (composer directory
   *  switcher). The main handler validates (no messages, un-materialized,
   *  existing target) and broadcasts `session.changed` for the moved row —
   *  which lands BEFORE this invoke resolves (same ordering startSession
   *  documents), so the echo has already upserted the slim row into the NEW
   *  project's loaded bucket. What the echo does NOT do is evict the row
   *  from the OLD project's cache — that cleanup lives here, totals
   *  included. */
  moveSession: async (sessionId, toProjectId) => {
    const sess = findSession(
      get().sessionsByProject,
      get().archivedSessionsByProject,
      get().pinnedSessions,
      get().streamSessions,
      sessionId,
    );
    if (!sess || sess.projectId === toProjectId) return;
    const fromProjectId = sess.projectId;
    try {
      await api.session.updateSettings({ sessionId, projectId: toProjectId });
    } catch (err) {
      console.error("moveSession: updateSettings rejected the move:", err);
      return;
    }
    set((s) => {
      const fromList = s.sessionsByProject[fromProjectId];
      if (!fromList) return {};
      const nextFrom = fromList.filter((x) => x.id !== sessionId);
      if (nextFrom.length === fromList.length) return {};
      // Totals count LOCAL rows only — evicting a worktree-bound row (it sat
      // in the cache's worktree section) leaves them untouched.
      const movedIsLocal = !sess.worktreePath;
      const total = movedIsLocal
        ? Math.max((s.sessionsTotalByProject[fromProjectId] ?? 0) - 1, 0)
        : (s.sessionsTotalByProject[fromProjectId] ?? 0);
      return {
        sessionsByProject: { ...s.sessionsByProject, [fromProjectId]: nextFrom },
        sessionsTotalByProject: { ...s.sessionsTotalByProject, [fromProjectId]: total },
        sessionsHasMoreByProject: {
          ...s.sessionsHasMoreByProject,
          [fromProjectId]: movedIsLocal ? total > SESSION_PAGE_SIZE : (s.sessionsHasMoreByProject[fromProjectId] ?? false),
        },
        // `sessions` mirrors the ACTIVE project's bucket — refresh it when
        // the eviction touched that project.
        sessions: s.activeProjectId === fromProjectId ? nextFrom : s.sessions,
        // Re-cluster the moved tab alongside its new project's open tabs.
        ...(s.openTabs.includes(sessionId)
          ? {
              openTabs: insertTabGroupedByProject(
                { ...s, openTabs: s.openTabs.filter((id) => id !== sessionId) },
                sessionId,
                toProjectId,
              ),
            }
          : {}),
        streamDirty: true,
      };
    });
    // The active thread moved: follow it into the new project and make sure
    // its first page is loaded (the echo SKIPS unloaded buckets).
    if (get().activeSessionId === sessionId) {
      set((s) => ({
        activeProjectId: toProjectId,
        ...projectBrowserSwitchPatch(s, toProjectId),
      }));
      // The directory chip's project pick is an explicit "I work here now" —
      // record it as the next launch's landing spot. The UI_LAST_* pair is
      // otherwise only written by syncConfigFromSession (session ACTIVATION),
      // which a move doesn't trigger — without this, a restart would land on
      // the pre-move project and a new session would default there instead
      // of the project the user chose in the new-session panel.
      void api.setting.set({ key: UI_LAST_PROJECT_SETTING_KEY, value: toProjectId });
      void api.setting.set({ key: UI_LAST_SESSION_SETTING_KEY, value: sessionId });
      try {
        const page = await api.project.sessions({
          projectId: toProjectId,
          limit: SESSION_PAGE_SIZE,
          offset: 0,
          archived: false,
          worktree: "exclude",
        });
        set((s) => {
          // The fresh local page replaces the local section; the worktree
          // section is preserved (the moved row, if worktree-bound, arrived
          // here via the `session.changed` echo and must survive the reload).
          const prevWt = splitSessionSections(s.sessionsByProject[toProjectId] ?? []).worktree;
          const safeLocal = preserveSessionDetails(
            s.sessionsByProject[toProjectId],
            page.sessions,
            s.sessionDetailLoadedBySession,
          );
          const merged = [...safeLocal, ...prevWt];
          return {
            sessionsByProject: { ...s.sessionsByProject, [toProjectId]: merged },
            sessionsTotalByProject: { ...s.sessionsTotalByProject, [toProjectId]: page.total },
            sessionsHasMoreByProject: {
              ...s.sessionsHasMoreByProject,
              [toProjectId]: page.hasMore,
            },
            sessions: s.activeProjectId === toProjectId ? merged : s.sessions,
          };
        });
      } catch (err) {
        console.error("moveSession: project.sessions reload failed:", err);
      }
    }
  },

  /** Activate an existing session and load its persisted history.
   *  Per-thread config (model / effort / permissionMode / customModelId) is
   *  hydrated from the session row via `syncConfigFromSession` BEFORE the
   *  activeSessionId flip — that way the chip components see the right
   *  values on their next render and never show the previous thread's
   *  config as a flash while messages are still loading.
   *
   *  Pure focus switch: doesn't touch the tab strip or any per-session
   *  data buckets. The user can flip between already-open tabs (in
   *  `tabs` mode) or between arbitrary sessions (in `single` mode) with
   *  the same code path. */
  selectSession: async (sessionId, opts) => {
    // Config hydration reads LIGHT fields only (model / effort / …), which
    // slim rows carry too — it stays before the activeSessionId flip per the
    // chip-flash prevention documented above, with no detail fetch in front.
    const configSynced = syncConfigFromSession(set, get, sessionId);
    set((s) => {
      const nextSplitRoot =
        opts && "splitRootId" in opts
          ? (opts.splitRootId ?? null)
          : s.splitGroupsBySession[sessionId]
            ? sessionId
            : null;
      // Clear the unread badge - the user is now looking at this session.
      // Activating a session also pulls the unified center bar back to the
      // chat view (tabs displayMode) and lifts any stream dismissal.
      const hadUnread = !!s.unreadBySession[sessionId];
      const hadDismissed = !!s.streamDismissedBySession[sessionId];
      const unreadBySession = hadUnread ? { ...s.unreadBySession } : s.unreadBySession;
      if (hadUnread) delete unreadBySession[sessionId];
      const streamDismissedBySession = hadDismissed
        ? { ...s.streamDismissedBySession }
        : s.streamDismissedBySession;
      if (hadDismissed) delete streamDismissedBySession[sessionId];
      return {
        activeSessionId: sessionId,
        activeSplitRootId: nextSplitRoot,
        ...(hadUnread ? { unreadBySession } : {}),
        ...(hadDismissed ? { streamDismissedBySession } : {}),
        centerTabFocus: "chat" as const,
      };
    });
    // Refresh LRU recency and schedule cold-transcript eviction on switch.
    noteTranscriptActivity(sessionId);
    // Web transport: list rows are slim — pull the full row (heavy payloads)
    // for the hydrates below. Messages DON'T depend on the session row, and
    // on web the two fetches are SEQUENCED (messages first): they are the
    // heaviest payloads of an open, and in parallel on a constrained tunnel
    // the detail row (turnFiles / transcripts) starves the chat page the user
    // is staring at. If the user switched away while in flight, bail before
    // the payload hydrates: hydrating the stale target's capsule would
    // clobber the new session's.
    if (!get().historyLoadedBySession[sessionId]) {
      if (isWebTransport) await get().prefetchSessionMessages(sessionId);
      else void get().prefetchSessionMessages(sessionId);
    }
    if (!configSynced) {
      await syncMissingSessionConfig(set, get, sessionId);
    }
    await get().ensureSessionDetail(sessionId);
    if (get().activeSessionId !== sessionId) return;
    hydrateAllSessionSlices(set, get, sessionId);
  },

  /** Open a session as a tab. Already-open tabs simply become active; new
   *  ones get appended. Both display modes call this; the difference is
   *  purely cosmetic (the tab strip only renders in `tabs` mode).
   *
   *  The full logic chain matches `selectSession` (sync config + load
   *  history) so the first time a tab opens, its messages show up. */
  openTab: async (sessionId) => {
    const preState = get();
    const cachedRow = findSession(
      preState.sessionsByProject,
      preState.archivedSessionsByProject,
      preState.pinnedSessions,
      preState.streamSessions,
      sessionId,
      preState.orchWorkersById,
    );
    if (cachedRow?.kind === "bot-worker") {
      const owningBotId = botWorkerTabBridge?.resolveOwningBotId(cachedRow) ?? null;
      if (owningBotId && botWorkerTabBridge) {
        await botWorkerTabBridge.openWorkerTab(owningBotId, sessionId);
        return;
      }
      // Orphan bot-worker with no matching Bot: view read-only without polluting openTabs.
      await get().activateBotWorkerSession(sessionId);
      return;
    }

    // Same split as selectSession: light-field config sync before the flip
    // (chip-flash prevention), full-row fetch + payload hydrates after it.
    const configSynced = syncConfigFromSession(set, get, sessionId);
    set((s) => {
      // Clear the unread badge - the user is now looking at this session.
      const hadUnread = !!s.unreadBySession[sessionId];
      const unreadBySession = hadUnread ? { ...s.unreadBySession } : s.unreadBySession;
      if (hadUnread) delete unreadBySession[sessionId];
      const hadDismissed = !!s.streamDismissedBySession[sessionId];
      const streamDismissedBySession = hadDismissed
        ? { ...s.streamDismissedBySession }
        : s.streamDismissedBySession;
      if (hadDismissed) delete streamDismissedBySession[sessionId];
      return {
        activeSessionId: sessionId,
        activeSplitRootId: s.splitGroupsBySession[sessionId] ? sessionId : null,
        // Insert next to existing tabs of the same project (or append when
        // that project has no open tabs yet).
        openTabs: insertTabGroupedByProject(s, sessionId),
        ...(hadUnread ? { unreadBySession } : {}),
        ...(hadDismissed ? { streamDismissedBySession } : {}),
        // Opening/activating a session tab shows its chat in the center.
        centerTabFocus: "chat" as const,
      };
    });
    // Refresh LRU recency and schedule cold-transcript eviction on switch.
    noteTranscriptActivity(sessionId);
    // Same split as selectSession: light-field config sync before the flip,
    // then the message first page and the full-row fetch (sequenced on web —
    // see selectSession), then (guarded against a switch-away) the payload
    // hydrates.
    if (!get().historyLoadedBySession[sessionId]) {
      if (isWebTransport) await get().prefetchSessionMessages(sessionId);
      else void get().prefetchSessionMessages(sessionId);
    }
    if (!configSynced) {
      await syncMissingSessionConfig(set, get, sessionId);
    }
    await get().ensureSessionDetail(sessionId);
    // Cold-id guard: if the fetched row turns out to be a `bot-worker`, scrub it
    // back out of `openTabs` and register it into the Bot's Worker strip instead.
    const postState = get();
    const fetchedRow = findSession(
      postState.sessionsByProject,
      postState.archivedSessionsByProject,
      postState.pinnedSessions,
      postState.streamSessions,
      sessionId,
      postState.orchWorkersById,
    );
    if (fetchedRow?.kind === "bot-worker") {
      if (postState.openTabs.includes(sessionId)) {
        set((s) => ({ openTabs: s.openTabs.filter((id) => id !== sessionId) }));
      }
      const owningBotId = botWorkerTabBridge?.resolveOwningBotId(fetchedRow) ?? null;
      if (owningBotId && botWorkerTabBridge) {
        botWorkerTabBridge.registerWorkerTab(owningBotId, sessionId);
      }
    }
    if (get().activeSessionId !== sessionId) return;
    hydrateAllSessionSlices(set, get, sessionId);
  },

  activateBotWorkerSession: async (sessionId) => {
    const configSynced = syncConfigFromSession(set, get, sessionId);
    set((s) => {
      const hadUnread = !!s.unreadBySession[sessionId];
      const unreadBySession = hadUnread ? { ...s.unreadBySession } : s.unreadBySession;
      if (hadUnread) delete unreadBySession[sessionId];
      const hadDismissed = !!s.streamDismissedBySession[sessionId];
      const streamDismissedBySession = hadDismissed
        ? { ...s.streamDismissedBySession }
        : s.streamDismissedBySession;
      if (hadDismissed) delete streamDismissedBySession[sessionId];
      const hasPollutedTab = s.openTabs.includes(sessionId);
      return {
        activeSessionId: sessionId,
        activeSplitRootId: null,
        ...(hasPollutedTab ? { openTabs: s.openTabs.filter((id) => id !== sessionId) } : {}),
        ...(hadUnread ? { unreadBySession } : {}),
        ...(hadDismissed ? { streamDismissedBySession } : {}),
        centerTabFocus: "chat" as const,
      };
    });
    noteTranscriptActivity(sessionId);
    if (!get().historyLoadedBySession[sessionId]) {
      if (isWebTransport) await get().prefetchSessionMessages(sessionId);
      else void get().prefetchSessionMessages(sessionId);
    }
    if (!configSynced) {
      await syncMissingSessionConfig(set, get, sessionId);
    }
    await get().ensureSessionDetail(sessionId);
    if (get().activeSessionId !== sessionId) return;
    hydrateAllSessionSlices(set, get, sessionId);
  },

  openBotTab: async (botId, sessionId, opts) => {
    const t0 = performance.now();
    const configSynced = syncConfigFromSession(set, get, sessionId);
    const tSync = performance.now();
    set((s) => {
      const hadUnread = !!s.unreadBySession[sessionId];
      const unreadBySession = hadUnread ? { ...s.unreadBySession } : s.unreadBySession;
      if (hadUnread) delete unreadBySession[sessionId];
      const hadDismissed = !!s.streamDismissedBySession[sessionId];
      const streamDismissedBySession = hadDismissed
        ? { ...s.streamDismissedBySession }
        : s.streamDismissedBySession;
      if (hadDismissed) delete streamDismissedBySession[sessionId];

      let nextOpenTabs: string[];
      if (s.openTabs.includes(sessionId)) {
        nextOpenTabs = s.openTabs;
      } else {
        const replaceId = opts?.replaceSessionId ?? null;
        let replaceIdx = replaceId ? s.openTabs.indexOf(replaceId) : -1;
        if (replaceIdx === -1) {
          // Prefer replacing the currently active tab if it belongs to this same Bot's chat windows.
          const activeIdx = s.activeSessionId ? s.openTabs.indexOf(s.activeSessionId) : -1;
          if (activeIdx !== -1 && s.activeSessionId) {
            const activeRow = findSession(
              s.sessionsByProject,
              s.archivedSessionsByProject,
              s.pinnedSessions,
              s.streamSessions,
              s.activeSessionId,
              s.orchWorkersById,
            );
            if (
              activeRow?.kind === "bot" &&
              activeRow.botId === botId &&
              activeRow.botRole !== "init"
            ) {
              replaceIdx = activeIdx;
            }
          }
        }
        if (replaceIdx === -1) {
          replaceIdx = s.openTabs.findIndex((tid) => {
            const row = findSession(
              s.sessionsByProject,
              s.archivedSessionsByProject,
              s.pinnedSessions,
              s.streamSessions,
              tid,
              s.orchWorkersById,
            );
            return (
              row?.kind === "bot" &&
              row.botId === botId &&
              row.botRole !== "init"
            );
          });
        }
        if (replaceIdx !== -1) {
          nextOpenTabs = [...s.openTabs];
          nextOpenTabs[replaceIdx] = sessionId;
        } else {
          nextOpenTabs = insertTabGroupedByProject(s, sessionId);
        }
      }

      return {
        activeSessionId: sessionId,
        activeSplitRootId: s.splitGroupsBySession[sessionId] ? sessionId : null,
        openTabs: nextOpenTabs,
        ...(hadUnread ? { unreadBySession } : {}),
        ...(hadDismissed ? { streamDismissedBySession } : {}),
        centerTabFocus: "chat" as const,
      };
    });
    // Refresh LRU recency and schedule cold-transcript eviction on Bot switch.
    noteTranscriptActivity(sessionId);
    if (!get().historyLoadedBySession[sessionId]) {
      if (isWebTransport) await get().prefetchSessionMessages(sessionId);
      else void get().prefetchSessionMessages(sessionId);
    }
    if (!configSynced) {
      await syncMissingSessionConfig(set, get, sessionId);
    }
    await get().ensureSessionDetail(sessionId);
    if (get().activeSessionId !== sessionId) return;
    hydrateAllSessionSlices(set, get, sessionId);
    const tDone = performance.now();
    // Report both JS sync duration and next-frame paint latency so post-fix
    // logs reveal true user-perceived Bot switch time.
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        reportPerfMark(
          "openBotTab",
          performance.now() - t0,
          `sync=${(tSync - t0).toFixed(1)}ms js=${(tDone - t0).toFixed(1)}ms cfgHit=${configSynced ? 1 : 0}`,
        );
      });
    } else {
      reportPerfMark(
        "openBotTab",
        tDone - t0,
        `sync=${(tSync - t0).toFixed(1)}ms cfgHit=${configSynced ? 1 : 0}`,
      );
    }
  },

  addToSplit: async (sessionId) => {
    const s = get();
    const row = findSession(
      s.sessionsByProject,
      s.archivedSessionsByProject,
      s.pinnedSessions,
      s.streamSessions,
      sessionId,
      s.orchWorkersById,
    );
    // Unknown session: silent no-op.
    if (!row) return;

    // Split the CURRENTLY ACTIVE page/tab in place: the dragged session joins
    // the active page's split group and becomes focused inside it without
    // jumping away to another tab.
    let root = activeTabsModeSplitRoot(s);
    if (!root && s.activeSessionId) {
      const activeId = s.activeSessionId;
      set((cur) => ({
        openTabs: cur.openTabs.includes(activeId)
          ? cur.openTabs
          : insertTabGroupedByProject(cur, activeId),
      }));
      root = activeId;
    }
    if (!root) {
      // Nothing open to split — the drag degrades to opening the session.
      await get().openTab(sessionId);
      return;
    }
    const latest = get();
    const group = latest.splitGroupsBySession[root] ?? [root];
    if (group.includes(sessionId)) {
      // Already a pane of this split grid: keep the grid order & focus it in place.
      await get().selectSession(sessionId, { splitRootId: group.length >= 2 ? root : null });
      return;
    }
    // Width-adaptive capacity: reject beyond what the measured area fits
    // while every pane keeps its minimum width (full grid: silent reject).
    if (group.length >= splitCapacityForWidth(latest.splitAreaWidth)) return;

    // Ensure single-home split membership: if the dragged session belonged to
    // another split group, detach it from there first so inverse pairs
    // ([A, B] and [B, A]) can never coexist and swap pane order on click.
    const nextGroups = { ...latest.splitGroupsBySession };
    for (const [otherRoot, otherMembers] of Object.entries(nextGroups)) {
      if (otherRoot === root || !otherMembers.includes(sessionId)) continue;
      const remaining = otherMembers.filter((m) => m !== sessionId);
      if (remaining.length < 2 || !remaining.includes(otherRoot)) {
        delete nextGroups[otherRoot];
      } else {
        nextGroups[otherRoot] = remaining;
      }
    }
    nextGroups[root] = [...group, sessionId];
    set({
      splitGroupsBySession: nextGroups,
      activeSplitRootId: root,
    });
    // Focus the NEW pane inside `root` (even if `sessionId` also has an
    // existing entry in `openTabs`, `activeSplitRootId` keeps it inside this
    // split page instead of jumping away).
    await get().selectSession(sessionId, { splitRootId: root });
  },

  removeFromSplit: async (sessionId) => {
    const s = get();
    const entry = Object.entries(s.splitGroupsBySession).find(([, members]) =>
      members.includes(sessionId),
    );
    if (!entry) return;
    const [root, members] = entry;
    const idx = members.indexOf(sessionId);
    const next = members.filter((id) => id !== sessionId);
    const nextGroups = { ...s.splitGroupsBySession };
    // Below 2 members the group dissolves — the tab reverts to its plain
    // root pane.
    const dissolved = next.length < 2 || !next.includes(root);
    if (dissolved) delete nextGroups[root];
    else nextGroups[root] = next;
    const nextSplitRoot = dissolved
      ? null
      : s.activeSplitRootId === root || members.includes(s.activeSessionId ?? "")
        ? root
        : s.activeSplitRootId;
    const hadTurnError = !!s.turnErrorBySession[sessionId];
    const turnErrorBySession = hadTurnError ? { ...s.turnErrorBySession } : s.turnErrorBySession;
    if (hadTurnError) delete turnErrorBySession[sessionId];
    const hadUnread = !!s.unreadBySession[sessionId];
    const unreadBySession = hadUnread ? { ...s.unreadBySession } : s.unreadBySession;
    if (hadUnread) delete unreadBySession[sessionId];
    const shouldDismiss = !s.openTabs.includes(sessionId) && !s.streamDismissedBySession[sessionId];
    const streamDismissedBySession = shouldDismiss
      ? { ...s.streamDismissedBySession, [sessionId]: true as const }
      : s.streamDismissedBySession;
    set({
      splitGroupsBySession: nextGroups,
      activeSplitRootId: nextSplitRoot,
      ...(hadTurnError ? { turnErrorBySession } : {}),
      ...(hadUnread ? { unreadBySession } : {}),
      ...(shouldDismiss ? { streamDismissedBySession } : {}),
    });
    // Focus handoff. A dissolved group's surviving member is NOT a tab
    // (split members never join the strip) — selectSession alone would
    // leave activeSessionId pointing at a session with no open tab and no
    // mounted surface (blank center). openTab promotes it to a real tab;
    // an already-open successor just takes the plain focus flip.
    const wasFocused = s.activeSessionId === sessionId;
    const focusedSurvivor =
      !wasFocused && s.activeSessionId != null && next.includes(s.activeSessionId)
        ? s.activeSessionId
        : null;
    if (wasFocused || focusedSurvivor != null) {
      // Focus a neighboring survivor; a dissolved group lands on its root.
      const successor = focusedSurvivor ?? next[idx] ?? next[idx - 1] ?? root;
      // Only a DISSOLVED group promotes its survivor to a tab — while the
      // grid lives, members stay panes (they never join the strip).
      if (dissolved && !get().openTabs.includes(successor)) await get().openTab(successor);
      else if (successor !== s.activeSessionId) {
        await get().selectSession(successor, { splitRootId: nextSplitRoot });
      }
    }
  },

  setSplitAreaWidth: (width) => {
    // Zero-size reports arrive when the grid host is display:none (tab
    // switched away) — they'd collapse the capacity; ignore them.
    if (width <= 0) return;
    if (get().splitAreaWidth === width) return;
    set({ splitAreaWidth: width });
  },

  openSessionFromSidebar: async (sessionId) => {
    const s = get();
    // LOCATE: if the session lives inside the currently active split group (or
    // any split group), focus it in place without reshuffling the grid or
    // jumping out to a standalone tab even if it also exists in `openTabs`.
    if (s.activeSplitRootId && s.splitGroupsBySession[s.activeSplitRootId]?.includes(sessionId)) {
      await get().selectSession(sessionId, { splitRootId: s.activeSplitRootId });
      return;
    }
    for (const [root, members] of Object.entries(s.splitGroupsBySession)) {
      if (members.includes(sessionId)) {
        await get().selectSession(sessionId, { splitRootId: root });
        return;
      }
    }
    await get().openTab(sessionId);
  },

  /** Shared first-page history fetch behind selectSession / openTab / hover
   *  prefetch. Tracks in-flight state in `loadingMessagesBySession` so the
   *  ChatPane can distinguish "history loading" (skeleton) from "thread
   *  genuinely empty" (welcome screen), and dedupes concurrent callers.
   *
   *  When a live bucket already exists (created by ingestEvent from a turn
   *  driven by ANOTHER client — e.g. the mobile companion — before this
   *  client ever opened the thread), the fetched page is MERGED with it
   *  instead of replacing it: shared ids keep the live copy (fresher stream
   *  state than the persisted row mid-turn), live-only messages append, and
   *  the union is re-sorted by the same (createdAt, id) key the DB pages by.
   *  This is what makes "chat on the phone → come back to the PC" show the
   *  full thread instead of just the phone-driven tail. */
  prefetchSessionMessages: async (sessionId) => {
    if (get().historyLoadedBySession[sessionId]) return;
    if (get().loadingMessagesBySession[sessionId]) return;
    set((s) => ({
      loadingMessagesBySession: { ...s.loadingMessagesBySession, [sessionId]: true },
    }));
    try {
      const tFetch0 = performance.now();
      const { messages, hasMore } = await api.session.messages({
        sessionId,
        limit: FIRST_MESSAGE_PAGE_SIZE,
        stripTurnFileBefore: true,
      });
      const tFetch1 = performance.now();
      // Heal phantom turn boundaries (lost turn.done → unclosed openers →
      // every later turn renders as non-collapsing orphan process rows).
      // Skipped while the session is running OR its live bucket holds an open
      // turn (automation/remote-driven turns keep runningBySession false —
      // see hasOpenTurnMeta): the legit open opener may exist in DB
      // (turn.files persists it mid-turn) and the live bucket wins the merge.
      // The repaired rows are persisted so the DB stops re-seeding the
      // phantom on every open.
      const fetchedRaw = fromRecords(messages);
      const tParse = performance.now();
      const live = get().messagesBySession[sessionId];
      const fetched =
        get().runningBySession[sessionId] || hasOpenTurnMeta(live)
          ? fetchedRaw
          : repairTurnBoundaries(sessionId, fetchedRaw);
      if (fetched !== fetchedRaw) {
        void api.session.upsertMessages({ sessionId, messages: toRecords(sessionId, fetched) });
      }
      let merged: ChatMessage[];
      if (live && live.length > 0) {
        const byId = new Map(fetched.map((m) => [m.id, m]));
        const extras: ChatMessage[] = [];
        for (const m of live) {
          if (byId.has(m.id)) byId.set(m.id, m);
          else extras.push(m);
        }
        merged = [...byId.values(), ...extras].sort(
          (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
      } else {
        merged = fetched;
      }
      set((s) => ({
        messagesBySession: { ...s.messagesBySession, [sessionId]: merged },
        hasMoreMessagesBySession: { ...s.hasMoreMessagesBySession, [sessionId]: hasMore },
        historyLoadedBySession: { ...s.historyLoadedBySession, [sessionId]: true },
        loadingMessagesBySession: { ...s.loadingMessagesBySession, [sessionId]: false },
      }));
      const totalMs = performance.now() - tFetch0;
      if (totalMs >= 20) {
        reportPerfMark(
          "prefetchMessages",
          totalMs,
          `rows=${messages.length} ipc=${(tFetch1 - tFetch0).toFixed(1)}ms parse=${(tParse - tFetch1).toFixed(1)}ms`,
        );
      }
      delete prefetchRetries[sessionId];
      // Freshly (re-)hydrated transcript: mark hot so the sweep can't drop it
      // again while its reader is still looking at it, and ride the budget
      // check (this page may have been the one that crossed the watermark).
      noteTranscriptActivity(sessionId);
    } catch (err) {
      // Never leave the skeleton stuck up on a failed fetch — fall back to
      // the regular (empty) view so the composer stays usable. The hydration
      // flag stays unset so a later open retries the fetch.
      console.error("prefetchSessionMessages failed:", err);
      set((s) => ({
        loadingMessagesBySession: { ...s.loadingMessagesBySession, [sessionId]: false },
      }));
      // Bounded auto-retry (mobile is the motivated case — a dropped/slow
      // first page strands the thread on its live-only view): without it, a
      // session opened while RUNNING keeps showing just the SSE tail (the
      // history that would complete it never landed), and an idle one the
      // empty welcome, until the user reopens it. Re-entry gates make the
      // retry a no-op when history arrived via another path meanwhile.
      const now = Date.now();
      const prev = prefetchRetries[sessionId];
      const count =
        prev && now - prev.lastAt < PREFETCH_RETRY_WINDOW_MS ? prev.count : 0;
      if (count < PREFETCH_MAX_RETRIES) {
        prefetchRetries[sessionId] = { count: count + 1, lastAt: now };
        setTimeout(() => {
          void get().prefetchSessionMessages(sessionId);
        }, PREFETCH_RETRY_DELAY_MS);
      }
    }
  },

  /** Fetch the next page of older messages and prepend them to the session's
   *  message list. Used by the "pull to load history" hook at the top of the
   *  chat list. Safe to call repeatedly — concurrent calls are deduped via
   *  `loadingOlderBySession`, and a `false` hasMore short-circuits future ones. */
  loadOlderMessages: async (sessionId) => {
    // Bail when there's nothing more to load or a fetch is already in flight.
    if (!get().hasMoreMessagesBySession[sessionId]) return;
    if (get().loadingOlderBySession[sessionId]) return;
    const list = get().messagesBySession[sessionId];
    if (!list || list.length === 0) return;
    const head = list[0];
    set((s) => ({
      loadingOlderBySession: { ...s.loadingOlderBySession, [sessionId]: true },
    }));
    try {
      const { messages, hasMore } = await api.session.messages({
        sessionId,
        limit: OLDER_MESSAGE_PAGE_SIZE,
        beforeCreatedAt: head.createdAt,
        beforeId: head.id,
        stripTurnFileBefore: true,
      });
      // Same phantom-boundary heal as prefetchSessionMessages (older pages can
      // carry corruption the first page predates). Page-local walk is safe: a
      // page that starts mid-turn sees prevRole=assistant and touches nothing;
      // a page starting at a user message repairs from there.
      const olderRaw = fromRecords(messages);
      const older =
        get().runningBySession[sessionId] || hasOpenTurnMeta(list)
          ? olderRaw
          : repairTurnBoundaries(sessionId, olderRaw);
      if (older !== olderRaw) {
        void api.session.upsertMessages({ sessionId, messages: toRecords(sessionId, older) });
      }
      set((s) => {
        const cur = s.messagesBySession[sessionId] ?? EMPTY_MESSAGES;
        // Avoid duplicates if the cursor drifted (defensive; the (createdAt,id)
        // tiebreaker should already prevent overlap).
        const existingIds = new Set(cur.map((m) => m.id));
        const merged = [...older.filter((m) => !existingIds.has(m.id)), ...cur];
        return {
          messagesBySession: { ...s.messagesBySession, [sessionId]: merged },
          hasMoreMessagesBySession: { ...s.hasMoreMessagesBySession, [sessionId]: hasMore },
          loadingOlderBySession: { ...s.loadingOlderBySession, [sessionId]: false },
        };
      });
      // The user is actively reading history right now — stamp hot (and let
      // the debounced budget check ride along with the newly merged page).
      noteTranscriptActivity(sessionId);
    } catch (err) {
      console.error("loadOlderMessages failed:", err);
      set((s) => ({
        loadingOlderBySession: { ...s.loadingOlderBySession, [sessionId]: false },
      }));
    }
  },

  /** Remove a session from the tab strip. If it was the active tab, the
   *  focus shifts to the previous tab (the one to the left), or if there
   *  is none, to the new tail. Closing the last tab leaves the center
   *  pane empty (rendered as the "no session" placeholder).
   *
   *  In-flight turns are NOT cancelled — they keep streaming in the
   *  background, the events still get bucketed by sessionId, and the
   *  user can re-open the tab to see the latest state. We only drop the
   *  tab from the strip; the underlying session row + runtime binding
   *  are untouched. */
  closeTab: (sessionId) => {
    const cur = get();
    // Route `bot-worker` closes to `closeBotWorkerTab` so Cmd+W / closeTab
    // dismisses the inspection chip and returns to the parent Bot chat instead
    // of blanking `activeSessionId` to null.
    const openWorkerBotId = botWorkerTabBridge?.findOwningBotForOpenWorker(sessionId) ?? null;
    if (openWorkerBotId && botWorkerTabBridge) {
      void botWorkerTabBridge.closeWorkerTab(openWorkerBotId, sessionId);
      return;
    }
    const curRow = findSession(
      cur.sessionsByProject,
      cur.archivedSessionsByProject,
      cur.pinnedSessions,
      cur.streamSessions,
      sessionId,
      cur.orchWorkersById,
    );
    if (curRow?.kind === "bot-worker") {
      const owningBotId = botWorkerTabBridge?.resolveOwningBotId(curRow) ?? null;
      if (owningBotId && botWorkerTabBridge) {
        void botWorkerTabBridge.closeWorkerTab(owningBotId, sessionId);
        return;
      }
    }
    if (
      !cur.openTabs.includes(sessionId) &&
      Object.values(cur.splitGroupsBySession).some((members) => members.includes(sessionId))
    ) {
      void cur.removeFromSplit(sessionId);
      return;
    }
    set((s) => {
      const idx = s.openTabs.indexOf(sessionId);
      if (idx === -1) {
        const clearActive = s.activeSessionId === sessionId;
        const hadTurnError = !!s.turnErrorBySession[sessionId];
        const hadUnread = !!s.unreadBySession[sessionId];
        const needsDismiss = !s.streamDismissedBySession[sessionId];
        if (!clearActive && !hadTurnError && !hadUnread && !needsDismiss) return {};
        const turnErrorBySession = hadTurnError ? { ...s.turnErrorBySession } : s.turnErrorBySession;
        if (hadTurnError) delete turnErrorBySession[sessionId];
        const unreadBySession = hadUnread ? { ...s.unreadBySession } : s.unreadBySession;
        if (hadUnread) delete unreadBySession[sessionId];
        const streamDismissedBySession = needsDismiss
          ? { ...s.streamDismissedBySession, [sessionId]: true as const }
          : s.streamDismissedBySession;
        return {
          ...(clearActive ? { activeSessionId: null, activeSplitRootId: null } : {}),
          ...(hadTurnError ? { turnErrorBySession } : {}),
          ...(hadUnread ? { unreadBySession } : {}),
          ...(needsDismiss ? { streamDismissedBySession } : {}),
        };
      }
      const nextTabs = s.openTabs.filter((id) => id !== sessionId);
      const dissolvedMembers = s.splitGroupsBySession[sessionId];
      const wasActive =
        s.activeSessionId === sessionId ||
        (!!dissolvedMembers &&
          s.activeSessionId != null &&
          dissolvedMembers.includes(s.activeSessionId) &&
          !nextTabs.includes(s.activeSessionId));
      let nextActive = s.activeSessionId;
      if (wasActive) {
        // Prefer the tab to the left (idx - 1), or fall back to the new
        // tail (which used to be at idx). If neither exists, leave
        // activeSessionId null so the empty-state placeholder shows.
        if (nextTabs.length === 0) {
          nextActive = null;
        } else if (idx > 0) {
          nextActive = nextTabs[idx - 1];
        } else {
          nextActive = nextTabs[0];
        }
      }
      // The closed tab's per-tab split group dies with it (groups are
      // in-memory, keyed by the tab's root session).
      const splitGroupsBySession = { ...s.splitGroupsBySession };
      delete splitGroupsBySession[sessionId];
      // The closed tab may ALSO sit as a member pane of another tab's grid
      // (it was a tab before being dragged into that grid — addToSplit in
      // tabs mode never removes it from the strip). Scrub it there too, or
      // the owning grid keeps rendering a ghost pane for a closed tab.
      for (const [gRoot, gMembers] of Object.entries(splitGroupsBySession)) {
        if (!gMembers.includes(sessionId)) continue;
        const gNext = gMembers.filter((m) => m !== sessionId);
        if (gNext.length < 2 || !gNext.includes(gRoot)) delete splitGroupsBySession[gRoot];
        else splitGroupsBySession[gRoot] = gNext;
      }
      const hadGroup = splitGroupsBySession !== s.splitGroupsBySession;
      const nextSplitRoot =
        nextActive && splitGroupsBySession[nextActive]
          ? nextActive
          : s.activeSplitRootId &&
              nextActive &&
              splitGroupsBySession[s.activeSplitRootId]?.includes(nextActive)
            ? s.activeSplitRootId
            : null;
      // Unified center bar focus: only the ACTIVE tab's closure moves it —
      // closing a background session tab must not yank the editor away.
      // Closing the active tab lands on the successor session's chat; when
      // that was the LAST session tab, keep the editor if a file is active
      // (otherwise the center would go blank for no reason).
      let centerTabFocus = s.centerTabFocus;
      if (wasActive) {
        if (nextTabs.length > 0) {
          centerTabFocus = "chat";
        } else {
          const pid = s.activeProjectId;
          centerTabFocus =
            pid && (s.ideActiveFileByProject[pid] ?? null) ? "editor" : "chat";
        }
      }
      // Collect every session leaving the open workspace (the closed tab plus
      // any split-only members dissolved with it that aren't open elsewhere).
      const remainingSplitMembers = new Set<string>();
      for (const members of Object.values(splitGroupsBySession)) {
        for (const m of members) remainingSplitMembers.add(m);
      }
      const closedIds = [sessionId];
      if (dissolvedMembers) {
        for (const m of dissolvedMembers) {
          if (m !== sessionId && !nextTabs.includes(m) && !remainingSplitMembers.has(m)) {
            closedIds.push(m);
          }
        }
      }
      // Clear error/unread badges and mark dismissed from the stream sidebar
      // so failed, done, working, input, and background-task tabs all close
      // cleanly without getting stuck in the left stream view.
      let hadTurnError = false;
      let turnErrorBySession = s.turnErrorBySession;
      let hadClosedUnread = false;
      let closedUnread = s.unreadBySession;
      let streamDismissedChanged = false;
      let streamDismissedBySession = s.streamDismissedBySession;
      for (const cid of closedIds) {
        if (s.turnErrorBySession[cid]) {
          if (!hadTurnError) {
            turnErrorBySession = { ...s.turnErrorBySession };
            hadTurnError = true;
          }
          delete turnErrorBySession[cid];
        }
        if (s.unreadBySession[cid]) {
          if (!hadClosedUnread) {
            closedUnread = { ...s.unreadBySession };
            hadClosedUnread = true;
          }
          delete closedUnread[cid];
        }
        if (!s.streamDismissedBySession[cid]) {
          if (!streamDismissedChanged) {
            streamDismissedBySession = { ...s.streamDismissedBySession };
            streamDismissedChanged = true;
          }
          streamDismissedBySession[cid] = true;
        }
      }
      if (nextActive && streamDismissedBySession[nextActive]) {
        if (!streamDismissedChanged) {
          streamDismissedBySession = { ...s.streamDismissedBySession };
          streamDismissedChanged = true;
        }
        delete streamDismissedBySession[nextActive];
      }
      // If the new active tab changed, sync its config so the composer
      // chips reflect the right provider/model/effort/permission. Also clear
      // its unread badge - it's now the visible session.
      if (nextActive && nextActive !== s.activeSessionId) {
        const sess = findSession(
          s.sessionsByProject,
          s.archivedSessionsByProject,
          s.pinnedSessions,
          s.streamSessions,
          nextActive,
          s.orchWorkersById,
        );
        const unreadBySession = hadClosedUnread ? closedUnread : { ...s.unreadBySession };
        delete unreadBySession[nextActive];
        const configPatch = sess ? buildSessionConfigPatch(s, sess) : {};
        const projectPatch =
          sess && sess.projectId !== s.activeProjectId
            ? {
                activeProjectId: sess.projectId,
                sessions: s.sessionsByProject[sess.projectId] ?? EMPTY_SESSIONS,
                ...projectBrowserSwitchPatch(s, sess.projectId),
              }
            : {};
        return {
          openTabs: nextTabs,
          activeSessionId: nextActive,
          activeSplitRootId: nextSplitRoot,
          ...configPatch,
          ...projectPatch,
          unreadBySession,
          ...(hadTurnError ? { turnErrorBySession } : {}),
          ...(streamDismissedChanged ? { streamDismissedBySession } : {}),
          centerTabFocus,
          ...(hadGroup ? { splitGroupsBySession } : {}),
        };
      }
      return {
        openTabs: nextTabs,
        activeSessionId: nextActive,
        activeSplitRootId: nextSplitRoot,
        ...(hadClosedUnread ? { unreadBySession: closedUnread } : {}),
        ...(hadTurnError ? { turnErrorBySession } : {}),
        ...(streamDismissedChanged ? { streamDismissedBySession } : {}),
        centerTabFocus,
        ...(hadGroup ? { splitGroupsBySession } : {}),
      };
    });
    // Immediately free memory (large prose blocks, base64 images) for the closed
    // tab if it has no active background turn or pending decision dialog.
    const st = get();
    if (!st.runningBySession[sessionId] && !st.pendingQuestionBySession[sessionId]) {
      st.pruneSessionHistory(sessionId);
    }
    // If closing the active tab landed on a session missing from the paginated
    // in-memory caches, fetch its row to sync composer slots.
    if (st.activeSessionId && st.activeSessionId !== sessionId) {
      const landed = findSession(
        st.sessionsByProject,
        st.archivedSessionsByProject,
        st.pinnedSessions,
        st.streamSessions,
        st.activeSessionId,
        st.orchWorkersById,
      );
      if (!landed) {
        void syncMissingSessionConfig(set, get, st.activeSessionId);
      }
    }
  },

  dismissStreamSessions: (sessionIds) => {
    const unique = Array.from(new Set(sessionIds));
    if (unique.length === 0) return;
    // Pass 1: close openTabs entries first so split-group roots dissolve cleanly
    // before any split-only member is handled (avoids removeFromSplit reopening a root).
    const initialOpen = new Set(get().openTabs);
    const remaining: string[] = [];
    for (const id of unique) {
      if (initialOpen.has(id)) {
        get().closeTab(id);
      } else {
        remaining.push(id);
      }
    }
    // Pass 2: remove any remaining split-only members.
    const leftover: string[] = [];
    for (const id of remaining) {
      const st = get();
      if (Object.values(st.splitGroupsBySession).some((members) => members.includes(id))) {
        void st.removeFromSplit(id);
      } else {
        leftover.push(id);
      }
    }
    // Pass 3: atomically clear leftover active/error/unread state and mark
    // dismissed from the stream sidebar (covers failed, done, background,
    // working, and input cards that are no longer in openTabs).
    if (leftover.length > 0) {
      const leftoverSet = new Set(leftover);
      set((s) => {
        let turnErrorBySession = s.turnErrorBySession;
        let unreadBySession = s.unreadBySession;
        let streamDismissedBySession = s.streamDismissedBySession;
        let hadError = false;
        let hadUnread = false;
        let hadDismissed = false;
        for (const id of leftover) {
          if (s.turnErrorBySession[id]) {
            if (!hadError) {
              turnErrorBySession = { ...s.turnErrorBySession };
              hadError = true;
            }
            delete turnErrorBySession[id];
          }
          if (s.unreadBySession[id]) {
            if (!hadUnread) {
              unreadBySession = { ...s.unreadBySession };
              hadUnread = true;
            }
            delete unreadBySession[id];
          }
          if (!s.openTabs.includes(id) && !s.streamDismissedBySession[id]) {
            if (!hadDismissed) {
              streamDismissedBySession = { ...s.streamDismissedBySession };
              hadDismissed = true;
            }
            streamDismissedBySession[id] = true;
          }
        }
        const clearActive = s.activeSessionId != null && leftoverSet.has(s.activeSessionId);
        if (!hadError && !hadUnread && !hadDismissed && !clearActive) return {};
        return {
          ...(clearActive ? { activeSessionId: null, activeSplitRootId: null } : {}),
          ...(hadError ? { turnErrorBySession } : {}),
          ...(hadUnread ? { unreadBySession } : {}),
          ...(hadDismissed ? { streamDismissedBySession } : {}),
        };
      });
    }
  },

  /** See the interface doc. Callers must NOT prune a session with a running
   *  turn (its event stream and turn.done persistence read messagesBySession)
   *  — the single-mode eviction driver in ChatColumn guards that. */
  pruneSessionHistory: (sessionId) => {
    set((s) => {
      const messagesBySession = { ...s.messagesBySession };
      delete messagesBySession[sessionId];
      const hasMoreMessagesBySession = { ...s.hasMoreMessagesBySession };
      delete hasMoreMessagesBySession[sessionId];
      const sessionDetailLoadedBySession = { ...s.sessionDetailLoadedBySession };
      delete sessionDetailLoadedBySession[sessionId];
      const loadingMessagesBySession = { ...s.loadingMessagesBySession };
      delete loadingMessagesBySession[sessionId];
      const loadingOlderBySession = { ...s.loadingOlderBySession };
      delete loadingOlderBySession[sessionId];
      const historyLoadedBySession = { ...s.historyLoadedBySession };
      delete historyLoadedBySession[sessionId];
      const turnFilesBySession = { ...s.turnFilesBySession };
      delete turnFilesBySession[sessionId];
      const liveBeforeBySession = { ...s.liveBeforeBySession };
      delete liveBeforeBySession[sessionId];
      const usageHistoryBySession = { ...s.usageHistoryBySession };
      delete usageHistoryBySession[sessionId];
      const subagentTranscriptsBySession = { ...s.subagentTranscriptsBySession };
      delete subagentTranscriptsBySession[sessionId];
      return {
        messagesBySession,
        hasMoreMessagesBySession,
        sessionDetailLoadedBySession,
        loadingMessagesBySession,
        loadingOlderBySession,
        historyLoadedBySession,
        turnFilesBySession,
    liveBeforeBySession,
        usageHistoryBySession,
        subagentTranscriptsBySession,
      };
    });
  },

  /** Move a tab within the strip. No-op for out-of-range / same index. */
  reorderTab: (from, to) =>
    set((s) => {
      if (
        from === to ||
        from < 0 ||
        from >= s.openTabs.length ||
        to < 0 ||
        to >= s.openTabs.length
      ) {
        return {};
      }
      const next = [...s.openTabs];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return { openTabs: next };
    }),

  groupTabsByProject: () =>
    set((s) => {
      const next = groupOpenTabsByProject(s);
      return next === s.openTabs ? {} : { openTabs: next };
    }),

  stepSessionTab: (delta) => {
    const s = get();
    const len = s.openTabs.length;
    if (len === 0) return;
    if (len === 1) {
      const only = s.openTabs[0];
      if (s.activeSessionId !== only || s.centerTabFocus === "editor") {
        void get().selectSession(only);
      }
      return;
    }
    const root = activeTabsModeSplitRoot(s);
    const idx = root ? s.openTabs.indexOf(root) : -1;
    const nextIdx =
      idx === -1 ? (delta > 0 ? 0 : len - 1) : (idx + delta + len) % len;
    const target = s.openTabs[nextIdx];
    if (target) void get().selectSession(target);
  },

  selectSessionTabByIndex: (oneBasedIndex) => {
    const s = get();
    const len = s.openTabs.length;
    if (len === 0 || oneBasedIndex < 1) return;
    const idx = oneBasedIndex === 9 ? len - 1 : oneBasedIndex - 1;
    if (idx >= len) return;
    const target = s.openTabs[idx];
    if (!target) return;
    if (target !== s.activeSessionId || s.centerTabFocus === "editor") {
      void get().selectSession(target);
    }
  },

  /** Hard-delete a project; its sessions + messages cascade-delete in the DB.
   *  If it was active, fall back to the first remaining project. */
  deleteProject: async (id) => {
    await api.project.delete({ id });
    // Model cache: none of the deleted project's files will be in any open
    // list after this, so dispose their models — except the DISPLAYED one
    // (still attached to the live editor; EditPane's teardown owns it once
    // the re-render tears the column down).
    const before = get();
    const removedOpen = before.ideOpenFilesByProject[id];
    const displayed = getDisplayedPath();
    if (removedOpen) {
      for (const p of removedOpen) {
        if (p !== displayed) disposeModel(p);
      }
    }
    set((s) => {
      const projects = s.projects.filter((p) => p.id !== id);
      const sessionsByProject = { ...s.sessionsByProject };
      const archivedByProject = { ...s.archivedSessionsByProject };
      const totalByProject = { ...s.sessionsTotalByProject };
      const hasMoreByProject = { ...s.sessionsHasMoreByProject };
      // Capture the deleted project's sessionIds BEFORE dropping the entries
      // so we can scrub them from the tab strip — both caches may hold rows.
      const removedSessionIds = new Set([
        ...(sessionsByProject[id] ?? []).map((sess) => sess.id),
        ...(archivedByProject[id] ?? []).map((sess) => sess.id),
      ]);
      delete sessionsByProject[id];
      delete archivedByProject[id];
      delete totalByProject[id];
      delete hasMoreByProject[id];
      // Scrub the deleted project's IDE editor buckets (open files / active
      // file / view mode / expanded dirs) so they don't linger as orphans.
      const ideOpenFilesByProject = { ...s.ideOpenFilesByProject };
      const ideActiveFileByProject = { ...s.ideActiveFileByProject };
      const ideFileViewModeByProject = { ...s.ideFileViewModeByProject };
      const ideExpandedDirsByProject = { ...s.ideExpandedDirsByProject };
      const mdAnnotationsByProject = { ...s.mdAnnotationsByProject };
      const gitDiffByProject = { ...s.gitDiffByProject };
      const navBackByProject = { ...s.navBackByProject };
      const navForwardByProject = { ...s.navForwardByProject };
      delete ideOpenFilesByProject[id];
      delete ideActiveFileByProject[id];
      delete ideFileViewModeByProject[id];
      delete ideExpandedDirsByProject[id];
      delete mdAnnotationsByProject[id];
      delete gitDiffByProject[id];
      delete navBackByProject[id];
      delete navForwardByProject[id];
      const browserTabsByProject = { ...s.browserTabsByProject };
      const browserActiveTabIdByProject = { ...s.browserActiveTabIdByProject };
      const closedBrowserTabsByProject = { ...s.closedBrowserTabsByProject };
      const agentBrowsingByProject = { ...s.agentBrowsingByProject };
      const doomedTabs = s.activeProjectId === id ? s.browserTabs : (browserTabsByProject[id] ?? []);
      for (const t of doomedTabs) {
        if (t.browserId) void api.browser.close({ browserId: t.browserId });
      }
      delete browserTabsByProject[id];
      delete browserActiveTabIdByProject[id];
      delete closedBrowserTabsByProject[id];
      delete agentBrowsingByProject[id];
      const wasActive = s.activeProjectId === id;
      if (!wasActive) {
        // Still need to scrub any open tabs that belonged to the deleted
        // project (tabs the user may have opened earlier in a different
        // active project).
        const openTabs = s.openTabs.filter((sid) => !removedSessionIds.has(sid));
        const activeSessionId = openTabs.includes(s.activeSessionId ?? "")
          ? s.activeSessionId
          : (openTabs[0] ?? null);
        const switchedSess =
          activeSessionId && activeSessionId !== s.activeSessionId
            ? findSession(
                sessionsByProject,
                archivedByProject,
                s.pinnedSessions,
                s.streamSessions,
                activeSessionId,
                s.orchWorkersById,
              )
            : undefined;
        return {
          projects, sessionsByProject, archivedSessionsByProject: archivedByProject,
          sessionsTotalByProject: totalByProject, sessionsHasMoreByProject: hasMoreByProject,
          ideOpenFilesByProject, ideActiveFileByProject, ideFileViewModeByProject, ideExpandedDirsByProject, mdAnnotationsByProject, gitDiffByProject,
          navBackByProject, navForwardByProject,
          browserTabsByProject, browserActiveTabIdByProject, closedBrowserTabsByProject, agentBrowsingByProject,
          openTabs, activeSessionId,
          ...(switchedSess ? buildSessionConfigPatch(s, switchedSess) : {}),
        };
      }
      // Pick a new active project + its latest session.
      const next = projects.find((p) => !p.archived) ?? projects[0];
      const nextSessions = next ? (sessionsByProject[next.id] ?? []) : [];
      const nextSession = nextSessions.find((sess) => !sess.archived);
      // Tabs that belonged to other (still-living) projects survive; tabs
      // for the deleted project are gone.
      const openTabs = s.openTabs.filter((sid) => !removedSessionIds.has(sid));
      return {
        projects,
        sessionsByProject,
        archivedSessionsByProject: archivedByProject,
        sessionsTotalByProject: totalByProject,
        sessionsHasMoreByProject: hasMoreByProject,
        ideOpenFilesByProject, ideActiveFileByProject, ideFileViewModeByProject, ideExpandedDirsByProject, mdAnnotationsByProject, gitDiffByProject,
        navBackByProject, navForwardByProject,
        browserTabsByProject, browserActiveTabIdByProject, closedBrowserTabsByProject, agentBrowsingByProject,
        activeProjectId: next?.id ?? null,
        sessions: nextSessions,
        activeSessionId: nextSession?.id ?? null,
        openTabs: nextSession ? [nextSession.id] : openTabs,
        ...projectBrowserSwitchPatch(
          { ...s, browserTabsByProject, browserActiveTabIdByProject },
          next?.id ?? null,
        ),
        ...(nextSession ? buildSessionConfigPatch(s, nextSession) : {}),
      };
    });
    persistMdAnnotations(get);
    scheduleBrowserTabsPersist(get);
  },

  /** Set a project's archived flag (soft-delete; restorable from the archived view). */
  archiveProject: async (id, archived) => {
    const { project } = await api.project.archive({ id, archived });
    set((s) => {
      const projects = s.projects.map((p) => (p.id === id ? project : p));
      // If we just archived the active project, jump to the next active one.
      const wasActive = s.activeProjectId === id;
      // Scrub tabs belonging to the archived project — archived sessions
      // shouldn't linger in the center pane.
      const removedSessionIds = new Set((s.sessionsByProject[id] ?? []).map((sess) => sess.id));
      const openTabs = s.openTabs.filter((sid) => !removedSessionIds.has(sid));
      if (!wasActive || !archived) {
        return { projects, openTabs };
      }
      const next = projects.find((p) => !p.archived);
      const nextSessions = next ? (s.sessionsByProject[next.id] ?? []) : [];
      const nextSession = nextSessions.find((sess) => !sess.archived);
      return {
        projects,
        activeProjectId: next?.id ?? null,
        sessions: nextSessions,
        activeSessionId: nextSession?.id ?? null,
        openTabs: nextSession ? [nextSession.id] : openTabs,
        ...projectBrowserSwitchPatch(s, next?.id ?? null),
        ...(nextSession ? buildSessionConfigPatch(s, nextSession) : {}),
      };
    });
  },

  /** Hard-delete a session; its messages cascade-delete in the DB. The row is
   *  removed from whichever per-project cache currently holds it (active or
   *  archived). If it was active, fall back to the next session in the same
   *  project. */
  deleteSession: async (id) => {
    try {
      await api.session.delete({ id });
    } catch (err) {
      const locale = get().locale;
      const rawMessage = err instanceof Error ? err.message : String(err);
      const markerIdx = rawMessage.indexOf(AUTOMATION_SESSION_PROTECTED_PREFIX);
      if (markerIdx >= 0) {
        const taskLabel = rawMessage
          .slice(markerIdx + AUTOMATION_SESSION_PROTECTED_PREFIX.length)
          .trim();
        pushToastLite(
          "error",
          translate(locale, "store.toast.sessionDeleteProtected", { task: taskLabel }),
          translate(locale, "store.toast.sessionDeleteProtectedBody"),
        );
      } else {
        pushToastLite(
          "error",
          translate(locale, "store.toast.sessionDeleteFailed", { error: rawMessage }),
        );
      }
      throw err;
    }
    // Shared cleanup — a remote `session.deleted` event runs the same state
    // surgery (see applySessionDeletedState) so phone-side deletes behave
    // identically to local ones.
    set((s) => applySessionDeletedState(s, id));
  },

  /** Set a session's archived flag (soft-delete; restorable). The session
   *  MOVES between the active cache (`sessionsByProject`) and the archived
   *  cache (`archivedSessionsByProject`) of its project so each list only
   *  contains rows in the matching state — the left-bar tree renders active
   *  threads inline under the project, and archived threads in the bottom
   *  "已归档" bin, also grouped by project. Totals are recomputed from the
   *  server response so `hasMore` / the load-more button stay accurate. */
  archiveSession: async (id, archived) => {
    const { session } = await api.session.archive({ id, archived });
    set((s) => {
      const projectId = session.projectId;
      const isActiveProject = projectId === s.activeProjectId;

      // Stream aggregate mirrors the listAll shape (active + unpinned rows
      // only): archiving removes, restoring re-inserts at its updatedAt
      // position — unless the restored row is (still) pinned, which listAll
      // excludes. Without this the row ghosts in the stream view until the
      // dirty-flag refetch lands (and resurrects when several mutations
      // race one fetch).
      const streamSessions = archived || session.pinnedAt != null
        ? removeFromStreamList(s.streamSessions, id)
        : upsertStreamRow(s.streamSessions, session);
      streamMutateSeq++;

      // Pull the row out of whichever cache currently holds it and push the
      // server-fresh copy into the opposite cache. The global pinned bucket
      // participates too: archiving evicts the row from the pinned section
      // (pinned rows are active-only; the row stays visible in the bin), and
      // restoring a still-pinned row sends it back to the pinned section
      // rather than the project's list (pin survives archive/restore).
      const oldActive = s.sessionsByProject[projectId] ?? [];
      const oldArchived = s.archivedSessionsByProject[projectId] ?? [];
      // Whether the row sat in this project's active window — only then does
      // archiving shrink the active total (pinned rows aren't in it).
      const wasActiveRow = oldActive.some((x) => x.id === id);
      let nextActive: Session[];
      let nextArchived: Session[];
      let nextPinned = s.pinnedSessions;
      if (archived) {
        nextActive = oldActive.filter((x) => x.id !== id);
        nextArchived = [session, ...oldArchived.filter((x) => x.id !== id)];
        if (nextPinned.some((x) => x.id === id)) {
          nextPinned = nextPinned.filter((x) => x.id !== id);
        }
      } else {
        nextArchived = oldArchived.filter((x) => x.id !== id);
        if (session.pinnedAt != null) {
          nextActive = oldActive.filter((x) => x.id !== id);
          nextPinned = sortPinnedByRecency([
            session,
            ...nextPinned.filter((x) => x.id !== id),
          ]);
        } else {
          nextActive = [session, ...oldActive.filter((x) => x.id !== id)];
          if (nextPinned.some((x) => x.id !== id)) {
            nextPinned = nextPinned.filter((x) => x.id !== id);
          }
        }
      }
      const sessionsByProject = { ...s.sessionsByProject, [projectId]: nextActive };
      const archivedByProject = { ...s.archivedSessionsByProject };
      if (nextArchived.length > 0) {
        archivedByProject[projectId] = nextArchived;
      } else {
        delete archivedByProject[projectId];
      }
      // Keep the active-thread totals in lockstep with the cache move. Only
      // rows that actually sat in the active window (or now return to it)
      // move the count — a pinned row isn't part of the project list, so
      // archiving/restoring it leaves the total alone. The archive cache
      // isn't paginated, so no hasMore/total tracking needed there.
      const totalActive = Math.max(
        (s.sessionsTotalByProject[projectId] ?? 0) +
          (archived ? (wasActiveRow ? -1 : 0) : session.pinnedAt != null ? 0 : 1),
        0,
      );
      const hasMoreActive = totalActive > nextActive.length;

      // Archived sessions shouldn't stay open in the tab strip — the user
      // archived them, they don't want to see them in the center pane.
      const idx = s.openTabs.indexOf(id);
      const openTabs = archived && idx !== -1 ? s.openTabs.filter((sid) => sid !== id) : s.openTabs;
      const splitGroupsBySession = { ...s.splitGroupsBySession };
      if (archived) {
        delete splitGroupsBySession[id];
        for (const [gRoot, gMembers] of Object.entries(splitGroupsBySession)) {
          if (!gMembers.includes(id)) continue;
          const gNext = gMembers.filter((m) => m !== id);
          if (gNext.length < 2 || !gNext.includes(gRoot)) delete splitGroupsBySession[gRoot];
          else splitGroupsBySession[gRoot] = gNext;
        }
      }
      const hadGroup = archived && splitGroupsBySession !== s.splitGroupsBySession;
      const wasActive = s.activeSessionId === id;
      if (!isActiveProject || !wasActive || !archived) {
        const nextSplitRoot =
          s.activeSplitRootId && splitGroupsBySession[s.activeSplitRootId]?.includes(s.activeSessionId ?? "")
            ? s.activeSplitRootId
            : null;
        return {
          sessionsByProject,
          archivedSessionsByProject: archivedByProject,
          pinnedSessions: nextPinned,
          sessionsTotalByProject: { ...s.sessionsTotalByProject, [projectId]: Math.max(totalActive, 0) },
          sessionsHasMoreByProject: { ...s.sessionsHasMoreByProject, [projectId]: hasMoreActive },
          sessions: isActiveProject ? nextActive : s.sessions,
          openTabs,
          ...(hadGroup ? { splitGroupsBySession } : {}),
          ...(nextSplitRoot !== s.activeSplitRootId ? { activeSplitRootId: nextSplitRoot } : {}),
          streamSessions,
          streamDirty: true,
        };
      }
      // Archived the active session → jump to the next visible one.
      const next = nextActive.find((sess) => !sess.archived);
      let nextActiveId: string | null = next?.id ?? null;
      // If the new active was the previous tab (idx > 0), keep that; else
      // fall back to the new tail of the now-shortened list.
      if (openTabs.length > 0) {
        nextActiveId = idx > 0 ? openTabs[idx - 1] : openTabs[0];
      }
      const sess = nextActiveId
        ? findSession(
            sessionsByProject,
            archivedByProject,
            nextPinned,
            streamSessions,
            nextActiveId,
            s.orchWorkersById,
          )
        : undefined;
      // Clear the new active session's unread badge - it's now visible.
      const unreadBySession = { ...s.unreadBySession };
      if (nextActiveId) delete unreadBySession[nextActiveId];
      const configPatch = sess ? buildSessionConfigPatch(s, sess) : {};
      const projectSwitched = sess != null && sess.projectId !== s.activeProjectId;
      return {
        sessionsByProject,
        archivedSessionsByProject: archivedByProject,
        pinnedSessions: nextPinned,
        sessionsTotalByProject: { ...s.sessionsTotalByProject, [projectId]: Math.max(totalActive, 0) },
        sessionsHasMoreByProject: { ...s.sessionsHasMoreByProject, [projectId]: hasMoreActive },
        ...(projectSwitched
          ? {
              activeProjectId: sess.projectId,
              sessions: sessionsByProject[sess.projectId] ?? EMPTY_SESSIONS,
              ...projectBrowserSwitchPatch(s, sess.projectId),
            }
          : { sessions: nextActive }),
        openTabs,
        ...(hadGroup ? { splitGroupsBySession } : {}),
        activeSessionId: nextActiveId,
        activeSplitRootId: nextActiveId && splitGroupsBySession[nextActiveId] ? nextActiveId : null,
        ...configPatch,
        unreadBySession,
        streamSessions,
        streamDirty: true,
      };
    });
  },

  forkSession: async (input) => {
    const s = get();
    const sourceRow = findSession(
      s.sessionsByProject,
      s.archivedSessionsByProject,
      s.pinnedSessions,
      s.streamSessions,
      input.sessionId,
    );
    const targetProviderId = input.providerId ?? sourceRow?.providerId;
    let slotOverrides: {
      providerId?: string;
      model?: string;
      effort?: string;
      permissionMode?: string;
      customModelId?: string | null;
      antigravityAccountId?: string | null;
    } = {};

    if (targetProviderId && sourceRow && targetProviderId !== sourceRow.providerId) {
      const remembered = s.lastModelByProvider[targetProviderId];
      const restored =
        isValidRememberedModel(s, targetProviderId, remembered) && remembered.model !== "default"
          ? {
              model: remembered.model,
              customModelId: sanitizeBinding(s, targetProviderId, remembered.customModelId),
            }
          : { model: "default", customModelId: null };
      const agyAccountId =
        targetProviderId === "antigravity-acp"
          ? (s.antigravityActiveAccountId || null)
          : null;
      const coerced = coerceSlotsForProvider(
        {
          providers: s.providers,
          customModels: s.customModels,
          customModelId: restored.customModelId,
          model: restored.model,
          effort: remembered?.effort ?? sourceRow.effort,
          permissionMode: remembered?.permissionMode ?? sourceRow.permissionMode,
          piModelMaps: s.piModelMaps,
          opencodeModelVariants: s.opencodeModelVariants,
          antigravityModelVariants:
            targetProviderId === "antigravity-acp"
              ? resolveAntigravityVariantsForAccount(s, agyAccountId ?? "default")
              : s.antigravityModelVariants,
        },
        targetProviderId,
        restored,
      );
      slotOverrides = {
        providerId: targetProviderId,
        model: restored.model,
        customModelId: restored.customModelId,
        effort: coerced.effort,
        permissionMode: coerced.permissionMode,
        antigravityAccountId: agyAccountId,
      };
    } else if (input.providerId) {
      slotOverrides = { providerId: input.providerId };
    }

    const { session } = await api.session.fork({
      ...input,
      ...slotOverrides,
    });
    const projectId = session.projectId;
    set((cur) => {
      const list = cur.sessionsByProject[projectId] ?? [];
      const nextList = [session, ...list.filter((x) => x.id !== session.id)];
      return {
        sessionsByProject: { ...cur.sessionsByProject, [projectId]: nextList },
        sessions: nextList,
        activeProjectId: projectId,
        ...projectBrowserSwitchPatch(cur, projectId),
      };
    });
    await get().openTab(session.id);
    return session;
  },

  renameSession: async (id, title) => {
    const { session } = await api.session.rename({ id, title });
    set((s) => {
      const projectId = session.projectId;
      // Update the row in whichever cache holds it (active page or archived
      // bin). Title is the only field that changes, but we replace the whole
      // row with the server-fresh copy to keep things consistent.
      const patchRow = (list: Session[] | undefined) =>
        list && list.some((x) => x.id === id)
          ? list.map((x) => (x.id === id ? session : x))
          : list;
      const sessionsByProject = { ...s.sessionsByProject };
      if (sessionsByProject[projectId]) {
        const next = patchRow(sessionsByProject[projectId]);
        if (next) sessionsByProject[projectId] = next;
      }
      const archivedSessionsByProject = { ...s.archivedSessionsByProject };
      if (archivedSessionsByProject[projectId]) {
        const next = patchRow(archivedSessionsByProject[projectId]);
        if (next) archivedSessionsByProject[projectId] = next;
      }
      const pinnedSessions = patchRow(s.pinnedSessions) ?? s.pinnedSessions;
      const orchWorkersById = s.orchWorkersById[id]
        ? { ...s.orchWorkersById, [id]: session }
        : s.orchWorkersById;
      // The stream aggregate holds the same row — merge the fresh copy over
      // its (heavier) cached twin so the title updates without a refetch.
      const streamSessions = s.streamSessions.some((x) => x.id === id)
        ? s.streamSessions.map((x) => (x.id === id ? { ...x, ...session } : x))
        : s.streamSessions;
      streamMutateSeq++;
      // The `sessions` alias mirrors the active project's list; refresh it in
      // case the renamed session lives in the active project (title chip etc.).
      const sessions = s.activeProjectId === projectId
        ? (sessionsByProject[projectId] ?? s.sessions)
        : s.sessions;
      return {
        sessionsByProject,
        archivedSessionsByProject,
        pinnedSessions,
        orchWorkersById,
        sessions,
        streamSessions,
        streamDirty: true,
      };
    });
  },

  setSessionPinned: async (id, pinned) => {
    const { session } = await api.session.pin({ id, pinned });
    // Pinning MOVES the row: out of the project's active window and into the
    // global pinned section above the project tree (unpinning moves it back).
    // The shared state builder also runs for the cross-client
    // `session.changed` echo, so this stays idempotent. streamDirty either
    // way — pin state decides which stream section (pinned block vs live
    // list) renders the row.
    set((s) => ({ ...applySessionPinnedState(s, session), streamDirty: true }));
  },

  addBookmark: async (sessionId, input) => {
    const bookmark: SessionBookmark = {
      // Time + random suffix: two bookmarks added in the same millisecond
      // (impossible by hand, possible by scripted double-fire) stay distinct.
      id: `bm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      messageId: input.messageId,
      excerpt: input.excerpt,
      title: null,
      role: input.role,
      createdAt: Date.now(),
    };
    const prev = get().bookmarksBySession[sessionId] ?? EMPTY_BOOKMARKS;
    const next = [...prev, bookmark];
    // Optimistic bucket update first — the fly-to-capsule animation needs the
    // capsule segment (and its count) to appear before the IPC round-trip.
    set((s) => ({ bookmarksBySession: { ...s.bookmarksBySession, [sessionId]: next } }));
    try {
      const { session } = await api.session.updateBookmarks({ id: sessionId, bookmarks: next });
      // Patch the cached row with the same array reference (the schema parse
      // doesn't mutate values), so hydrateBookmarks's guard skips the rewrite.
      set((s) => patchSessionRowBookmarks(s, sessionId, session.projectId, next));
    } catch (err) {
      console.error("[store] addBookmark failed, rolling back", err);
      set((s) => {
        const bucket = { ...s.bookmarksBySession };
        const cur = bucket[sessionId];
        if (cur) {
          const filtered = cur.filter((b) => b.id !== bookmark.id);
          if (filtered.length > 0) bucket[sessionId] = filtered;
          else delete bucket[sessionId];
        }
        return { bookmarksBySession: bucket };
      });
    }
  },

  removeBookmark: async (sessionId, bookmarkId) => {
    const prev = get().bookmarksBySession[sessionId];
    if (!prev) return;
    const next = prev.filter((b) => b.id !== bookmarkId);
    if (next.length === prev.length) return;
    set((s) => {
      const bucket = { ...s.bookmarksBySession };
      if (next.length > 0) bucket[sessionId] = next;
      else delete bucket[sessionId];
      return { bookmarksBySession: bucket };
    });
    try {
      const { session } = await api.session.updateBookmarks({ id: sessionId, bookmarks: next });
      set((s) => patchSessionRowBookmarks(s, sessionId, session.projectId, next));
    } catch (err) {
      console.error("[store] removeBookmark failed, rolling back", err);
      set((s) => ({ bookmarksBySession: { ...s.bookmarksBySession, [sessionId]: prev } }));
    }
  },

  renameBookmark: async (sessionId, bookmarkId, title) => {
    const prev = get().bookmarksBySession[sessionId];
    if (!prev) return;
    const trimmed = title.trim().slice(0, 80);
    const nextTitle = trimmed.length > 0 ? trimmed : null;
    const existing = prev.find((b) => b.id === bookmarkId);
    if (!existing || (existing.title ?? null) === nextTitle) return;
    const next = prev.map((b) => (b.id === bookmarkId ? { ...b, title: nextTitle } : b));
    set((s) => ({ bookmarksBySession: { ...s.bookmarksBySession, [sessionId]: next } }));
    try {
      const { session } = await api.session.updateBookmarks({ id: sessionId, bookmarks: next });
      set((s) => patchSessionRowBookmarks(s, sessionId, session.projectId, next));
    } catch (err) {
      console.error("[store] renameBookmark failed, rolling back", err);
      set((s) => ({ bookmarksBySession: { ...s.bookmarksBySession, [sessionId]: prev } }));
    }
  },

  applySessionTitleUpdate: (sessionId, title) => {
    // Find the session's projectId from whichever cache holds it. The main
    // process already persisted the title, so we only patch in-memory lists.
    set((s) => {
      // Side chats live in the ask tab's per-parent buckets, not the
      // left-bar caches — patch those and be done.
      for (const [parent, list] of Object.entries(s.sideChatsByParent)) {
        if (list?.some((x) => x.id === sessionId)) {
          return {
            sideChatsByParent: {
              ...s.sideChatsByParent,
              [parent]: list.map((x) => (x.id === sessionId ? { ...x, title } : x)),
            },
          };
        }
      }
      let projectId: string | undefined;
      for (const pid of Object.keys(s.sessionsByProject)) {
        if (s.sessionsByProject[pid]?.some((x) => x.id === sessionId)) {
          projectId = pid;
          break;
        }
      }
      // Pinned rows live in the global pinned bucket — their owning project
      // comes from the row itself.
      const pinnedRow = projectId
        ? undefined
        : s.pinnedSessions.find((x) => x.id === sessionId);
      if (!projectId && pinnedRow) projectId = pinnedRow.projectId;
      if (!projectId) {
        for (const pid of Object.keys(s.archivedSessionsByProject)) {
          if (s.archivedSessionsByProject[pid]?.some((x) => x.id === sessionId)) {
            projectId = pid;
            break;
          }
        }
      }
      if (!projectId) {
        if (s.orchWorkersById[sessionId]) {
          return {
            orchWorkersById: {
              ...s.orchWorkersById,
              [sessionId]: { ...s.orchWorkersById[sessionId], title },
            },
          };
        }
        return {}; // session not loaded anywhere yet
      }

      // Patch the title in whichever cache(s) hold the row.
      const patchRow = (list: Session[] | undefined) =>
        list && list.some((x) => x.id === sessionId)
          ? list.map((x) => (x.id === sessionId ? { ...x, title } : x))
          : list;

      const sessionsByProject = { ...s.sessionsByProject };
      if (sessionsByProject[projectId]) {
        const next = patchRow(sessionsByProject[projectId]);
        if (next) sessionsByProject[projectId] = next;
      }
      const archivedSessionsByProject = { ...s.archivedSessionsByProject };
      if (archivedSessionsByProject[projectId]) {
        const next = patchRow(archivedSessionsByProject[projectId]);
        if (next) archivedSessionsByProject[projectId] = next;
      }
      const pinnedSessions = patchRow(s.pinnedSessions) ?? s.pinnedSessions;
      const orchWorkersById = s.orchWorkersById[sessionId]
        ? {
            ...s.orchWorkersById,
            [sessionId]: { ...s.orchWorkersById[sessionId], title },
          }
        : s.orchWorkersById;
      const sessions = s.activeProjectId === projectId
        ? (sessionsByProject[projectId] ?? s.sessions)
        : s.sessions;
      return { sessionsByProject, archivedSessionsByProject, pinnedSessions, orchWorkersById, sessions };
    });
  },

  sendPrompt: async (prompt, attachments, displayText, skillsUsed, images, displayBlocks, sessionIdArg) => {
    const sessionId = sessionIdArg ?? get().activeSessionId;
    if (!sessionId) return false;
    // An image-only turn (no typed text) is valid — the images are the prompt.
    if (!prompt.trim() && !(images && images.length > 0)) return false;
    // Per-thread guard: only block this thread from sending if IT is running.
    // Another thread's running turn shouldn't lock the composer in this one.
    if (get().runningBySession[sessionId]) return false;

    // Resolve the model BEFORE showing the user message: claude and pi have
    // NO default model — an unselected model ("default") blocks the send, as
    // does a provider with nothing configured at all. Aborting here leaves
    // the composer untouched.
    //
    // Split-view correctness: for a NON-active target the session ROW is the
    // binding authority (see findNonActiveSendRow) — the global slots belong
    // to the focused session and must not leak into another thread.
    const nonActiveRow = findNonActiveSendRow(get(), sessionIdArg);
    const resolvedModel = nonActiveRow
      ? resolveSendModelForRow(get(), nonActiveRow)
      : resolveSendModel(get());
    if (!resolvedModel) {
      // Row-scoped misses raise no model guard: the guard nudges about the
      // FOCUSED session's chips, which are irrelevant to this target. The
      // queued prompt simply stays queued.
      if (!nonActiveRow) raiseModelGuard();
      return false;
    }

    const orchPlanning = false;

    // 1. immediately show the user's message. Attachments (pasted content
    //    promoted to cards in the composer) render as attachment blocks
    //    ABOVE the typed text, mirroring the composer's chip-above-editor
    //    layout. The text block shows only the typed text (displayText) —
    //    the full `prompt` (with attachments inlined via
    //    composePromptWithTags) is what the SDK receives, but showing it
    //    here too would duplicate the attachment content as plain text.
    //    `skillsUsed` records which `/name` occurrences in the text are skill
    //    pills, so the stream can render them as styled inline pills.
    const blocks: Block[] = [];
    if (attachments) {
      for (const a of attachments) {
        blocks.push({
          kind: "attachment",
          preview: a.preview,
          content: a.content,
          attachmentKind: a.attachmentKind,
          filePath: a.filePath,
          ...(a.referencedSessionId ? { referencedSessionId: a.referencedSessionId } : {}),
          ...(a.referencedProviderId ? { referencedProviderId: a.referencedProviderId } : {}),
          ...(a.untilMessageId ? { untilMessageId: a.untilMessageId } : {}),
          ...(a.pluginMention ? { pluginMention: a.pluginMention } : {}),
          ...(a.webhookNotifyChannelId ? { webhookNotifyChannelId: a.webhookNotifyChannelId } : {}),
          ...(a.webhookNotifyChannelName ? { webhookNotifyChannelName: a.webhookNotifyChannelName } : {}),
        });
      }
    }
    // User-attached images render inline between the attachment cards and the
    // text block (mirrors the composer's chip-above-editor layout).
    if (images) {
      for (const img of images) {
        blocks.push({ kind: "image", data: img.data, mimeType: img.mimeType });
      }
    }
    // Image-only turns have no text block at all (empty bubble otherwise).
    // `displayBlocks` (plan handoff) replaces the default text block with
    // richer content — e.g. a short note + the plan card — so the raw
    // kickoff prompt never dumps into the bubble.
    if (displayBlocks) {
      blocks.push(...displayBlocks);
    } else {
      const textForBlock = displayText ?? prompt;
      if (textForBlock.trim()) {
        blocks.push({
          kind: "text",
          text: textForBlock,
          skillNames: skillsUsed && skillsUsed.length > 0 ? skillsUsed : undefined,
        });
      }
    }
    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      sessionId,
      role: "user",
      blocks,
      createdAt: Date.now(),
      // 自动编排回合徽标:这轮以编排规划者模式运行(不再是"没进会话"的
      // 旁路标记 —— 消息照常进入模型回合)。
      ...(orchPlanning ? { orchTag: "auto" as const } : {}),
    };
    clearStreamRate(sessionId);
    set((s) => ({
      messagesBySession: {
        ...s.messagesBySession,
        [sessionId]: [...(s.messagesBySession[sessionId] ?? []), userMsg],
      },
      runningBySession: { ...s.runningBySession, [sessionId]: true },
      ...(s.streamRateBySession[sessionId]
        ? { streamRateBySession: omitStreamRate(s.streamRateBySession, sessionId) }
        : {}),
      // A new turn supersedes the previous one's error label + floats the
      // session to the top of the stream list.
      turnErrorBySession: { ...s.turnErrorBySession, [sessionId]: false },
      ...(s.streamDismissedBySession[sessionId]
        ? (() => {
            const nextDismissed = { ...s.streamDismissedBySession };
            delete nextDismissed[sessionId];
            return { streamDismissedBySession: nextDismissed };
          })()
        : {}),
      streamDirty: true,
      // NOTE: subagent roster/transcripts are intentionally NOT cleared here
      // — they are session-scoped history now; main replays the accumulated
      // state at each turn start (RuntimeManager.sendTurn).
      // Stamp the turn's start time NOW (send moment), not when the first
      // assistant block arrives. This anchors the synthesized "开始 · 用时"
      // row that renders before any token lands, and the real turnMeta
      // (stamped at the first delta/tool/plan) falls back to this value so
      // the timing is continuous across the handoff. Reuses userMsg.createdAt
      // (not a fresh Date.now()) so the turn-done incremental persist's
      // `createdAt >= anchor` filter can never tick past the user message
      // and drop it from the persisted tail on a millisecond boundary.
      runningTurnStartedAt: { ...s.runningTurnStartedAt, [sessionId]: userMsg.createdAt },
      // Model anchor: the exact model id this turn is being sent with. Stamped
      // into turnMeta by the isNewTurn sites so the stream can show which model
      // produced each reply (the composer's selection may change next turn).
      runningTurnModelBySession: {
        ...s.runningTurnModelBySession,
        [sessionId]: resolvedModel.model,
      },
      runningTurnReplyToBySession: (() => {
        if (!s.runningTurnReplyToBySession[sessionId]) return s.runningTurnReplyToBySession;
        const m = { ...s.runningTurnReplyToBySession };
        delete m[sessionId];
        return m;
      })(),
      // A new turn supersedes any prior manual interrupt: clear the sentinel
      // so subagent.update / turn.done events for THIS turn aren't filtered.
      interruptedBySession: { ...s.interruptedBySession, [sessionId]: false },
    }));

	    // 2. fire the turn; events stream back via ingestEvent. Run the IPC in
	    //    the BACKGROUND and return true the moment the user message lands
	    //    in the stream — the main handler awaits provider.startTurn (SDK
	    //    spawn / bridge acquisition) before its invoke resolves, which can
	    //    take hundreds of ms. Awaiting it here kept the composer's typed
	    //    text frozen next to the already-rendered user bubble, which read
	    //    as "send lag". Ship the
	    //    current model / customModelId / effort / permissionMode from the
	    //    store as per-turn overrides - the DB row may be stale because
	    //    `setModel` / `setCustomModel` persist via fire-and-forget
	    //    `updateSettings`, which races `sendTurn`. The main handler
	    //    applies these overrides to the in-memory session so
	    //    RuntimeManager always sees the latest UI state. The model pair
	    //    comes from `resolvedModel` above (auto → first configured model).
	    void (async () => {
      // Row-scoped for non-active targets (see findNonActiveSendRow);
      // global slots otherwise.
      const g = get();
      const { effort, permissionMode, providerId } = nonActiveRow
        ? {
            effort: nonActiveRow.effort,
            permissionMode: nonActiveRow.permissionMode,
            providerId: nonActiveRow.providerId,
          }
        : { effort: g.effort, permissionMode: g.permissionMode, providerId: g.providerId };
      const antigravityAccountId =
        providerId === "antigravity-acp"
          ? resolveSessionAntigravityAccountId(g, sessionId)
          : undefined;
      let updated;
      try {
        const referencedSessions = attachments
          ?.filter(
            (a): a is PromptAttachment & { referencedSessionId: string } =>
              a.attachmentKind === "session" && typeof a.referencedSessionId === "string" && a.referencedSessionId.length > 0,
          )
          .map((a) => ({
            sessionId: a.referencedSessionId,
            ...(a.untilMessageId ? { untilMessageId: a.untilMessageId } : {}),
          }));
        const pluginMentions = attachments
          ?.filter(
            (a): a is PromptAttachment & { pluginMention: PluginMentionRef } =>
              a.attachmentKind === "pluginMention" && Boolean(a.pluginMention),
          )
          .map((a) => a.pluginMention);
        const webhookNotifyAtts =
          attachments?.filter((a) => a.attachmentKind === "webhookNotify") ?? [];
        if (webhookNotifyAtts.length > 0 && isElectron) {
          const wantsAll = webhookNotifyAtts.some((a) => !a.webhookNotifyChannelId);
          const channelIds = wantsAll
            ? []
            : Array.from(
                new Set(
                  webhookNotifyAtts
                    .map((a) => a.webhookNotifyChannelId)
                    .filter((id): id is string => typeof id === "string" && id.length > 0),
                ),
              );
          void api.notification
            .setSessionNotifyOnce({ sessionId, enabled: true, channelIds })
            .catch(() => {});
        }
        ({ session: updated } = await api.claude.sendTurn({
          sessionId,
          prompt,
          model: resolvedModel.model,
          effort,
          permissionMode,
          customModelId: resolvedModel.customModelId,
          ...(antigravityAccountId ? { antigravityAccountId } : {}),
          // Per-turn provider override — lets the active provider drive
          // which backend handles this turn without persisting the change
          // to the session row. Combined with the per-turn overrides above
          // this keeps "switch SDK at any time" working.
          providerId,
          skills: skillsUsed && skillsUsed.length > 0 ? skillsUsed : undefined,
          // User-attached images inlined into the provider request (base64
          // content blocks — never paths).
          images: images && images.length > 0 ? images : undefined,
          referencedSessions:
            referencedSessions && referencedSessions.length > 0 ? referencedSessions : undefined,
          pluginMentions:
            pluginMentions && pluginMentions.length > 0 ? pluginMentions : undefined,
          // Cross-client echo: main re-broadcasts this bubble to every OTHER
          // client (phone ⇄ PC) as a `user.message` event keyed by the id.
          // The local copy appended above makes the echo a no-op here.
          userMessage: { id: userMsg.id, createdAt: userMsg.createdAt, blocks: userMsg.blocks },
          // 自动编排(会话内拆解):该回合在本会话内正常执行,main 侧注入
          // 规划者系统提示与 orch_submit_plan 工具(orchestrator/planTool.ts)。
          orchestration: orchPlanning || undefined,
        }));
      } catch (err) {
        // The IPC itself rejected (not a streamed `error` event). Without
        // this the running flag + synthesized stat row would stick forever
        // - no turn.done/error event will arrive to clear them. Reset both
        // so the composer unlocks and the pending row disappears. The prompt
        // IS in the stream, so the send is still treated as accepted (the
        // caller already cleared the composer).
        console.error("sendTurn IPC failed:", err);
        const stillRunning =
          err instanceof Error && err.message.includes("is currently running");
        set((s) => {
          const runningBySession = { ...s.runningBySession, [sessionId]: stillRunning };
          const runningTurnStartedAt = { ...s.runningTurnStartedAt };
          if (!stillRunning) delete runningTurnStartedAt[sessionId];
          const runningTurnModelBySession = { ...s.runningTurnModelBySession };
          if (!stillRunning) delete runningTurnModelBySession[sessionId];
          return { runningBySession, runningTurnStartedAt, runningTurnModelBySession };
        });
        if (!stillRunning) {
          // IPC rejected → no terminal event will arrive to clear the turn, so
          // also try draining the queue here (the session is now idle).
          get().drainPromptQueueIfIdle(sessionId);
        }
        return;
      }
      set((s) => {
        // Side chats never touch the left-bar caches — patch the ask tab's
        // per-parent bucket instead (the row carries the first-question
        // rewrite of the "Quick ask" placeholder title). List order is
        // created_at, so replace-in-place rather than unshift.
        if (updated.kind === "side") {
          const parent = updated.parentSessionId;
          if (!parent) return {};
          const list = s.sideChatsByParent[parent];
          if (!list) return {};
          return {
            sideChatsByParent: {
              ...s.sideChatsByParent,
              [parent]: list.map((x) => (x.id === updated.id ? updated : x)),
            },
          };
        }
        const pid = updated.projectId;
        const prevList = s.sessionsByProject[pid] ?? [];
        // Sending a message makes this session the most recently active, so move
        // it to the head of the list (mirrors the `updated_at DESC` server order
        // and the head-insert done by `startSession`). Replace-in-place would
        // leave a stale position; unshift keeps the left bar in sync with activity.
        const rest = prevList.filter((sess) => sess.id !== updated.id);
        const nextList = [updated, ...rest];
        return {
          sessionsByProject: { ...s.sessionsByProject, [pid]: nextList },
          sessions: pid === s.activeProjectId ? nextList : s.sessions,
        };
      });
    })();
    // Accepted: the user message is in the stream and the turn is dispatched
    // in the background. The caller clears the composer immediately.
    return true;
  },

  editAndResendMessage: async (sessionId, messageId, newPrompt, attachments, displayText, skillsUsed, images) => {
    if (!sessionId || !newPrompt.trim()) return;
    // The session must be idle - editing while a turn is running would
    // race the truncation against live event ingestion.
    if (get().runningBySession[sessionId]) return;

    // Same send-model guard as sendPrompt: no default model — an unpicked
    // model or an empty provider blocks the resend. Row-scoped when the
    // edited thread is not the active one (split pane) — same rationale as
    // findNonActiveSendRow.
    const nonActiveRow = findNonActiveSendRow(get(), sessionId);
    const resolvedModel = nonActiveRow
      ? resolveSendModelForRow(get(), nonActiveRow)
      : resolveSendModel(get());
    if (!resolvedModel) {
      if (!nonActiveRow) raiseModelGuard();
      return;
    }

    const current = get().messagesBySession[sessionId] ?? [];
    const idx = current.findIndex((m) => m.id === messageId);
    if (idx === -1) return;
    const editedMsg = current[idx];
    if (!editedMsg) return;

    // Provider-side revision surgery FIRST (claude-sdk and any provider
    // declaring supportsConversationRevision): truncate the CLI's own
    // transcript at this message's prompt entry so the re-sent turn
    // resumes WITHOUT the stale exchange. Pre-revision behavior kept the
    // old prompt+reply in the model's context forever — the GUI looked
    // edited but the agent still saw the discarded history. Failure here
    // (transcript unlocatable etc.) degrades to the legacy GUI-only
    // truncation rather than blocking the edit — main logged the reason.
    if (providerSupportsRevision(get(), sessionId)) {
      try {
        await api.claude.reviseConversation({
          sessionId,
          messageId,
          scope: "from-message",
        });
      } catch (err) {
        console.warn("editAndResendMessage: provider-side revision failed, falling back to GUI-only truncation:", err);
      }
    }

    // 1. Truncate: keep only messages BEFORE the edited one. The edited
    //    message itself and everything after it (the AI's reply, any
    //    follow-up exchanges) are discarded.
    const truncated = current.slice(0, idx);

    // 2. Build the new user message from the edited prompt. Mirrors
    //    sendPrompt's block construction: attachment blocks first, then a
    //    single text block holding displayText (or the raw prompt when
    //    there are no attachments).
    //    User-attached images on the edited message survive the edit — the
    //    inline editor shows them as removable thumbnails and passes back the
    //    surviving list; the blocks already carry the base64, so they're
    //    re-sent verbatim without re-reading anything from disk. An omitted
    //    list (no editor round-trip) preserves every image, matching the
    //    pre-editor behavior.
    const preservedImages: PromptImage[] =
      images ??
      editedMsg.blocks
        .filter((b): b is Extract<Block, { kind: "image" }> => b.kind === "image")
        .map((b) => ({ data: b.data, mimeType: b.mimeType as PromptImage["mimeType"] }));
    // A plan block on the edited message (the plan handoff's first prompt)
    // survives the edit verbatim — the card keeps rendering on the re-sent
    // bubble, and its text is re-appended to the model prompt below. The
    // inline editor only edits the note text, so without this the re-send
    // would silently drop the plan the executor runs on.
    const preservedPlanBlock = editedMsg.blocks.find(
      (b): b is Extract<Block, { kind: "plan" }> => b.kind === "plan",
    );
    const modelPrompt = preservedPlanBlock
      ? `${newPrompt}\n\n<approved-plan>\n${preservedPlanBlock.plan}\n</approved-plan>`
      : newPrompt;
    const blocks: Block[] = [];
    if (attachments) {
      for (const a of attachments) {
        blocks.push({
          kind: "attachment",
          preview: a.preview,
          content: a.content,
          attachmentKind: a.attachmentKind,
          filePath: a.filePath,
          ...(a.referencedSessionId ? { referencedSessionId: a.referencedSessionId } : {}),
          ...(a.referencedProviderId ? { referencedProviderId: a.referencedProviderId } : {}),
          ...(a.untilMessageId ? { untilMessageId: a.untilMessageId } : {}),
          ...(a.pluginMention ? { pluginMention: a.pluginMention } : {}),
          ...(a.webhookNotifyChannelId ? { webhookNotifyChannelId: a.webhookNotifyChannelId } : {}),
          ...(a.webhookNotifyChannelName ? { webhookNotifyChannelName: a.webhookNotifyChannelName } : {}),
        });
      }
    }
    for (const img of preservedImages) {
      blocks.push({ kind: "image", data: img.data, mimeType: img.mimeType });
    }
    blocks.push({
      kind: "text",
      text: displayText ?? newPrompt,
      skillNames: skillsUsed && skillsUsed.length > 0 ? skillsUsed : undefined,
    });
    if (preservedPlanBlock) blocks.push(preservedPlanBlock);
    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      sessionId,
      role: "user",
      blocks,
      createdAt: Date.now(),
    };

    // 3. Apply the truncation + new message + running flag atomically.
    //    Also clear the per-turn file snapshot for this session: the old
    //    turn's "本轮修改" card belongs to the truncated-away history and
    //    must not survive the edit.
    clearStreamRate(sessionId);
    set((s) => ({
      messagesBySession: {
        ...s.messagesBySession,
        [sessionId]: [...truncated, userMsg],
      },
      runningBySession: { ...s.runningBySession, [sessionId]: true },
      ...(s.streamRateBySession[sessionId]
        ? { streamRateBySession: omitStreamRate(s.streamRateBySession, sessionId) }
        : {}),
      turnErrorBySession: { ...s.turnErrorBySession, [sessionId]: false },
      ...(s.streamDismissedBySession[sessionId]
        ? (() => {
            const nextDismissed = { ...s.streamDismissedBySession };
            delete nextDismissed[sessionId];
            return { streamDismissedBySession: nextDismissed };
          })()
        : {}),
      streamDirty: true,
      // Same anchor rule as sendPrompt: reuse userMsg.createdAt so the
      // turn-done incremental persist can never filter out the user message.
      runningTurnStartedAt: { ...s.runningTurnStartedAt, [sessionId]: userMsg.createdAt },
      // Same model anchor rule as sendPrompt (a resend re-resolves the model).
      runningTurnModelBySession: {
        ...s.runningTurnModelBySession,
        [sessionId]: resolvedModel.model,
      },
      runningTurnReplyToBySession: (() => {
        if (!s.runningTurnReplyToBySession[sessionId]) return s.runningTurnReplyToBySession;
        const m = { ...s.runningTurnReplyToBySession };
        delete m[sessionId];
        return m;
      })(),
      // A new turn supersedes any prior manual interrupt: clear the sentinel
      // so subagent.update / turn.done events for THIS turn aren't filtered.
      interruptedBySession: { ...s.interruptedBySession, [sessionId]: false },
      turnFilesBySession: { ...s.turnFilesBySession, [sessionId]: [] },
    }));

    // 4. Persist the truncation immediately so a crash mid-turn doesn't leave
    //    the DB with the old (pre-edit) messages. Use truncateAndInsert rather
    //    than replaceAll so that older rows not loaded into renderer memory
    //    (paginated out) are preserved — replaceAll would wipe the whole table
    //    and lose them. The cursor is the edited message's (createdAt, id);
    //    the new user message is the only row inserted now (subsequent turn
    //    events stream in via upsertMessages on terminal events).
    void api.session.truncateAndInsertMessages({
      sessionId,
      cursorCreatedAt: editedMsg.createdAt,
      cursorId: editedMsg.id,
      messages: toRecords(sessionId, [userMsg]),
    });

    // 5. Fire the turn; events stream back via ingestEvent. Same per-turn
    //    override pattern as sendPrompt (model pair from resolvedModel above),
    //    and same BACKGROUND dispatch: the truncated stream + new user message
    //    are already on screen, so don't block this action's completion on the
    //    main process's provider.startTurn round-trip.
    void (async () => {
      // Row-scoped for non-active targets (see findNonActiveSendRow);
      // global slots otherwise.
      const g = get();
      const { effort, permissionMode, providerId } = nonActiveRow
        ? {
            effort: nonActiveRow.effort,
            permissionMode: nonActiveRow.permissionMode,
            providerId: nonActiveRow.providerId,
          }
        : { effort: g.effort, permissionMode: g.permissionMode, providerId: g.providerId };
      const antigravityAccountId =
        providerId === "antigravity-acp"
          ? resolveSessionAntigravityAccountId(g, sessionId)
          : undefined;
      let updated;
      try {
        const referencedSessions = attachments
          ?.filter(
            (a): a is PromptAttachment & { referencedSessionId: string } =>
              a.attachmentKind === "session" && typeof a.referencedSessionId === "string" && a.referencedSessionId.length > 0,
          )
          .map((a) => ({
            sessionId: a.referencedSessionId,
            ...(a.untilMessageId ? { untilMessageId: a.untilMessageId } : {}),
          }));
        const pluginMentions = attachments
          ?.filter(
            (a): a is PromptAttachment & { pluginMention: PluginMentionRef } =>
              a.attachmentKind === "pluginMention" && Boolean(a.pluginMention),
          )
          .map((a) => a.pluginMention);
        const webhookNotifyAtts =
          attachments?.filter((a) => a.attachmentKind === "webhookNotify") ?? [];
        if (webhookNotifyAtts.length > 0 && isElectron) {
          const wantsAll = webhookNotifyAtts.some((a) => !a.webhookNotifyChannelId);
          const channelIds = wantsAll
            ? []
            : Array.from(
                new Set(
                  webhookNotifyAtts
                    .map((a) => a.webhookNotifyChannelId)
                    .filter((id): id is string => typeof id === "string" && id.length > 0),
                ),
              );
          void api.notification
            .setSessionNotifyOnce({ sessionId, enabled: true, channelIds })
            .catch(() => {});
        }
        ({ session: updated } = await api.claude.sendTurn({
          sessionId,
          // Carries the preserved plan payload (if any) — the bubble's text
          // block shows only the edited note text.
          prompt: modelPrompt,
          model: resolvedModel.model,
          effort,
          permissionMode,
          customModelId: resolvedModel.customModelId,
          ...(antigravityAccountId ? { antigravityAccountId } : {}),
          providerId,
          skills: skillsUsed && skillsUsed.length > 0 ? skillsUsed : undefined,
          // Preserved user-attached images from the pre-edit message.
          images: preservedImages.length > 0 ? preservedImages : undefined,
          referencedSessions:
            referencedSessions && referencedSessions.length > 0 ? referencedSessions : undefined,
          pluginMentions:
            pluginMentions && pluginMentions.length > 0 ? pluginMentions : undefined,
          // Cross-client echo (same as sendPrompt): other clients append the
          // re-sent bubble by id. Their stale pre-edit tail is a separate
          // cross-client sync concern; this at least surfaces the new prompt.
          userMessage: {
            id: userMsg.id,
            createdAt: userMsg.createdAt,
            blocks: userMsg.blocks,
            // Edit marker: other connected clients truncate their own stale
            // pre-edit tail at THIS message before appending, so the old
            // message (and its old reply) don't survive on their screens or
            // get re-persisted into the DB at their turn.done.
            editedMessageId: messageId,
          },
        }));
      } catch (err) {
        console.error("editAndResendMessage: sendTurn IPC failed:", err);
        set((s) => {
          const runningBySession = { ...s.runningBySession, [sessionId]: false };
          const runningTurnStartedAt = { ...s.runningTurnStartedAt };
          delete runningTurnStartedAt[sessionId];
          const runningTurnModelBySession = { ...s.runningTurnModelBySession };
          delete runningTurnModelBySession[sessionId];
          return { runningBySession, runningTurnStartedAt, runningTurnModelBySession };
        });
        get().drainPromptQueueIfIdle(sessionId);
        return;
      }
      set((s) => {
        // Side chats patch the ask tab's per-parent bucket (see sendPrompt).
        if (updated.kind === "side") {
          const parent = updated.parentSessionId;
          const list = parent ? s.sideChatsByParent[parent] : undefined;
          if (!parent || !list) return {};
          return {
            sideChatsByParent: {
              ...s.sideChatsByParent,
              [parent]: list.map((x) => (x.id === updated.id ? updated : x)),
            },
          };
        }
        const pid = updated.projectId;
        const prevList = s.sessionsByProject[pid] ?? [];
        // Sending a message makes this session the most recently active, so move
        // it to the head of the list (mirrors the `updated_at DESC` server order
        // and the head-insert done by `startSession`). Replace-in-place would
        // leave a stale position; unshift keeps the left bar in sync with activity.
        const rest = prevList.filter((sess) => sess.id !== updated.id);
        const nextList = [updated, ...rest];
        return {
          sessionsByProject: { ...s.sessionsByProject, [pid]: nextList },
          sessions: pid === s.activeProjectId ? nextList : s.sessions,
        };
      });
    })();
  },

  retractMessage: async (sessionId, messageId) => {
    if (!sessionId || !messageId) return false;
    // Same idle gate as editAndResendMessage: racing a running turn's event
    // ingestion would splice rows out from under the live stream.
    if (get().runningBySession[sessionId]) return false;
    try {
      await api.claude.reviseConversation({ sessionId, messageId, scope: "from-message" });
      // The broadcast echo (`session.revised`) splices every client
      // including this one; apply the same idempotent splice locally so the
      // view converges even if the echo is still in flight.
      set((s) => {
        const list = s.messagesBySession[sessionId];
        if (!list) return {};
        const spliced = spliceRevisedMessages(list, messageId);
        if (!spliced) return {};
        return {
          messagesBySession: { ...s.messagesBySession, [sessionId]: spliced.next },
          // Removing the session's LATEST turn invalidates the live
          // turn-files bucket (the card it mirrored is gone) — same cleanup
          // editAndResendMessage does when it truncates the tail.
          ...(spliced.reachedTail ? { turnFilesBySession: { ...s.turnFilesBySession, [sessionId]: [] } } : {}),
        };
      });
      return true;
    } catch (err) {
      console.error("retractMessage: reviseConversation IPC failed:", err);
      pushToastLite(
        "warning",
        translate(get().locale, "chatStream.retract.failed"),
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  },

  interrupt: async (sessionIdArg) => {
    const sessionId = sessionIdArg ?? get().activeSessionId;
    if (!sessionId) return;
    // Mark interrupted state and track pendingInterruptCount SYNCHRONOUSLY
    // BEFORE awaiting the IPC. Main emits `turn.done{interrupted}` on abort,
    // which can reach ingestEvent before the invoke promise resolves; without
    // updating these flags up front, that turn.done can trigger
    // drainPromptQueueIfIdle (starting a duplicate turn) and then be
    // clobbered when interrupt() resumes and flips runningBySession to false.
    if (get().runningBySession[sessionId]) {
      pendingInterruptCount.set(sessionId, (pendingInterruptCount.get(sessionId) ?? 0) + 1);
    }
    // 编排拆解(会话内回合)的停止与普通回合完全同路:orch_submit_plan 的
    // 在途工具调用随生成器中断一起终止,无需单独的旁路中止通道(原
    // orch.abortPlan 已随无头 planner 退役)。
    // Drop this session's buffered deltas: after abort, flushFinal may emit a
    // few straggler text.delta/thinking while the generator unwinds, but the
    // user asked to STOP — none of it should reach the page. Combined with
    // the ingestEvent content freeze (sentinel check below), the transcript
    // stays frozen exactly where the user stopped it.
    clearSessionDeltas(sessionId);
    clearStreamRate(sessionId);
    // Clear only the interrupted thread's flag. The `turn.done` (with reason
    // "interrupted") event from main will also clear it; doing it here too
    // is a defensive in case the event races with the user click.
    //
    // Also demote any still-running subagents (typically backgrounded tasks
    // whose lifecycle outlived the parent turn's stream) to "killed": the
    // user asked to STOP, so the composer must unlock even if the CLI hasn't
    // fully torn those tasks down yet.
    //
    // Set a per-session "interrupted" sentinel so the LATE events that the
    // abort unwinds (flushFinal's subagent.update carrying still-running
    // backgrounded subagents, and the follow-up turn.done) can't resurrect a
    // running subagent / keep the roster alive and re-lock the composer. The
    // sentinel survives until the next real turn starts (sendPrompt /
    // editAndResendMessage clear it). Without it, switching tabs away and
    // back re-mounts ChatPane, re-reads the running roster, and the send
    // button flips back to "running".
    set((s) => {
      const runningTurnStartedAt = { ...s.runningTurnStartedAt };
      delete runningTurnStartedAt[sessionId];
      const curAgents = s.subagentsBySession[sessionId] ?? [];
      const subagentsBySession = curAgents.some((a) => a.status === "running")
        ? {
            ...s.subagentsBySession,
            [sessionId]: curAgents.map((a) =>
              a.status === "running" ? { ...a, status: "killed" as const } : a,
            ),
          }
        : s.subagentsBySession;
      // Same demotion for the bash-task roster: without
      // perTaskStopAffordance declared, the CLI's interrupt kills background
      // tasks too (fail-closed rule), so a still-"running" command row must
      // not linger after the user's stop.
      const curBash = s.bashTasksBySession[sessionId] ?? [];
      const bashTasksBySession = curBash.some((t) => t.status === "running")
        ? {
            ...s.bashTasksBySession,
            [sessionId]: curBash.map((t) =>
              t.status === "running" ? { ...t, status: "killed" as const, endedAt: Date.now() } : t,
            ),
          }
        : s.bashTasksBySession;
      const list = s.messagesBySession[sessionId];
      // Freeze the aborted turn's "开始·用时" row NOW instead of waiting for
      // the late turn.done{interrupted} (which lands seconds later while the
      // SDK unwinds). The turn.done reducer only stamps endedAt where it's
      // still undefined, so this earlier freeze is never overwritten.
      const frozen = list
        ? list.map((m) => {
            const closeTurnMeta = m.turnMeta && m.turnMeta.endedAt === undefined;
            const hasRunningTool = m.blocks.some((b) => b.kind === "tool_use" && b.status === "running");
            if (!closeTurnMeta && !hasRunningTool) return m;
            return {
              ...m,
              ...(closeTurnMeta && m.turnMeta
                ? { turnMeta: { ...m.turnMeta, endedAt: Date.now() } }
                : {}),
              ...(hasRunningTool
                ? {
                    blocks: m.blocks.map((b) =>
                      b.kind === "tool_use" && b.status === "running"
                        ? { ...b, status: "done" as const, result: b.result ?? "(no result — interrupted)" }
                        : b,
                    ),
                  }
                : {}),
            };
          })
        : undefined;
      return {
        runningBySession: { ...s.runningBySession, [sessionId]: false },
        ...(s.streamRateBySession[sessionId]
          ? { streamRateBySession: omitStreamRate(s.streamRateBySession, sessionId) }
          : {}),
        runningTurnStartedAt,
        interruptedBySession: { ...s.interruptedBySession, [sessionId]: true },
        subagentsBySession,
        bashTasksBySession,
        ...(frozen ? { messagesBySession: { ...s.messagesBySession, [sessionId]: frozen } } : {}),
      };
    });
    // Persist the frozen transcript so user-aborted partial output is saved
    // immediately to SQLite and survives app reload/tab switch (mirrors Claude SDK).
    const currentMessages = get().messagesBySession[sessionId];
    if (currentMessages && currentMessages.length > 0) {
      void api.session.upsertMessages({
        sessionId,
        messages: toRecords(sessionId, currentMessages),
      });
    }
    // User stopped the turn — drop any live upstream-retry hint with it.
    clearUpstreamIssue(set, sessionId);
    await api.claude.interrupt({ sessionId });
  },

  stopBashTask: async (sessionId, taskId) => {
    try {
      await api.claude.stopTask({ sessionId, taskId });
      // No optimistic roster update: the CLI emits task_updated / the level
      // signal flips right after the stop lands, and the REPLACE event is
      // the authoritative source. Keep the button armed until then.
    } catch (err) {
      pushToastLite("warning", translate(get().locale, "chatStream.bashTask.stopFailed"), err instanceof Error ? err.message : String(err));
    }
  },

  clearSettledTasks: async (sessionId, kind) => {
    set((s) => {
      if (kind === "commands") {
        const cur = s.bashTasksBySession[sessionId];
        if (!cur) return {};
        const next = cur.filter((t) => t.status === "running");
        if (next.length === cur.length) return {};
        return { bashTasksBySession: { ...s.bashTasksBySession, [sessionId]: next } };
      }
      const cur = s.subagentsBySession[sessionId];
      if (!cur) return {};
      const next = cur.filter((a) => a.status === "running");
      if (next.length === cur.length) return {};
      return { subagentsBySession: { ...s.subagentsBySession, [sessionId]: next } };
    });
    try {
      await api.claude.clearSettledTasks({ sessionId, kind });
    } catch {
      /* best-effort: local roster is already cleared */
    }
  },

  stopService: async () => {
    // serviceScanner removed
  },

  ingestEvent: (e) => {
    const sid = e.sessionId;

    // Capture the current turn's send-time anchor BEFORE any set() runs —
    // turn.done clears it inside its own set, so by the time we reach the
    // terminal-event persist below it's gone. Keeping it lets us persist only
    // this turn's messages (incremental upsert) instead of the whole session.
    const turnStartAtCapture = get().runningTurnStartedAt[sid];

    // Bump the unread counter for non-active sessions on noteworthy events.
    // The counter drives the red-dot badge in the left bar + tab strip so the
    // user knows "this background thread has new activity you haven't seen."
    // Cleared on selectSession/openTab (user looked at it). We do NOT bump for
    // streaming deltas / thinking / tool-use-start / plan-drafting - those are
    // mid-turn noise that would make the badge flicker incessantly. Only
    // terminal and blocking events count: the user actually needs to act or
    // the result is ready.
    const bumpUnread = () => {
      if (isSideChatSession(sid, get())) return;
      if (isSessionChatOnScreen(sid, get())) return;
      set((s) => ({
        unreadBySession: { ...s.unreadBySession, [sid]: (s.unreadBySession[sid] ?? 0) + 1 },
      }));
    };
    // Push an in-app toast for non-active sessions when the window is focused.
    // When the window is unfocused, the main-process NotificationManager
    // handles OS notifications instead. Toasts are always supplemented by the
    // badge (bumpUnread), so the user sees both the dot + the detail card.
    const pushToast = (kind: "info" | "warning" | "error", title: string, body?: string) => {
      if (isSideChatSession(sid, get())) return;
      if (isSessionChatOnScreen(sid, get())) return;
      if (!get().isWindowFocused) return;
      useToastStore.getState().push({ kind, title, body, sessionId: sid });
    };

    // Terminal events: flush any buffered deltas for THIS session before
    // processing the turn-end event so no content is lost when the stream closes.
    if (e.type === "turn.done" || e.type === "error") {
      forceDeltaFlush(sid);
      // The transcript just grew by a full turn and its reader is about to
      // read it (rewind / final answer) — stamp hot + run the eviction check
      // (the budget may now be breached by this very turn's content).
      noteTranscriptActivity(sid);
    }
    // A tool.use must land AFTER any narration text that has already
    // streamed. The text is still sitting in the rAF delta buffer — flush ONLY
    // this session's buffer first so concurrent sessions keep their normal
    // rAF batching and smooth pacing intact.
    if (e.type === "tool.use") {
      forceDeltaFlush(sid);
    }

    // Stale `turn.done` guard — fixes the stop→edit→resend race.
    //
    // When the user clicks stop, interrupt() flips runningBySession to false
    // and sets the interruptedBySession sentinel. The SDK's async iterator
    // then unwinds (ac.abort() throws), and flushFinal() emits a *late*
    // turn.done{reason:"interrupted"} once the generator actually tears down.
    //
    // If the user edits & resends BEFORE that late event lands,
    // editAndResendMessage clears the sentinel and flips running back to true
    // for the NEW turn. The late turn.done then arrives carrying
    // reason:"interrupted" while the sentinel is already cleared — proof it
    // belongs to the OLD (aborted) turn. Applying it would (a) stamp endedAt
    // on the NEW turn's opener (splitting the stream into two "开始·用时"
    // panels) and (b) reset runningBySession to false (composer looks idle,
    // no spinner).
    //
    // Detection: a turn.done with reason "interrupted" is the closing event
    // of an aborted turn. If interruptedBySession is NOT set, either no abort
    // happened (impossible for this reason) or a newer turn already started
    // and cleared the sentinel → stale. Drop it. The legitimate path (user
    // stopped, didn't resend) still has the sentinel set when the late
    // turn.done arrives, so it runs and freezes the interrupted turn's opener.
    if (e.type === "turn.done") {
      if (e.reason === "interrupted") {
        const pending = pendingInterruptCount.get(sid) ?? 0;
        if (get().interruptedBySession[sid]) {
          if (pending <= 1) pendingInterruptCount.delete(sid);
          else pendingInterruptCount.set(sid, pending - 1);
        } else if (pending > 0) {
          if (pending <= 1) pendingInterruptCount.delete(sid);
          else pendingInterruptCount.set(sid, pending - 1);
          return;
        }
      } else {
        pendingInterruptCount.delete(sid);
      }
    }

    // Turn end: snapshot the final subagent roster + transcripts onto the
    // cached session row(s). hydrateCapsule / hydrateSubagentTranscripts read
    // the ROW, and the row as loaded predates this turn — without this patch
    // a tab-switch-and-back would clobber the live buckets with the stale row
    // value (the "subagents vanish after the turn ends" symptom). (Main
    // persists the same data to DB, so a restart reloads it via the row
    // naturally.) Done once here rather than per event — those fire per
    // subagent MESSAGE and must not re-render the left bar.
    if (e.type === "turn.done") {
      const transcripts = get().subagentTranscriptsBySession[sid];
      const agents = get().subagentsBySession[sid];
      const contextSnap = get().contextSnapshotBySession[sid];
      const todos = get().todosBySession[sid];
      const planDraft = get().planBySession[sid];
      if (
        (transcripts && Object.keys(transcripts).length > 0) ||
        (agents && agents.length > 0) ||
        contextSnap ||
        (todos && todos.length > 0) ||
        planDraft
      ) {
        set((s) => {
          const mapRow = (x: Session) =>
            x.id === sid
              ? {
                  ...x,
                  ...(transcripts && Object.keys(transcripts).length > 0
                    ? { subagentTranscripts: transcripts }
                    : {}),
                  ...(agents && agents.length > 0 ? { subagents: agents } : {}),
                  ...(contextSnap ? { contextSnapshot: contextSnap } : {}),
                  ...(todos && todos.length > 0 ? { todos } : {}),
                  ...(planDraft ? { planDraft } : {}),
                }
              : x;
          const patch: Partial<SessionState> = {};
          for (const [pid, list] of Object.entries(s.sessionsByProject)) {
            if (list?.some((x) => x.id === sid)) {
              patch.sessionsByProject = {
                ...(patch.sessionsByProject ?? s.sessionsByProject),
                [pid]: list.map(mapRow),
              };
            }
          }
          if (s.pinnedSessions.some((x) => x.id === sid)) {
            patch.pinnedSessions = s.pinnedSessions.map(mapRow);
          }
          if (s.streamSessions.some((x) => x.id === sid)) {
            patch.streamSessions = s.streamSessions.map(mapRow);
          }
          return patch;
        });
      }
    }

    // Stop → freeze the transcript: while the interrupt sentinel is set, drop
    // any remaining content-carrying events from the aborted turn. flushFinal
    // emits buffered text.delta / thinking / tool.result while the SDK
    // generator unwinds — seconds after the Stop click — and without this
    // guard they'd keep rendering. Status events still flow so cleanup
    // proceeds. sendPrompt / editAndResendMessage clear the sentinel, so a
    // NEW turn's events stream normally again.
    if (get().interruptedBySession[sid] && CONTENT_FROZEN_EVENTS.has(e.type)) {
      return;
    }

    // session.runningSnapshot — mobile SSE (re)connect compensation. The
    // mobile event bus is unbuffered: a phone backgrounded while a turn ran
    // (iOS suspends EventSource) misses the terminal `turn.done` and its
    // runningBySession stays stuck on — which keeps the spinner alive and
    // silently disables the slash picker (inputBlocked). The host pushes
    // this snapshot as the first frame of every SSE (re)connect; it carries
    // the authoritative running set, so replace our local guesses wholesale.
    // `runningTurnStartedAt` is intentionally left untouched: its consumers
    // all fall back to Date.now(), so a snapshot-discovered running turn
    // persists correctly when its (possibly missed-then-resynced) turn.done
    // lands.
    if (e.type === "turn.started") {
      set((s) => {
        if (s.runningBySession[sid]) return {};
        const resolvedModel = s.runningTurnModelBySession[sid] ?? resolveTurnModel(s, sid);
        const nextReplyTo = (() => {
          if (e.replyTo && e.replyTo.length > 0) {
            return { ...s.runningTurnReplyToBySession, [sid]: e.replyTo };
          }
          if (!s.runningTurnReplyToBySession[sid]) return s.runningTurnReplyToBySession;
          const m = { ...s.runningTurnReplyToBySession };
          delete m[sid];
          return m;
        })();
        return {
          runningBySession: { ...s.runningBySession, [sid]: true },
          runningTurnStartedAt: {
            ...s.runningTurnStartedAt,
            [sid]: s.runningTurnStartedAt[sid] ?? e.startedAt,
          },
          runningTurnReplyToBySession: nextReplyTo,
          ...(resolvedModel
            ? {
                runningTurnModelBySession: {
                  ...s.runningTurnModelBySession,
                  [sid]: resolvedModel,
                },
              }
            : {}),
        };
      });
      return;
    }

    if (e.type === "bot.worker.update") {
      const cardMsg: ChatMessage = {
        id: e.card.messageId,
        sessionId: sid,
        role: "system",
        blocks: [{ kind: "bot-worker", ...e.card }],
        createdAt: e.card.startedAt,
      };
      set((s) => {
        const list = s.messagesBySession[sid] ?? EMPTY_MESSAGES;
        const idx = list.findIndex((m) => m.id === cardMsg.id);
        const nextList =
          idx >= 0
            ? list.map((m, i) => (i === idx ? cardMsg : m))
            : [...list, cardMsg];
        return {
          messagesBySession: {
            ...s.messagesBySession,
            [sid]: nextList,
          },
        };
      });
      return;
    }

    if (e.type === "bot.delegation.update") {
      const cardMsg: ChatMessage = {
        id: e.card.messageId,
        sessionId: sid,
        role: "system",
        blocks: [{ kind: "bot-delegation", ...e.card }],
        createdAt: e.card.startedAt,
      };
      set((s) => {
        const list = s.messagesBySession[sid] ?? EMPTY_MESSAGES;
        const idx = list.findIndex((m) => m.id === cardMsg.id);
        const nextList =
          idx >= 0
            ? list.map((m, i) => (i === idx ? cardMsg : m))
            : [...list, cardMsg];
        return {
          messagesBySession: {
            ...s.messagesBySession,
            [sid]: nextList,
          },
        };
      });
      return;
    }

    if (e.type === "session.runningSnapshot") {
      const running = new Set(e.running);
      set((s) => {
        const next: Record<string, boolean> = {};
        for (const id of Object.keys(s.runningBySession)) next[id] = running.has(id);
        for (const id of running) next[id] = true;
        let streamRateBySession = s.streamRateBySession;
        for (const id of Object.keys(s.streamRateBySession)) {
          if (!running.has(id)) {
            clearStreamRate(id);
            if (streamRateBySession === s.streamRateBySession) {
              streamRateBySession = { ...s.streamRateBySession };
            }
            delete streamRateBySession[id];
          }
        }
        return {
          runningBySession: next,
          ...(streamRateBySession !== s.streamRateBySession ? { streamRateBySession } : {}),
        };
      });
      // This frame rides every SSE (re)connect — catch up threads whose turns
      // finished while we were disconnected (see refreshLoadedTailsOnReconnect).
      void refreshLoadedTailsOnReconnect(set, get);
      return;
    }

    // session.turnReplay — mobile SSE (re)connect replay of a currently-running
    // turn's content events (user.message + coalesced thinking/text.delta +
    // tool.use/result + plan/files/compact/media). Idempotent: drops any local
    // partial tail for the in-flight turn first so a reconnect never duplicates
    // text/blocks, then replays the ordered events synchronously through this
    // same ingest pipeline.
    if (e.type === "session.turnReplay") {
      clearSessionDeltas(sid);
      clearStreamRate(sid);
      const replayUserEvent = e.events.find((ev) => ev.type === "user.message");
      const replayUserMsgId = replayUserEvent?.type === "user.message" ? replayUserEvent.messageId : null;
      const replayFirstMsgId = (() => {
        for (const ev of e.events) {
          if ((ev.type === "text.delta" || ev.type === "thinking") && ev.messageId) return ev.messageId;
          if (ev.type === "tool.use") return ev.messageId ?? `a_${ev.toolCallId}`;
        }
        return null;
      })();
      set((s) => {
        const list = s.messagesBySession[sid] ?? EMPTY_MESSAGES;
        let cutIdx = -1;
        if (replayUserMsgId) {
          cutIdx = list.findIndex((m) => m.id === replayUserMsgId);
        }
        if (cutIdx === -1) {
          for (let i = list.length - 1; i >= 0; i--) {
            const m = list[i];
            if (m && m.role === "assistant" && m.turnMeta && m.turnMeta.endedAt === undefined) {
              cutIdx = i;
              break;
            }
          }
        }
        if (cutIdx === -1 && replayFirstMsgId) {
          cutIdx = list.findIndex((m) => m.id === replayFirstMsgId);
        }
        const trimmed = cutIdx >= 0 ? list.slice(0, cutIdx) : list;
        return {
          runningBySession: { ...s.runningBySession, [sid]: true },
          interruptedBySession: { ...s.interruptedBySession, [sid]: false },
          ...(s.streamRateBySession[sid]
            ? { streamRateBySession: omitStreamRate(s.streamRateBySession, sid) }
            : {}),
          runningTurnStartedAt:
            e.turnStartedAt > 0
              ? { ...s.runningTurnStartedAt, [sid]: e.turnStartedAt }
              : s.runningTurnStartedAt,
          messagesBySession:
            trimmed === list ? s.messagesBySession : { ...s.messagesBySession, [sid]: trimmed },
        };
      });
      // Suppress live tok/s tracking while synchronously replaying historical
      // deltas so past output isn't counted as an instantaneous multi-thousand
      // tok/s burst.
      replayingTurnSessions.add(sid);
      try {
        for (const ev of e.events) {
          if (ev.type === "session.turnReplay") continue;
          get().ingestEvent(ev);
        }
        forceDeltaFlush(sid);
      } finally {
        replayingTurnSessions.delete(sid);
      }
      return;
    }

    // user.message — cross-client echo of a prompt typed on another client
    // (phone → PC or PC → phone), emitted by main right before the turn
    // starts. The originator appended its bubble optimistically at send and
    // passed the SAME id, so the id check below makes the echo a no-op
    // there; everyone else appends the bubble verbatim, in time to sit above
    // the assistant reply that is about to stream in. Without this, a
    // phone-typed prompt only reached the PC via the DB on a later
    // open/restart — a hydrated session never re-fetched, so the bubble was
    // simply missing while the reply streamed in headerless.
    if (e.type === "user.message") {
      bumpUnread();
      set((s) => {
        const list = s.messagesBySession[sid] ?? EMPTY_MESSAGES;
        // Originator's own echo (id already present) — nothing to append (the
        // originator already truncated + optimistically appended at edit time).
        if (list.some((m) => m.id === e.messageId)) return s;
        // Cross-client EDIT (e.g. edited on the phone, echoed here): drop the
        // stale pre-edit tail — the message being replaced and everything
        // after it — BEFORE appending the re-sent bubble. Without this, a
        // second connected device keeps the old message + its old reply in
        // memory, shows them live, and at its own turn.done re-persists that
        // stale tail into the DB, resurrecting rows the originator truncated
        // away (a later re-open then shows duplicates). Receivers that don't
        // have the edited message (already truncated / not loaded) fall back
        // to a plain append.
        let base = list;
        if (e.editedMessageId) {
          const idx = base.findIndex((m) => m.id === e.editedMessageId);
          if (idx !== -1) base = base.slice(0, idx);
        }
        const msg: ChatMessage = {
          id: e.messageId,
          sessionId: sid,
          role: "user",
          blocks: e.blocks as Block[],
          createdAt: e.createdAt,
        };
        const resolvedModel = resolveTurnModel(s, sid);
        const nextRunningModel = resolvedModel && !s.runningTurnModelBySession[sid]
          ? { ...s.runningTurnModelBySession, [sid]: resolvedModel }
          : s.runningTurnModelBySession;
        const nextRunningStartedAt = !s.runningTurnStartedAt[sid]
          ? { ...s.runningTurnStartedAt, [sid]: e.createdAt }
          : s.runningTurnStartedAt;
        const hadDismissed = !!s.streamDismissedBySession[sid];
        const streamDismissedBySession = hadDismissed
          ? { ...s.streamDismissedBySession }
          : s.streamDismissedBySession;
        if (hadDismissed) delete streamDismissedBySession[sid];
        return {
          runningTurnModelBySession: nextRunningModel,
          runningTurnStartedAt: nextRunningStartedAt,
          ...(hadDismissed ? { streamDismissedBySession } : {}),
          messagesBySession: { ...s.messagesBySession, [sid]: [...base, msg] },
        };
      });
      return;
    }

    // todo.update is an independent state slice — handle and skip the
    // message-accumulation logic below.
    if (e.type === "todo.update") {
      set((s) => ({ todosBySession: { ...s.todosBySession, [sid]: e.todos } }));
      return;
    }
    // git.changed — a repo's git state changed on the host (any client).
    // Independent state slice: bump the per-repo version; git surfaces
    // re-fetch in their own effects. No sessionId semantics — the host emits
    // "" (envelope compatibility, see SessionRunningSnapshotEvent).
    if (e.type === "git.changed") {
      set((s) => ({
        gitChangeVersionByRepo: {
          ...s.gitChangeVersionByRepo,
          [e.repoPath]: (s.gitChangeVersionByRepo[e.repoPath] ?? 0) + 1,
        },
      }));
      return;
    }
    // session.changed — cross-client list sync (a phone or another client
    // created/renamed/pinned/archived a session; the same event also echoes
    // our OWN local mutations back, idempotently). Upserts the slim row into
    // whichever per-project cache is loaded. Unloaded projects are skipped —
    // their buckets are (re)fetched wholesale by loadSessions/selectProject.
    if (e.type === "session.changed") {
      const entry = e.session;
      // Side chats never belong in the left-bar caches. Main-side creation
      // and title rewrites don't broadcast for them, but a patch arriving
      // through some other path must not leak a side row into the lists —
      // route it to the ask tab's per-parent bucket instead.
      if (entry.kind === "side") {
        set((s) => {
          const parent = entry.parentSessionId;
          const list = parent ? s.sideChatsByParent[parent] : undefined;
          if (!parent || !list) return {};
          return {
            sideChatsByParent: {
              ...s.sideChatsByParent,
              [parent]: list.some((x) => x.id === entry.id)
                ? list.map((x) => (x.id === entry.id ? { ...x, ...entry } : x))
                : [materializeSessionEntry(entry), ...list],
            },
          };
        });
        return;
      }
      // Bot contact & Bot worker sessions live outside normal project lists
      // (their home project is hidden and SessionRepo list queries exclude
      // them). Route their session.changed patches into orchWorkersById so
      // ChatPane, SessionTabs, and composer config sync always see fresh rows.
      if (entry.kind === "bot" || entry.kind === "bot-worker") {
        let switchedActiveProvider: { providerId: string; accountId?: string } | null = null;
        set((s) => {
          const prev = s.orchWorkersById[entry.id];
          const merged = prev ? { ...prev, ...entry } : materializeSessionEntry(entry);
          const patch: Partial<SessionState> = {
            orchWorkersById: { ...s.orchWorkersById, [entry.id]: merged },
          };
          if (entry.id === s.activeSessionId) {
            if (prev?.providerId && prev.providerId !== merged.providerId) {
              switchedActiveProvider = {
                providerId: merged.providerId,
                accountId: merged.antigravityAccountId ?? undefined,
              };
            }
            patch.model = merged.model;
            patch.effort = merged.effort;
            patch.permissionMode = merged.permissionMode;
            patch.customModelId = merged.customModelId;
            patch.providerId = merged.providerId;
          }
          return patch;
        });
        if (switchedActiveProvider) {
          const target = switchedActiveProvider as { providerId: string; accountId?: string };
          void get().ensureProviderModelsLoaded(target.providerId, target.accountId);
        }
        return;
      }
      set((s) => {
        const patch: Partial<SessionState> = {};
        let touched = false;
        // Global pinned bucket — upsert while the changed row is pinned AND
        // active, evict otherwise (unpinned / archived). Maintained regardless
        // of whether the owning project's window is loaded, since the pinned
        // section is global. This is the echo path for remote pin toggles;
        // local toggles also end here after applySessionPinnedState (no-op).
        const inPinned = s.pinnedSessions.some((x) => x.id === entry.id);
        const shouldBePinned = !entry.archived && entry.pinnedAt != null;
        if (shouldBePinned) {
          patch.pinnedSessions = inPinned
            ? s.pinnedSessions.map((x) => (x.id === entry.id ? { ...x, ...entry } : x))
            : sortPinnedByRecency([materializeSessionEntry(entry), ...s.pinnedSessions]);
          touched = true;
        } else if (inPinned) {
          patch.pinnedSessions = s.pinnedSessions.filter((x) => x.id !== entry.id);
          touched = true;
        }
        const activeList = s.sessionsByProject[entry.projectId];
        if (activeList) {
          // Two-section cache (see splitSessionSections): local threads are
          // the paginated list the totals count; worktree-bound threads park
          // behind them. Route the changed row into its section — a row that
          // MIGRATES (worktree materialize on first turn / directory removal
          // degrading back to local) leaves one section and enters the other.
          const { local, worktree } = splitSessionSections(activeList);
          const inLocalWindow = !entry.archived && entry.pinnedAt == null && !entry.worktreePath;
          const inWorktreeWindow = !entry.archived && entry.pinnedAt == null && !!entry.worktreePath;
          const wasLocal = local.some((x) => x.id === entry.id);
          const shrinkLocalTotals = () => {
            patch.sessionsTotalByProject = {
              ...s.sessionsTotalByProject,
              [entry.projectId]: Math.max((s.sessionsTotalByProject[entry.projectId] ?? 0) - 1, 0),
            };
            patch.sessionsHasMoreByProject = {
              ...s.sessionsHasMoreByProject,
              [entry.projectId]:
                (s.sessionsTotalByProject[entry.projectId] ?? 0) - 1 >
                [...local.filter((x) => x.id !== entry.id), ...worktree].filter(
                  (x) => !x.worktreePath,
                ).length,
            };
          };
          let next: Session[];
          if (inWorktreeWindow) {
            // Upsert into the worktree section (prepend when new — newest
            // first within it); a row that just materialized its worktreePath
            // also leaves the local section, shrinking the LOCAL total.
            next = [
              ...local.filter((x) => x.id !== entry.id),
              ...(worktree.some((x) => x.id === entry.id)
                ? worktree.map((x) => (x.id === entry.id ? { ...x, ...entry } : x))
                : [materializeSessionEntry(entry), ...worktree]),
            ];
            if (wasLocal) shrinkLocalTotals();
          } else if (!inLocalWindow) {
            // Left the active window — archived (moved to the bin) or pinned
            // (moved to the global pinned section above the project tree);
            // drop it from both sections; totals shrink only when it
            // actually left the LOCAL section.
            next = [
              ...local.filter((x) => x.id !== entry.id),
              ...worktree.filter((x) => x.id !== entry.id),
            ];
            if (wasLocal) shrinkLocalTotals();
          } else if (wasLocal) {
            // Merge the slim entry OVER the cached row so heavy payloads
            // (contextSnapshot / turnFiles / …) survive the update.
            next = [...local.map((x) => (x.id === entry.id ? { ...x, ...entry } : x)), ...worktree];
          } else {
            // A session created on another client — or a worktree row that
            // just degraded back to local (directory removal) — materialize
            // it at the head of the local window; the local total grows.
            // Merge over the cached row (whichever section it sat in) so a
            // degraded worktree row keeps its heavy payloads, and drop the
            // stale copy it left behind: keeping the old worktree-bound row
            // alive would re-bucket it into its dead worktree group and the
            // left bar would keep rendering the removed worktree.
            const prevRow = activeList.find((x) => x.id === entry.id);
            next = [
              prevRow ? { ...prevRow, ...entry } : materializeSessionEntry(entry),
              ...local.filter((x) => x.id !== entry.id),
              ...worktree.filter((x) => x.id !== entry.id),
            ];
            patch.sessionsTotalByProject = {
              ...s.sessionsTotalByProject,
              [entry.projectId]: (s.sessionsTotalByProject[entry.projectId] ?? 0) + 1,
            };
          }
          patch.sessionsByProject = { ...s.sessionsByProject, [entry.projectId]: next };
          touched = true;
        }
        const archivedList = s.archivedSessionsByProject[entry.projectId];
        if (archivedList) {
          const exists = archivedList.some((x) => x.id === entry.id);
          if (!entry.archived) {
            // Restored from the bin — drop it from the archived window.
            const next = archivedList.filter((x) => x.id !== entry.id);
            if (next.length !== archivedList.length) {
              if (next.length > 0) {
                patch.archivedSessionsByProject = { ...s.archivedSessionsByProject, [entry.projectId]: next };
              } else {
                const copy = { ...s.archivedSessionsByProject };
                delete copy[entry.projectId];
                patch.archivedSessionsByProject = copy;
              }
              touched = true;
            }
          } else if (exists) {
            patch.archivedSessionsByProject = {
              ...s.archivedSessionsByProject,
              [entry.projectId]: archivedList.map((x) => (x.id === entry.id ? { ...x, ...entry } : x)),
            };
            touched = true;
          }
          // else: archived remotely but outside the loaded bin page — the
          // refresh path will pick it up.
        }
        // Cached pre-change row (same id) — the gain/loss probes below
        // compare it against the incoming entry.
        const prevEntry =
          s.sessionsByProject[entry.projectId]?.find((x) => x.id === entry.id) ??
          s.pinnedSessions.find((x) => x.id === entry.id);
        // Worktree-MATERIALIZE flip (gain direction): the entry just GAINED a
        // worktreePath — its first turn created the isolated checkout
        // (the composer-chip path materializes on sendTurn, long after the
        // session was activated, so the activation-time flip never ran). If
        // the materialized row is the ACTIVE session, the project's view
        // must follow it into the fork view and reveal the group —
        // otherwise the freshly materialized thread silently vanishes from
        // the local list the user is looking at.
        if (entry.worktreePath && !prevEntry?.worktreePath && entry.id === s.activeSessionId) {
          if (!s.worktreeViewByProject[entry.projectId]) {
            patch.worktreeViewByProject = {
              ...s.worktreeViewByProject,
              [entry.projectId]: true,
            };
          }
          const gainedKey = normWorktreeKey(entry.worktreePath);
          if (!s.expandedWorktrees[gainedKey]) {
            patch.expandedWorktrees = {
              ...s.expandedWorktrees,
              [gainedKey]: true,
            };
          }
        }
        // Worktree-degenerate view flip: this entry just LOST its
        // worktreePath — its directory was removed and clearWorktreePath
        // degraded it back to local (each referenced session broadcasts its
        // own changed event, so this fires once per row). When the project's
        // LAST worktree-bound row degenerates, fall its left-bar view back
        // to the local list — the fork view would otherwise render an empty
        // "no threads" while every local thread sits hidden in the other
        // view (the "删除工作树后会话不见了" trap).
        if (!entry.worktreePath && prevEntry?.worktreePath) {
          const stillBound =
            (s.sessionsByProject[entry.projectId]?.some(
              (x) => x.id !== entry.id && !!x.worktreePath,
            ) ?? false) ||
            s.pinnedSessions.some(
              (x) => x.id !== entry.id && x.projectId === entry.projectId && !!x.worktreePath,
            );
          if (!stillBound && s.worktreeViewByProject[entry.projectId]) {
            patch.worktreeViewByProject = {
              ...s.worktreeViewByProject,
              [entry.projectId]: false,
            };
            touched = true;
          }
        }
        // The stream aggregate gets the same surgery: archived/pinned rows
        // leave immediately; a present row merges the slim entry over its
        // cached twin. A row the aggregate DOESN'T hold stays the refetch's
        // job — inserting it here could violate the CURRENT scope's query
        // shape (wt:/projectIds filters), which only a fresh listAll knows.
        const inStreamCache = s.streamSessions.some((x) => x.id === entry.id);
        const nextStream =
          entry.archived || entry.pinnedAt != null
            ? removeFromStreamList(s.streamSessions, entry.id)
            : inStreamCache
              ? s.streamSessions.map((x) => (x.id === entry.id ? { ...x, ...entry } : x))
              : s.streamSessions;
        if (nextStream !== s.streamSessions) touched = true;
        if (!touched) return {};
        // Keep the derived `sessions` alias (active project's list) fresh.
        if (s.activeProjectId === entry.projectId && patch.sessionsByProject) {
          patch.sessions = patch.sessionsByProject[entry.projectId] ?? s.sessions;
        }
        // Config sync: if the changed row is the ACTIVE session, mirror its
        // model/effort/permissionMode/customModelId/providerId into the
        // composer's global slots — a change made on the OTHER client
        // (phone/desktop via session:updateSettings) takes effect here
        // immediately, matching the local setModel/setEffort/… actions.
        if (entry.id === s.activeSessionId) {
          patch.model = entry.model;
          patch.effort = entry.effort;
          patch.permissionMode = entry.permissionMode;
          patch.customModelId = entry.customModelId;
          patch.providerId = entry.providerId;
        }
        // Remote change reached the caches — the stream aggregate may be
        // stale too (ordering / title / pin / worktree fields).
        patch.streamDirty = true;
        // Mirror the change into the aggregate so an in-flight first-page
        // fetch (whose snapshot predates this echo) is discarded instead of
        // applying stale membership over the live caches.
        streamMutateSeq++;
        patch.streamSessions = nextStream;
        return patch;
      });
      return;
    }
    // session.deleted — a session row was hard-deleted on another client.
    // Same in-memory surgery as the local deleteSession action (tabs, buckets,
    // active-thread fallback all included).
    if (e.type === "session.deleted") {
      set((s) => applySessionDeletedState(s, sid));
      return;
    }
    // request.resolved — a pending approval / question / plan request was
    // answered on ANOTHER client (the main-side Deferred resolves exactly
    // once). Close this client's copy of the dialog: the requestId can no
    // longer be answered. The answering client's own local cleanup already ran
    // when it submitted, so the filter is a no-op there.
    if (e.type === "request.resolved") {
      set((s) => {
        if (e.kind === "approval") {
          const next = s.pendingApprovals.filter((p) => p.requestId !== e.requestId);
          return next.length === s.pendingApprovals.length ? {} : { pendingApprovals: next };
        }
        if (e.kind === "question") {
          const pending = s.pendingQuestionBySession[sid];
          if (!pending || pending.requestId !== e.requestId) return {};
          const bucket = { ...s.pendingQuestionBySession };
          delete bucket[sid];
          return { pendingQuestionBySession: bucket };
        }
        // plan
        const pending = s.pendingPlanApprovalBySession[sid];
        if (!pending || pending.requestId !== e.requestId) return {};
        const bucket = { ...s.pendingPlanApprovalBySession };
        delete bucket[sid];
        return { pendingPlanApprovalBySession: bucket };
      });
      return;
    }
    // plan.update: drives BOTH the activity capsule (planBySession) AND the
    // inline `kind: "plan"` block on the current turn's trailing assistant
    // message. The inline block is what the user actually reads in the
    // message stream — it stays put per-turn (different turns → different
    // plan blocks in history), unlike the old footer card which was a single
    // session-global slot that got overwritten each turn.
    //   phase "drafting" → no card yet: the drafting placeholder arrives with
    //     empty text (EnterPlanMode), and an empty plan card is noise. The
    //     inline block only appears once real plan text exists (ready).
    //   phase "ready"    → live card with 已就绪 badge after ExitPlanMode.
    //   phase "cleared"  → remove the live block (plan mode exited / denied).
    if (e.type === "plan.update") {
      set((s) => {
        const list = s.messagesBySession[sid] ?? EMPTY_MESSAGES;
        const hasApproval = !!s.pendingPlanApprovalBySession[sid];
        const next = upsertLivePlanBlock(
          list,
          e.plan,
          e.phase,
          hasApproval,
          s.runningTurnStartedAt[sid] ?? Date.now(),
          resolveTurnModel(s, sid),
        );
        return {
          planBySession: {
            ...s.planBySession,
            [sid]: { plan: e.plan, phase: e.phase },
          },
          messagesBySession: next === list
            ? s.messagesBySession
            : { ...s.messagesBySession, [sid]: next },
        };
      });
      return;
    }
    // mode.change: the model (or host) flipped the session's effective
    // permission mode mid-turn (e.g. EnterPlanMode / ExitPlanMode after
    // approval).
    //
    // Plan-mode memory requirement:
    // When the model self-initiates plan mode (source: "model", mode: "plan"),
    // remember the session's prior permission mode in `prePlanPermissionModeBySession`.
    // When the model subsequently exits plan mode (source: "model", mode !== "plan",
    // typically emitted as "default" by SDK providers on ExitPlanMode), restore that
    // remembered mode instead of blindly adopting "default".
    if (e.type === "mode.change") {
      const state = get();
      const isActive = sid === state.activeSessionId;
      const currentMode = isActive
        ? state.permissionMode
        : (findSession(
            state.sessionsByProject,
            state.archivedSessionsByProject,
            state.pinnedSessions,
            state.streamSessions,
            sid,
            state.orchWorkersById,
          )?.permissionMode ?? "default");

      let targetMode = e.mode;

      if (e.source === "model" && e.mode === "plan") {
        // Model self-initiated plan mode: if the session wasn't already in plan
        // mode and we don't have a remembered mode yet, capture the prior mode.
        if (currentMode !== "plan" && !state.prePlanPermissionModeBySession[sid]) {
          set((s) => ({
            prePlanPermissionModeBySession: {
              ...s.prePlanPermissionModeBySession,
              [sid]: currentMode,
            },
          }));
        }
      } else if (e.source === "model" && e.mode !== "plan") {
        // Model exited plan mode (ExitPlanMode approved/completed): restore
        // the remembered mode if available, then clear the memory.
        const savedMode = state.prePlanPermissionModeBySession[sid];
        if (savedMode) {
          targetMode = savedMode;
        }
        set((s) => {
          if (!s.prePlanPermissionModeBySession[sid]) return s;
          const { [sid]: _drop, ...rest } = s.prePlanPermissionModeBySession;
          return { prePlanPermissionModeBySession: rest };
        });
      }

      if (isActive) {
        set({ permissionMode: targetMode });
      }

      // Sync the row in the session caches so switching tabs sees the fresh mode
      set((s) => {
        const patchSession = (list?: Session[]) =>
          list?.map((x) => (x.id === sid ? { ...x, permissionMode: targetMode } : x));
        const inPinned = s.pinnedSessions.some((x) => x.id === sid);
        if (inPinned) {
          return { pinnedSessions: patchSession(s.pinnedSessions) ?? s.pinnedSessions };
        }
        for (const [pid, list] of Object.entries(s.sessionsByProject)) {
          if (list.some((x) => x.id === sid)) {
            return {
              sessionsByProject: {
                ...s.sessionsByProject,
                [pid]: patchSession(list) ?? list,
              },
            };
          }
        }
        for (const [pid, list] of Object.entries(s.archivedSessionsByProject)) {
          if (list.some((x) => x.id === sid)) {
            return {
              archivedSessionsByProject: {
                ...s.archivedSessionsByProject,
                [pid]: patchSession(list) ?? list,
              },
            };
          }
        }
        return s;
      });

      void api.session.updateSettings({ sessionId: sid, permissionMode: targetMode }).catch((err) => {
        console.error("updateSettings(mode.change) failed:", err);
      });
      return;
    }
    // upstream.issue — transient transport trouble on the session's model
    // channel (the OpenAI bridge retrying a connect timeout / reset). No
    // message-stream impact: the hint renders beside the streaming spinner
    // (ChatPane) so a 10s+ stall reads as "网络在重试" instead of a hang.
    // kind "ok" (a retried request went through) and turn-end paths clear it,
    // plus the decay timer above as the safety net.
    if (e.type === "upstream.issue") {
      if (e.kind === "ok") {
        clearUpstreamIssue(set, sid);
        return;
      }
      set((s) => ({
        upstreamIssueBySession: {
          ...s.upstreamIssueBySession,
          [sid]: { cause: e.cause, attempt: e.attempt, attempts: e.attempts },
        },
      }));
      const prev = upstreamIssueDecayTimers.get(sid);
      if (prev) clearTimeout(prev);
      upstreamIssueDecayTimers.set(
        sid,
        setTimeout(() => {
          upstreamIssueDecayTimers.delete(sid);
          clearUpstreamIssue(set, sid);
        }, UPSTREAM_ISSUE_DECAY_MS),
      );
      return;
    }
    // subagent.update: REPLACE semantics — swap the full roster.
    if (e.type === "subagent.update") {
      // If the user has manually interrupted this session, the abort unwinds
      // late subagent.update events (from flushFinal / in-flight
      // flushSubagents) whose roster may still carry `running` backgrounded
      // subagents. Those would resurrect a "killed" subagent and re-lock the
      // composer. Filter any `running` entry down to `killed` so the user's
      // stop intent wins. REPLACE semantics otherwise.
      // Bump unread when a backgrounded subagent just finished (transitioned
      // to completed/failed) - the user asked something to run in the
      // background and it's now done; they'd want to know without watching.
      const prevAgents = get().subagentsBySession[sid] ?? [];
      const prevRunning = new Set(prevAgents.filter((a) => a.status === "running").map((a) => a.taskId));
      const justFinished = e.agents.some(
        (a) => (a.status === "completed" || a.status === "failed") && prevRunning.has(a.taskId),
      );
      if (justFinished) {
        bumpUnread();
        pushToast("info", translate(get().locale, "store.toast.backgroundTaskDone"), translate(get().locale, "store.toast.backgroundTaskDoneBody"));
      }
      set((s) => {
        const agents = s.interruptedBySession[sid]
          ? e.agents.map((a) => (a.status === "running" ? { ...a, status: "killed" as const } : a))
          : e.agents;
        return { subagentsBySession: { ...s.subagentsBySession, [sid]: agents } };
      });
      // 若本次更新后没有 running 中的子代理，且当前回合已结束（非 runningBySession），
      // 则尝试消费队列。后台子代理全部完成是"会话真正空闲"的信号之一。
      if (!get().runningBySession[sid] && e.agents.every((a) => a.status !== "running")) {
        get().drainPromptQueueIfIdle(sid);
      }
      return;
    }
    // subagent.transcript: REPLACE one subagent's transcript (inner key =
    // the spawning Task tool_use id). Process-lifetime data — no persistence,
    // cleared when the next turn starts (see sendPrompt).
    if (e.type === "subagent.transcript") {
      set((s) => {
        const inner = s.subagentTranscriptsBySession[sid];
        if (inner?.[e.parentToolUseId] === e.blocks) return {};
        return {
          subagentTranscriptsBySession: {
            ...s.subagentTranscriptsBySession,
            [sid]: { ...(inner ?? {}), [e.parentToolUseId]: e.blocks },
          },
        };
      });
      return;
    }
    // bash-tasks.update: REPLACE semantics — swap the full roster of the
    // agent's tracked bash commands. Same late-interrupt guard as
    // subagent.update: after a manual stop, a straggler event must not
    // resurrect a `running` entry the user's stop intent already killed.
    if (e.type === "bash-tasks.update") {
      set((s) => {
        const tasks = s.interruptedBySession[sid]
          ? e.tasks.map((t) => (t.status === "running" ? { ...t, status: "killed" as const } : t))
          : e.tasks;
        if (s.bashTasksBySession[sid] === tasks) return {};
        return { bashTasksBySession: { ...s.bashTasksBySession, [sid]: tasks } };
      });
      // 若本次更新后没有 running 中的后台命令，且当前回合已结束，则尝试消费队列。
      if (!get().runningBySession[sid] && e.tasks.every((t) => t.status !== "running")) {
        get().drainPromptQueueIfIdle(sid);
      }
      return;
    }
    // services.update: REPLACE semantics — swap the full roster of the
    // service scanner's ground-truth discoveries. The scanner re-emits an
    // unchanged list every pass (self-heal for reloaded buckets), so the
    // reducer dedupes by content signature to keep subscribers from
    // re-rendering on every 5s heartbeat.
    if (e.type === "services.update") {
      set((s) => {
        const cur = s.servicesBySession[sid];
        if (cur && cur.length === e.services.length) {
          const same = cur.every((c, i) => c.key === e.services[i]?.key && c.pid === e.services[i]?.pid);
          if (same) return {};
        }
        return { servicesBySession: { ...s.servicesBySession, [sid]: e.services } };
      });
      return;
    }
    // token-usage.updated: replace this session's context snapshot. The
    // adapter already normalized everything (usedTokens / maxTokens / pct /
    // warning), so we just store + the chip renders. Main also persists this
    // to the session row, so it round-trips on reload via hydrateContextSnapshot.
    // We also mirror it into the sessionsByProject cache so the next
    // selectSession/openTab's hydrate reads a fresh value instead of the
    // stale snapshot captured at list time (which could be null/invalid and
    // trigger the else-delete branch, hiding the ring until the next event).
    if (e.type === "token-usage.updated") {
      if (!isValidSnapshot(e.snapshot)) return;
      set((s) => {
        // Carry forward the last known category breakdown across mid-turn
        // Path-A updates (which only carry aggregate usage) so hovering the
        // ring mid-stream doesn't flash back to the fallback view until the
        // turn-end control-channel reply refreshes categories.
        const prev = s.contextSnapshotBySession[sid];
        const nextSnap: ContextSnapshot =
          !e.snapshot.categories && prev?.categories
            ? {
                ...e.snapshot,
                categories: prev.categories,
                ...(e.snapshot.isAutoCompactEnabled === undefined && prev.isAutoCompactEnabled !== undefined
                  ? { isAutoCompactEnabled: prev.isAutoCompactEnabled }
                  : {}),
                ...(e.snapshot.autoCompactThreshold === undefined && prev.autoCompactThreshold !== undefined
                  ? { autoCompactThreshold: prev.autoCompactThreshold }
                  : {}),
              }
            : e.snapshot;
        // Write only to contextSnapshotBySession mid-turn; mirroring into
        // sessionsByProject on every mid-turn update churned LeftBar /
        // StreamSidebar / UnifiedTabsBar and every mounted ChatPane across
        // concurrent outputting sessions. The cached session row is synced at
        // turn.done (and hydrateContextSnapshot preserves live snapshots).
        return {
          contextSnapshotBySession: { ...s.contextSnapshotBySession, [sid]: nextSnap },
        };
      });
      return;
    }
    if (e.type === "question.ask") {
      bumpUnread();
      pushToast("warning", translate(get().locale, "store.toast.agentQuestion"), e.questions[0]?.question);
      set((s) => ({
        pendingQuestionBySession: {
          ...s.pendingQuestionBySession,
          [sid]: { questions: e.questions, requestId: e.requestId },
        },
      }));
      return;
    }
    if (e.type === "approval.request") {
      // Mirror the main-side ApprovalBridge queue: head = element 0.
      // De-dup by requestId so a re-emitted event doesn't double-push.
      bumpUnread();
      pushToast("warning", translate(get().locale, "store.toast.toolApprovalNeeded"), e.toolName);
      set((s) => ({
        pendingApprovals: [
          ...s.pendingApprovals.filter((p) => p.requestId !== e.requestId),
          e,
        ],
      }));
      return;
    }
    if (e.type === "plan.approval_request") {
      // ExitPlanMode: the model drafted a plan and is awaiting the user's
      // approve/reject decision. One-at-a-time per session (the model calls
      // ExitPlanMode once per plan). REPLACE so a re-emit doesn't stack.
      // Also refresh the inline plan block's hasApproval flag -> true so its
      // badge flips to 待审阅, mirroring the composer approval sheet.
      bumpUnread();
      pushToast("warning", translate(get().locale, "store.toast.planApprovalPending"), translate(get().locale, "store.toast.planApprovalPendingBody"));
      set((s) => {
        const list = s.messagesBySession[sid] ?? EMPTY_MESSAGES;
        // The plan text on the approval request is the model's ExitPlanMode
        // payload — re-sync the inline block so it shows exactly what the
        // user is being asked to approve (phase stays "ready" per the prior
        // plan.update emitted by the adapter on ExitPlanMode).
        const next = upsertLivePlanBlock(
          list,
          e.plan,
          "ready",
          true,
          s.runningTurnStartedAt[sid] ?? Date.now(),
          resolveTurnModel(s, sid),
        );
        return {
          pendingPlanApprovalBySession: {
            ...s.pendingPlanApprovalBySession,
            [sid]: e,
          },
          messagesBySession: next === list
            ? s.messagesBySession
            : { ...s.messagesBySession, [sid]: next },
        };
      });
      return;
    }
    if (e.type === "turn.filePre") {
      set((s) => {
        const cur = s.liveBeforeBySession[sid] ?? {};
        if (cur[e.filePath] === e.before) return s;
        return {
          liveBeforeBySession: {
            ...s.liveBeforeBySession,
            [sid]: { ...cur, [e.filePath]: e.before },
          },
        };
      });
      return;
    }
    if (e.type === "turn.files") {
      // Drives TWO things:
      //  1. turnFilesBySession[sid] — the in-memory mirror of the LATEST
      //     turn's files (used by rewindTurn's empty-check + the Write-diff
      //     beforeMap until the block freezes). Kept as a single slot since
      //     only the latest turn is rewindable.
      //  2. A `kind: "turn-files"` block on the current turn's trailing
      //     assistant message — the per-turn card the user actually sees in
      //     the stream. Frozen in place at turn.done, persisted via the
      //     blocks round-trip, so every turn keeps its own card in history.
      // Collect the rows the card surgery actually touches so they can be
      // persisted below — the carrier message is NOT always the last one in
      // the array (on the interrupt-then-send path the queued prompt's user
      // bubble is appended before this event lands), so persisting
      // `list[length-1]` wrote the wrong row and lost the card from the DB.
      const changedMessages: ChatMessage[] = [];
      set((s) => {
        const list = s.messagesBySession[sid] ?? EMPTY_MESSAGES;
        const next = upsertLiveTurnFilesBlock(list, e.files);
        if (next !== list) {
          // upsertLiveTurnFilesBlock only replaces/appends touched messages —
          // every other row keeps its reference, so index-wise inequality is
          // an exact changed-rows diff.
          for (let i = 0; i < next.length; i++) {
            if (next[i] !== list[i]) changedMessages.push(next[i]);
          }
        }
        const nextLiveBefore =
          sid in s.liveBeforeBySession
            ? (() => {
                const copy = { ...s.liveBeforeBySession };
                delete copy[sid];
                return copy;
              })()
            : s.liveBeforeBySession;
        return {
          turnFilesBySession: { ...s.turnFilesBySession, [sid]: e.files },
          liveBeforeBySession: nextLiveBefore,
          messagesBySession: next === list
            ? s.messagesBySession
            : { ...s.messagesBySession, [sid]: next },
        };
      });
      // Persist the touched rows so the card survives restart. This is the
      // ONLY persist some arrivals get: an interrupted turn's closing
      // turn.done{interrupted} is dropped by the stale-guard above, so its
      // late turn.files never gets a turn.done persist pass. IPC ordering
      // preserves "last write wins" for the normal path (this lands after
      // the turn.done persist, which already covers the card).
      if (changedMessages.length > 0) {
        void api.session.upsertMessages({ sessionId: sid, messages: toRecords(sid, changedMessages) });
      }
      return;
    }
    if (e.type === "compact.result") {
      // A context compaction completed (manual /compact or auto-compact).
      // Push a compact-summary block onto the current turn's trailing
      // assistant message so the user sees what happened in the stream.
      set((s) => {
        const list = s.messagesBySession[sid] ?? EMPTY_MESSAGES;
        const block: Block = {
          kind: "compact-summary",
          trigger: e.trigger,
          preTokens: e.preTokens,
          postTokens: e.postTokens,
          durationMs: e.durationMs,
        };
        // Use the send-time anchor (stamped in sendPrompt) so the compact
        // card's turnMeta continues the synthesized pendingTurn row's timing
        // seamlessly - same pattern as tool.use / text.delta. Falls back to
        // now if the anchor is missing (resumed/legacy turn).
        const startedAt = s.runningTurnStartedAt[sid] ?? Date.now();
        const next = appendCompactSummaryBlock(list, block, startedAt, resolveTurnModel(s, sid));
        return next === list
          ? s
          : { messagesBySession: { ...s.messagesBySession, [sid]: next } };
      });
      // Persist so the card survives reload. Incremental upsert: only the
      // trailing assistant message (or a freshly-appended turn opener) changed.
      {
        const list = get().messagesBySession[sid];
        if (list && list.length > 0) {
          const last = list[list.length - 1];
          void api.session.upsertMessages({ sessionId: sid, messages: toRecords(sid, [last]) });
        }
      }
      return;
    }
    if (e.type === "session.revised") {
      // Conversation-level revision landed on the host (edit-resend's
      // provider-side surgery, or a retract from ANY client — including this
      // one, whose own optimistic splice makes this a no-op). Idempotent
      // local splice with the same bounds main used; missing message = a
      // no-op, so echo/local ordering doesn't matter.
      set((s) => {
        const list = s.messagesBySession[sid] ?? EMPTY_MESSAGES;
        const spliced = spliceRevisedMessages(list, e.messageId);
        if (!spliced || spliced.next === list) return {};
        return {
          messagesBySession: { ...s.messagesBySession, [sid]: spliced.next },
          ...(spliced.reachedTail
            ? { turnFilesBySession: { ...s.turnFilesBySession, [sid]: [] } }
            : {}),
        };
      });
      return;
    }
    if (e.type === "turn.rewound") {
      // Unified rewind handling: mark the rewound `turn-files` card
      // `rewound: true` IN PLACE and NEVER remove it — the card stays in
      // the stream as a visible trace that this turn was rolled back
      // (mirroring SDK checkpoint semantics: file rollback never rolls
      // back the conversation).
      //
      // Card identity: the initiating client pins the exact clicked card
      // via `pendingRewind` (message id resolved at click time) — path-set
      // equality alone is ambiguous when several turns touched the same
      // file (rewinding round 3 of "write → edit → edit hello.py" used to
      // also dim rounds 1/2). No marker (rewind from another client) or a
      // stale one falls back to the legacy path-set scan.
      //
      // The latest-turn BUCKET (turnFilesBySession) is cleared only when
      // the marked card is the live one (isLatestTurn); historical cards
      // leave the bucket alone — it belongs to a different, later turn.
      const marker = pendingRewind && pendingRewind.sessionId === sid ? pendingRewind : null;
      if (marker) pendingRewind = null;
      let rewoundLatest = false;
      const rewoundChanged: ChatMessage[] = [];
      set((s) => {
        const list = s.messagesBySession[sid] ?? EMPTY_MESSAGES;
        const targetSet = new Set(e.targetFiles);
        // Marks matching block(s) and returns the new list, or null when
        // nothing changed. `onlyMessageId` scopes the scan to one message
        // (the pinned card). `rewoundLatest`/`rewoundChanged` are mutated
        // in place — `set` runs its updater synchronously.
        const mark = (messages: ChatMessage[], onlyMessageId?: string): ChatMessage[] | null => {
          let changed = false;
          const next = messages.map((m) => {
            if (onlyMessageId !== undefined && m.id !== onlyMessageId) return m;
            let touched = false;
            const blocks = m.blocks.map((b) => {
              if (
                b.kind !== "turn-files" ||
                b.rewound ||
                b.files.length !== targetSet.size ||
                !b.files.every((f) => targetSet.has(f.filePath))
              ) {
                return b;
              }
              touched = true;
              if (b.isLatestTurn) rewoundLatest = true;
              return { ...b, rewound: true };
            });
            if (!touched) return m;
            changed = true;
            const updated = { ...m, blocks };
            rewoundChanged.push(updated);
            return updated;
          });
          return changed ? next : null;
        };
        const scoped = marker ? mark(list, marker.messageId) : null;
        const next = scoped ?? mark(list);
        if (!next) return s;
        // If the rewound card was the live one, also clear the latest-turn
        // bucket (its files are back on disk — no longer "this turn's").
        return rewoundLatest
          ? {
              messagesBySession: { ...s.messagesBySession, [sid]: next },
              turnFilesBySession: { ...s.turnFilesBySession, [sid]: [] },
            }
          : { messagesBySession: { ...s.messagesBySession, [sid]: next } };
      });
      // Persist the rewound state so the marker survives session reopen.
      // (The card is kept, so this is a mutation, not a removal.) Incremental
      // upsert: only the rows whose blocks actually changed need writing.
      if (rewoundChanged.length > 0) {
        void api.session.upsertMessages({ sessionId: sid, messages: toRecords(sid, rewoundChanged) });
      }
      return;
    }

    if (e.type === "text.delta" || e.type === "thinking") {
      // Buffer the delta BEFORE entering set(): flushDeltas applies accumulated
      // text on a rAF boundary, so intercepting here avoids cloning
      // messagesBySession on every raw delta event.
      const kind = e.type === "text.delta" ? "text" : "thinking";
      const key = `${sid}:${e.messageId}`;
      const existing = deltaBuf.get(key);
      if (existing) {
        appendDelta(existing, kind, e.text);
      } else {
        deltaBuf.set(key, { sessionId: sid, messageId: e.messageId, segs: [{ k: kind, text: e.text }] });
      }
      noteStreamDelta(sid, e.text);
      scheduleDeltaFlush();
      return;
    }

    if (e.type === "stream.activity") {
      // Lightweight rate-only heartbeat for non-rendered model output (e.g.
      // tool-call JSON arguments while writing large files). Feeds the sliding
      // window without touching messagesBySession.
      if (!replayingTurnSessions.has(sid)) {
        noteStreamTokens(sid, e.estimatedTokens);
        publishStreamRateNow(sid);
      }
      return;
    }

    // The endedAt THIS event stamped on open turnMeta messages (turn.done /
    // error) — captured out of the updater so the terminal persist below can
    // include the just-closed rows in its incremental tail. Without this, a
    // phantom opener from an EARLIER turn that this event closes (endedAt
    // stamping touches every open turnMeta) sits before the turn anchor and
    // never re-persists — the repair survives in memory but the next hydrate
    // re-seeds the corruption.
    let closedTurnEndedAt: number | null = null;
    set((s) => {
      const list = s.messagesBySession[sid] ?? [];
      let next: ChatMessage[] = list;

      switch (e.type) {
        case "tool.use": {
          // messageId path: the event carries the owning message (pi: the
          // PiMessageAdapter forwards the narration messageId snapshot at
          // toolcall_start; claude: the SdkMessageAdapter reuses the
          // preceding text/thinking block's messageId). The narration text
          // was already flushed to that message (forceDeltaFlush above), so
          // append the tool directly to it. This keeps the interleaved
          // "text → tool → text → tool" timeline intact; without it every
          // tool would pile onto the turn's opener via the heuristic below.
          const targetIdx = e.messageId ? next.findIndex((m) => m.id === e.messageId) : -1;
          if (targetIdx >= 0) {
            const block: Block = { kind: "tool_use", toolCallId: e.toolCallId, toolName: e.toolName, input: e.input, status: "running" };
            const updated = { ...next[targetIdx], blocks: [...next[targetIdx].blocks, block] };
            next = next.map((m, i) => (i === targetIdx ? updated : m));
            break;
          }
          // Fallback (no usable messageId — e.g. a tool block with no
          // preceding text/thinking in the same assistant message, or a
          // legacy event): target the open turn's chronologically-LAST
          // assistant message (findOpenTurnLastAssistant — NOT the opener,
          // and NOT a naive "last assistant message": appending to the opener
          // would place this tool BEFORE narration messages that already
          // streamed, corrupting the arrival-order timeline the completed-
          // turn process/reply split relies on; a naive last-assistant scan
          // would, after an edit-resend / history truncation, hit a CLOSED
          // turn's message and merge two turns into one giant panel).
          const openIdx = findOpenTurnLastAssistant(next);
          let lastAssistant = openIdx >= 0 ? next[openIdx] : undefined;
          if (!lastAssistant) {
            // No open-turn assistant message exists — this tool_use starts a
            // fresh turn. Stamp turnMeta so the renderer shows the per-turn
            // stat row above this message. Past turns' messages still carry
            // their (now-ended) turnMeta, so we checked endedAt above, not
            // just presence.
            const isNewTurn = !currentTurnHasOpener(next);
            // Prefer the send-time anchor (stamped in sendPrompt) so the real
            // turnMeta continues the synthesized pendingTurn row's timing
            // seamlessly - otherwise the duration would jump. Falls back to
            // now if the anchor is missing (resumed/legacy turn).
            const startedAt = (isNewTurn && s.runningTurnStartedAt[sid]) || Date.now();
            lastAssistant = {
              id: `a_${e.toolCallId}`,
              sessionId: sid,
              role: "assistant",
              blocks: [],
              createdAt: Date.now(),
              ...(isNewTurn
                ? {
                    turnMeta: {
                      startedAt,
                      model: resolveTurnModel(s, sid),
                      ...(s.runningTurnReplyToBySession[sid]?.length
                        ? { replyTo: s.runningTurnReplyToBySession[sid] }
                        : {}),
                    },
                  }
                : {}),
            };
            next = [...next, lastAssistant];
            // A new turn opened (no prior open-turn assistant message) — demote
            // any previous latest turn-files card to read-only.
            if (isNewTurn) next = demotePreviousLatestTurnFiles(next);
          }
          const block: Block = { kind: "tool_use", toolCallId: e.toolCallId, toolName: e.toolName, input: e.input, status: "running" };
          const updated = { ...lastAssistant, blocks: [...lastAssistant.blocks, block] };
          next = next.map((m) => (m.id === lastAssistant!.id ? updated : m));
          break;
        }
        case "tool.use.update": {
          next = next.map((m) => {
            if (!m.blocks.some((b) => b.kind === "tool_use" && b.toolCallId === e.toolCallId)) return m;
            return {
              ...m,
              blocks: m.blocks.map((b) =>
                b.kind === "tool_use" && b.toolCallId === e.toolCallId
                  ? { ...b, ...(e.toolName ? { toolName: e.toolName } : {}), input: e.input }
                  : b,
              ),
            };
          });
          break;
        }
        case "tool.result": {
          next = next.map((m) => {
            const hasBlock = m.blocks.some((b) => b.kind === "tool_use" && b.toolCallId === e.toolCallId);
            if (!hasBlock) return m;
            // If the result carries image(s) (e.g. a Claude-path screenshot),
            // attach inline image blocks right after the tool_use card. A single
            // result may carry multiple images. Skip images already present for
            // this toolCallId (the Pi path may have added some via browser.image
            // events) — match by data to dedupe, not by mere existence.
            const imgs = extractImagesFromToolResult(e.content);
            // The images live in the sibling `image` blocks below; keeping
            // them in `result` as well would store the same base64 twice
            // (two independent strings after a rehydrate).
            const strippedResult =
              imgs.length > 0 ? stripImagesFromToolResult(e.content) : e.content;
            const blocks: Block[] = m.blocks.map((b) => {
              if (b.kind === "tool_use" && b.toolCallId === e.toolCallId) {
                return { ...b, status: e.isError ? "error" : "done", result: strippedResult };
              }
              return b;
            });
            if (imgs.length > 0) {
              const tuIdx = blocks.findIndex((b) => b.kind === "tool_use" && b.toolCallId === e.toolCallId);
              const existing = new Set(
                blocks.filter((b) => b.kind === "image").map((b) => (b as { data: string }).data),
              );
              const toAdd: Block[] = [];
              for (const img of imgs) {
                if (!existing.has(img.data)) {
                  toAdd.push({ kind: "image", toolCallId: e.toolCallId, data: img.data, mimeType: img.mimeType });
                }
              }
              if (toAdd.length > 0) blocks.splice(tuIdx + 1, 0, ...toAdd);
            }
            return { ...m, blocks };
          });
          break;
        }
        case "browser.image": {
          // Pi path: the provider emits this when browser_screenshot runs.
          // Attach an inline image block right after the tool_use card,
          // deduped by toolCallId (an earlier tool.result may have already
          // extracted the image from the result content).
          next = next.map((m) => {
            const tuIdx = m.blocks.findIndex((b) => b.kind === "tool_use" && b.toolCallId === e.toolCallId);
            if (tuIdx < 0) return m;
            const hasImage = m.blocks.some((b) => b.kind === "image" && b.toolCallId === e.toolCallId);
            if (hasImage) return m;
            const imageBlock = { kind: "image" as const, toolCallId: e.toolCallId, data: e.data, mimeType: e.mimeType };
            const blocks = [...m.blocks];
            blocks.splice(tuIdx + 1, 0, imageBlock);
            return { ...m, blocks };
          });
          break;
        }
        case "tool.media": {
          // Script-generated media: the Claude adapter diffed the cwd's
          // video inventory across a Bash window and found new files.
          // Attach an inline <video> block right after that Bash tool_use
          // card — the same placement rule as browser.image above. The
          // event may arrive AFTER the turn's final text (long renders
          // settle late via task_notification), so the search runs over
          // every message, not just the last one.
          next = next.map((m) => {
            const tuIdx = m.blocks.findIndex((b) => b.kind === "tool_use" && b.toolCallId === e.toolCallId);
            if (tuIdx < 0) return m;
            const existing = new Set(
              m.blocks.filter((b) => b.kind === "video").map((b) => (b as Extract<Block, { kind: "video" }>).filePath),
            );
            const fresh = e.filePaths.filter((p) => !existing.has(p));
            if (fresh.length === 0) return m;
            const blocks = [...m.blocks];
            blocks.splice(
              tuIdx + 1,
              0,
              ...fresh.map((filePath) => ({ kind: "video" as const, toolCallId: e.toolCallId, filePath })),
            );
            return { ...m, blocks };
          });
          break;
        }
        case "turn.incomplete": {
          // Gateway-truncated turn (empty final response). The adapter emits
          // this immediately BEFORE turn.done — append the warning card and
          // toast here, and flag the session so the turn.done case skips its
          // misleading "回合完成" toast/unread bump (already done here).
          next = [
            ...next,
            {
              id: `ti_${Date.now()}`,
              sessionId: sid,
              role: "assistant",
              blocks: [
                {
                  kind: "turn-incomplete",
                  incompleteKind: e.kind,
                  pendingToolNames: e.pendingToolCalls.map((c) => c.toolName),
                },
              ],
              createdAt: Date.now(),
            },
          ];
          bumpUnread();
          pushToast(
            "warning",
            translate(get().locale, "store.toast.turnIncomplete"),
            translate(
              get().locale,
              e.kind === "empty-response"
                ? "chatStream.turnIncomplete.emptyDesc"
                : e.kind === "unfinished-text"
                  ? "chatStream.turnIncomplete.unfinishedDesc"
                  : "chatStream.turnIncomplete.danglingDesc",
            ),
          );
          set((s) => ({ turnIncompleteBySession: { ...s.turnIncompleteBySession, [sid]: true } }));
          break;
        }
        case "error": {
          // Record the error card and error flag without prematurely closing
          // the turn: providers emit mid-turn errors while continuing, and
          // terminal errors always pair with turn.done to seal turnMeta &
          // clear runningBySession.
          const message =
            e.code === "BOT_COORD_GUARD_BLOCKED"
              ? translate(get().locale, "store.error.botCoordGuardBlocked", { detail: e.message })
              : e.message;
          next = [...next, { id: `err_${Date.now()}`, sessionId: sid, role: "assistant", blocks: [{ kind: "error", message }], createdAt: Date.now() }];
          bumpUnread();
          pushToast("error", translate(get().locale, "store.toast.errorOccurred"), message);
          clearStreamRate(sid);
          set((s) => ({
            turnErrorBySession: { ...s.turnErrorBySession, [sid]: true },
            ...(s.streamRateBySession[sid]
              ? { streamRateBySession: omitStreamRate(s.streamRateBySession, sid) }
              : {}),
          }));
          break;
        }
        case "turn.done": {
          // A turn.incomplete arrived just before this turn.done — the work
          // did NOT finish (gateway returned an empty final response) and its
          // own case already toasted a warning + bumped unread. Consume the
          // flag so we don't ALSO toast "回合完成" on a truncated turn.
          const turnIncomplete = !!get().turnIncompleteBySession[sid];
          if (turnIncomplete) {
            set((s) => {
              const turnIncompleteBySession = { ...s.turnIncompleteBySession };
              delete turnIncompleteBySession[sid];
              return { turnIncompleteBySession };
            });
          }
          // Bump unread for non-active sessions on turn completion - the
          // result is ready and the user may have switched away. Skipped for
          // interrupted turns (the user initiated the stop, no surprise),
          // for tool_use turns (the adapter will resume streaming shortly;
          // the intermediate result is not a "done" signal), and for
          // incomplete turns (see above).
          if (e.reason !== "interrupted" && e.reason !== "tool_use" && e.reason !== "error" && !turnIncomplete) {
            bumpUnread();
            pushToast("info", translate(get().locale, "store.toast.turnComplete"), translate(get().locale, "store.toast.turnCompleteBody"));
          }
          // Close out any tool_use still "running": the turn ended without a
          // matching tool.result (plan mode, or interrupted).
          next = next.map((m) => ({
            ...m,
            blocks: m.blocks.map((b) =>
              b.kind === "tool_use" && b.status === "running"
                ? { ...b, status: "done" as const, result: b.result ?? "(no result — turn ended)" }
                : b,
            ),
          }));
          // Stamp the turn's end time on its first assistant message so
          // the per-turn "工作时长" stat row freezes (stops ticking live).
          //
          // Prefer the timestamp main stamped on this event: main files the
          // turn's usage record under that same instant, and the ledger receipt
          // finds a turn's token count by matching it. Both processes read the
          // same system clock, so this stays compatible with the renderer-side
          // startedAt used for durations. Falls back to now for older senders.
          const endedAt = e.endedAt ?? Date.now();
          closedTurnEndedAt = endedAt;
          next = next.map((m) =>
            m.turnMeta && m.turnMeta.endedAt === undefined
              ? { ...m, turnMeta: { ...m.turnMeta, endedAt } }
              : m,
          );
          // Freeze or prune the inline plan block(s) on this just-closed turn.
          // An approved plan (phase "ready" + non-empty text) stays as a frozen
          // historical card in the stream; drafting / cleared / empty plans are
          // removed (they represent an in-progress or rejected draft). A plan-
          // only assistant message that prunes to empty is dropped entirely.
          // Keyed off endedAt so we touch only THIS turn's messages.
          next = freezeOrPrunePlanBlocks(next, endedAt);
          // Finalize the just-closed turn's turn-files block: mark it
          // isLatestTurn=true (it's now the latest rewindable turn) and demote
          // every earlier turn's card to read-only. turn-files blocks are
          // never pruned — each turn that touched files keeps its card in
          // history. Keyed off endedAt so only THIS turn's messages are
          // promoted; older turns get demoted by demotePreviousLatestTurnFiles.
          next = freezeLatestTurnFilesBlock(next, endedAt);
          // Any pending approvals are stale: the turn ended, the SDK won't
          // be waiting on them anymore. Drop the queue for this session so
          // a stale card doesn't linger in another tab's composer.
          // turnFilesBySession is NOT cleared here — the `turn.files` event
          // already arrived (immediately before turn.done via flushFinal)
          // and populated it. Clearing here would race with that and could
          // wipe the file list mid-event. The `turn.rewound` event is
          // what clears it on user rewind.
          //
          // Activity-capsule state (plan draft, subagent roster) is also
          // wiped here. The adapter normally emits `plan.update phase:cleared`
          // and final `subagent.update` events before turn.done, so this
          // is a defensive net for turns where neither was active (e.g.
          // a pure Q&A turn that never spawned anything). Either way, the
          // next turn starts with a clean capsule.
          set((s) => {
            const { [sid]: _dropPlan, ...restPlanApprovals } = s.pendingPlanApprovalBySession;
            // If any subagent is still `running` (typically a backgrounded task
            // whose lifecycle outlives this turn's stream), KEEP the roster so
            // the renderer can keep the composer locked + show the task as
            // in-progress. Only clear when nothing is running (the normal
            // case - foreground tasks were force-completed by the adapter).
            // EXCEPTION: a user-interrupted session (sentinel set by
            // interrupt()) must NOT keep a running roster - the abort's late
            // subagent.update can leave a backgrounded subagent "running" and
            // re-lock the composer after the user explicitly stopped. Clear it.
            const curAgents = s.subagentsBySession[sid] ?? [];
            const interrupted = !!s.interruptedBySession[sid];
            const hasRunning = !interrupted && curAgents.some((a) => a.status === "running");
            // Append a finalized usage record for this turn (for the activity
            // capsule's consumption history). Derive the turn's start from the
            // first assistant message still carrying this turn's turnMeta.
            const snap = s.contextSnapshotBySession[sid];
            const turnStart =
              next.find((m) => m.turnMeta && m.turnMeta.endedAt === endedAt)?.turnMeta?.startedAt ??
              endedAt;
            const prevHistory = s.usageHistoryBySession[sid] ?? [];
            const history =
              snap != null
                ? [
                    ...prevHistory,
                    {
                      endedAt,
                      durationMs: Math.max(0, endedAt - turnStart),
                      totalProcessedTokens: snap.totalProcessedTokens,
                      outputTokens: snap.outputTokens,
                      cacheReadTokens: snap.cacheReadTokens ?? 0,
                      cacheCreationTokens: snap.cacheCreationTokens ?? 0,
                      costUsd: snap.costUsd,
                      usedTokens: snap.usedTokens,
                      model: snap.model,
                    } satisfies TurnUsageRecord,
                  ]
                : prevHistory;
            // Mirror the appended record into the session row cache — same
            // rationale as the contextSnapshot mirror in token-usage.updated:
            // hydrateUsageHistory re-reads the ROW on every selectSession /
            // openTab, and the row as loaded predates this turn. Without the
            // mirror, switching away and back replaces the bucket with the
            // stale row value, wiping this turn's record until the next full
            // list reload (turns panel shows 无用量记录).
            let rowsUsagePatch: Partial<SessionState> | null = null;
            if (history !== prevHistory) {
              const cached = findSession(
                s.sessionsByProject, s.archivedSessionsByProject, s.pinnedSessions, s.streamSessions, sid,
              );
              if (cached && cached.usageHistory !== history) {
                rowsUsagePatch = {
                  sessionsByProject: patchSessionInCache(
                    s.sessionsByProject, cached.projectId, sid, { usageHistory: history },
                  ),
                };
                const pinnedIdx = s.pinnedSessions.findIndex((x) => x.id === sid);
                if (pinnedIdx !== -1) {
                  rowsUsagePatch.pinnedSessions = s.pinnedSessions.map((x, i) =>
                    i === pinnedIdx ? { ...x, usageHistory: history } : x,
                  );
                }
              }
            }
            return {
              runningBySession: { ...s.runningBySession, [sid]: false },
              // Turn closed — the live generation-rate readout is done (the
              // receipt's real token count takes over below). Clear both the
              // bucket and the accumulator so a quick follow-up turn starts a
              // fresh burst window instead of inheriting this one's tokens.
              streamRateBySession: omitStreamRate(s.streamRateBySession, sid),
              // Turn closed - drop the send-time anchor so the synthesized
              // pendingTurn row stops rendering (it keys off isRunning, but
              // clearing this is belt-and-suspenders and keeps the slice tidy
              // for the next turn).
              runningTurnStartedAt: (() => {
                const m = { ...s.runningTurnStartedAt };
                delete m[sid];
                return m;
              })(),
              runningTurnReplyToBySession: (() => {
                if (!s.runningTurnReplyToBySession[sid]) return s.runningTurnReplyToBySession;
                const m = { ...s.runningTurnReplyToBySession };
                delete m[sid];
                return m;
              })(),
              pendingApprovals: s.pendingApprovals.filter((p) => p.sessionId !== sid),
              pendingPlanApprovalBySession: restPlanApprovals,
              // Keep the plan card visible when the plan was APPROVED (phase
              // "ready" with non-empty text) so it persists in the message
              // stream after the turn ends and across thread reopen. Clear
              // drafting / empty / cleared plans — those represent an
              // unapproved draft or the absence of a plan.
              planBySession: {
                ...s.planBySession,
                [sid]: (s.planBySession[sid]?.phase === "ready" && s.planBySession[sid]?.plan)
                  ? s.planBySession[sid]
                  : { plan: "", phase: "cleared" },
              },
              subagentsBySession: hasRunning
                ? s.subagentsBySession
                : { ...s.subagentsBySession, [sid]: [] },
              usageHistoryBySession: { ...s.usageHistoryBySession, [sid]: history },
              ...(rowsUsagePatch ?? {}),
            };
          });
          // Turn closed — drop any live upstream-retry hint (the channel may
          // still flap next turn, which re-arms it). Also reset the rate
          // accumulator (module-side companion to the bucket cleanup above).
          clearUpstreamIssue(set, sid);
          clearStreamRate(sid);
          break;
        }
        default:
          break;
      }

      return { messagesBySession: { ...s.messagesBySession, [sid]: next } };
    });

    // At terminal events the snapshot is final — persist it so the history
    // survives restart. Fire-and-forget; don't block the UI.
    //
    // Incremental upsert: only this turn's messages changed (the send-time
    // user message + every assistant message produced this turn). Persisting
    // just those rows avoids the O(N) DELETE+re-INSERT of a full snapshot on
    // every turn — the cost is O(this turn) regardless of session length.
    if (e.type === "turn.done" || e.type === "error") {
      const snapshot = get().messagesBySession[sid];
      if (snapshot) {
        // Identify this turn's messages by the captured send-time anchor.
        // Falls back to full saveMessages when the anchor is missing (e.g. a
        // turn done arrived for a session we never started, or resumed mid-
        // turn) — preserving the old robustness. The endedAt clause pulls in
        // messages whose open turnMeta THIS event just closed — phantom
        // openers from earlier turns sit before the anchor and would
        // otherwise keep their stale (unclosed) row in the DB forever, so
        // every hydrate re-seeded the corruption (see repairTurnBoundaries).
        const tail =
          turnStartAtCapture != null
            ? snapshot.filter(
                (m) =>
                  m.createdAt >= turnStartAtCapture ||
                  m.turnMeta?.startedAt === turnStartAtCapture ||
                  (closedTurnEndedAt != null && m.turnMeta?.endedAt === closedTurnEndedAt),
              )
            : snapshot;
        const toSave = tail.length > 0 ? tail : snapshot;
        void api.session.upsertMessages({ sessionId: sid, messages: toRecords(sid, toSave) });
      }
      // The session may have just gone fully idle — if the user queued a
      // prompt while busy, fire the head now. drainPromptQueueIfIdle is a
      // no-op when still busy (e.g. backgrounded subagents still running) or
      // when the queue is empty.
      get().drainPromptQueueIfIdle(sid);

      // Refresh the finished Antigravity session's bound account quota bucket
      // so parallel sessions on different accounts stay isolated and accurate.
      // When a `bot-worker` finishes, its parent Bot coordinator is woken up
      // immediately and will finish shortly after — give worker completions a
      // longer debounce so the Bot's own turn completion collapses both into a
      // single `/usage` spawn instead of racing with the wakeup.
      if (e.type === "error" || e.reason !== "tool_use") {
        const st = get();
        const finishedSess = findAnySessionById(st, sid);
        if (finishedSess?.providerId === "antigravity-acp") {
          const finishedAccountId = resolveSessionAntigravityAccountId(st, sid);
          const delayMs = finishedSess.kind === "bot-worker" ? 30_000 : undefined;
          useAntigravityUsageStore.getState().scheduleRefresh(finishedAccountId, delayMs);
        }
      }
    }
  },

  setSettingsOpen: (open, section) => {
    set(open
      ? { settingsOpen: true, settingsSection: section ?? null, schedPageOpen: false }
      : { settingsOpen: false, settingsSection: null });
    // Closing the settings dialog may have changed the voice model setup
    // (download / select / remove in 语音输入) — re-check so the composer mic
    // appears/disappears without a restart.
    if (!open) void get().refreshVoiceModelStatus();
  },

  setSettingsLastSection: (section) => {
    // Same-value early return keeps the modal's mount effect free: opening
    // settings without navigating writes nothing.
    if (get().settingsLastSection === section) return;
    set({ settingsLastSection: section });
    void api.setting.set({ key: UI_SETTINGS_SECTION_SETTING_KEY, value: section }).catch((err) => {
      console.error("setting.set(settingsLastSection) failed:", err);
    });
  },

  setSchedPageOpen: (open) => {
    // Mutually exclusive with the settings page — both are full-bleed overlays
    // on the same panel row; whichever opens second would visually stack over
    // the other with no way to reach the one underneath.
    set(open ? { schedPageOpen: true, settingsOpen: false, settingsSection: null } : { schedPageOpen: false });
    if (open && !get().automationsLoaded) void get().loadAutomations();
  },

  openSchedPanel: (filterParent) => {
    if (!get().automationsLoaded) void get().loadAutomations();
    set({ schedFilterParent: filterParent ?? null, rightOpen: true });
    const sid = get().activeSessionId;
    if (sid) {
      get().openSessionRightTab("sched", sid);
    } else {
      get().setRightPanelTab("sched");
    }
  },

  setSchedSelected: (automationId) => set({ schedSelectedId: automationId }),

  setSchedFilterParent: (parentSessionId) => set({ schedFilterParent: parentSessionId }),

  openSchedCenterEditor: (req) => {
    set({
      schedEditorRequest: req,
      schedPageOpen: true,
      settingsOpen: false,
      settingsSection: null,
    });
    if (!get().automationsLoaded) void get().loadAutomations();
  },

  clearSchedEditorRequest: () => set({ schedEditorRequest: null }),

  loadAutomations: async () => {
    try {
      const { automations } = await api.automation.list();
      set({ automations, automationsLoaded: true });
    } catch (err) {
      console.error("automation.list failed:", err);
    }
  },

  loadConfirmedProposals: async () => {
    if (get().confirmedProposalFpsLoaded) return;
    try {
      const res = await api.setting.get({ key: AUTOMATION_CONFIRMED_PROPOSALS_SETTING_KEY });
      let list: string[] = [];
      if (res.value) {
        const parsed: unknown = JSON.parse(res.value);
        if (Array.isArray(parsed)) {
          list = parsed.filter((x): x is string => typeof x === "string");
        }
      }
      set({ confirmedProposalFps: list, confirmedProposalFpsLoaded: true });
    } catch (err) {
      console.error("setting.get(confirmedProposals) failed:", err);
      // Mark loaded anyway — a broken ledger must not turn every card into a
      // refetch loop.
      set({ confirmedProposalFpsLoaded: true });
    }
  },

  confirmProposal: async (fp) => {
    const prev = get().confirmedProposalFps;
    if (prev.includes(fp)) return;
    const next = [...prev, fp];
    // Optimistic: the card flips immediately; the settings write is
    // fire-and-forget (a failed write costs the confirmation on next boot,
    // same trade-off as the other cosmetic settings).
    set({ confirmedProposalFps: next });
    try {
      await api.setting.set({
        key: AUTOMATION_CONFIRMED_PROPOSALS_SETTING_KEY,
        value: JSON.stringify(next),
      });
    } catch (err) {
      console.error("setting.set(confirmedProposals) failed:", err);
    }
  },

  saveAutomation: async (input) => {
    try {
      const { automation } = await api.automation.save(input);
      set((s) => ({ automations: [automation, ...s.automations.filter((a) => a.id !== automation.id)] }));
      return automation;
    } catch (err) {
      console.error("automation.save failed:", err);
      pushToastLite("error", (err as Error).message);
      return null;
    }
  },

  deleteAutomation: async (taskId, permanent) => {
    const task = get().automations.find((a) => a.id === taskId);
    try {
      const res = await api.automation.remove({ id: taskId, permanent });
      if (res?.permanent) {
        set((s) => {
          // 任务会话已被 main 删除(archive+broadcast+hard delete);本地各缓存
          // 用既有的删除手术清理,再摘掉任务行。
          let next: Partial<SessionState> = {};
          if (task?.taskSessionId) next = applySessionDeletedState(s, task.taskSessionId);
          return {
            ...next,
            automations: s.automations.filter((a) => a.id !== taskId),
            schedSelectedId: s.schedSelectedId === taskId ? null : s.schedSelectedId,
          };
        });
      } else if (res?.automation) {
        set((s) => ({
          automations: s.automations.map((a) => (a.id === taskId ? res.automation! : a)),
        }));
      }
    } catch (err) {
      console.error("automation.delete failed:", err);
      pushToastLite("error", (err as Error).message);
    }
  },

  restoreAutomation: async (taskId) => {
    try {
      const { automation } = await api.automation.restore({ id: taskId });
      set((s) => ({
        automations: s.automations.map((a) => (a.id === taskId ? automation : a)),
      }));
    } catch (err) {
      console.error("automation.restore failed:", err);
      pushToastLite("error", (err as Error).message);
    }
  },

  setAutomationEnabled: async (taskId, enabled) => {
    // 乐观翻开关,失败回滚(开关在列表行内,等 RPC 回来太慢)。
    const prev = get().automations;
    set((s) => ({ automations: s.automations.map((a) => (a.id === taskId ? { ...a, enabled } : a)) }));
    try {
      const { automation } = await api.automation.setEnabled({ id: taskId, enabled });
      set((s) => ({ automations: s.automations.map((a) => (a.id === taskId ? automation : a)) }));
    } catch (err) {
      set({ automations: prev });
      pushToastLite("error", (err as Error).message);
    }
  },

  runAutomationNow: async (taskId) => {
    try {
      const { session } = await api.automation.runNow({ id: taskId });
      void get().loadAutomations();
      return session;
    } catch (err) {
      console.error("automation.runNow failed:", err);
      pushToastLite("error", (err as Error).message);
      return null;
    }
  },

  stopAutomationRun: async (taskId) => {
    try {
      const task = get().automations.find((a) => a.id === taskId);
      const sessionId = task?.taskSessionId;
      if (sessionId) {
        await get().interrupt(sessionId);
      }
      set((s) => ({
        automations: s.automations.map((a) =>
          a.id === taskId ? { ...a, lastStatus: "failed" as const } : a,
        ),
      }));
      void get().loadAutomations();
      pushToastLite("info", translate(get().locale, "automation.stopRunSuccess"));
    } catch (err) {
      console.error("automation.stopRun failed:", err);
      pushToastLite("error", (err as Error).message);
    }
  },

  getSessionById: (sessionId) =>
    findSession(
      get().sessionsByProject,
      get().archivedSessionsByProject,
      get().pinnedSessions,
      get().streamSessions,
      sessionId,
      get().orchWorkersById,
    ),

  cacheExternalSessions: (sessions, opts) => {
    if (sessions.length === 0) return;
    const isFullDetail = opts?.isFullDetail === true;
    // Deep-compare ONLY tiny metadata objects (`contextSnapshot`, ~200 B).
    // NEVER run synchronous `JSON.stringify` on MB-scale payloads such as
    // `turnFiles` or `subagentTranscripts`: those fields always bump `updatedAt`
    // on write (`SessionRepo.updateTurnFiles`, etc.), so matching scalars +
    // lightweight shape checks keep references stable with O(1) cost.
    const sameTinyObject = (a: unknown, b: unknown): boolean => {
      if (a === b) return true;
      if (a == null || b == null) return false;
      if (typeof a !== "object" || typeof b !== "object") return false;
      try {
        return JSON.stringify(a) === JSON.stringify(b);
      } catch {
        return false;
      }
    };
    const sameHeavyField = (
      a: unknown,
      b: unknown,
      scalarsUnchanged: boolean,
    ): boolean => {
      if (a === b) return true;
      if (a == null || b == null) return false;
      if (!scalarsUnchanged) return false;
      if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length;
      }
      if (typeof a === "object" && typeof b === "object") {
        const ak = Object.keys(a as Record<string, unknown>);
        const bk = Object.keys(b as Record<string, unknown>);
        if (ak.length !== bk.length) return false;
        for (let i = 0; i < ak.length; i++) {
          if (ak[i] !== bk[i]) return false;
        }
        return true;
      }
      return false;
    };
    set((s) => {
      let next: Record<string, Session> | null = null;
      let nextDetailLoaded: Record<string, boolean> | null = null;
      for (const sess of sessions) {
        if (isFullDetail && !s.sessionDetailLoadedBySession[sess.id]) {
          if (!nextDetailLoaded) nextDetailLoaded = { ...s.sessionDetailLoadedBySession };
          nextDetailLoaded[sess.id] = true;
        }
        const prev = s.orchWorkersById[sess.id];
        if (prev === sess) continue;
        if (prev) {
          // Preserve already-hydrated heavy payload fields when an IPC-slimmed
          // session list row arrives with nulls for those fields.
          const merged: Session = {
            ...prev,
            ...sess,
            contextSnapshot: sess.contextSnapshot ?? prev.contextSnapshot,
            todos: sess.todos ?? prev.todos,
            subagents: sess.subagents ?? prev.subagents,
            planDraft: sess.planDraft ?? prev.planDraft,
            turnFiles: sess.turnFiles ?? prev.turnFiles,
            usageHistory: sess.usageHistory ?? prev.usageHistory,
            bookmarks: sess.bookmarks ?? prev.bookmarks,
            subagentTranscripts: sess.subagentTranscripts ?? prev.subagentTranscripts,
          };
          const scalarsSame =
            prev.id === merged.id &&
            prev.projectId === merged.projectId &&
            prev.providerId === merged.providerId &&
            prev.claudeSessionId === merged.claudeSessionId &&
            prev.kind === merged.kind &&
            prev.parentSessionId === merged.parentSessionId &&
            prev.hasParentContext === merged.hasParentContext &&
            prev.automationId === merged.automationId &&
            prev.botId === merged.botId &&
            prev.botRole === merged.botRole &&
            prev.botItemId === merged.botItemId &&
            prev.channelSource === merged.channelSource &&
            prev.channelExternalId === merged.channelExternalId &&
            prev.title === merged.title &&
            prev.status === merged.status &&
            prev.model === merged.model &&
            prev.effort === merged.effort &&
            prev.permissionMode === merged.permissionMode &&
            prev.customModelId === merged.customModelId &&
            prev.antigravityAccountId === merged.antigravityAccountId &&
            prev.archived === merged.archived &&
            prev.pinnedAt === merged.pinnedAt &&
            prev.envMode === merged.envMode &&
            prev.worktreePath === merged.worktreePath &&
            prev.wtStyle === merged.wtStyle &&
            prev.createdAt === merged.createdAt &&
            prev.updatedAt === merged.updatedAt;
          const same =
            scalarsSame &&
            sameTinyObject(prev.contextSnapshot, merged.contextSnapshot) &&
            sameHeavyField(prev.todos, merged.todos, scalarsSame) &&
            sameHeavyField(prev.subagents, merged.subagents, scalarsSame) &&
            sameHeavyField(prev.planDraft, merged.planDraft, scalarsSame) &&
            sameHeavyField(prev.turnFiles, merged.turnFiles, scalarsSame) &&
            sameHeavyField(prev.usageHistory, merged.usageHistory, scalarsSame) &&
            sameHeavyField(prev.bookmarks, merged.bookmarks, scalarsSame) &&
            sameHeavyField(prev.subagentTranscripts, merged.subagentTranscripts, scalarsSame);
          if (same) continue;
          if (!next) next = { ...s.orchWorkersById };
          next[sess.id] = merged;
        } else {
          if (!next) next = { ...s.orchWorkersById };
          next[sess.id] = sess;
        }
      }
      if (!next && !nextDetailLoaded) return {};
      return {
        ...(next ? { orchWorkersById: next } : {}),
        ...(nextDetailLoaded ? { sessionDetailLoadedBySession: nextDetailLoaded } : {}),
      };
    });
  },

  ingestAutomationEvent: (automationId) => {
    void get().loadAutomations();
  },

  setTaskSchedule: (sessionId, schedule) => {
    set((s) => ({ taskScheduleBySession: { ...s.taskScheduleBySession, [sessionId]: schedule } }));
  },

  setTaskScheduleEditorOpen: (sessionId, open) => {
    set((s) => ({
      taskScheduleEditorOpenBySession: { ...s.taskScheduleEditorOpenBySession, [sessionId]: open },
    }));
  },

  showSchedPromptHint: (sessionId) => {
    set((s) => ({
      schedHintVisibleBySession: { ...s.schedHintVisibleBySession, [sessionId]: true },
    }));
  },

  hideSchedPromptHint: (sessionId) => {
    set((s) => {
      if (!s.schedHintVisibleBySession[sessionId]) return s;
      return {
        schedHintVisibleBySession: { ...s.schedHintVisibleBySession, [sessionId]: false },
      };
    });
  },

  applyContextReset: (sessionId, dividerMessage) => {
    const parsed = fromRecords([dividerMessage]);
    const divider = parsed[0];
    set((s) => {
      const existing = s.messagesBySession[sessionId] ?? EMPTY_MESSAGES;
      const alreadyPresent = divider ? existing.some((m) => m.id === divider.id) : true;
      const nextMessages =
        divider && !alreadyPresent ? [...existing, divider] : existing;
      const nextContext = { ...s.contextSnapshotBySession };
      delete nextContext[sessionId];
      return {
        messagesBySession:
          nextMessages === existing
            ? s.messagesBySession
            : { ...s.messagesBySession, [sessionId]: nextMessages },
        contextSnapshotBySession: nextContext,
      };
    });
  },

  createScheduledTask: async (input) => {
    try {
      const { automation } = await api.automation.save(input);
      set((s) => ({ automations: [automation, ...s.automations.filter((a) => a.id !== automation.id)] }));
      // 回执卡片落在发起会话的消息流里(durable:system 消息 + 本地 append)。
      const parent = input.parentSessionId;
      if (parent) {
        const receiptText = translate(get().locale, "automation.receiptCreated", {
          title: automation.title,
          desc: describeSchedule(automation.schedule),
        });
        const receipt: ChatMessage = {
          id: `s_${Date.now()}`,
          sessionId: parent,
          role: "system",
          blocks: [{ kind: "text", text: receiptText }],
          createdAt: Date.now(),
        };
        set((s) => ({
          messagesBySession: {
            ...s.messagesBySession,
            [parent]: [...(s.messagesBySession[parent] ?? []), receipt],
          },
        }));
        void api.session.upsertMessages({ sessionId: parent, messages: toRecords(parent, [receipt]) });
      }
      // 打开右栏「定时任务」并选中新任务。
      set({ schedSelectedId: automation.id, schedFilterParent: null, rightOpen: true });
      get().setRightPanelTab("sched");
      return automation;
    } catch (err) {
      console.error("automation.save failed:", err);
      pushToastLite("error", (err as Error).message);
      return null;
    }
  },

  setModelConfigPromptOpen: (open) => set({ modelConfigPromptOpen: open }),

  setWindowFocused: (focused) => {
    set({ isWindowFocused: focused });
    // When the window regains focus, the active session is by definition
    // "seen" - clear its unread badge so the dot doesn't linger after the
    // user returns. Non-active sessions keep their badges (the user hasn't
    // looked at those yet).
    if (focused) {
      const activeId = get().activeSessionId;
      if (activeId && get().unreadBySession[activeId]) {
        set((s) => {
          const unreadBySession = { ...s.unreadBySession };
          delete unreadBySession[activeId];
          return { unreadBySession };
        });
      }
    }
  },

  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),
  setSearchDialogOpen: (open) => set({ searchDialogOpen: open }),
  setLeftOpen: (open) => {
    // While wide-panel (3:7) mode is on the left sidebar must stay closed —
    // guard in the store so no caller/command can open it.
    if (open && get().widePanelOpen) return;
    // Pinning the panel (open or closed) always dismisses the hover-peek
    // drawer — the floating and in-flow presentations must never stack.
    set({ leftOpen: open, leftPeekOpen: false });
  },
  setLeftPeekOpen: (open) => set({ leftPeekOpen: open }),
  collapseLeftPanel: () => {
    if (get().leftPeekOpen) set({ leftPeekOpen: false });
    else set({ leftOpen: false });
  },
  setRightOpen: (open) => {
    // Pinning the panel (open or closed) always dismisses the hover-peek
    // drawer — the floating and in-flow presentations must never stack
    // (mirror of setLeftOpen).
    const s = get();
    set({
      rightOpen: open,
      rightPeekOpen: false,
      ...(open === false && s.rightPanelMaximized ? { rightPanelMaximized: false, rightPanelMaximizedSnapshot: null } : {}),
    });
  },
  setRightPeekOpen: (open) => set({ rightPeekOpen: open }),
  setBottomTerminalOpen: (open) => set({ bottomTerminalOpen: open }),
  setBrowserPanelOpen: (open) => {
    // Opening the fullscreen overlay forces the right panel closed so the
    // embedded sidebar browser unmounts — the two containers must never be
    // active at once (they'd fight over the shared WebContentsView). Closing
    // the overlay leaves rightOpen as-is (the user can reopen the panel).
    if (open) {
      // The fullscreen overlay owns the workspace — dismiss both hover-peek
      // drawers with it (their trigger strips are gated while it's up).
      set({ browserPanelOpen: true, rightOpen: false, leftPeekOpen: false, rightPeekOpen: false });
    } else {
      set({ browserPanelOpen: false });
    }
  },
  setWidePanelOpen: (open) => {
    const s = get();
    if (open === s.widePanelOpen) return;
    if (open) {
      // Enter wide mode: snapshot the pre-enter layout so exit can restore it,
      // hide the left sidebar and close any browser overlay (it would cover the
      // wide layout). rightPanelTab is left untouched — the right 8/10 keeps
      // whatever tab is already active.
      set({
        widePanelSnapshot: {
          leftOpen: s.leftOpen,
          rightOpen: s.rightOpen,
          rightWidth: s.rightWidth,
        },
        widePanelOpen: true,
        leftOpen: false,
        // The hover-peek drawer must not survive the mode switch (it would
        // float over the wide split with no trigger to re-dismiss it).
        leftPeekOpen: false,
        rightPeekOpen: false,
        // The right panel is the mode's centerpiece — always show it on enter.
        // (The titlebar right-panel toggle then hides/shows it during the
        // mode; exit still restores the pre-enter rightOpen from the snapshot.)
        rightOpen: true,
        browserPanelOpen: false,
      });
    } else {
      const snap = s.widePanelSnapshot;
      set({
        widePanelOpen: false,
        widePanelSnapshot: null,
        leftOpen: snap?.leftOpen ?? true,
        rightOpen: snap?.rightOpen ?? true,
        rightWidth: snap?.rightWidth ?? s.rightWidth,
      });
    }
  },
  setRightPanelMaximized: (maximized) => {
    const s = get();
    if (maximized === s.rightPanelMaximized) return;
    if (maximized) {
      set({
        rightPanelMaximizedSnapshot: {
          leftOpen: s.leftOpen,
          rightOpen: s.rightOpen,
        },
        rightPanelMaximized: true,
        rightOpen: true,
        leftPeekOpen: false,
        rightPeekOpen: false,
        browserPanelOpen: false,
      });
    } else {
      const snap = s.rightPanelMaximizedSnapshot;
      set({
        rightPanelMaximized: false,
        rightPanelMaximizedSnapshot: null,
        leftOpen: snap?.leftOpen ?? s.leftOpen,
        rightOpen: snap?.rightOpen ?? true,
      });
    }
  },
  toggleRightPanelMaximized: () => {
    get().setRightPanelMaximized(!get().rightPanelMaximized);
  },
  setBrowserTabCount: (count) => set({ browserTabCount: Math.max(0, count) }),
  markAgentBrowsing: (browserId, projectPath) => {
    const s = get();
    const targetPid =
      (projectPath ? resolveProjectIdByPath(s.projects, projectPath) : null) ??
      s.activeProjectId;
    if (!targetPid) return;
    // Only suppress the attention dot when the user is already looking at THIS
    // project's browser container — a background project's browsing still earns
    // its dot for when the user switches back.
    if (targetPid === s.activeProjectId && browserContainerActive(s)) return;
    const ids = s.agentBrowsingByProject[targetPid] ?? [];
    if (ids.includes(browserId)) return;
    set({
      agentBrowsingByProject: {
        ...s.agentBrowsingByProject,
        [targetPid]: [...ids, browserId],
      },
    });
  },
  clearAgentBrowsing: (projectIdArg) => {
    const pid = projectIdArg ?? get().activeProjectId;
    if (!pid) return;
    const cur = get().agentBrowsingByProject[pid];
    if (!cur || cur.length === 0) return;
    const next = { ...get().agentBrowsingByProject };
    delete next[pid];
    set({ agentBrowsingByProject: next });
  },
  setBrowserDeviceToolbarOpen: (open) => set({ browserDeviceToolbarOpen: open }),
  suppressBrowserView: (suppressed) =>
    set((s) => ({ browserViewSuppressed: Math.max(0, s.browserViewSuppressed + (suppressed ? 1 : -1)) })),
  setBrowserTabs: (tabs) => {
    set((s) => {
      const pid = s.activeProjectId;
      return {
        browserTabs: tabs,
        browserTabCount: tabs.length,
        browserTabsByProject: pid ? { ...s.browserTabsByProject, [pid]: tabs } : s.browserTabsByProject,
      };
    });
    scheduleBrowserTabsPersist(get);
  },
  setBrowserActiveTabId: (id, projectIdArg) =>
    set((s) => {
      const pid = projectIdArg === undefined ? s.activeProjectId : projectIdArg;
      const isCurrent = pid === s.activeProjectId;
      return {
        ...(isCurrent ? { browserActiveTabId: id } : {}),
        ...(pid ? { browserActiveTabIdByProject: { ...s.browserActiveTabIdByProject, [pid]: id } } : {}),
      };
    }),
  addBrowserTab: (tab, projectIdArg) => {
    set((s) => {
      const pid = projectIdArg === undefined ? s.activeProjectId : projectIdArg;
      const isCurrent = pid === s.activeProjectId;
      const base = isCurrent ? s.browserTabs : (pid ? (s.browserTabsByProject[pid] ?? []) : []);
      const next = [...base, tab];
      return {
        ...(isCurrent ? { browserTabs: next, browserTabCount: next.length } : {}),
        ...(pid ? { browserTabsByProject: { ...s.browserTabsByProject, [pid]: next } } : {}),
      };
    });
    scheduleBrowserTabsPersist(get);
  },
  removeBrowserTab: (id) => {
    set((s) => {
      const pid = s.activeProjectId;
      const next = s.browserTabs.filter((t) => t.id !== id);
      return {
        browserTabs: next,
        browserTabCount: next.length,
        browserTabsByProject: pid ? { ...s.browserTabsByProject, [pid]: next } : s.browserTabsByProject,
      };
    });
    scheduleBrowserTabsPersist(get);
  },
  patchBrowserTab: (browserId, patch) => {
    let matched = false;
    set((s) => {
      const pid = s.activeProjectId;
      if (s.browserTabs.some((t) => t.browserId === browserId)) {
        matched = true;
        const next = s.browserTabs.map((t) => (t.browserId === browserId ? { ...t, ...patch } : t));
        return {
          browserTabs: next,
          browserTabsByProject: pid ? { ...s.browserTabsByProject, [pid]: next } : s.browserTabsByProject,
        };
      }
      // Background tab belonging to a non-active project: keep its stored
      // tab list in sync so switching back shows up-to-date url/title/loading.
      for (const [otherPid, list] of Object.entries(s.browserTabsByProject)) {
        if (list.some((t) => t.browserId === browserId)) {
          matched = true;
          const nextList = list.map((t) => (t.browserId === browserId ? { ...t, ...patch } : t));
          return {
            browserTabsByProject: { ...s.browserTabsByProject, [otherPid]: nextList },
          };
        }
      }
      return s;
    });
    if (matched && (patch.url !== undefined || patch.title !== undefined || patch.favicon !== undefined)) {
      scheduleBrowserTabsPersist(get);
    }
  },
  patchBrowserTabById: (id, patch, projectIdArg) => {
    set((s) => {
      const pid = projectIdArg === undefined ? s.activeProjectId : projectIdArg;
      const isCurrent = pid === s.activeProjectId;
      if (isCurrent && s.browserTabs.some((t) => t.id === id)) {
        const next = s.browserTabs.map((t) => (t.id === id ? { ...t, ...patch } : t));
        return {
          browserTabs: next,
          browserTabsByProject: pid ? { ...s.browserTabsByProject, [pid]: next } : s.browserTabsByProject,
        };
      }
      if (pid && s.browserTabsByProject[pid]?.some((t) => t.id === id)) {
        const nextList = s.browserTabsByProject[pid].map((t) => (t.id === id ? { ...t, ...patch } : t));
        return {
          browserTabsByProject: { ...s.browserTabsByProject, [pid]: nextList },
        };
      }
      return s;
    });
    if (patch.url !== undefined || patch.title !== undefined || patch.favicon !== undefined) {
      scheduleBrowserTabsPersist(get);
    }
  },
  appendBrowserConsoleError: (browserId, entry) =>
    set((s) => {
      const pid = s.activeProjectId;
      const logItem: BrowserConsoleLogEntry = {
        ...entry,
        id: `${entry.timestamp}-${Math.random().toString(36).slice(2, 7)}`,
      };
      const appendToList = (list: BrowserTab[]) =>
        list.map((t) => {
          if (t.browserId !== browserId) return t;
          const prev = t.consoleErrors ?? [];
          const updated = [...prev, logItem].slice(-100);
          return { ...t, consoleErrors: updated };
        });
      if (s.browserTabs.some((t) => t.browserId === browserId)) {
        const next = appendToList(s.browserTabs);
        return {
          browserTabs: next,
          browserTabsByProject: pid ? { ...s.browserTabsByProject, [pid]: next } : s.browserTabsByProject,
        };
      }
      for (const [otherPid, list] of Object.entries(s.browserTabsByProject)) {
        if (list.some((t) => t.browserId === browserId)) {
          return {
            browserTabsByProject: { ...s.browserTabsByProject, [otherPid]: appendToList(list) },
          };
        }
      }
      return s;
    }),
  clearBrowserConsoleErrors: (browserId) =>
    set((s) => {
      const pid = s.activeProjectId;
      const next = s.browserTabs.map((t) =>
        t.browserId === browserId ? { ...t, consoleErrors: [] } : t,
      );
      return {
        browserTabs: next,
        browserTabsByProject: pid ? { ...s.browserTabsByProject, [pid]: next } : s.browserTabsByProject,
      };
    }),
  setBrowserResizing: (resizing) => set({ browserResizing: resizing }),
  upsertBrowserDownload: (item) =>
    set((s) => {
      const idx = s.browserDownloads.findIndex((d) => d.downloadId === item.downloadId);
      const next =
        idx >= 0
          ? s.browserDownloads.map((d, i) => (i === idx ? item : d))
          : [item, ...s.browserDownloads];
      return { browserDownloads: next.slice(0, 12) };
    }),
  removeBrowserDownload: (downloadId) =>
    set((s) => ({
      browserDownloads: s.browserDownloads.filter((d) => d.downloadId !== downloadId),
    })),
  setBrowserAuthRequest: (req) => set({ browserAuthRequest: req }),
  setBrowserSearchEngine: (engine) => {
    set({ browserSearchEngine: engine });
    void api.setting.set({ key: BROWSER_SEARCH_ENGINE_SETTING_KEY, value: engine }).catch(() => {});
  },
  setBrowserRestoreTabs: (restore) => {
    set({ browserRestoreTabs: restore });
    void api.setting
      .set({ key: BROWSER_RESTORE_TABS_SETTING_KEY, value: restore ? "1" : "0" })
      .catch(() => {});
    if (!restore) {
      void api.setting.set({ key: BROWSER_SAVED_TABS_SETTING_KEY, value: "" }).catch(() => {});
    } else {
      scheduleBrowserTabsPersist(get);
    }
  },
  pushClosedBrowserTab: (entry) => {
    if (!entry.url || entry.url === "about:blank") return;
    const pid = get().activeProjectId ?? "__global__";
    set((s) => {
      const prev = s.closedBrowserTabsByProject[pid] ?? [];
      return {
        closedBrowserTabsByProject: {
          ...s.closedBrowserTabsByProject,
          [pid]: [entry, ...prev].slice(0, 15),
        },
      };
    });
  },
  popClosedBrowserTab: () => {
    const pid = get().activeProjectId ?? "__global__";
    const list = get().closedBrowserTabsByProject[pid] ?? [];
    if (list.length === 0) return null;
    const [head, ...rest] = list;
    set((s) => ({
      closedBrowserTabsByProject: {
        ...s.closedBrowserTabsByProject,
        [pid]: rest,
      },
    }));
    return head;
  },
  openUrlInBrowser: (url) => {
    // Reveal the browser tab + stage the URL.
    get().setRightPanelTab("browser");
    set({ rightOpen: true, pendingBrowserUrl: url });
  },
  adoptAgentBrowserTab: (browserId, info) => {
    const s = get();
    const targetPid =
      info.projectId ??
      (info.projectPath ? resolveProjectIdByPath(s.projects, info.projectPath) : null) ??
      s.activeProjectId;
    const isCurrentProject = targetPid === s.activeProjectId;
    const currentList = isCurrentProject
      ? s.browserTabs
      : targetPid
        ? (s.browserTabsByProject[targetPid] ?? [])
        : [];
    const existing = currentList.find((t) => t.browserId === browserId);
    if (existing) {
      const hasMeta =
        Boolean(info.url) || Boolean(info.title) || typeof info.loading === "boolean";
      const nextList = hasMeta
        ? currentList.map((t) =>
            t.browserId === browserId
              ? {
                  ...t,
                  ...(info.url ? { url: info.url, loadError: null, crashed: false } : {}),
                  ...(info.title ? { title: info.title } : {}),
                  ...(typeof info.loading === "boolean"
                    ? { loading: info.loading, ...(info.loading ? { loadError: null, crashed: false } : {}) }
                    : {}),
                }
              : t,
          )
        : currentList;
      const prevActiveId = isCurrentProject
        ? s.browserActiveTabId
        : targetPid
          ? (s.browserActiveTabIdByProject[targetPid] ?? null)
          : null;
      if (hasMeta || prevActiveId !== existing.id) {
        set((prev) => ({
          ...(targetPid && hasMeta
            ? { browserTabsByProject: { ...prev.browserTabsByProject, [targetPid]: nextList } }
            : {}),
          ...(targetPid && prevActiveId !== existing.id
            ? { browserActiveTabIdByProject: { ...prev.browserActiveTabIdByProject, [targetPid]: existing.id } }
            : {}),
          ...(isCurrentProject
            ? {
                ...(hasMeta ? { browserTabs: nextList } : {}),
                ...(prevActiveId !== existing.id ? { browserActiveTabId: existing.id } : {}),
              }
            : {}),
        }));
        if (hasMeta && (info.url || info.title)) scheduleBrowserTabsPersist(get);
      }
      return false;
    }
    // Register a new tab for the agent-created view. device comes from the
    // agent's navigate call (default desktop = no emulation, full viewport).
    const tab: BrowserTab = {
      id: `agent-${browserId}`,
      browserId,
      url: info.url ?? "",
      title: info.title ?? "",
      loading: info.loading ?? false,
      canGoBack: false,
      canGoForward: false,
      pickMode: false,
      device: info.device ?? "desktop",
      orientation: info.orientation,
      zoomFactor: 1,
    };
    const nextList = [...currentList, tab];
    set((prev) => ({
      ...(targetPid
        ? {
            browserTabsByProject: { ...prev.browserTabsByProject, [targetPid]: nextList },
            browserActiveTabIdByProject: { ...prev.browserActiveTabIdByProject, [targetPid]: tab.id },
          }
        : {}),
      ...(isCurrentProject
        ? {
            browserTabs: nextList,
            browserTabCount: nextList.length,
            browserActiveTabId: tab.id,
          }
        : {}),
    }));
    if (tab.url) scheduleBrowserTabsPersist(get);
    return true;
  },

  // ── Draggable pane sizes ──
  // adjust* apply an incremental delta (from the drag handle) to the current
  // value, clamp, and set synchronously (instant UI). The DB write is
  // debounced so a drag (many mousemove events) only hits the settings table
  // once after the user stops. reset* restore the defaults (double-click).
  adjustLeftWidthPct: (deltaPct) => {
    // The divider sits to the RIGHT of the sidebar, so dragging it right
    // (delta>0) widens the sidebar — no sign flip (unlike the right-bar /
    // bottom-terminal dividers). delta is already in percentage points; the
    // caller converted px via the container width.
    const winWidth = typeof window !== "undefined" ? window.innerWidth : undefined;
    const next = clampLeftWidthPct(get().leftWidthPct + deltaPct, winWidth);
    set({ leftWidthPct: next });
    schedulePaneWidthPersist(get);
  },
  adjustRightWidth: (deltaPx) => {
    const s = get();
    const next = clampRightWidth(
      s.rightWidth - deltaPx,
      centerRightRowWidth(s.leftOpen, s.leftWidthPct),
    );
    const effTab =
      (s.activeSessionId ? s.sessionRightTabsBySession[s.activeSessionId]?.active : null) ??
      s.rightPanelTab;
    if (s.isRightPreviewExpanded) {
      set({ rightWidth: next, previewRightWidth: next });
    } else if (effTab === "browser") {
      set({ rightWidth: next, browserRightWidth: next });
    } else {
      set({ rightWidth: next, normalRightWidth: next });
    }
    schedulePaneWidthPersist(get);
  },
  adjustBottomTerminalHeight: (deltaPx) => {
    // Divider sits on TOP of the terminal. Dragging the handle DOWN (delta>0)
    // pushes it toward the terminal, so the terminal SHRINKS — same sign flip
    // as the right-bar divider. Drag UP (delta<0) to grow it.
    const next = clampBottomTerminalHeight(get().bottomTerminalHeight - deltaPx);
    set({ bottomTerminalHeight: next });
    schedulePaneWidthPersist(get);
  },
  adjustEditorWidthPct: (deltaPct) => {
    // The divider sits to the LEFT of the editor column. Dragging it RIGHT
    // (delta>0) should move the divider rightward, which SHRINKS the editor
    // (the pane on the right of the handle) — same sign flip as the right-bar
    // and bottom-terminal dividers. Without the flip the divider moved
    // opposite to the cursor (drag left → editor shrank → handle appeared to
    // jump right).
    const next = clampEditorWidthPct(get().editorWidthPct - deltaPct);
    set({ editorWidthPct: next });
    schedulePaneWidthPersist(get);
  },
  adjustFileTreeSplitPct: (deltaPct: number) => {
    const next = clampFileTreeSplitPct(get().fileTreeSplitPct + deltaPct);
    set({ fileTreeSplitPct: next });
    schedulePaneWidthPersist(get);
  },
  resetLeftWidthPct: () => {
    set({ leftWidthPct: LEFT_WIDTH_PCT_DEFAULT });
    schedulePaneWidthPersist(get);
  },
  resetRightWidth: () => {
    const s = get();
    const effTab =
      (s.activeSessionId ? s.sessionRightTabsBySession[s.activeSessionId]?.active : null) ??
      s.rightPanelTab;
    if (s.isRightPreviewExpanded) {
      set({ rightWidth: 950, previewRightWidth: 950 });
    } else if (effTab === "browser") {
      const target = clampRightWidth(560, centerRightRowWidth(s.leftOpen, s.leftWidthPct));
      set({ rightWidth: target, browserRightWidth: target });
    } else {
      set({ rightWidth: 250, normalRightWidth: 250 });
    }
    schedulePaneWidthPersist(get);
  },

  resetBottomTerminalHeight: () => {
    set({ bottomTerminalHeight: 280 });
    schedulePaneWidthPersist(get);
  },
  resetEditorWidthPct: () => {
    set({ editorWidthPct: 50 });
    schedulePaneWidthPersist(get);
  },
  resetFileTreeSplitPct: () => {
    set({ fileTreeSplitPct: FILE_TREE_SPLIT_PCT_DEFAULT });
    schedulePaneWidthPersist(get);
  },
  adjustGitDiffSplitPct: (deltaPct: number) => {
    const next = clampGitDiffSplitPct(get().gitDiffSplitPct + deltaPct);
    set({ gitDiffSplitPct: next });
    schedulePaneWidthPersist(get);
  },
  resetGitDiffSplitPct: () => {
    set({ gitDiffSplitPct: GIT_DIFF_SPLIT_PCT_DEFAULT });
    schedulePaneWidthPersist(get);
  },
  setSelectedGitDiffFile: (target) => {
    set({ selectedGitDiffFile: target });
  },
  bumpGitStatusNonce: () => {
    set((s) => ({ gitStatusNonce: s.gitStatusNonce + 1 }));
  },

  adjustWidePanelPct: (deltaPx) => {
    // Divider sits LEFT of the right panel in the wide-panel split, so a drag
    // right (delta>0) shrinks the right pane — same sign flip as the editor
    // divider. In-memory only (no schedulePaneWidthPersist).
    const winWidth = typeof window !== "undefined" ? window.innerWidth : undefined;
    set({ widePanelPct: clampWidePanelPct(get().widePanelPct - deltaPx, winWidth) });
  },
  resetWidePanelPct: () => {
    set({ widePanelPct: WIDE_PANEL_PCT_DEFAULT });
  },

  setTabsFilePreviewPlacement: (placement, bucketKeyOverride) => {
    set((s) => {
      const pid = bucketKeyOverride ?? s.activeProjectId;
      const activeFile = pid ? s.ideActiveFileByProject[pid] ?? null : null;
      const openFiles = pid ? s.ideOpenFilesByProject[pid] ?? [] : [];
      const sid = s.activeSessionId;
      const planActive = !!(sid && s.planTabActiveBySession[sid]);
      if (placement === "sidebar") {
        return {
          tabsFilePreviewPlacement: "sidebar",
          // The sidebar placement IS the preview stage: open the right pane
          // on the files tab at preview width on EVERY switch — even before
          // any file is active — so the dual-column layout has room from the
          // first click instead of a squeezed 250px strip.
          rightOpen: true,
          rightPanelTab: "files" as const,
          normalRightWidth: s.isRightPreviewExpanded ? s.normalRightWidth : s.rightWidth,
          rightWidth: clampRightWidth(
            Math.max(s.previewRightWidth, 950),
            centerRightRowWidth(s.leftOpen, s.leftWidthPct),
          ),
          isRightPreviewExpanded: true,
          ...(activeFile ? { centerTabFocus: "chat" as const } : {}),
        };
      }
      const shrinkSidebar = s.isRightPreviewExpanded
        ? {
            rightWidth: s.normalRightWidth,
            isRightPreviewExpanded: false,
          }
        : {};
      if (placement === "center-split") {
        // Side-by-side in the center pane: chat stays visible on the left and
        // the editor occupies the right half whenever a file or plan is active.
        // If files are already open but activeFile was cleared, restore the
        // first open file so switching into split immediately shows the editor.
        const restoreFile = !activeFile && !planActive && openFiles.length > 0 ? openFiles[0] : null;
        return {
          tabsFilePreviewPlacement: "center-split",
          ...shrinkSidebar,
          centerTabFocus: "chat" as const,
          ...(pid && restoreFile
            ? { ideActiveFileByProject: { ...s.ideActiveFileByProject, [pid]: restoreFile } }
            : {}),
        };
      }
      return {
        tabsFilePreviewPlacement: "center",
        // Files open in the center now: the right pane no longer hosts the
        // preview stage, so shrink it back to its regular width — also
        // when no file happens to be active (e.g. all were closed).
        ...shrinkSidebar,
        ...(activeFile || planActive ? { centerTabFocus: "editor" as const } : {}),
      };
    });
    api.setting
      .set({ key: TABS_FILE_PREVIEW_PLACEMENT_SETTING_KEY, value: placement })
      .catch((err) => console.error("setting.set(tabsFilePreviewPlacement) failed:", err));
  },

  toggleTabsFilePreviewPlacement: () => {
    const cur = get().tabsFilePreviewPlacement;
    const next: TabsFilePreviewPlacement =
      cur === "center" ? "center-split" : cur === "center-split" ? "sidebar" : "center";
    get().setTabsFilePreviewPlacement(next);
  },

  setTabBarMultiRow: (on) => {
    set({ tabBarMultiRow: on });
    // Fire-and-forget — a failed write keeps the in-session choice.
    api.setting.set({ key: TAB_BAR_MULTI_ROW_SETTING_KEY, value: on ? "true" : "false" })
      .catch((err) => console.error("setting.set(tabBarMultiRow) failed:", err));
  },

  setFileTreeHidden: (hidden) => {
    set({ fileTreeHidden: hidden });
    // Fire-and-forget — a failed write keeps the in-session choice.
    api.setting.set({ key: FILE_TREE_HIDDEN_SETTING_KEY, value: hidden ? "true" : "false" })
      .catch((err) => console.error("setting.set(fileTreeHidden) failed:", err));
  },

  toggleFileTreeHidden: () => {
    get().setFileTreeHidden(!get().fileTreeHidden);
  },

  setInlineFileMention: (on) => {
    set({ inlineFileMention: on });
    // Fire-and-forget — a failed write keeps the in-session choice.
    api.setting.set({ key: INLINE_FILE_MENTION_SETTING_KEY, value: on ? "true" : "false" })
      .catch((err) => console.error("setting.set(inlineFileMention) failed:", err));
  },

  setPastePlainText: (on) => {
    set({ pastePlainText: on });
    // Fire-and-forget — a failed write keeps the in-session choice.
    api.setting.set({ key: PASTE_PLAIN_TEXT_SETTING_KEY, value: on ? "true" : "false" })
      .catch((err) => console.error("setting.set(pastePlainText) failed:", err));
  },

  setQuickRepliesConfig: (config) => {
    set({ quickRepliesConfig: config });
    api.setting.set({ key: UI_QUICK_REPLIES_SETTING_KEY, value: JSON.stringify(config) })
      .catch((err) => console.error("setting.set(quickRepliesConfig) failed:", err));
  },

  setLeftBarMode: async (mode) => {
    set({ leftBarMode: mode });
    // Entering the stream with a warm-but-dirty cache should show fresh
    // data; entering with a clean cache is instant.
    if (mode === "stream") set({ streamDirty: true });
    try {
      await api.setting.set({ key: LEFTBAR_MODE_SETTING_KEY, value: mode });
    } catch (err) {
      console.error("setting.set(leftBarMode) failed:", err);
    }
  },

  setThemeStyle: (style) => {
    set({ themeStyle: style });
    // Fire-and-forget — a failed write keeps the in-session choice (same
    // pattern as setTabBarMultiRow). The <html>.sketch class reacts via
    // useThemeStyle (lib/appearance.ts), which also refreshes the
    // localStorage cache the boot FOUC guard reads.
    api.setting.set({ key: THEME_STYLE_SETTING_KEY, value: style })
      .catch((err) => console.error("setting.set(themeStyle) failed:", err));
  },

  setSketchPalette: (palette) => {
    set({ sketchPalette: palette });
    api.setting.set({ key: SKETCH_PALETTE_SETTING_KEY, value: palette })
      .catch((err) => console.error("setting.set(sketchPalette) failed:", err));
  },

  setUiFontFamily: (family) => {
    const clean = sanitizeFontFamily(family);
    set({ uiFontFamily: clean });
    // Fire-and-forget like setThemeStyle — a failed write keeps the
    // in-session choice. The <html> `--app-font` var reacts via
    // useChatAppearance (lib/appearance.ts), which also refreshes the
    // localStorage cache the boot FOUC guard reads.
    api.setting.set({ key: UI_FONT_FAMILY_SETTING_KEY, value: clean })
      .catch((err) => console.error("setting.set(uiFontFamily) failed:", err));
  },

  setStreamScope: (scope) => {
    // Dirty, not just a value swap: the cached pages were fetched under the
    // OLD scope — the view must refetch its first page so the list AND the
    // bottom "显示更多" count (hasMore/total are scope-filtered server-side)
    // follow the switched-to project.
    set({ streamScope: scope, streamDirty: true });
    // setting.set only accepts strings — the unfiltered "全部项目" state is
    // encoded as the empty string (mirror of the hydration rule in init).
    // Fire-and-forget: a failed write just means the next visit falls back
    // to the unfiltered view.
    api.setting
      .set({ key: UI_STREAM_SCOPE_SETTING_KEY, value: scope ?? "" })
      .catch((err) => console.error("setting.set(streamScope) failed:", err));
  },

  recordStreamRecentProject: (projectId) => {
    const prev = get().streamRecentProjectIds;
    const next = promoteRecentProjectId(prev, projectId);
    if (next === prev) return;
    set({ streamRecentProjectIds: next });
    api.setting
      .set({
        key: UI_STREAM_RECENT_PROJECTS_SETTING_KEY,
        value: JSON.stringify(next),
      })
      .catch((err) => console.error("setting.set(ui.streamRecentProjects) failed:", err));
  },

  toggleStreamProjectCollapsed: (projectId) => {
    set((s) => ({
      streamCollapsedProjects: {
        ...s.streamCollapsedProjects,
        [projectId]: !s.streamCollapsedProjects[projectId],
      },
    }));
    persistLeftbarExpansion(get);
  },

  setStreamProjectCollapsed: (projectId, collapsed) => {
    const cur = !!get().streamCollapsedProjects[projectId];
    if (cur === collapsed) return;
    set((s) => {
      if (collapsed) {
        return {
          streamCollapsedProjects: { ...s.streamCollapsedProjects, [projectId]: true },
        };
      }
      const next = { ...s.streamCollapsedProjects };
      delete next[projectId];
      return { streamCollapsedProjects: next };
    });
    persistLeftbarExpansion(get);
  },

  loadStreamSessions: async (reset) => {
    const s = get();
    if (!reset && s.streamSessions.length > 0 && !s.streamDirty) return;
    const seq = ++streamFetchSeq;
    const mutateGen = streamMutateSeq;
    try {
      const res = await api.session.listAll({
        offset: 0,
        limit: STREAM_PAGE_SIZE,
        ...streamScopeQuery(s.streamScope, s.projects),
      });
      // Superseded by a newer fetch (scope flipped / re-dirty mid-flight):
      // the newer response owns the cache.
      if (seq !== streamFetchSeq) return;
      // A membership mutation raced the fetch (e.g. the user deleted a
      // second session while this snapshot was in flight): its in-place
      // patch already fixed the cache — discarding is the only way to keep
      // this PRE-mutation snapshot from resurrecting the row. The dirty
      // flag survives, so the next flip (or view re-entry) refetches.
      if (mutateGen !== streamMutateSeq) return;
      set((st) => ({
        streamSessions: preserveSessionDetails(st.streamSessions, res.sessions, st.sessionDetailLoadedBySession),
        streamHasMore: res.hasMore,
        streamTotal: res.total,
        streamDirty: false,
      }));
    } catch (err) {
      console.error("session.listAll failed:", err);
    }
  },

  loadMoreStreamSessions: async () => {
    const s = get();
    if (!s.streamHasMore) return;
    const seq = ++streamFetchSeq;
    try {
      const res = await api.session.listAll({
        offset: s.streamSessions.length,
        limit: STREAM_PAGE_SIZE,
        ...streamScopeQuery(s.streamScope, s.projects),
      });
      if (seq !== streamFetchSeq) return;
      set((st) => ({
        streamSessions: [...st.streamSessions, ...res.sessions],
        streamHasMore: res.hasMore,
        streamTotal: res.total,
      }));
    } catch (err) {
      console.error("session.listAll(more) failed:", err);
    }
  },

  ensureWorktreeInfo: async (repoPath) => {
    const s = get();
    const version = s.gitChangeVersionByRepo[repoPath] ?? 0;
    const cached = s.worktreeInfoByRepo[repoPath];
    if (cached && cached.version === version) return;
    const key = `${repoPath}\0${version}`;
    const existing = inFlightWorktreeInfo.get(key);
    if (existing) return existing;
    const task = (async () => {
      try {
        const { worktrees } = await api.git.worktreeList({ repoPath });
        // Re-check under the set: a git event may have bumped the version
        // mid-flight; storing the OLD version would pin a stale entry only
        // until the next ensure — harmless either way.
        set((st) => ({
          worktreeInfoByRepo: { ...st.worktreeInfoByRepo, [repoPath]: { version, worktrees } },
        }));
      } catch (err) {
        console.error("git.worktreeList(ensure) failed:", err);
      }
    })();
    const tracked = task.finally(() => {
      if (inFlightWorktreeInfo.get(key) === tracked) {
        inFlightWorktreeInfo.delete(key);
      }
    });
    inFlightWorktreeInfo.set(key, tracked);
    return tracked;
  },

  /** Direct focus switch for the unified center tab bar (tabs displayMode).
   *  See the `centerTabFocus` field doc — natural actions flip it too. */
  setCenterTabFocus: (focus) => {
    set({ centerTabFocus: focus });
  },

  /** Update the UI language. Same immediate-flip + fire-and-forget-persist
   *  pattern as setTabBarMultiRow. Also mirrors the choice onto
   *  <html lang> so assistive tech + font selection follow the UI language. */
  setLocale: async (locale) => {
    set({ locale });
    document.documentElement.lang = locale === "en" ? "en" : "zh-CN";
    try {
      await api.setting.set({ key: UI_LOCALE_SETTING_KEY, value: locale });
    } catch (err) {
      console.error("setting.set(locale) failed:", err);
    }
  },

  /** Update the session auto-archive rules. Same immediate-flip +
   *  fire-and-forget-persist pattern as setTabBarMultiRow; the main-process
   *  AutoArchiver re-reads the key on its next tick. */
  setAutoArchiveConfig: async (config) => {
    set({ autoArchiveConfig: config });
    try {
      await api.setting.set({ key: AUTO_ARCHIVE_SETTING_KEY, value: JSON.stringify(config) });
    } catch (err) {
      console.error("setting.set(autoArchive) failed:", err);
    }
  },

  /** Update the chat density. Same immediate-flip + fire-and-forget-persist
   *  pattern as setTabBarMultiRow; the CSS vars are re-applied reactively by
   *  useChatAppearance subscribing to `chatDensity`. */
  setChatDensity: async (mode) => {
    set({ chatDensity: mode });
    try {
      await api.setting.set({ key: UI_CHAT_DENSITY_SETTING_KEY, value: mode });
    } catch (err) {
      console.error("setting.set(chatDensity) failed:", err);
    }
  },

  /** Toggle the left-bar project view between flat and grouped. Same
   *  immediate-flip + fire-and-forget-persist pattern as setTabBarMultiRow. */
  setProjectView: async (mode) => {
    set({ projectView: mode });
    try {
      await api.setting.set({ key: UI_PROJECT_VIEW_SETTING_KEY, value: mode });
    } catch (err) {
      console.error("setting.set(projectView) failed:", err);
    }
  },

  /** Write the current groupMeta to the settings blob (fire-and-forget). */
  persistGroupMeta: (meta) => {
    try {
      void api.setting.set({
        key: UI_PROJECT_GROUPS_SETTING_KEY,
        value: JSON.stringify(meta),
      });
    } catch (err) {
      console.error("setting.set(projectGroups) failed:", err);
    }
  },

  /** Set a group's color. `rgb` is a "R G B" triplet or null (default). */
  setGroupColor: (name, rgb) => {
    const meta = get().groupMeta;
    const next: ProjectGroupsMeta = {
      ...meta,
      [name]: { ...meta[name], color: rgb },
    };
    set({ groupMeta: next });
    get().persistGroupMeta(next);
  },

  /** Set / clear a project's avatar color override. State flips immediately;
    * the settings write is fire-and-forget (a failed write costs at most a
    * reverted color on next launch — same trade as worktreeNames). */
  setProjectColor: (id, hex) => {
    const next = { ...get().projectColors };
    if (hex) next[id] = hex;
    else delete next[id];
    set({ projectColors: next });
    api.setting
      .set({ key: PROJECT_COLORS_SETTING_KEY, value: JSON.stringify(next) })
      .catch((err: unknown) => console.error("setting.set(projectColors) failed:", err));
  },

  /** Persist a new group order. `orderedNames` is the full group-name list in
   *  the desired order; index becomes each group's `order`. */
  setGroupOrder: (orderedNames) => {
    const meta = get().groupMeta;
    const next: ProjectGroupsMeta = { ...meta };
    orderedNames.forEach((name, i) => {
      next[name] = { ...next[name], order: i };
    });
    set({ groupMeta: next });
    get().persistGroupMeta(next);
  },

  /** Migrate a group's metadata when it's renamed (color + order follow). */
  renameGroupMeta: (oldName, newName) => {
    const meta = get().groupMeta;
    if (!meta[oldName]) return;
    const { [oldName]: entry, ...rest } = meta;
    const next: ProjectGroupsMeta = { ...rest, [newName]: entry };
    set({ groupMeta: next });
    get().persistGroupMeta(next);
  },

  /** Assign a project to a group (left-bar "grouped" view). Pass null to
   *  remove it. The returned project replaces the stale copy in state. */
  setProjectGroup: async (id, group) => {
    const { project } = await api.project.setGroup({ id, group });
    set((s) => ({ projects: s.projects.map((p) => (p.id === id ? project : p)) }));
  },

  /** Rename a project (display-only). The returned project replaces the
   *  stale copy in state — every consumer (left bar, archive bin, settings
   *  project pickers) reads the same `projects` array and follows along. */
  renameProject: async (id, name) => {
    const { project } = await api.project.rename({ id, name });
    set((s) => ({ projects: s.projects.map((p) => (p.id === id ? project : p)) }));
  },

  /** Pin/unpin a project. The row's POSITION changes (pinned section vs
   *  flat list / group), and the authoritative ordering lives in the DB's
   *  list query — rather than hand-maintaining that order in the renderer,
   *  refetch the whole (small) list after the write. */
  setProjectPinned: async (id, pinned) => {
    await api.project.setPinned({ id, pinned });
    const { projects } = await api.project.list();
    set({ projects });
  },

  /** Persist a drag-to-reorder. The renderer sends the full ordered id list
   *  (across the current view); here we optimistically reorder the in-memory
   *  `projects` array to match (keeping each project object reference stable
   *  so consumers keyed on identity don't re-render), then fire-and-forget
   *  the DB write. Projects not present in `orderedIds` (e.g. archived rows
   *  filtered out of the drag view) keep their relative position at the end. */
  reorderProjects: async (orderedIds) => {
    set((s) => {
      const byId = new Map(s.projects.map((p) => [p.id, p]));
      const next: Project[] = [];
      const seen = new Set<string>();
      for (const id of orderedIds) {
        const p = byId.get(id);
        if (p && !seen.has(id)) {
          next.push(p);
          seen.add(id);
        }
      }
      // Append any projects not in orderedIds (archived / filtered out) so
      // they aren't dropped from state.
      for (const p of s.projects) {
        if (!seen.has(p.id)) next.push(p);
      }
      return { projects: next };
    });
    try {
      await api.project.reorder({ orderedIds });
    } catch (err) {
      console.error("project.reorder failed:", err);
    }
  },

  setChatFontSize: async (px) => {
    const clamped = clampFontSize(px);
    set({ chatFontSize: clamped });
    try {
      await api.setting.set({
        key: UI_CHAT_FONT_SIZE_SETTING_KEY,
        value: String(clamped),
      });
    } catch (err) {
      console.error("setting.set(chatFontSize) failed:", err);
    }
  },

  setRightPanelFontSize: async (px) => {
    const clamped = clampRightPanelFontSize(px);
    set({ rightPanelFontSize: clamped });
    try {
      await api.setting.set({
        key: UI_RIGHT_PANEL_FONT_SIZE_SETTING_KEY,
        value: String(clamped),
      });
    } catch (err) {
      console.error("setting.set(rightPanelFontSize) failed:", err);
    }
  },

  setPasteTagThresholdChars: async (n) => {
    const clamped = clampPasteTagThresholdChars(n);
    set({ pasteTagThresholdChars: clamped });
    try {
      await api.setting.set({
        key: UI_PASTE_TAG_THRESHOLD_CHARS_SETTING_KEY,
        value: String(clamped),
      });
    } catch (err) {
      console.error("setting.set(pasteTagThresholdChars) failed:", err);
    }
  },

  setVoiceLang: async (lang) => {
    set({ voiceLang: lang });
    try {
      await api.setting.set({ key: UI_VOICE_LANG_SETTING_KEY, value: lang });
    } catch (err) {
      console.error("setting.set(voiceLang) failed:", err);
    }
  },

  setVoiceEngine: async (engine) => {
    set({ voiceEngine: engine });
    try {
      await api.setting.set({ key: UI_VOICE_ENGINE_SETTING_KEY, value: engine });
    } catch (err) {
      console.error("setting.set(voiceEngine) failed:", err);
    }
  },

  setVoiceMicPermission: async (perm) => {
    set({ voiceMicPermission: perm });
    try {
      await api.setting.set({ key: UI_VOICE_MIC_PERMISSION_SETTING_KEY, value: perm });
    } catch (err) {
      console.error("setting.set(voiceMicPermission) failed:", err);
    }
  },

  setVoiceModelDir: async (dir) => {
    set({ voiceModelDir: dir });
    try {
      await api.setting.set({ key: UI_VOICE_MODEL_DIR_SETTING_KEY, value: dir });
    } catch (err) {
      console.error("setting.set(voiceModelDir) failed:", err);
    }
    // The model root moved — the downloaded set (and thus readiness) may have
    // changed with it (the new dir can already contain catalog models).
    void get().refreshVoiceModelStatus();
  },

  refreshVoiceModelStatus: async () => {
    // offline voice input removed
    set({ voiceModelReady: false });
  },

  setUserMessageColor: async (rgb) => {
    // null or malformed → treat as "use theme default" and clear any stored
    // value so the default re-asserts cleanly on reload.
    const safe = rgb && RGB_TRIPLET_RE.test(rgb) ? rgb : null;
    set({ userMessageColor: safe });
    try {
      await api.setting.set({
        key: UI_USER_MSG_COLOR_SETTING_KEY,
        value: safe ?? "",
      });
    } catch (err) {
      console.error("setting.set(userMessageColor) failed:", err);
    }
  },

  setAccentColor: async (rgb) => {
    // Same normalization as setUserMessageColor: null or malformed → clear
    // the override so the per-theme --accent default re-asserts.
    const safe = rgb && RGB_TRIPLET_RE.test(rgb) ? rgb : null;
    set({ accentColor: safe });
    try {
      await api.setting.set({
        key: UI_ACCENT_COLOR_SETTING_KEY,
        value: safe ?? "",
      });
    } catch (err) {
      console.error("setting.set(accentColor) failed:", err);
    }
  },

  setEditorTheme: async (mode, id) => {
    // Optimistic: the new choice is in the store immediately so mounted
    // editors re-theme live; the DB write is fire-and-forget like the other
    // appearance setters.
    const next = { ...get().editorTheme, [mode]: id };
    const serialized = JSON.stringify(next);
    lastRawEditorThemeSetting = serialized;
    set({ editorTheme: next });
    try {
      await api.setting.set({
        key: UI_EDITOR_THEME_SETTING_KEY,
        value: serialized,
      });
    } catch (err) {
      console.error("setting.set(editorTheme) failed:", err);
    }
  },

  setTerminalTheme: async (id) => {
    set({ terminalTheme: id });
    try {
      await api.setting.set({
        key: UI_TERMINAL_THEME_SETTING_KEY,
        value: id,
      });
    } catch (err) {
      console.error("setting.set(terminalTheme) failed:", err);
    }
  },

  reloadPluginApps: async () => {
    if (!isElectron) return;
    try {
      const [{ plugins, devFolders }, contribs] = await Promise.all([
        api.pluginApps.list(),
        api.pluginApps.getDataContributions(),
      ]);
      setPluginEditorThemes(contribs.editorThemes);
      setPluginTerminalThemes(contribs.terminalThemes);
      setPluginSyntaxes(contribs.syntaxes);

      const enabledPanelTabKeys = new Set<string>();
      const allEnabledPanelKeys: string[] = [];
      for (const p of plugins) {
        if (!p.enabled) continue;
        for (const panel of p.panels) {
          const tk = makePluginPanelTabKey(p.key, panel.id);
          allEnabledPanelKeys.push(tk);
          if (panel.allowMainTab) {
            enabledPanelTabKeys.add(tk);
          }
        }
      }

      set((s) => {
        const nextOpenTabs = s.openPluginPanelTabs.filter((k) => enabledPanelTabKeys.has(k));
        const nextActiveTab =
          s.activePluginPanelTab && enabledPanelTabKeys.has(s.activePluginPanelTab)
            ? s.activePluginPanelTab
            : null;
        const nextSidebarPanelKeys = allEnabledPanelKeys.filter((k) => !nextOpenTabs.includes(k));
        const nextRightPanelKey =
          s.activeRightPluginPanelKey && nextSidebarPanelKeys.includes(s.activeRightPluginPanelKey)
            ? s.activeRightPluginPanelKey
            : (nextSidebarPanelKeys[0] ?? null);
        // If the right sidebar was showing "plugins" and no enabled sidebar plugin panels
        // remain, fall back cleanly to "files" instead of showing an empty shell.
        const nextRightTab =
          s.rightPanelTab === "plugins" && nextSidebarPanelKeys.length === 0
            ? "files"
            : s.rightPanelTab;
        // Re-parse persisted editorTheme now that dynamic plugin themes are registered
        const nextEditorTheme =
          lastRawEditorThemeSetting != null
            ? parseEditorThemeChoice(lastRawEditorThemeSetting)
            : s.editorTheme;
        return {
          pluginApps: plugins,
          pluginAppDevFolders: devFolders,
          pluginAppsRevision: s.pluginAppsRevision + 1,
          openPluginPanelTabs: nextOpenTabs,
          activePluginPanelTab: nextActiveTab,
          activeRightPluginPanelKey: nextRightPanelKey,
          rightPanelTab: nextRightTab,
          editorTheme: nextEditorTheme,
        };
      });
    } catch (err) {
      console.error("reloadPluginApps failed:", err);
    }
  },

  clearPluginAppLogs: (pluginKey) => {
    set((s) => {
      const next = { ...s.pluginAppLogsByKey };
      delete next[pluginKey];
      return { pluginAppLogsByKey: next };
    });
  },

  openPluginPanelTab: (pluginKey, panelId) => {
    const tabKey = makePluginPanelTabKey(pluginKey, panelId);
    set((s) => {
      const open = s.openPluginPanelTabs.includes(tabKey)
        ? s.openPluginPanelTabs
        : [...s.openPluginPanelTabs, tabKey];
      const activeSess = s.activeSessionId;
      const nextPlanActive = activeSess
        ? { ...s.planTabActiveBySession, [activeSess]: false }
        : s.planTabActiveBySession;
      const rightPatch = resolveSidebarRightPanelAfterMovingToMain(s, open, tabKey);
      return {
        openPluginPanelTabs: open,
        activePluginPanelTab: tabKey,
        planTabActiveBySession: nextPlanActive,
        widePanelOpen: false,
        ...rightPatch,
        ...(s.tabsFilePreviewPlacement !== "center-split"
          ? { centerTabFocus: "editor" as const }
          : {}),
      };
    });
  },

  closePluginPanelTab: (tabKey) => {
    const cur = get();
    const wasOpen = cur.openPluginPanelTabs.includes(tabKey);
    const nextPlacements =
      wasOpen && cur.pluginPanelPlacementOverrides[tabKey] !== "sidebar"
        ? { ...cur.pluginPanelPlacementOverrides, [tabKey]: "sidebar" as const }
        : null;
    set((s) => {
      const nextOpen = s.openPluginPanelTabs.filter((k) => k !== tabKey);
      const wasActive = s.activePluginPanelTab === tabKey;
      const nextActive = wasActive ? (nextOpen[nextOpen.length - 1] ?? null) : s.activePluginPanelTab;
      const pid = s.activeProjectId;
      const hasFile = pid ? Boolean(s.ideActiveFileByProject[pid]) : false;
      const hasPlan = s.activeSessionId ? Boolean(s.planTabActiveBySession[s.activeSessionId]) : false;
      return {
        openPluginPanelTabs: nextOpen,
        activePluginPanelTab: nextActive,
        ...(nextPlacements ? { pluginPanelPlacementOverrides: nextPlacements } : {}),
        ...(wasActive && !nextActive && !hasFile && !hasPlan
          ? { centerTabFocus: "chat" as const }
          : {}),
      };
    });
    if (nextPlacements) {
      persistPluginPanelPlacements(nextPlacements);
    }
  },

  setActivePluginPanelTab: (tabKey) => {
    set((s) => {
      if (tabKey === null) {
        return { activePluginPanelTab: null };
      }
      const parsed = parsePluginPanelTabKey(tabKey);
      if (!parsed) return {};
      const open = s.openPluginPanelTabs.includes(tabKey)
        ? s.openPluginPanelTabs
        : [...s.openPluginPanelTabs, tabKey];
      const activeSess = s.activeSessionId;
      const nextPlanActive = activeSess
        ? { ...s.planTabActiveBySession, [activeSess]: false }
        : s.planTabActiveBySession;
      const rightPatch = resolveSidebarRightPanelAfterMovingToMain(s, open, tabKey);
      return {
        openPluginPanelTabs: open,
        activePluginPanelTab: tabKey,
        planTabActiveBySession: nextPlanActive,
        widePanelOpen: false,
        ...rightPatch,
        ...(s.tabsFilePreviewPlacement !== "center-split"
          ? { centerTabFocus: "editor" as const }
          : {}),
      };
    });
  },

  selectRightPluginPanel: (tabKey) => {
    set((s) => {
      const sid = s.activeSessionId;
      const curSessTabs = sid ? s.sessionRightTabsBySession[sid] : undefined;
      const nextSessMap =
        sid && curSessTabs && curSessTabs.active !== null
          ? {
              ...s.sessionRightTabsBySession,
              [sid]: { ...curSessTabs, active: null },
            }
          : s.sessionRightTabsBySession;
      return {
        rightOpen: true,
        rightPanelTab: "plugins",
        activeRightPluginPanelKey: tabKey,
        sessionRightTabsBySession: nextSessMap,
      };
    });
  },

  setPluginPanelPlacement: (tabKey, placement) => {
    const prev = get().pluginPanelPlacementOverrides;
    if (prev[tabKey] === placement) return;
    const next = { ...prev, [tabKey]: placement };
    set({ pluginPanelPlacementOverrides: next });
    persistPluginPanelPlacements(next);
  },

  updateRightPanelRailConfig: (patch) => {
    const prev = get().rightPanelRailConfig;
    const next: RightPanelRailConfig =
      typeof patch === "function" ? patch(prev) : { ...prev, ...patch };
    set({ rightPanelRailConfig: next });
    void api.setting
      .set({
        key: UI_RIGHT_PANEL_RAIL_CONFIG_SETTING_KEY,
        value: JSON.stringify(next),
      })
      .catch((err) => {
        console.error("persist ui.rightPanelRailConfig failed:", err);
      });
  },

  resetRightPanelRailConfig: () => {
    set({ rightPanelRailConfig: DEFAULT_RIGHT_PANEL_RAIL_CONFIG });
    void api.setting
      .set({
        key: UI_RIGHT_PANEL_RAIL_CONFIG_SETTING_KEY,
        value: JSON.stringify(DEFAULT_RIGHT_PANEL_RAIL_CONFIG),
      })
      .catch((err) => {
        console.error("reset ui.rightPanelRailConfig failed:", err);
      });
  },

  /** Bind (or rebind) a keyboard shortcut. Optimistic: the in-memory override
   *  map flips immediately so the next keydown uses the new chord; the DB
   *  write is fire-and-forget. Passing `null` removes the override for
   *  `commandId`, so the command falls back to its compiled-in default
   *  (or to "no binding" if it has none). The whole override map is serialized
   *  as one JSON blob — only user-changed entries are stored, defaults live
   *  in code. */
  setShortcutOverride: (commandId, accel) => {
    const next = { ...get().shortcutOverrides };
    if (accel) next[commandId] = accel;
    else delete next[commandId];
    set({ shortcutOverrides: next });
    try {
      void api.setting.set({
        key: UI_SHORTCUTS_SETTING_KEY,
        value: JSON.stringify(next),
      });
    } catch (err) {
      console.error("setting.set(shortcuts) failed:", err);
    }
  },

  /** Clear all shortcut overrides, restoring every default binding. The
   *  in-memory map empties immediately; the DB write persists an empty blob. */
  resetAllShortcuts: () => {
    set({ shortcutOverrides: {} });
    try {
      void api.setting.set({
        key: UI_SHORTCUTS_SETTING_KEY,
        value: "{}",
      });
    } catch (err) {
      console.error("setting.set(shortcuts reset) failed:", err);
    }
  },

  /** Bind (or rebind) a mouse gesture. Optimistic like setShortcutOverride:
   *  the in-memory override flips immediately so the next stroke uses it;
   *  the DB write is fire-and-forget. `null` removes the override, falling
   *  back to the compiled-in default (or to "no gesture"). */
  setGestureOverride: (commandId, seq) => {
    const cur = get().gestureSettings;
    const overrides = { ...cur.overrides };
    if (seq && seq.length > 0) overrides[commandId] = seq;
    else delete overrides[commandId];
    const next = { ...cur, overrides };
    set({ gestureSettings: next });
    try {
      void api.setting.set({
        key: UI_GESTURES_SETTING_KEY,
        value: JSON.stringify(next),
      });
    } catch (err) {
      console.error("setting.set(gestures) failed:", err);
    }
  },

  setGestureEnabled: (enabled) => {
    const next = { ...get().gestureSettings, enabled };
    set({ gestureSettings: next });
    try {
      void api.setting.set({
        key: UI_GESTURES_SETTING_KEY,
        value: JSON.stringify(next),
      });
    } catch (err) {
      console.error("setting.set(gestures enabled) failed:", err);
    }
  },

  setGestureTrigger: (trigger) => {
    const next = { ...get().gestureSettings, trigger };
    set({ gestureSettings: next });
    try {
      void api.setting.set({
        key: UI_GESTURES_SETTING_KEY,
        value: JSON.stringify(next),
      });
    } catch (err) {
      console.error("setting.set(gestures trigger) failed:", err);
    }
  },

  /** Clear all gesture overrides, restoring the compiled-in defaults. */
  resetAllGestures: () => {
    const next = { ...get().gestureSettings, overrides: {} };
    set({ gestureSettings: next });
    try {
      void api.setting.set({
        key: UI_GESTURES_SETTING_KEY,
        value: JSON.stringify(next),
      });
    } catch (err) {
      console.error("setting.set(gestures reset) failed:", err);
    }
  },

  /** Toggle the "recording a gesture" sentinel (holds the target commandId). */
  setGestureRecording: (commandId) => {
    set({ gestureRecording: commandId });
  },

  /** Toggle the "recording a chord" sentinel. The global keydown listener
   *  suppresses dispatch while this is true so a captured chord doesn't
   *  also fire the command it's being assigned to. Not persisted. */
  setShortcutRecording: (recording) => {
    set({ shortcutRecording: recording });
  },

  /** Persist the active session's permission mode. The local slot is updated
   *  immediately so the chip reflects the change without a round-trip; the
   *  DB write is fire-and-forget — if it fails, the next `selectSession`
   *  (or app restart) will re-hydrate from the row. */
  setPermissionMode: (mode) => {
    const sessionId = get().activeSessionId;
    set((s) => {
      const nextPrePlan = sessionId && s.prePlanPermissionModeBySession[sessionId]
        ? { ...s.prePlanPermissionModeBySession }
        : s.prePlanPermissionModeBySession;
      if (sessionId && nextPrePlan[sessionId]) {
        delete nextPrePlan[sessionId];
      }
      return {
        permissionMode: mode,
        prePlanPermissionModeBySession: nextPrePlan,
        // Refresh the per-provider memory so the pick survives a provider
        // switch (setProvider restores it) and an app restart. Merged, not
        // snapshotted raw: the slots may carry a visited row's unselected
        // binding, which must not downgrade the remembered one.
        lastModelByProvider: {
          ...s.lastModelByProvider,
          [s.providerId]: mergeRememberedEntry(s.lastModelByProvider[s.providerId], {
            model: s.model,
            customModelId: s.customModelId,
            permissionMode: mode,
          }),
        },
      };
    });
    if (sessionId) {
      void api.session.updateSettings({ sessionId, permissionMode: mode }).catch((err) => {
        console.error("updateSettings(permissionMode) failed:", err);
      });
    }
    persistComposerSelection(get());
  },

  setEnvChoice: (choice) => {
    set({ envChoice: choice });
    const g = get();
    const sessionId = g.activeSessionId;
    const active = sessionId
      ? findSession(g.sessionsByProject, g.archivedSessionsByProject, g.pinnedSessions, g.streamSessions, sessionId)
      : undefined;
    // Any UN-MATERIALIZED session in the foreground (local OR worktree
    // intent — it still has no git footprint) → the choice edits THAT
    // session's environment, both directions. This is what makes the chip
    // read as "this thread's environment" until the first turn locks it.
    if (active && !active.worktreePath) {
      const envMode = choice === "local" ? ("local" as const) : ("worktree" as const);
      // null on the local flip clears any stale form intent on the row.
      const wtStyle =
        choice === "wt-branch" ? ("branch" as const) : choice === "wt-detached" ? ("detached" as const) : null;
      void api.session
        .updateSettings({ sessionId: active.id, envMode, wtStyle })
        .catch((err) => {
          console.error("updateSettings(envMode) failed:", err);
        });
      // Patch the cached row so the chip reflects it locally without
      // waiting for the session.changed round-trip.
      set((s) => ({
        sessionsByProject: patchSessionInCache(s.sessionsByProject, active.projectId, active.id, {
          envMode,
          wtStyle,
        }),
      }));
      return;
    }
    // No session in the foreground (empty state) — or the session is already
    // materialized (locked; the UI disables switching): fall through to the
    // persisted DEFAULT for new sessions. Stored as the EnvChoice string;
    // hydration only accepts those strings (see init).
    void api.setting
      .set({ key: SESSION_WORKTREE_DEFAULT_SETTING_KEY, value: choice })
      .catch((err) => {
        console.error("setting.set(worktreeDefault) failed:", err);
      });
  },

  /** Persist the active session's model. See `setPermissionMode` for the
   *  optimistic-local / fire-and-forget pattern. */
  setModel: (model) => {
    const sessionId = get().activeSessionId;
    set((s) => {
      // Switching models can invalidate the effort slot on OpenAI-protocol
      // custom endpoints (the level list is model-scoped) — coerce with the
      // INCOMING binding so the chip never shows (nor sends) a level the new
      // model doesn't accept. See coerceSlotsForProvider.
      // Pi/Codex have no custom-config concept — their picks ride THIS action
      // (ModelDropdown's builtin branches), so a customModelId left over from
      // a Claude custom pick is stripped here; otherwise the effort chip keeps
      // resolving Claude's ladder for a pi session.
      const customModelId = sanitizeBinding(s, s.providerId, s.customModelId);
      const coerced = coerceSlotsForProvider(
        {
          ...s,
          antigravityModelVariants:
            s.providerId === "antigravity-acp"
              ? resolveAntigravityVariantsForAccount(
                  s,
                  resolveSessionAntigravityAccountId(s, sessionId),
                )
              : s.antigravityModelVariants,
        },
        s.providerId,
        {
          customModelId,
          model,
        },
      );
      const prevRemembered = s.lastModelByProvider[s.providerId];
      const shouldUpdateEffort = coerced.effort !== s.effort || prevRemembered?.effort === undefined;
      return {
        model,
        customModelId,
        ...coerced,
        lastModelByProvider: {
          ...s.lastModelByProvider,
          [s.providerId]: mergeRememberedEntry(prevRemembered, {
            model,
            customModelId,
            ...(shouldUpdateEffort ? { effort: coerced.effort } : {}),
          }),
        },
      };
    });
    if (sessionId) {
      // effort rides along so a coerced slot (invalid for the new model) is
      // corrected in the session row too, not just the view.
      const { effort } = get();
      void api.session.updateSettings({ sessionId, model, effort }).catch((err) => {
        console.error("updateSettings(model) failed:", err);
      });
    }
    // Remember the pick as the next-session default (restored at boot).
    persistComposerSelection(get());
  },
  /** Persist the active session's reasoning effort. See `setPermissionMode`
   *  for the pattern. */
  setEffort: (effort) => {
    const sessionId = get().activeSessionId;
    set((s) => ({
      effort,
      // Refresh the per-provider memory so the pick survives a provider
      // switch (setProvider restores it) and an app restart. Merged: the
      // slots' binding may be a visited row's "default" — never downgrade.
      lastModelByProvider: {
        ...s.lastModelByProvider,
        [s.providerId]: mergeRememberedEntry(s.lastModelByProvider[s.providerId], {
          model: s.model,
          customModelId: s.customModelId,
          effort,
        }),
      },
    }));
    if (sessionId) {
      void api.session.updateSettings({ sessionId, effort }).catch((err) => {
        console.error("updateSettings(effort) failed:", err);
      });
    }
    persistComposerSelection(get());
  },

  /** Pick a built-in model or one of a custom-config's models. Both
   *  `customModelId` and `model` (the model id) are part of the session's
   *  persisted config, so a single updateSettings patch covers the change.
   *  For Claude custom configs, choosing a model also activates and syncs
   *  its owning provider as the active Claude provider. */
  setCustomModel: (id, modelArg, roleArg) => {
    const MENU_ROLES: readonly ClaudeMenuRoleKey[] = ["sonnet", "opus", "fable", "haiku"];
    const inferRole = (cfg: CustomModelPublic | undefined, modelId: string): ClaudeMenuRoleKey | null => {
      if (!cfg?.tierModels || !modelId || modelId === "default") return null;
      return MENU_ROLES.find((r) => {
        const raw = cfg.tierModels?.[r];
        return raw ? raw.replace(/(\[1m\])+$/i, "").trim() === modelId : false;
      }) ?? null;
    };

    set((s) => {
      const isCliVirtual = id === CLAUDE_CLI_CONFIG_ID;
      const cfg = id && !isCliVirtual ? s.customModels.find((m) => m.id === id) : undefined;
      let nextModel: string;
      if (!id) {
        nextModel = "default";
      } else if (modelArg) {
        nextModel = modelArg;
      } else if (isCliVirtual) {
        nextModel =
          s.claudeCliConfig?.defaultModel ??
          s.claudeCliConfig?.models[0]?.id ??
          CLAUDE_CLI_DEFAULT_MODEL;
      } else {
        const preferred = cfg?.tierModels?.defaultModel?.trim();
        const validPreferred = preferred && cfg?.models.some((m) => m.id === preferred) ? preferred : undefined;
        nextModel = validPreferred ?? cfg?.models.find((m) => m.id.trim())?.id ?? "default";
      }
      const nextRole: ClaudeMenuRoleKey | null = !id || isCliVirtual
        ? null
        : roleArg !== undefined
          ? roleArg
          : inferRole(cfg, nextModel);
      const coerced = coerceSlotsForProvider(
        s,
        s.providerId,
        {
          customModelId: id,
          model: nextModel,
        },
      );
      const prevRemembered = s.lastModelByProvider[s.providerId];
      const shouldUpdateEffort = coerced.effort !== s.effort || prevRemembered?.effort === undefined;
      return {
        customModelId: id,
        model: nextModel,
        ...(s.providerId === "claude-sdk" ? { activeClaudeRole: nextRole } : {}),
        ...(s.providerId === "claude-sdk" && id && !isCliVirtual ? { activeClaudeProviderId: id } : {}),
        ...coerced,
        lastModelByProvider: {
          ...s.lastModelByProvider,
          [s.providerId]: mergeRememberedEntry(prevRemembered, {
            model: nextModel,
            customModelId: id,
            ...(shouldUpdateEffort ? { effort: coerced.effort } : {}),
          }),
        },
      };
    });
    const current = get();
    const sessionId = current.activeSessionId;
    if (sessionId) {
      const { model, customModelId, effort } = current;
      void api.session.updateSettings({ sessionId, model, customModelId, effort }).catch((err) => {
        console.error("updateSettings(customModel) failed:", err);
      });
    }
    persistComposerSelection(current);

    if (current.providerId === "claude-sdk" && id && id !== CLAUDE_CLI_CONFIG_ID && !isWebTransport) {
      const { model, activeClaudeRole } = current;
      void api.customModel
        .setActive({
          id,
          model: model !== "default" ? model : undefined,
          role: activeClaudeRole ?? undefined,
        })
        .catch((err) => {
          console.error("customModel.setActive failed:", err);
        });
    }
  },

  syncClaudeConfigUpdated: (models, opts) => {
    const MENU_ROLES: readonly ClaudeMenuRoleKey[] = ["sonnet", "opus", "fable", "haiku"];
    const pickPreferred = (
      cfg: CustomModelPublic | undefined,
    ): { model: string; role: ClaudeMenuRoleKey | null } => {
      if (!cfg) return { model: "default", role: null };
      for (const r of MENU_ROLES) {
        const val = cfg.tierModels?.[r]?.trim();
        if (val) return { model: val, role: r };
      }
      const valid = cfg.models.filter((m) => m.id.trim());
      if (valid.length === 0) return { model: "default", role: null };
      const preferred = cfg.tierModels?.defaultModel?.trim();
      if (preferred && valid.some((m) => m.id === preferred)) {
        return { model: preferred, role: MENU_ROLES.find((r) => cfg.tierModels?.[r]?.trim() === preferred) ?? null };
      }
      return { model: valid[0].id, role: null };
    };
    const matchRole = (
      cfg: CustomModelPublic | undefined,
      modelId: string,
      preferredRole: ClaudeMenuRoleKey | null,
    ): ClaudeMenuRoleKey | null => {
      if (!cfg?.tierModels || !modelId || modelId === "default") return null;
      if (preferredRole && cfg.tierModels[preferredRole]?.trim() === modelId) return preferredRole;
      return MENU_ROLES.find((r) => {
        const raw = cfg.tierModels?.[r];
        return raw ? raw.replace(/(\[1m\])+$/i, "").trim() === modelId : false;
      }) ?? null;
    };

    const prev = get();
    let changedBinding = false;
    let nextCustomModelId = prev.customModelId;
    let nextModel = prev.model;
    let nextRole: ClaudeMenuRoleKey | null = prev.activeClaudeRole;
    const nextActiveId =
      opts?.activatedId !== undefined
        ? opts.activatedId
        : opts?.activeProviderId !== undefined
          ? opts.activeProviderId
          : prev.activeClaudeProviderId;

    if (prev.providerId === "claude-sdk") {
      if (opts?.activatedId) {
        const cfg = models.find((m) => m.id === opts.activatedId);
        if (cfg) {
          const keepCurrent =
            prev.customModelId === cfg.id && cfg.models.some((m) => m.id === prev.model && m.id.trim());
          if (keepCurrent) {
            nextCustomModelId = cfg.id;
            nextModel = prev.model;
            nextRole = matchRole(cfg, prev.model, prev.activeClaudeRole);
          } else {
            const picked = pickPreferred(cfg);
            nextCustomModelId = cfg.id;
            nextModel = picked.model;
            nextRole = picked.role;
          }
          changedBinding = nextCustomModelId !== prev.customModelId || nextModel !== prev.model;
        }
      } else if (opts?.editedId && prev.customModelId === opts.editedId) {
        const cfg = models.find((m) => m.id === opts.editedId);
        if (cfg) {
          const roleModel = prev.activeClaudeRole ? cfg.tierModels?.[prev.activeClaudeRole]?.trim() : undefined;
          if (roleModel) {
            nextModel = roleModel;
            nextRole = prev.activeClaudeRole;
            changedBinding = nextModel !== prev.model;
          } else if (!cfg.models.some((m) => m.id === prev.model && m.id.trim())) {
            const picked = pickPreferred(cfg);
            nextModel = picked.model;
            nextRole = picked.role;
            changedBinding = nextModel !== prev.model;
          } else {
            nextRole = matchRole(cfg, prev.model, prev.activeClaudeRole);
          }
        }
      } else if (
        prev.customModelId &&
        prev.customModelId !== CLAUDE_CLI_CONFIG_ID &&
        !models.some((m) => m.id === prev.customModelId)
      ) {
        const fallbackCfg = nextActiveId ? models.find((m) => m.id === nextActiveId) : undefined;
        if (fallbackCfg) {
          const picked = pickPreferred(fallbackCfg);
          nextCustomModelId = fallbackCfg.id;
          nextModel = picked.model;
          nextRole = picked.role;
        } else {
          nextCustomModelId = null;
          nextModel = "default";
          nextRole = null;
        }
        changedBinding = true;
      }
    }

    const tempState: SessionState = {
      ...prev,
      customModels: models,
      activeClaudeProviderId: nextActiveId,
      activeClaudeRole: nextRole,
      customModelId: nextCustomModelId,
      model: nextModel,
    };
    const coerced = coerceSlotsForProvider(
      tempState,
      prev.providerId,
      { customModelId: nextCustomModelId, model: nextModel },
    );

    set((s) => ({
      customModels: models,
      activeClaudeProviderId: nextActiveId,
      activeClaudeRole: nextRole,
      customModelId: nextCustomModelId,
      model: nextModel,
      ...coerced,
      ...(s.providerId === "claude-sdk" && (changedBinding || coerced.effort !== s.effort)
        ? {
            lastModelByProvider: {
              ...s.lastModelByProvider,
              [s.providerId]: mergeRememberedEntry(s.lastModelByProvider[s.providerId], {
                model: nextModel,
                customModelId: nextCustomModelId,
                ...(coerced.effort !== s.effort || s.lastModelByProvider[s.providerId]?.effort === undefined
                  ? { effort: coerced.effort }
                  : {}),
              }),
            },
          }
        : {}),
    }));

    const after = get();
    const sid = after.activeSessionId;
    if (sid && (changedBinding || coerced.effort !== prev.effort)) {
      void api.session
        .updateSettings({
          sessionId: sid,
          model: after.model,
          customModelId: after.customModelId,
          effort: after.effort,
        })
        .catch((err) => {
          console.error("updateSettings(syncClaudeConfigUpdated) failed:", err);
        });
    }
    if (changedBinding || coerced.effort !== prev.effort || nextRole !== prev.activeClaudeRole) {
      persistComposerSelection(after);
    }
  },

  reloadCustomModels: async () => {
    try {
      const [{ models }, syncState] = await Promise.all([
        api.customModel.list(),
        isWebTransport
          ? Promise.resolve(null)
          : api.customModel.getSyncState().catch(() => null),
      ]);
      const activeProviderId = syncState?.activeProviderId ?? get().activeClaudeProviderId;
      set({
        customModels: models,
        activeClaudeProviderId: activeProviderId,
        customModelsLoaded: true,
      });

      const s = get();
      if (s.providerId === "claude-sdk" && s.customModelId) {
        const cfg = models.find((m) => m.id === s.customModelId);
        if (cfg && !isClaudeModelInConfig(cfg, s.model)) {
          get().syncClaudeConfigUpdated(models, { editedId: cfg.id, activeProviderId });
          return;
        }
      } else if (s.providerId === "claude-sdk" && !s.customModelId && s.model === "default" && activeProviderId) {
        const cfg = models.find((m) => m.id === activeProviderId);
        if (cfg && cfg.models.some((m) => m.id.trim())) {
          get().syncClaudeConfigUpdated(models, { activatedId: activeProviderId, activeProviderId });
          return;
        }
      }

      validateComposerSelection(set, get);
      maybeAutoSelectClaudeCli(get);
      const latest = get();
      const coerced = coerceSlotsForProvider(
        {
          ...latest,
          antigravityModelVariants:
            latest.providerId === "antigravity-acp"
              ? resolveAntigravityVariantsForAccount(
                  latest,
                  resolveSessionAntigravityAccountId(latest, latest.activeSessionId),
                )
              : latest.antigravityModelVariants,
        },
        latest.providerId,
      );
      if (coerced.effort !== latest.effort || coerced.permissionMode !== latest.permissionMode) {
        set(coerced);
        const sid = latest.activeSessionId;
        if (sid && coerced.effort !== latest.effort) {
          void api.session.updateSettings({ sessionId: sid, effort: coerced.effort }).catch((err) => {
            console.error("updateSettings(effort coerce) failed:", err);
          });
        }
      }
    } catch (err) {
      console.error("reloadCustomModels failed:", err);
    }
  },

  reloadClaudeCliConfig: async () => {
    try {
      const { config } = await api.customModel.claudeCli();
      set({ claudeCliConfig: config, claudeCliLoaded: true });
      validateComposerSelection(set, get);
      maybeAutoSelectClaudeCli(get);
    } catch (err) {
      console.error("reloadClaudeCliConfig failed:", err);
      set({ claudeCliLoaded: true });
    }
  },

  setProvider: (id) => {
    // Always update the "next session" slot — new threads inherit this.
    // When switching to a *different* provider: model ids live in
    // per-provider namespaces (claude uses gateway model ids like
    // "deepseek-v4-pro"; pi uses "provider/modelId" strings), so a leftover
    // value would either render as a raw id in the chip or point at a model
    // the new provider can't resolve. Instead of snapping to "default",
    // remember the outgoing provider's selection (so switching back restores
    // it) and re-apply the target provider's last remembered model — dropped
    // back to "default" when the remembered model has since been deleted.
    // customModelId is a claude-only concept (gateway configs), so it must be
    // cleared on any switch away.
    const prevProviderId = get().providerId;
    const providerChanged = prevProviderId !== id;
    // Restore result for the target provider — kept so the session-row sync
    // below persists the SAME model the composer now shows (a row left at
    // "default"/stale would clobber the restore on the next
    // syncConfigFromSession).
    let restored: { model: string; customModelId: string | null };
    if (providerChanged) {
      const s = get();
      const nextMap = { ...s.lastModelByProvider };
      // Full outgoing snapshot — model binding AND the thinking/permission
      // slots, so switching back restores everything the user had picked.
      // Merged (not raw): the slots may have been re-seeded from a visited
      // row with an unselected binding, and a provider hop must not wipe the
      // standing pick ("model chip resets to 选择模型" bug).
      nextMap[prevProviderId] = mergeRememberedEntry(nextMap[prevProviderId], rememberedEntryOf(s));
      const remembered = nextMap[id];
      restored =
        isValidRememberedModel(s, id, remembered) && remembered.model !== "default"
          ? { model: remembered.model, customModelId: remembered.customModelId }
          : { model: "default", customModelId: null };
      // A remembered pi/codex entry can carry a customModelId left over from a
      // Claude custom pick (the validator only checks the model) — strip it
      // before it re-enters the slots and hijacks the effort chip's level
      // resolution.
      restored = { ...restored, customModelId: sanitizeBinding(s, id, restored.customModelId) };
      // effort / permissionMode are provider-namespaced too (claude's
      // acceptEdits is not a codex mode). Restore the target provider's
      // remembered slots — falling back to the current values when it has
      // none (values valid for both providers pass through) — then coerce
      // against the target's declared options so a stale remembered value
      // snaps to "default" instead of rendering as a raw foreign id. Scoped
      // to the RESTORED model binding (see coerceSlotsForProvider).
      const coerced = coerceSlotsForProvider(
        {
          providers: s.providers,
          customModels: s.customModels,
          customModelId: s.customModelId,
          model: s.model,
          effort: remembered?.effort ?? s.effort,
          permissionMode: remembered?.permissionMode ?? s.permissionMode,
          piModelMaps: s.piModelMaps,
          opencodeModelVariants: s.opencodeModelVariants,
          antigravityModelVariants:
            id === "antigravity-acp"
              ? resolveAntigravityVariantsForAccount(
                  s,
                  resolveSessionAntigravityAccountId(s, s.activeSessionId),
                )
              : s.antigravityModelVariants,
        },
        id,
        restored,
      );
      set({ providerId: id, ...restored, ...coerced, lastModelByProvider: nextMap });
    } else {
      restored = { model: get().model, customModelId: sanitizeBinding(get(), id, get().customModelId) };
      set({ providerId: id });
    }
    // Remember the pick as the next-session default (restored at boot).
    persistComposerSelection(get());

    // If a blank (message-less) session is currently active, also sync the
    // change onto its session row so the provider is fixed correctly before
    // the first turn. This keeps the left-bar rows, session tabs, and the
    // titlebar thread icon (all of which read session.providerId) in sync
    // as the user picks a different SDK. A session with messages is already
    // locked — ProviderDropdown hides the chip, so we never reach here for it,
    // and we guard defensively in case the action is called directly.
    const sid = get().activeSessionId;
    if (!sid) return;
    const bucket = get().messagesBySession[sid];
    if (bucket && bucket.length > 0) return;

    const sess = findSession(get().sessionsByProject, get().archivedSessionsByProject, get().pinnedSessions, get().streamSessions, sid);
    if (!sess || sess.providerId === id) return;
    const projectId = sess.projectId;
    const boundAgyAccountId =
      id === "antigravity-acp"
        ? resolveSessionAntigravityAccountId(get(), sid, projectId)
        : undefined;

    set((s) => {
      const patchRow = (list: Session[]): Session[] =>
        list.map((x) =>
          x.id === sid
            ? {
                ...x,
                providerId: id,
                model: restored.model,
                customModelId: restored.customModelId,
                ...(boundAgyAccountId !== undefined ? { antigravityAccountId: boundAgyAccountId } : {}),
                // Persist the SAME slots the composer now shows (possibly
                // coerced above) so a later syncConfigFromSession doesn't
                // resurrect a stale cross-provider value from the row.
                effort: s.effort,
                permissionMode: s.permissionMode,
              }
            : x,
        );
      const nextByProject = { ...s.sessionsByProject };
      if (nextByProject[projectId]) {
        nextByProject[projectId] = patchRow(nextByProject[projectId]);
      }
      const nextArchived = { ...s.archivedSessionsByProject };
      if (nextArchived[projectId]) {
        nextArchived[projectId] = patchRow(nextArchived[projectId]);
      }
      const nextPinned = s.pinnedSessions.some((x) => x.id === sid)
        ? patchRow(s.pinnedSessions)
        : s.pinnedSessions;
      const nextStream = s.streamSessions.some((x) => x.id === sid)
        ? patchRow(s.streamSessions)
        : s.streamSessions;
      // `sessions` is a derived alias of the active project's list; refresh it
      // only when it currently points at this session's project.
      const nextSessions = s.activeProjectId === projectId && nextByProject[projectId]
        ? nextByProject[projectId]
        : s.sessions;
      return {
        sessionsByProject: nextByProject,
        archivedSessionsByProject: nextArchived,
        pinnedSessions: nextPinned,
        streamSessions: nextStream,
        sessions: nextSessions,
      };
    });

    // Persist the provider change to the session row, along with the restored
    // model (so the row stays consistent with what the composer shows and a
    // later syncConfigFromSession doesn't clobber the restore). Fire-and-
    // forget, like the other updateSettings callers.
    void api.session
      .updateSettings(
        providerChanged

          ? {
              sessionId: sid,
              providerId: id,
              model: restored.model,
              customModelId: restored.customModelId,
              ...(boundAgyAccountId !== undefined ? { antigravityAccountId: boundAgyAccountId } : {}),
              effort: get().effort,
              permissionMode: get().permissionMode,
            }
          : { sessionId: sid, providerId: id },
      )
      .catch((err) => {
        console.error("updateSettings(providerId) failed:", err);
      });

    // The target provider's model list is loaded on demand (see the init
    // comment) — the first switch to it pays the runtime's start-up cost.
    void get().ensureProviderModelsLoaded(id, boundAgyAccountId);
  },

  ensureProviderModelsLoaded: async (providerId: string, accountId?: string) => {
    const s = get();
    switch (providerId) {
      case "pi-sdk":
        if (s.piModelsLoaded) return;
        if (piModelsLoad) return piModelsLoad;
        piModelsLoad = get().reloadPiAvailableModels().finally(() => {
          piModelsLoad = null;
        });
        return piModelsLoad;
      case "codex-sdk":
        if (s.codexModelsLoaded) return;
        if (codexModelsLoad) return codexModelsLoad;
        codexModelsLoad = get().reloadCodexAvailableModels().finally(() => {
          codexModelsLoad = null;
        });
        return codexModelsLoad;
      case "opencode-sdk":
        if (s.opencodeModelsLoaded) return;
        if (opencodeModelsLoad) return opencodeModelsLoad;
        opencodeModelsLoad = get().reloadOpencodeAvailableModels().finally(() => {
          opencodeModelsLoad = null;
        });
        return opencodeModelsLoad;
      case "antigravity-acp": {
        const targetAccountId =
          accountId ?? resolveSessionAntigravityAccountId(s, s.activeSessionId);
        if (s.antigravityModelsLoaded && s.antigravityModelsAccountId === targetAccountId) {
          return;
        }
        const cached = s.antigravityModelsByAccount[targetAccountId];
        if (cached && cached.models.length > 0 && !cached.error) {
          const activeAccount = resolveSessionAntigravityAccountId(s, s.activeSessionId);
          if (activeAccount === targetAccountId) {
            set({
              antigravityAvailableModels: cached.models,
              antigravityModelVariants: cached.variants,
              antigravityModelsLoaded: true,
              antigravityModelsLoading: false,
              antigravityModelsError: null,
              antigravityModelsAccountId: targetAccountId,
            });
            validateComposerSelection(set, get);
          }
          return;
        }
        const existing = antigravityModelsLoadByAccount.get(targetAccountId);
        if (existing) return existing;
        const p = get()
          .reloadAntigravityAvailableModels(false, targetAccountId)
          .finally(() => {
            if (antigravityModelsLoadByAccount.get(targetAccountId) === p) {
              antigravityModelsLoadByAccount.delete(targetAccountId);
            }
          });
        antigravityModelsLoadByAccount.set(targetAccountId, p);
        return p;
      }
      default:
        // claude-sdk and any custom provider enumerate their models from the
        // settings/config lists, which are always loaded.
        return;
    }
  },

  reloadProviders: async () => {
    try {
      const { providers } = await api.provider.list();
      set({ providers, providersLoaded: true });
      // Deferred counterpart of sanitizeBinding: now that real capabilities
      // have arrived, strip any customModelId that doesn't belong to the
      // active provider (boot-time syncConfigFromSession preserved it while
      // providersLoaded was false).
      const afterProviders = get();
      const sanitizedCustomModelId = sanitizeBinding(
        afterProviders,
        afterProviders.providerId,
        afterProviders.customModelId,
      );
      if (sanitizedCustomModelId !== afterProviders.customModelId) {
        set({ customModelId: sanitizedCustomModelId });
      }
      // A persisted composer pick for a provider that no longer exists falls
      // back to the default provider + auto.
      validateComposerSelection(set, get);
      // Capabilities just arrived (or changed while the app was closed): snap
      // effort / permissionMode leftovers the active provider doesn't declare
      // onto "default" — the boot-time counterpart of setProvider's coercion.
      const s = get();
      if (!(s.providerId === "claude-sdk" && s.customModelId && !s.customModelsLoaded)) {
        set(
          coerceSlotsForProvider(
            {
              ...s,
              antigravityModelVariants:
                s.providerId === "antigravity-acp"
                  ? resolveAntigravityVariantsForAccount(
                      s,
                      resolveSessionAntigravityAccountId(s, s.activeSessionId),
                    )
                  : s.antigravityModelVariants,
            },
            s.providerId,
          ),
        );
      }
    } catch (err) {
      console.error("reloadProviders failed:", err);
    }
  },

  reloadPiAvailableModels: async () => {
    try {
      const { models } = await api.piModels.listAvailable();
      // Per-model thinking maps for the effort-chip filter (resolveEffortLevels
      // hides levels the model maps to null). Separate try: the list RPC is
      // webUnsupported (web keeps the rpc-backed listAvailable), and a read
      // failure must not take the picker list down with it — no maps just
      // means the full level ladder shows.
      let piModelMaps: Record<string, PiThinkingLevelMap> = {};
      try {
        const { providers } = await api.piModels.list();
        for (const [name, cfg] of Object.entries(providers)) {
          for (const m of cfg.models ?? []) {
            if (m.thinkingLevelMap) piModelMaps[`${name}/${m.id}`] = m.thinkingLevelMap;
          }
        }
      } catch {
        piModelMaps = {};
      }
      set({ piAvailableModels: models, piModelMaps, piModelsLoaded: true });
      // A persisted composer pick whose pi model was deleted falls back
      // to auto.
      validateComposerSelection(set, get);
    } catch (err) {
      console.error("reloadPiAvailableModels failed:", err);
    }
  },

  reloadCodexAvailableModels: async () => {
    try {
      const { providers } = await api.codexModels.list();
      const models = providers.flatMap((p) =>
        p.models.map((m) => ({
          id: `${p.id}/${m.id}`,
          label: m.label ?? m.id,
          hint: m.hint,
          supplier: p.name,
        })),
      );
      set({ codexAvailableModels: models, codexModelsLoaded: true });
      // A persisted composer pick whose codex model was deleted falls back
      // to auto.
      validateComposerSelection(set, get);
    } catch (err) {
      console.error("reloadCodexAvailableModels failed:", err);
    }
  },

  reloadOpencodeAvailableModels: async () => {
    try {
      const { models } = await api.opencode.listModels({});
      // Per-model effort ladders (Zen reasoning-effort variants ride
      // ModelRef.variant). Missing key = no filter — the provider ladder
      // shows unfiltered.
      const variants: Record<string, string[]> = {};
      for (const m of models) {
        if (m.variants && m.variants.length > 0) variants[m.id] = m.variants;
      }
      set({ opencodeAvailableModels: models, opencodeModelVariants: variants, opencodeModelsLoaded: true });
      validateComposerSelection(set, get);
    } catch (err) {
      // Offline / CLI missing / server failed to start: mark loaded with an
      // empty list so the send guard shows the config dialog instead of
      // blocking on a never-arriving list.
      console.error("reloadOpencodeAvailableModels failed:", err);
      set({ opencodeAvailableModels: [], opencodeModelVariants: {}, opencodeModelsLoaded: true });
    }
  },

  reloadAntigravityAvailableModels: async (force = false, requestedAccountId?: string) => {
    const targetAccountId =
      requestedAccountId ?? resolveSessionAntigravityAccountId(get(), get().activeSessionId);
    const cached = !force ? get().antigravityModelsByAccount[targetAccountId] : undefined;
    if (cached && cached.models.length > 0 && !cached.error) {
      set({
        antigravityAvailableModels: cached.models,
        antigravityModelVariants: cached.variants,
        antigravityModelsLoaded: true,
        antigravityModelsLoading: false,
        antigravityModelsError: cached.error,
        antigravityModelsAccountId: targetAccountId,
      });
      validateComposerSelection(set, get);
      return;
    }

    const seq = ++antigravityModelsReqSeq;
    const activeAtStart = resolveSessionAntigravityAccountId(get(), get().activeSessionId);
    if (activeAtStart === targetAccountId) {
      set({
        antigravityModelsLoading: true,
        antigravityModelsError: null,
        antigravityModelsAccountId: targetAccountId,
      });
    }
    try {
      const res = await api.antigravity.listModels({ force, accountId: targetAccountId });
      const resolvedAccountId = res.accountId ?? targetAccountId;
      const models = res.models;
      const variants: Record<string, string[]> = {};
      for (const m of models) {
        if (m.variants && m.variants.length > 0) variants[m.id] = m.variants;
      }
      const entry = { models, variants, error: res.error ?? null };
      const shouldCache = models.length > 0 && !res.error;
      set((s) => {
        const existing = s.antigravityModelsByAccount[resolvedAccountId];
        const hasValidExisting = Boolean(existing && existing.models.length > 0 && !existing.error);
        const nextByAccount =
          shouldCache || force || !hasValidExisting
            ? { ...s.antigravityModelsByAccount, [resolvedAccountId]: entry }
            : s.antigravityModelsByAccount;
        const currentActiveAccount = resolveSessionAntigravityAccountId(s, s.activeSessionId);
        if (seq !== antigravityModelsReqSeq && currentActiveAccount !== resolvedAccountId) {
          return { antigravityModelsByAccount: nextByAccount };
        }
        if (currentActiveAccount !== resolvedAccountId) {
          return { antigravityModelsByAccount: nextByAccount };
        }
        return {
          antigravityModelsByAccount: nextByAccount,
          antigravityAvailableModels: models,
          antigravityModelVariants: variants,
          antigravityModelsLoaded: true,
          antigravityModelsLoading: false,
          antigravityModelsError: res.error ?? null,
          antigravityModelsAccountId: resolvedAccountId,
        };
      });
      if (resolveSessionAntigravityAccountId(get(), get().activeSessionId) === resolvedAccountId) {
        validateComposerSelection(set, get);
      }
    } catch (err) {
      if (seq !== antigravityModelsReqSeq) return;
      console.error("reloadAntigravityAvailableModels failed:", err);
      const errMsg = err instanceof Error ? err.message : String(err);
      set((s) => {
        const existing = s.antigravityModelsByAccount[targetAccountId];
        const hasValidExisting = Boolean(existing && existing.models.length > 0 && !existing.error);
        const nextByAccount =
          force || !hasValidExisting
            ? {
                ...s.antigravityModelsByAccount,
                [targetAccountId]: {
                  models: EMPTY_ANTIGRAVITY_MODELS,
                  variants: EMPTY_ANTIGRAVITY_VARIANTS,
                  error: errMsg,
                },
              }
            : s.antigravityModelsByAccount;
        if (resolveSessionAntigravityAccountId(s, s.activeSessionId) !== targetAccountId) {
          return { antigravityModelsByAccount: nextByAccount };
        }
        return {
          antigravityModelsByAccount: nextByAccount,
          antigravityAvailableModels: EMPTY_ANTIGRAVITY_MODELS,
          antigravityModelVariants: EMPTY_ANTIGRAVITY_VARIANTS,
          antigravityModelsLoaded: true,
          antigravityModelsLoading: false,
          antigravityModelsError: errMsg,
          antigravityModelsAccountId: targetAccountId,
        };
      });
    }
  },

  reloadAntigravityAccounts: async () => {
    try {
      const { accounts, activeAccountId, cachedModelsByAccount } = await api.antigravity.listAccounts();
      const shouldValidate = { value: false };
      set((s) => {
        let nextByAccount = s.antigravityModelsByAccount;
        let hydratedAny = false;
        if (cachedModelsByAccount) {
          for (const [accId, models] of Object.entries(cachedModelsByAccount)) {
            if (!Array.isArray(models) || models.length === 0) continue;
            const existing = nextByAccount[accId];
            // Fill missing or failed entries from main's persistent cache without clobbering live valid entries.
            if (existing && existing.models.length > 0 && !existing.error) continue;
            if (!hydratedAny) {
              nextByAccount = { ...nextByAccount };
              hydratedAny = true;
            }
            const variants: Record<string, string[]> = {};
            for (const m of models) {
              if (m.variants && m.variants.length > 0) variants[m.id] = m.variants;
            }
            nextByAccount[accId] = { models, variants, error: null };
          }
        }
        const activeAccount = resolveSessionAntigravityAccountId(
          {
            ...s,
            antigravityAccounts: accounts,
            antigravityAccountsLoaded: true,
            antigravityActiveAccountId: activeAccountId,
          },
          s.activeSessionId,
        );
        const activeCached = nextByAccount[activeAccount];
        const hasValidActiveCached = Boolean(
          activeCached && activeCached.models.length > 0 && !activeCached.error,
        );
        const canHydrateActive =
          hydratedAny &&
          hasValidActiveCached &&
          !s.antigravityModelsLoading &&
          (s.antigravityAvailableModels.length === 0 || s.antigravityModelsAccountId !== activeAccount);
        if (canHydrateActive) {
          shouldValidate.value = true;
        }
        return {
          antigravityAccounts: accounts,
          antigravityActiveAccountId: activeAccountId,
          antigravityAccountsLoaded: true,
          ...(hydratedAny ? { antigravityModelsByAccount: nextByAccount } : {}),
          ...(canHydrateActive && activeCached
            ? {
                antigravityAvailableModels: activeCached.models,
                antigravityModelVariants: activeCached.variants,
                antigravityModelsLoaded: true,
                antigravityModelsLoading: false,
                antigravityModelsError: null,
                antigravityModelsAccountId: activeAccount,
              }
            : {}),
        };
      });
      if (shouldValidate.value) {
        validateComposerSelection(set, get);
      }
    } catch (err) {
      console.error("reloadAntigravityAccounts failed:", err);
      set({ antigravityAccountsLoaded: true });
    }
  },

  selectAntigravityAccount: async (accountId: string, sessionId?: string) => {
    try {
      const prevGlobalId = get().antigravityActiveAccountId;
      const prevSessionAccountId = sessionId
        ? resolveSessionAntigravityAccountId(get(), sessionId)
        : prevGlobalId;
      const res = await api.antigravity.selectAccount({ accountId, ...(sessionId ? { sessionId } : {}) });
      if (!res.ok) return { ok: false, error: res.error };

      const targetProjectId =
        (sessionId ? findAnySessionById(get(), sessionId)?.projectId : null) ??
        get().activeProjectId;
      let nextProjectAccounts: Record<string, string> | undefined;
      if (
        targetProjectId &&
        targetProjectId !== BOT_HOME_PROJECT_ID &&
        get().antigravityAccountByProject[targetProjectId] !== res.activeAccountId
      ) {
        nextProjectAccounts = {
          ...get().antigravityAccountByProject,
          [targetProjectId]: res.activeAccountId,
        };
        void api.setting
          .set({ key: ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY, value: JSON.stringify(nextProjectAccounts) })
          .catch(() => {});
      }

      if (sessionId) {
        patchSessionAntigravityAccount(set, sessionId, res.activeAccountId);
        const isActiveSession = get().activeSessionId === sessionId;
        const accountChanged = res.activeAccountId !== prevSessionAccountId;
        const cached = get().antigravityModelsByAccount[res.activeAccountId];
        const hasValidCached = Boolean(cached && cached.models.length > 0 && !cached.error);
        const needsModelReload =
          isActiveSession &&
          !hasValidCached &&
          (accountChanged ||
            get().antigravityAvailableModels.length === 0 ||
            get().antigravityModelsAccountId !== res.activeAccountId);
        set((s) => ({
          antigravityAccountVersion: s.antigravityAccountVersion + 1,
          ...(nextProjectAccounts ? { antigravityAccountByProject: nextProjectAccounts } : {}),
          ...(isActiveSession && hasValidCached && cached
            ? {
                antigravityAvailableModels: cached.models,
                antigravityModelVariants: cached.variants,
                antigravityModelsLoaded: true,
                antigravityModelsLoading: false,
                antigravityModelsError: cached.error,
                antigravityModelsAccountId: res.activeAccountId,
              }
            : needsModelReload
              ? {
                  antigravityAvailableModels: EMPTY_ANTIGRAVITY_MODELS,
                  antigravityModelVariants: EMPTY_ANTIGRAVITY_VARIANTS,
                  antigravityModelsLoaded: false,
                  antigravityModelsLoading: true,
                  antigravityModelsError: null,
                  antigravityModelsAccountId: res.activeAccountId,
                }
              : {}),
        }));
        if (isActiveSession && hasValidCached) {
          validateComposerSelection(set, get);
        } else if (needsModelReload) {
          void get().reloadAntigravityAvailableModels(false, res.activeAccountId);
        }
        if (accountChanged) {
          void useAntigravityUsageStore.getState().refresh(res.activeAccountId, { force: true });
        }
        return { ok: true };
      }

      const accountChanged = res.activeAccountId !== prevGlobalId;
      const activeSess = get().activeSessionId ? findAnySessionById(get(), get().activeSessionId!) : undefined;
      const rebindActiveAgySession = Boolean(
        activeSess &&
          activeSess.providerId === "antigravity-acp" &&
          activeSess.antigravityAccountId !== res.activeAccountId,
      );
      if (rebindActiveAgySession && activeSess) {
        patchSessionAntigravityAccount(set, activeSess.id, res.activeAccountId);
        void api.session
          .updateSettings({ sessionId: activeSess.id, antigravityAccountId: res.activeAccountId })
          .catch((err) => {
            console.error("updateSettings(antigravityAccountId) failed:", err);
          });
      }
      if (
        activeSess?.projectId &&
        activeSess.projectId !== BOT_HOME_PROJECT_ID &&
        activeSess.projectId !== targetProjectId
      ) {
        const baseMap = nextProjectAccounts ?? get().antigravityAccountByProject;
        if (baseMap[activeSess.projectId] !== res.activeAccountId) {
          nextProjectAccounts = { ...baseMap, [activeSess.projectId]: res.activeAccountId };
          void api.setting
            .set({ key: ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY, value: JSON.stringify(nextProjectAccounts) })
            .catch(() => {});
        }
      }
      const activeAffectsAntigravity = !activeSess || activeSess.providerId === "antigravity-acp";
      const cached = get().antigravityModelsByAccount[res.activeAccountId];
      const hasValidCached = Boolean(cached && cached.models.length > 0 && !cached.error);
      const shouldReload =
        activeAffectsAntigravity &&
        (accountChanged ||
          rebindActiveAgySession ||
          get().antigravityAvailableModels.length === 0 ||
          get().antigravityModelsAccountId !== res.activeAccountId);
      set((s) => ({
        antigravityActiveAccountId: res.activeAccountId,
        antigravityAccountVersion: s.antigravityAccountVersion + 1,
        ...(nextProjectAccounts ? { antigravityAccountByProject: nextProjectAccounts } : {}),
        ...(activeAffectsAntigravity && hasValidCached && cached
          ? {
              antigravityAvailableModels: cached.models,
              antigravityModelVariants: cached.variants,
              antigravityModelsLoaded: true,
              antigravityModelsLoading: false,
              antigravityModelsError: cached.error,
              antigravityModelsAccountId: res.activeAccountId,
            }
          : shouldReload
            ? {
                antigravityAvailableModels: EMPTY_ANTIGRAVITY_MODELS,
                antigravityModelVariants: EMPTY_ANTIGRAVITY_VARIANTS,
                antigravityModelsLoaded: false,
                antigravityModelsLoading: true,
                antigravityModelsError: null,
                antigravityModelsAccountId: res.activeAccountId,
              }
            : {}),
      }));
      if (activeAffectsAntigravity && hasValidCached) {
        validateComposerSelection(set, get);
      } else if (shouldReload && !hasValidCached) {
        void get().reloadAntigravityAvailableModels(false, res.activeAccountId);
      }
      useAntigravityUsageStore.getState().onAccountChanged(res.activeAccountId);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  syncAntigravityAccountActivated: async (
    accountId: string,
    opts?: { sessionId?: string; reauthAccountId?: string },
  ) => {
    await get().reloadAntigravityAccounts();
    const targetAccountId = opts?.reauthAccountId ?? accountId;
    set((s) => {
      const nextByAccount = { ...s.antigravityModelsByAccount };
      delete nextByAccount[targetAccountId];
      return {
        antigravityModelsByAccount: nextByAccount,
        antigravityAccountVersion: s.antigravityAccountVersion + 1,
      };
    });

    if (!opts?.reauthAccountId) {
      if (opts?.sessionId) {
        await get().selectAntigravityAccount(accountId, opts.sessionId);
      } else {
        const pid = get().activeProjectId;
        if (
          pid &&
          pid !== BOT_HOME_PROJECT_ID &&
          get().antigravityAccountByProject[pid] !== accountId
        ) {
          const nextProjectAccounts = { ...get().antigravityAccountByProject, [pid]: accountId };
          set({ antigravityAccountByProject: nextProjectAccounts });
          void api.setting
            .set({ key: ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY, value: JSON.stringify(nextProjectAccounts) })
            .catch(() => {});
        }
      }
    }

    useAntigravityUsageStore.getState().onAccountChanged(targetAccountId);
    const activeAccount = resolveSessionAntigravityAccountId(get(), get().activeSessionId);
    if (activeAccount === targetAccountId) {
      set({
        antigravityAvailableModels: EMPTY_ANTIGRAVITY_MODELS,
        antigravityModelVariants: EMPTY_ANTIGRAVITY_VARIANTS,
        antigravityModelsLoaded: false,
        antigravityModelsLoading: true,
        antigravityModelsError: null,
        antigravityModelsAccountId: targetAccountId,
      });
      void get().reloadAntigravityAvailableModels(true, targetAccountId);
    }
  },

  deleteAntigravityAccount: async (accountId: string) => {
    try {
      const prevGlobalId = get().antigravityActiveAccountId;
      const res = await api.antigravity.deleteAccount({ accountId });
      if (!res.ok) return { ok: false, error: res.error };
      await get().reloadAntigravityAccounts();
      const globalChanged = res.activeAccountId !== prevGlobalId;
      // Clear any in-memory session rows still pointing at the deleted profile.
      set((s) => {
        const nextByAccount = { ...s.antigravityModelsByAccount };
        delete nextByAccount[accountId];
        let projectAccountsChanged = false;
        const nextProjectAccounts: Record<string, string> = {};
        for (const [pid, accId] of Object.entries(s.antigravityAccountByProject)) {
          if (accId === accountId) {
            projectAccountsChanged = true;
          } else {
            nextProjectAccounts[pid] = accId;
          }
        }
        if (projectAccountsChanged) {
          void api.setting
            .set({ key: ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY, value: JSON.stringify(nextProjectAccounts) })
            .catch(() => {});
        }
        const clearList = (list: Session[]) =>
          list.some((x) => x.antigravityAccountId === accountId)
            ? list.map((x) => (x.antigravityAccountId === accountId ? { ...x, antigravityAccountId: null } : x))
            : list;
        const sessionsByProject: Record<string, Session[]> = {};
        for (const [pid, list] of Object.entries(s.sessionsByProject)) {
          sessionsByProject[pid] = clearList(list);
        }
        const archivedSessionsByProject: Record<string, Session[]> = {};
        for (const [pid, list] of Object.entries(s.archivedSessionsByProject)) {
          archivedSessionsByProject[pid] = clearList(list);
        }
        const sideChatsByParent: Record<string, Session[]> = {};
        for (const [parent, list] of Object.entries(s.sideChatsByParent)) {
          sideChatsByParent[parent] = clearList(list);
        }
        const activeList = s.activeProjectId ? sessionsByProject[s.activeProjectId] : undefined;
        return {
          antigravityActiveAccountId: res.activeAccountId,
          antigravityModelsByAccount: nextByAccount,
          ...(projectAccountsChanged ? { antigravityAccountByProject: nextProjectAccounts } : {}),
          antigravityAccountVersion: s.antigravityAccountVersion + 1,
          sessionsByProject,
          archivedSessionsByProject,
          pinnedSessions: clearList(s.pinnedSessions),
          streamSessions: clearList(s.streamSessions),
          sideChatsByParent,
          ...(activeList ? { sessions: activeList } : {}),
        };
      });
      useAntigravityUsageStore.getState().onAccountChanged(accountId);
      if (globalChanged || get().antigravityModelsAccountId === accountId) {
        const activeAccount = resolveSessionAntigravityAccountId(get(), get().activeSessionId);
        void get().reloadAntigravityAvailableModels(false, activeAccount);
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  reloadLspLanguages: async () => {
    try {
      const { languages } = await api.lsp.list();
      set({ lspLanguages: languages });
      // Java just enabled (or hydration finished with it enabled) → start
      // the import now rather than at the first openDocument.
      get().prewarmJavaLspForActiveProject();
      // When the TypeScript server is enabled, suppress Monaco's built-in
      // tsWorker diagnostics so we don't get duplicate squiggles. The setup
      // module exposes this toggle; it's a no-op if Monaco isn't loaded yet.
      try {
        const tsEnabled = languages.some((l) => l.language === "typescript" && l.enabled);
        await import("@renderer/lib/monacoSetup.js").then((m) => {
          if (typeof m.setTsWorkerDiagnosticsEnabled === "function") {
            m.setTsWorkerDiagnosticsEnabled(!tsEnabled);
          }
        });
      } catch {
        // Monaco not yet imported (no editor mounted) - skip; will be applied
        // on next reload once monacoSetup is loaded.
      }
    } catch (err) {
      console.error("reloadLspLanguages failed:", err);
    }
  },

  reloadRuntimes: async () => {
    // managed runtimes installer removed
  },

  setRuntimeUpdatePromptOpen: (open) => set({ runtimeUpdatePromptOpen: open }),

  applyRuntimeProgress: (payload) => {
    const { runtimes } = get();
    if (runtimes.length === 0) return;
    const next = runtimes.map((rt) => {
      if (rt.agent !== payload.agent) return rt;
      if (payload.phase === "error") {
        return { ...rt, installing: false, lastError: payload.error ?? "" };
      }
      if (payload.phase === "done") {
        // Full truth (installed version / disk bytes) arrives via the
        // re-list the caller fires after the RPC resolves; mark it healthy.
        return { ...rt, installing: false, lastError: "" };
      }
      return { ...rt, installing: true, lastError: "" };
    });
    set({ runtimes: next });
  },

  prewarmJavaLspForActiveProject: () => {
    if (!isElectron) return;
    if (!get().lspLanguages.some((l) => l.language === "java" && l.enabled)) return;
    const pid = get().activeProjectId;
    const path = pid ? get().projects.find((p) => p.id === pid)?.path : undefined;
    if (!path) return;
    void api.lsp.prewarm({ workspacePath: path }).catch((err) => {
      console.debug("lsp prewarm skipped:", err);
    });
  },

  reloadSkills: async (opts) => {
    // Resolve the active project's path. skills.list scans that root's
    // .claude/skills and .agent/skills in addition to the user-global dir.
    // Without an active project (e.g. Bot Home), user-global skills are fetched.
    // Cached per path for 2 min so Project <-> Bot switches don't re-scan 1000+
    // skill files or replace `s.skills` reference across all keep-alive ChatPanes.
    const pid = get().activeProjectId;
    const project = pid ? get().projects.find((p) => p.id === pid) : undefined;
    const cacheKey = project?.path ?? "__global__";
    const now = Date.now();
    if (opts?.force) {
      skillsCacheByPath.delete(cacheKey);
    } else {
      const cached = skillsCacheByPath.get(cacheKey);
      if (cached && now - cached.at < SKILLS_CACHE_TTL_MS) {
        if (get().skills !== cached.skills) {
          set({ skills: cached.skills });
        }
        return;
      }
    }
    const existing = inFlightSkillsByPath.get(cacheKey);
    if (existing) {
      await existing;
      return;
    }
    let task!: Promise<void>;
    task = (async () => {
      try {
        const { skills } = await api.skills.list(project?.path ? { projectPath: project.path } : {});
        const normalized = skills.length ? skills : EMPTY_SKILLS;
        skillsCacheByPath.set(cacheKey, { at: Date.now(), skills: normalized });
        // Only apply if the user is still on the same project/global scope.
        const curPid = get().activeProjectId;
        const curProj = curPid ? get().projects.find((p) => p.id === curPid) : undefined;
        const curKey = curProj?.path ?? "__global__";
        if (curKey === cacheKey && get().skills !== normalized) {
          set({ skills: normalized });
        }
      } catch (err) {
        console.error("reloadSkills failed:", err);
      }
    })().finally(() => {
      if (inFlightSkillsByPath.get(cacheKey) === task) {
        inFlightSkillsByPath.delete(cacheKey);
      }
    });
    inFlightSkillsByPath.set(cacheKey, task);
    await task;
  },

  dismissQuestion: () => {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    get().dismissQuestionFor(sessionId);
  },

  /** Session-targeted dismiss (the orchestrator attention card dismisses
   *  WORKER sessions' questions — those are never the active session). Same
   *  semantics as dismissQuestion:
   *  resolves the provider's pending Deferred as dismissed so the worker turn
   *  continues, then clears the card. */
  dismissQuestionFor: (sessionId) => {
    const pending = get().pendingQuestionBySession[sessionId];
    if (pending) {
      const requestId = pending.requestId ?? `sentinel_${sessionId}_${Date.now()}`;
      void api.claude
        .respondQuestion({ sessionId, requestId, answers: {}, dismissed: true })
        .catch((err) => {
          console.error("respondQuestion(dismiss) failed:", err);
        });
    }
    set((s) => {
      const { [sessionId]: _drop, ...rest } = s.pendingQuestionBySession;
      return { pendingQuestionBySession: rest };
    });
  },

  /** Submit the user's answers to the active session's pending
   *  AskUserQuestion. Resolves the provider's pending user-input Deferred
   *  via `claude:respondQuestion` so the SAME turn continues — this is the
   *  fix for the old bug where submitting answers started a *new* turn
   *  (via sendPrompt) instead of resuming the in-flight one.
   *
   *  `requestId` correlation: the question.ask event carried a requestId;
   *  we pass it back so main finds the right Deferred. Sentinel-fallback
   *  requests (no Deferred on the main side) are handled by main — it
   *  composes the answers into a follow-up prompt. Either way we clear
   *  the local pending card; if the IPC fails the card stays so the user
   *  can retry. */
  submitQuestion: async (answers, sessionIdArg) => {
    const sessionId = sessionIdArg ?? get().activeSessionId;
    if (!sessionId) return;
    const pending = get().pendingQuestionBySession[sessionId];
    if (!pending) return;
    const requestId = pending.requestId ?? `sentinel_${sessionId}_${Date.now()}`;
    try {
      await api.claude.respondQuestion({ sessionId, requestId, answers });
      // Only dismiss on success — a failed IPC leaves the card in place
      // so the user can retry instead of thinking they answered.
      set((s) => {
        const { [sessionId]: _drop, ...rest } = s.pendingQuestionBySession;
        return { pendingQuestionBySession: rest };
      });
    } catch (err) {
      console.error("claude.respondQuestion failed:", err);
    }
  },

  /** Approve or deny the head of the approval queue. The IPC resolves the
   *  matching canUseTool on the main side. Only on a successful resolve do
   *  we shift the head off — a failed IPC leaves the card in place so the
   *  user can retry instead of thinking they approved something they didn't. */
  decideApproval: async (requestId, granted, scope) => {
    // Find the head matching this id (defensive — UI always passes head[0]).
    const head = get().pendingApprovals.find((p) => p.requestId === requestId);
    if (!head) return;
    // Resolve the owning session from the request itself — with the side chat
    // running concurrently the foreground activeSessionId may be a DIFFERENT
    // session than the one whose approval is being answered.
    const sessionId = head.sessionId;
    try {
      await api.claude.approve({
        sessionId,
        requestId,
        granted,
        always: granted && !!scope,
        alwaysScope: scope,
        // Domain-kind approvals (browser_navigate first-visit cards): the
        // always-grant records the DOMAIN into the trusted-domain store —
        // approving github.com must not blanket-approve every other site.
        grantDomain: granted && scope ? head.domain : undefined,
        // Desktop-app approvals (mcode-desktop): records the APP NAME into the
        // trusted-desktop-apps store instead of blanket-approving all desktop ops.
        grantDesktopApp: granted && scope ? head.desktopApp : undefined,
      });
    } catch (err) {
      // Don't shift on failure; surface the error to the console so the
      // user/dev can see it without a modal interrupting the queue flow.
      console.error("claude.approve failed:", err);
      return;
    }
    set((s) => ({
      pendingApprovals: s.pendingApprovals.filter((p) => p.requestId !== requestId),
    }));
  },

  /** Submit the user's approve/reject decision on a pending ExitPlanMode
   *  plan. Calls `claude:respondPlanApproval` which resolves the provider's
   *  pending plan-approval Deferred — the SAME turn then continues (approve
   *  → SDK exits plan mode + starts executing; reject → SDK stays in plan
   *  mode, model revises). `feedback` is the user's plan-adjustment opinion
   *  from the approval sheet: on approve it's delivered to the model
   *  alongside the approval (execution incorporates it); on reject it serves
   *  as the reason. Clears the pending card on success; on failure the card
   *  stays so the user can retry. */
  submitPlanApproval: async (requestId, approved, editedPlan, reason, feedback) => {
    // Look up by requestId across ALL per-session buckets — the pending plan
    // may belong to the side chat while the foreground active session is its
    // parent (or vice versa).
    let sessionId: string | null = null;
    let pending: PlanApprovalRequestEvent | undefined;
    for (const [sid, p] of Object.entries(get().pendingPlanApprovalBySession)) {
      if (p.requestId === requestId) {
        sessionId = sid;
        pending = p;
        break;
      }
    }
    if (!pending || !sessionId) return;
    try {
      await api.claude.respondPlanApproval({ sessionId, requestId, approved, editedPlan, reason, feedback });
      set((s) => {
        const { [sessionId]: _drop, ...rest } = s.pendingPlanApprovalBySession;
        // Drop the 待审阅 badge on the inline plan block now that the user
        // has decided. On approve the adapter will follow up with a
        // plan.update phase:"ready" (block stays, freezes at turn.done);
        // on reject it emits phase:"cleared" which removes the block. Either
        // way we flip hasApproval off immediately so the badge doesn't linger.
        const list = s.messagesBySession[sessionId] ?? EMPTY_MESSAGES;
        const next = upsertLivePlanBlock(
          list,
          pending.plan,
          "ready",
          false,
          s.runningTurnStartedAt[sessionId] ?? Date.now(),
          resolveTurnModel(s, sessionId),
        );
        // Clear the staged editor draft now that the decision is submitted -
        // the draft only mattered while the approval was pending.
        const { [sessionId]: _dropDraft, ...restDrafts } = s.planApprovalDraftBySession;
        return {
          pendingPlanApprovalBySession: rest,
          planApprovalDraftBySession: restDrafts,
          messagesBySession: next === list
            ? s.messagesBySession
            : { ...s.messagesBySession, [sessionId]: next },
        };
      });
    } catch (err) {
      console.error("claude.respondPlanApproval failed:", err);
    }
  },

  handoffPlanApproval: async (sessionId, requestId, target, feedback) => {
    const s0 = get();
    const pending = s0.pendingPlanApprovalBySession[sessionId];
    if (!pending || pending.requestId !== requestId) return;
    // The flows below rebind the ACTIVE session's config slots and sendPrompt
    // is active-session scoped — the handoff must run from the foreground tab
    // that owns this approval sheet.
    if (sessionId !== s0.activeSessionId) return;
    // Prefer the staged editor draft (PlanViewer edits): unlike a plain
    // approve it is NOT delivered through the ExitPlanMode dialog, so the
    // kickoff prompt is its only carrier to the executing agent.
    const planText = s0.planApprovalDraftBySession[sessionId] ?? pending.plan;
    const fb = feedback?.trim() ? feedback.trim() : undefined;
    // Capture the turn anchor BEFORE interrupt() wipes it, so the badge-flip
    // below lands on the same live plan block the sheet was showing.
    const anchor = s0.runningTurnStartedAt[sessionId] ?? Date.now();
    const modelAnchor = resolveTurnModel(s0, sessionId);

    // End the blocked turn WITHOUT answering the ExitPlanMode dialog: the
    // abort means no request.resolved will ever arrive, so clear the local
    // pending state here (mirrors submitPlanApproval's cleanup — sheet gone,
    // 待审阅 badge dropped, staged draft released).
    await get().interrupt(sessionId);
    set((s) => {
      const { [sessionId]: _drop, ...rest } = s.pendingPlanApprovalBySession;
      const { [sessionId]: _dropDraft, ...restDrafts } = s.planApprovalDraftBySession;
      const { [sessionId]: _dropPrePlan, ...restPrePlan } = s.prePlanPermissionModeBySession;
      const list = s.messagesBySession[sessionId] ?? EMPTY_MESSAGES;
      const next = upsertLivePlanBlock(list, planText, "ready", false, anchor, modelAnchor);
      return {
        pendingPlanApprovalBySession: rest,
        planApprovalDraftBySession: restDrafts,
        prePlanPermissionModeBySession: restPrePlan,
        messagesBySession: next === list
          ? s.messagesBySession
          : { ...s.messagesBySession, [sessionId]: next },
      };
    });

    const kickoff = buildPlanKickoffPrompt(planText, fb, target.kind === "remodel");
    if (target.kind === "remodel") {
      // Rebind this session's model in ONE patch. Going through the existing
      // setters is a poor fit: setCustomModel(null, id) resets model to
      // "default" (its null branch ignores the id), and setModel alone would
      // leave a stale customModelId behind — two fire-and-forget
      // updateSettings calls could also race. The inline patch avoids all
      // three and lands a single IPC.
      set((s) => ({
        model: target.model,
        customModelId: target.customModelId,
        lastModelByProvider: {
          ...s.lastModelByProvider,
          [s.providerId]: mergeRememberedEntry(s.lastModelByProvider[s.providerId], {
            model: target.model,
            customModelId: target.customModelId,
          }),
        },
      }));
      void api.session
        .updateSettings({ sessionId, model: target.model, customModelId: target.customModelId })
        .catch((err) => {
          console.error("updateSettings(plan handoff remodel) failed:", err);
        });
      persistComposerSelection(get());
      // Fresh turn in the SAME thread: transcript context carries via resume,
      // only the model changed. interrupt() already cleared the running flag,
      // and sendPrompt clears the interrupt sentinel itself.
      void get().sendPrompt(kickoff);
      return;
    }
    // newSession: same project as the planning thread, executor chosen in the
    // sheet. The kickoff rides the per-session prompt queue so the existing
    // send-model guard + busy-check apply (it fires the moment the new tab
    // is idle — which a brand-new session always is).
    const sess = findSession(
      get().sessionsByProject,
      get().archivedSessionsByProject,
      get().pinnedSessions,
      get().streamSessions,
      sessionId,
    );
    const projectId = sess?.projectId ?? get().activeProjectId;
    // No resolvable project → nothing to create (startSession would no-op
    // anyway); the newSid guard below keeps the enqueue from misfiring.
    if (projectId) {
      try {
        await get().startSession(projectId, {
          providerId: target.providerId,
          model: target.model,
          customModelId: target.customModelId,
        });
      } catch (err) {
        // The planning thread is already interrupted + cleaned up; log and
        // stop here rather than surfacing an unhandled rejection (the user
        // can still send the kickoff manually if they want).
        console.error("plan handoff: startSession failed:", err);
        return;
      }
    }
    const newSid = get().activeSessionId;
    if (newSid && newSid !== sessionId) {
      // The new session renders the handoff as "note + plan card" (same
      // PlanStreamBlock the planning session showed) instead of dumping the
      // raw kickoff text — `prompt` still carries the full kickoff to the
      // model, and the plan block persists with the user message so the card
      // survives session reloads.
      const note = fb
        ? translate(get().locale, "chat.plan.kickoffNoteWithFeedback", { feedback: fb })
        : translate(get().locale, "chat.plan.kickoffNote");
      const displayBlocks: Block[] = [
        { kind: "text", text: note },
        { kind: "plan", planId: LIVE_PLAN_ID, plan: planText, phase: "ready" },
      ];
      get().enqueuePrompt(newSid, { prompt: kickoff, displayText: note, displayBlocks });
      get().drainPromptQueueIfIdle(newSid);
    }
  },

  openPlanDrawer: (sessionId, plan) => {
    // The web (phone) shell has no editor column / PlanViewer — open the
    // read-only plan view in the mobile fullscreen overlay instead. Same
    // action serves both shells so every call site stays transport-neutral.
    if (!isElectron) {
      set({ mobileViewer: { kind: "plan", plan } });
      return;
    }
    set((s) => ({
      planDrawerPlanBySession: { ...s.planDrawerPlanBySession, [sessionId]: plan },
      planTabActiveBySession: { ...s.planTabActiveBySession, [sessionId]: true },
      // Opening the plan (from a plan card / approval prompt) surfaces the
      // plan tab — in full-center / sidebar mode that focuses the center
      // editor overlay; in center-split mode the right half mounts directly.
      ...(s.displayMode === "tabs" && s.tabsFilePreviewPlacement !== "center-split"
        ? { centerTabFocus: "editor" as const }
        : {}),
    }));
  },
  openMobileViewer: (target) => {
    set({ mobileViewer: target });
  },
  closeMobileViewer: () => {
    set({ mobileViewer: null });
  },
  closePlanDrawer: (sessionId) => {
    set((s) => {
      const { [sessionId]: _dropPlan, ...restPlan } = s.planDrawerPlanBySession;
      const { [sessionId]: _dropActive, ...restActive } = s.planTabActiveBySession;
      const { [sessionId]: _dropDraft, ...restDrafts } = s.planApprovalDraftBySession;
      // When closing the plan tab, restore the active file to the first open
      // file (if any) so the editor column stays visible instead of hiding
      // entirely. This mirrors closing a file tab that shifts to the next.
      const pid = s.activeProjectId;
      const openFiles = pid ? s.ideOpenFilesByProject[pid] ?? [] : [];
      const restoreFile = openFiles.length > 0 ? openFiles[0] : null;
      return {
        planDrawerPlanBySession: restPlan,
        planTabActiveBySession: restActive,
        planApprovalDraftBySession: restDrafts,
        ...(pid && restoreFile
          ? { ideActiveFileByProject: { ...s.ideActiveFileByProject, [pid]: restoreFile } }
          : {}),
        // Unified bar: with a file to fall back to the editor view survives
        // (keep the current focus); otherwise return to the chat view.
        centerTabFocus: restoreFile ? s.centerTabFocus : ("chat" as const),
      };
    });
  },
  setPlanTabActive: (sessionId, active) => {
    set((s) => ({
      planTabActiveBySession: { ...s.planTabActiveBySession, [sessionId]: active },
      ...(active ? { activePluginPanelTab: null } : {}),
      // Activating the plan tab (tab click / restore) focuses the center
      // editor overlay unless we're in side-by-side center-split mode.
      ...(active && s.displayMode === "tabs" && s.tabsFilePreviewPlacement !== "center-split"
        ? { centerTabFocus: "editor" as const }
        : {}),
    }));
  },
  setPlanApprovalDraft: (sessionId, draft) => {
    set((s) => ({
      planApprovalDraftBySession: { ...s.planApprovalDraftBySession, [sessionId]: draft },
    }));
  },
  updatePlanDrawerPlan: (sessionId, plan) => {
    set((s) => {
      // No-op if no plan tab is open for this session - avoids opening one
      // as a side effect of a stray save.
      if (s.planDrawerPlanBySession[sessionId] == null) return s;
      return {
        planDrawerPlanBySession: { ...s.planDrawerPlanBySession, [sessionId]: plan },
      };
    });
  },

  rewindTurn: async (files, targetFiles) => {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    if (files.length === 0) {
      // Nothing to rewind — defensive (UI shouldn't allow the click).
      return;
    }
    // Pin the clicked card NOW: its message id drives the turn.rewound
    // handler's precise marking (path sets can't — several turns may have
    // touched the same file), and `isLatestTurn` tells main whether the
    // live snapshot / persisted turn_files column may be cleared. The
    // marker is set BEFORE the IPC call — main pushes the event before the
    // invoke response arrives, so the handler may run first.
    const target = findRewindTargetBlock(
      get().messagesBySession[sessionId] ?? EMPTY_MESSAGES,
      files,
    );
    pendingRewind = target ? { sessionId, messageId: target.messageId } : null;
    try {
      // Hydrate any deferred `before` snapshots before handing files to main
      // so a rewind can never overwrite a user file on disk with `""`.
      let resolvedFiles = files;
      if (files.some((f) => f.beforeDeferred)) {
        const liveTurnFiles = target?.isLatestTurn
          ? get().turnFilesBySession[sessionId]
          : undefined;
        const hydrated: TurnFileEntry[] = [];
        for (const f of files) {
          if (!f.beforeDeferred) {
            hydrated.push(f);
            continue;
          }
          let restored: string | null = null;
          if (target) {
            const res = await api.session.turnFileBefore({
              sessionId,
              messageId: target.messageId,
              filePath: f.filePath,
            });
            restored = res.before;
          }
          if (restored === null && liveTurnFiles) {
            const live = liveTurnFiles.find((x) => x.filePath === f.filePath && !x.beforeDeferred);
            if (live) restored = live.before;
          }
          if (restored === null) {
            throw new Error(`Missing deferred before snapshot for ${f.filePath}`);
          }
          const { beforeDeferred: _drop, ...clean } = f;
          hydrated.push({ ...clean, before: restored });
        }
        resolvedFiles = hydrated;
      }
      await api.claude.rewindTurn({
        sessionId,
        files: resolvedFiles,
        targetFiles,
        latest: target?.isLatestTurn ?? false,
      });
      // Don't optimistically clear turnFiles — wait for the `turn.rewound`
      // event from main so the UI only updates when files are actually
      // back on disk. If the IPC call returns successfully but main fails
      // partway through restore, the (smaller) restored list still
      // arrives via the event and we clear from there.
    } catch (err) {
      pendingRewind = null;
      console.error("claude.rewindTurn failed:", err);
    }
  },

  revealInFileTree: (filePath, opts) => {
    // Panel-first: switching the tab + unhiding the tree + bumping the focus
    // nonce all matter even before the tree reveal lands — the user asked to
    // see the file in the tree, so make sure the destination is visible.
    get().setRightPanelTab("files");
    if (get().fileTreeHidden) {
      get().setFileTreeHidden(false);
    }
    set((s) => {
      const keepDrawer = Boolean(opts?.preserveDrawer && !s.rightOpen && s.rightPeekOpen);
      return {
        ...(keepDrawer ? {} : { ideFocusNonce: s.ideFocusNonce + 1 }),
        ideTreeReveal: { filePath, nonce: (s.ideTreeReveal?.nonce ?? 0) + 1 },
      };
    });
  },

  clearIdeTreeReveal: (nonce) => {
    set((s) => (s.ideTreeReveal?.nonce === nonce ? { ideTreeReveal: null } : {}));
  },

  setIdeCopiedFile: (filePath) => {
    set({ ideCopiedFile: filePath });
  },

  refreshClaudeHealth: async () => {
    const health = await api.claudeHealthCheck();
    set({ claudeInstalled: health.installed });
  },

  enqueueChatFile: (filePath) => {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    set((s) => {
      const prev = s.chatFileQueueBySession[sessionId] ?? [];
      return {
        chatFileQueueBySession: {
          ...s.chatFileQueueBySession,
          [sessionId]: [...prev, filePath],
        },
        // The attachment lands in the composer — bring the chat view back so
        // the user sees it happen (tabs displayMode).
        ...(s.displayMode === "tabs" ? { centerTabFocus: "chat" as const } : {}),
      };
    });
  },

  drainChatFileQueue: (sessionIdArg?: string) => {
    const sessionId = sessionIdArg ?? get().activeSessionId;
    if (!sessionId) return [];
    const queued = get().chatFileQueueBySession[sessionId];
    if (!queued || queued.length === 0) return [];
    set((s) => {
      const { [sessionId]: _drop, ...rest } = s.chatFileQueueBySession;
      return { chatFileQueueBySession: rest };
    });
    return queued;
  },

  enqueueChatSessionRef: (ref, targetSessionId) => {
    const sessionId = targetSessionId ?? get().activeSessionId;
    if (!sessionId || sessionId === ref.sessionId) return;
    set((s) => {
      const prev = s.chatSessionRefQueueBySession[sessionId] ?? [];
      if (prev.some((x) => x.sessionId === ref.sessionId)) {
        return s.displayMode === "tabs" ? { centerTabFocus: "chat" as const } : {};
      }
      return {
        chatSessionRefQueueBySession: {
          ...s.chatSessionRefQueueBySession,
          [sessionId]: [...prev, ref],
        },
        ...(s.displayMode === "tabs" ? { centerTabFocus: "chat" as const } : {}),
      };
    });
  },

  drainChatSessionRefQueue: (sessionIdArg?: string) => {
    const sessionId = sessionIdArg ?? get().activeSessionId;
    if (!sessionId) return [];
    const queued = get().chatSessionRefQueueBySession[sessionId];
    if (!queued || queued.length === 0) return [];
    set((s) => {
      const { [sessionId]: _drop, ...rest } = s.chatSessionRefQueueBySession;
      return { chatSessionRefQueueBySession: rest };
    });
    return queued;
  },

  enqueueChatElement: (element) => {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    set((s) => {
      const prev = s.chatElementQueueBySession[sessionId] ?? [];
      return {
        chatElementQueueBySession: {
          ...s.chatElementQueueBySession,
          [sessionId]: [...prev, element],
        },
      };
    });
  },

  drainChatElementQueue: (sessionIdArg?: string) => {
    const sessionId = sessionIdArg ?? get().activeSessionId;
    if (!sessionId) return [];
    const queued = get().chatElementQueueBySession[sessionId];
    if (!queued || queued.length === 0) return [];
    set((s) => {
      const { [sessionId]: _drop, ...rest } = s.chatElementQueueBySession;
      return { chatElementQueueBySession: rest };
    });
    return queued;
  },

  enqueueChatAnnotations: (annotations) => {
    const sessionId = get().activeSessionId;
    if (!sessionId || annotations.length === 0) return;
    set((s) => {
      const prev = s.chatAnnotationQueueBySession[sessionId] ?? [];
      return {
        chatAnnotationQueueBySession: {
          ...s.chatAnnotationQueueBySession,
          [sessionId]: [...prev, annotations],
        },
      };
    });
  },

  drainChatAnnotationQueue: (sessionIdArg?: string) => {
    const sessionId = sessionIdArg ?? get().activeSessionId;
    if (!sessionId) return [];
    const queued = get().chatAnnotationQueueBySession[sessionId];
    if (!queued || queued.length === 0) return [];
    set((s) => {
      const { [sessionId]: _drop, ...rest } = s.chatAnnotationQueueBySession;
      return { chatAnnotationQueueBySession: rest };
    });
    return queued;
  },

  addBrowserPickedElement: (element) => {
    const item = createBrowserElementAnnotation(element);
    set((s) => ({
      browserPickedElements: [...s.browserPickedElements, item],
      activeBrowserPickedId: item.id,
    }));
  },

  upsertBrowserPickedElement: (element) => {
    if (element.action === "remove" && element.pickId) {
      get().removeBrowserPickedElement(element.pickId);
      return;
    }
    set((s) => {
      const pickId = element.pickId;
      if (pickId) {
        const idx = s.browserPickedElements.findIndex((item) => item.id === pickId);
        if (idx >= 0) {
          const next = [...s.browserPickedElements];
          next[idx] = {
            ...next[idx],
            element,
            comment: element.comment ?? next[idx].comment,
          };
          return { browserPickedElements: next, activeBrowserPickedId: null };
        }
      }
      const item = createBrowserElementAnnotation(element);
      return {
        browserPickedElements: [...s.browserPickedElements, item],
        activeBrowserPickedId: null,
      };
    });
  },

  updateBrowserPickedComment: (id, comment) => {
    set((s) => ({
      browserPickedElements: s.browserPickedElements.map((item) =>
        item.id === id ? { ...item, comment } : item,
      ),
    }));
  },

  removeBrowserPickedElement: (id) => {
    set((s) => {
      const next = s.browserPickedElements.filter((item) => item.id !== id);
      const nextActive =
        s.activeBrowserPickedId === id ? null : s.activeBrowserPickedId;
      return {
        browserPickedElements: next,
        activeBrowserPickedId: nextActive,
      };
    });
  },

  clearBrowserPickedElements: () => {
    set({ browserPickedElements: [], activeBrowserPickedId: null });
  },

  setActiveBrowserPickedId: (id) => {
    set({ activeBrowserPickedId: id });
  },

  setBrowserPickBehavior: (behavior) => {
    set({ browserPickBehavior: behavior });
    try {
      localStorage.setItem("mcode.browser.pickBehavior", behavior);
    } catch {
      // ignore storage errors
    }
  },

  enqueueChatElementAnnotations: (items) => {
    const sessionId = get().activeSessionId;
    if (!sessionId || items.length === 0) return;
    set((s) => {
      const prev = s.chatElementAnnotationQueueBySession[sessionId] ?? [];
      return {
        chatElementAnnotationQueueBySession: {
          ...s.chatElementAnnotationQueueBySession,
          [sessionId]: [...prev, items],
        },
      };
    });
  },

  drainChatElementAnnotationQueue: (sessionIdArg?: string) => {
    const sessionId = sessionIdArg ?? get().activeSessionId;
    if (!sessionId) return [];
    const queued = get().chatElementAnnotationQueueBySession[sessionId];
    if (!queued || queued.length === 0) return [];
    set((s) => {
      const { [sessionId]: _drop, ...rest } = s.chatElementAnnotationQueueBySession;
      return { chatElementAnnotationQueueBySession: rest };
    });
    return queued;
  },

  addMdAnnotation: (filePath, anchor, comment) => {
    const pid = get().activeProjectId;
    if (!pid || !comment.trim()) return null;
    const item = createMdAnnotation(filePath, anchor, comment);
    set((s) => {
      const prev = s.mdAnnotationsByProject[pid] ?? [];
      return {
        mdAnnotationsByProject: {
          ...s.mdAnnotationsByProject,
          [pid]: [...prev, item],
        },
      };
    });
    persistMdAnnotations(get);
    return item;
  },

  updateMdAnnotation: (id, patch) => {
    const pid = get().activeProjectId;
    if (!pid) return;
    set((s) => {
      const prev = s.mdAnnotationsByProject[pid];
      if (!prev) return s;
      const next = prev.map((a) =>
        a.id === id
          ? {
              ...a,
              ...(patch.comment !== undefined ? { comment: patch.comment.trim() } : {}),
              ...(patch.status !== undefined ? { status: patch.status } : {}),
            }
          : a,
      );
      return {
        mdAnnotationsByProject: {
          ...s.mdAnnotationsByProject,
          [pid]: next,
        },
      };
    });
    persistMdAnnotations(get);
  },

  removeMdAnnotation: (id) => {
    const pid = get().activeProjectId;
    if (!pid) return;
    set((s) => {
      const prev = s.mdAnnotationsByProject[pid];
      if (!prev) return s;
      const next = prev.filter((a) => a.id !== id);
      const map = { ...s.mdAnnotationsByProject };
      if (next.length > 0) map[pid] = next;
      else delete map[pid];
      return { mdAnnotationsByProject: map };
    });
    persistMdAnnotations(get);
  },

  clearMdAnnotations: (opts) => {
    const pid = get().activeProjectId;
    if (!pid) return;
    set((s) => {
      const prev = s.mdAnnotationsByProject[pid];
      if (!prev) return s;
      const next = prev.filter((a) => {
        if (opts?.filePath && a.filePath !== opts.filePath) return true;
        if (opts?.onlyResolved) return a.status === "draft";
        return false;
      });
      const map = { ...s.mdAnnotationsByProject };
      if (next.length > 0) map[pid] = next;
      else delete map[pid];
      return { mdAnnotationsByProject: map };
    });
    persistMdAnnotations(get);
  },

  markMdAnnotationsStatus: (ids, status) => {
    const pid = get().activeProjectId;
    if (!pid || ids.length === 0) return;
    const idSet = new Set(ids);
    let changed = false;
    set((s) => {
      const prev = s.mdAnnotationsByProject[pid];
      if (!prev) return s;
      const next = prev.map((a) => {
        if (!idSet.has(a.id) || a.status === status) return a;
        changed = true;
        return { ...a, status };
      });
      if (!changed) return s;
      return {
        mdAnnotationsByProject: {
          ...s.mdAnnotationsByProject,
          [pid]: next,
        },
      };
    });
    if (changed) persistMdAnnotations(get);
  },

  jumpToMdAnnotation: (filePath, annotationId) => {
    const nonce = Date.now() + Math.random();
    set({ pendingAnnotationJump: { filePath, annotationId, nonce } });
    get().openFileInIde(filePath);
    get().setIdeFileViewMode(filePath, "wysiwyg");
  },

  clearPendingAnnotationJump: (nonce) => {
    if (get().pendingAnnotationJump?.nonce === nonce) {
      set({ pendingAnnotationJump: null });
    }
  },

  setMdAnnotationRailOpen: (open) => {
    set({ mdAnnotationRailOpen: open });
  },

  toggleMdAnnotationRail: () => {
    set((s) => ({ mdAnnotationRailOpen: !s.mdAnnotationRailOpen }));
  },

  enqueuePrompt: (sessionId, item) => {
    const queued: QueuedPrompt = { ...item, id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` };
    set((s) => {
      const prev = s.promptQueueBySession[sessionId] ?? [];
      return {
        promptQueueBySession: {
          ...s.promptQueueBySession,
          [sessionId]: [...prev, queued],
        },
      };
    });
    // 入队后立即尝试消费：若当前会话已空闲（无运行中的回合、无运行中的子代理），
    // 则直接发出队头，避免用户需要手动触发的情况。
    get().drainPromptQueueIfIdle(sessionId);
  },

  removeQueuedPrompt: (sessionId, id) => {
    set((s) => {
      const prev = s.promptQueueBySession[sessionId];
      if (!prev || prev.length === 0) return {};
      const next = prev.filter((q) => q.id !== id);
      return {
        promptQueueBySession: {
          ...s.promptQueueBySession,
          [sessionId]: next,
        },
      };
    });
  },

  clearPromptQueue: (sessionId) => {
    set((s) => {
      if (!s.promptQueueBySession[sessionId]) return {};
      const { [sessionId]: _drop, ...rest } = s.promptQueueBySession;
      return { promptQueueBySession: rest };
    });
  },

  saveComposerDraft: (sessionId, draft) => {
    set((s) => {
      const prev = s.composerDraftBySession[sessionId];
      if (
        prev &&
        prev.text === draft.text &&
        prev.html === draft.html &&
        prev.tags === draft.tags
      ) {
        return {};
      }
      return {
        composerDraftBySession: { ...s.composerDraftBySession, [sessionId]: draft },
      };
    });
  },

  clearComposerDraft: (sessionId) => {
    set((s) => {
      if (!s.composerDraftBySession[sessionId]) return {};
      const { [sessionId]: _drop, ...rest } = s.composerDraftBySession;
      return { composerDraftBySession: rest };
    });
  },

  drainPromptQueueIfIdle: (sessionId) => {
    // Do not drain while sendQueuedPromptNow is interrupting + dispatching a
    // specific item, or after the user explicitly stopped the session.
    if ((sendingQueuedNowCount.get(sessionId) ?? 0) > 0) return;
    const s = get();
    if (s.interruptedBySession[sessionId]) return;
    // Only drain when fully idle: no running turn AND no running background
    // subagent (a backgrounded task keeps the session logically busy even
    // after the parent turn's stream closed).
    if (s.runningBySession[sessionId]) return;
    const agents = s.subagentsBySession[sessionId] ?? [];
    if (agents.some((a) => a.status === "running")) return;
    const q = s.promptQueueBySession[sessionId];
    if (!q || q.length === 0) return;
    const head = q[0];
    // Send-time model guard, checked BEFORE dropping the head: if the send
    // would be blocked (no model picked / none configured), the dropped item
    // would be lost. Keep it queued + raise the guard UI. Row-scoped for
    // non-active targets (split pane) so a focused session's unconfigured
    // chips can't wedge a background session's queue.
    const nonActiveRow = findNonActiveSendRow(s, sessionId);
    if (!(nonActiveRow ? resolveSendModelForRow(s, nonActiveRow) : resolveSendModel(s))) {
      if (!nonActiveRow) raiseModelGuard();
      return;
    }
    // 先乐观出队，再发送。若 sendPrompt 被前置 guard 拦截（返回 false），
    // 则将队头重新插回队首，保证消息不丢失。
    // IPC 失败时 sendPrompt 内部已自行恢复 runningBySession 并再次触发
    // drainPromptQueueIfIdle，消息留在主进程侧（CLI 已收到 prompt），不重置队头。
    set((st) => ({
      promptQueueBySession: {
        ...st.promptQueueBySession,
        [sessionId]: st.promptQueueBySession[sessionId]?.slice(1) ?? [],
      },
    }));
    // Reuse the normal send path: it appends the user message, flips busy,
    // and fires sendTurn. If that turn later ends with another queued item,
    // its turn.done handler will call drainPromptQueueIfIdle again — so the
    // whole queue drains one item per turn, in order. Explicit sessionId so
    // a background/side session's queue never drains into the foreground one.
    const sendResult = s.sendPrompt(
      head.prompt, head.attachments, head.displayText,
      head.skillNames, head.images, head.displayBlocks, sessionId,
    );
    // sendPrompt is async: if it returns false synchronously-ish, the front-
    // end guard blocked the send (busy check, model guard, etc.). Restore the
    // head at the front of the queue so the user doesn't lose the message.
    void sendResult.then((result) => {
      if (result === false) {
        set((st) => ({
          promptQueueBySession: {
            ...st.promptQueueBySession,
            [sessionId]: [head, ...(st.promptQueueBySession[sessionId] ?? [])],
          },
        }));
      }
    });
  },

  sendQueuedPromptNow: async (sessionId, id) => {
    const s0 = get();
    const q = s0.promptQueueBySession[sessionId] ?? EMPTY_PROMPT_QUEUE;
    const item = q.find((x) => x.id === id);
    if (!item) return;
    // Check send-time model guard BEFORE removing from queue or interrupting
    // the running turn so an unconfigured session keeps both untouched.
    const nonActiveRow = findNonActiveSendRow(s0, sessionId);
    if (!(nonActiveRow ? resolveSendModelForRow(s0, nonActiveRow) : resolveSendModel(s0))) {
      if (!nonActiveRow) raiseModelGuard();
      return;
    }
    // Drop only this item synchronously BEFORE interrupting so neither a rapid
    // double-click nor a concurrent drainPromptQueueIfIdle can dispatch it.
    // Hold the send-now guard while interrupting + dispatching so an earlier
    // queued item isn't auto-drained ahead of this targeted send.
    get().removeQueuedPrompt(sessionId, id);
    sendingQueuedNowCount.set(sessionId, (sendingQueuedNowCount.get(sessionId) ?? 0) + 1);
    let dispatched = false;
    try {
      // If the session is busy (running turn or running background subagent),
      // interrupt it first so this prompt can fire immediately as a new turn.
      // interrupt() synchronously clears runningBySession + demotes running
      // subagents before awaiting IPC, so sendPrompt's busy guard lets us
      // through cleanly.
      const agents = get().subagentsBySession[sessionId] ?? EMPTY_SUBAGENTS;
      const busy =
        get().runningBySession[sessionId] || agents.some((a) => a.status === "running");
      if (busy) {
        await get().interrupt(sessionId);
      }
      // Reuse the normal send path. sendPrompt clears the interruptedBySession
      // sentinel, so the old turn's late turn.done{interrupted} is filtered by
      // the existing race guard (sendPrompt / editAndResendMessage rely on it).
      const sent = await get().sendPrompt(
        item.prompt,
        item.attachments,
        item.displayText,
        item.skillNames,
        item.images,
        item.displayBlocks,
        sessionId,
      );
      dispatched = sent === true;
    } finally {
      const cur = sendingQueuedNowCount.get(sessionId) ?? 0;
      if (cur <= 1) sendingQueuedNowCount.delete(sessionId);
      else sendingQueuedNowCount.set(sessionId, cur - 1);
      if (!dispatched) {
        set((st) => ({
          promptQueueBySession: {
            ...st.promptQueueBySession,
            [sessionId]: [item, ...(st.promptQueueBySession[sessionId] ?? [])],
          },
        }));
      }
    }
  },

  reorderPromptQueue: (sessionId, newOrder) => {
    set((s) => {
      const prev = s.promptQueueBySession[sessionId];
      if (!prev || prev.length === 0) return {};
      const byId = new Map(prev.map((q) => [q.id, q]));
      const next: QueuedPrompt[] = [];
      const seen = new Set<string>();
      for (const id of newOrder) {
        const q = byId.get(id);
        if (q && !seen.has(id)) {
          next.push(q);
          seen.add(id);
        }
      }
      // Append any items not referenced in newOrder so nothing is lost.
      for (const q of prev) {
        if (!seen.has(q.id)) next.push(q);
      }
      return {
        promptQueueBySession: {
          ...s.promptQueueBySession,
          [sessionId]: next,
        },
      };
    });
  },

  /* ─────────────────── IDE right-panel actions ─────────────────── */

  setRightPanelTab: (tab) => {
    // Switching to a global tab de-activates the active session's session-
    // scoped tab (if any) — the panel is global-state from here on. The open
    // set is preserved: the session keeps its rail icons for later.
    const sid = get().activeSessionId;
    set((s) => {
      const cur = sid ? s.sessionRightTabsBySession[sid] : undefined;
      const prevEffTab = cur?.active ?? s.rightPanelTab;
      const widthPatch: Partial<SessionState> = {};
      // Auto-expand to dedicated browserRightWidth when entering browser tab,
      // and restore normalRightWidth when leaving browser tab (unless in file
      // preview expanded mode or wide mode).
      if (!s.isRightPreviewExpanded && !s.widePanelOpen) {
        if (tab === "browser" && prevEffTab !== "browser") {
          widthPatch.normalRightWidth = s.rightWidth;
          widthPatch.rightWidth = clampRightWidth(
            s.browserRightWidth,
            centerRightRowWidth(s.leftOpen, s.leftWidthPct),
          );
        } else if (tab !== "browser" && prevEffTab === "browser") {
          widthPatch.rightWidth = s.normalRightWidth;
        }
      }
      if (tab !== "browser") {
        widthPatch.browserLastGlobalTab = tab;
      } else if (s.rightPanelTab !== "browser") {
        widthPatch.browserLastGlobalTab = s.rightPanelTab;
      }
      if (!sid || !cur || cur.active === null) {
        return { rightPanelTab: tab, ...widthPatch };
      }
      return {
        rightPanelTab: tab,
        ...widthPatch,
        sessionRightTabsBySession: { ...s.sessionRightTabsBySession, [sid]: { ...cur, active: null } },
      };
    });
    void api.setting.set({ key: UI_RIGHT_PANEL_TAB_SETTING_KEY, value: tab }).catch((err) => {
      console.error("setting.set(rightPanelTab) failed:", err);
    });
  },

  stepRightPanelTab: (delta) => {
    const s = get();
    const sid = s.activeSessionId;
    const sessionTabs = sid ? s.sessionRightTabsBySession[sid] : undefined;
    const activeTab = sessionTabs?.active ?? s.rightPanelTab;

    // Mirror RightPanel.tsx's exact visual rail order: fixed global tabs first,
    // followed by the active session's opened session-scoped tabs.
    const globalOrder: RightPanelGlobalTab[] = ["files", "git"];
    if (s.terminalPosition !== "bottom") globalOrder.push("terminal");
    globalOrder.push("browser");
    // "orch" right-panel tab is temporarily hidden; keep stepRightPanelTab in sync.

    const sessionTabOrder: readonly SessionRightPanelTabId[] = [
      "turns",
      "sidechat",
      "sched",
      "github",
    ];
    const openSession = [...(sessionTabs?.open ?? [])];
    if (activeTab === "sched" && !openSession.includes("sched")) openSession.push("sched");
    if (activeTab === "github" && !openSession.includes("github")) openSession.push("github");
    const visibleSession = sessionTabOrder.filter((id) => openSession.includes(id));

    const visibleTabs: Array<RightPanelGlobalTab | SessionRightPanelTabId> = [
      ...globalOrder,
      ...visibleSession,
    ];
    if (visibleTabs.length <= 1) return;

    const idx = visibleTabs.indexOf(activeTab);
    const nextIdx =
      idx === -1
        ? delta > 0
          ? 0
          : visibleTabs.length - 1
        : (idx + delta + visibleTabs.length) % visibleTabs.length;
    const next = visibleTabs[nextIdx];
    if (!next) return;

    if (sessionTabOrder.includes(next as SessionRightPanelTabId)) {
      get().openSessionRightTab(next as SessionRightPanelTabId);
    } else {
      get().setRightPanelTab(next as RightPanelGlobalTab);
    }
  },

  openSessionRightTab: (tab, sessionId) => {
    const sid = sessionId ?? get().activeSessionId;
    if (!sid) return;
    set((s) => {
      const cur = s.sessionRightTabsBySession[sid] ?? { open: [], active: null as SessionRightPanelTabId | null };
      const open = cur.open.includes(tab) ? cur.open : [...cur.open, tab];
      return { sessionRightTabsBySession: { ...s.sessionRightTabsBySession, [sid]: { open, active: tab } } };
    });
  },

  closeSessionRightTab: (tab, sessionId) => {
    const sid = sessionId ?? get().activeSessionId;
    if (!sid) return;
    if (get().rightPanelTab === (tab as unknown as string)) {
      get().setRightPanelTab("files");
    }
    set((s) => {
      const cur = s.sessionRightTabsBySession[sid];
      if (!cur || !cur.open.includes(tab)) return {};
      return {
        sessionRightTabsBySession: {
          ...s.sessionRightTabsBySession,
          [sid]: { open: cur.open.filter((x) => x !== tab), active: cur.active === tab ? null : cur.active },
        },
      };
    });
  },

  setTerminalPosition: (position) => {
    set({ terminalPosition: position });
    void api.setting.set({ key: TERMINAL_POSITION_SETTING_KEY, value: position }).catch((err) => {
      console.error("setting.set(terminalPosition) failed:", err);
    });
    if (position === "bottom") {
      set({ bottomTerminalOpen: true });
      if (get().rightPanelTab === "terminal") {
        get().setRightPanelTab("files");
      }
    } else {
      set({ bottomTerminalOpen: false, rightOpen: true });
      get().setRightPanelTab("terminal");
    }
  },

  openSideChatPanel: () => {
    set({ rightOpen: true });
    // sidechat is a session-scoped tab — open it for the active session
    // (follows the session across switches).
    get().openSessionRightTab("sidechat");
    // Refresh the current main session's list if we have one (cheap; keeps
    // titles/status fresh after restarts or background changes).
    const parent = get().activeSessionId;
    if (parent) void get().hydrateSideChats(parent);
  },

  hydrateSideChats: async (parentSessionId) => {
    try {
      const { sessions } = await api.claude.listSideChats({ parentSessionId });
      set((s) => ({ sideChatsByParent: { ...s.sideChatsByParent, [parentSessionId]: sessions } }));
    } catch (err) {
      console.error("listSideChats failed:", err);
    }
  },

  createSideChat: async (opts) => {
    const s = get();
    const parentSessionId = s.activeSessionId;
    if (!parentSessionId) return;
    // Same send-model guard as sendPrompt: no default model — an unpicked
    // model or an empty provider blocks the side chat.
    const resolvedModel = resolveSendModel(s);
    if (!resolvedModel) {
      raiseModelGuard();
      return;
    }
    try {
      const { session } = await api.session.fork({
        sessionId: parentSessionId,
        kind: "side",
        ...(opts?.messageId ? { messageId: opts.messageId } : {}),
      });
      set((st) => {
        const existing = st.sideChatsByParent[parentSessionId] ?? [];
        return {
          sideChatsByParent: {
            ...st.sideChatsByParent,
            [parentSessionId]: existing.some((x) => x.id === session.id)
              ? existing.map((x) => (x.id === session.id ? session : x))
              : [session, ...existing],
          },
          activeSideChatId: session.id,
          // Side chats intentionally hide inherited parent UI messages so the
          // narrow panel stays focused on the new Q&A while the underlying
          // cloned transcript carries the full model context.
          messagesBySession: { ...st.messagesBySession, [session.id]: [] },
          hasMoreMessagesBySession: { ...st.hasMoreMessagesBySession, [session.id]: false },
          historyLoadedBySession: { ...st.historyLoadedBySession, [session.id]: true },
        };
      });
    } catch (err) {
      console.error("createSideChat failed:", err);
    }
  },

  selectSideChat: async (sessionId) => {
    set({ activeSideChatId: sessionId });
    // Lazy-load persisted history (no-op when already hydrated / live).
    await get().prefetchSessionMessages(sessionId);
  },

  closeSideChatView: () => set({ activeSideChatId: null }),

  askInSideChat: async (text, messageId) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const parent = get().activeSessionId;
    if (!parent) return;
    // Ensure the active side chat belongs to the CURRENT parent — the user
    // may have switched main sessions since the last one was opened (a stale
    // activeSideChatId would route the quote into another thread).
    let target = get().activeSideChatId;
    const activeSide = target
      ? (get().sideChatsByParent[parent] ?? []).find((s) => s.id === target)
      : undefined;
    // Re-fork if no side chat is open yet, OR if the active side chat is
    // still an unused "Quick ask" shell — that way selecting content after
    // new main-session turns refreshes the cloned context up to `messageId`.
    const isUnusedShell =
      !!activeSide &&
      activeSide.title === "Quick ask" &&
      (get().messagesBySession[activeSide.id]?.length ?? 0) === 0 &&
      !get().runningBySession[activeSide.id];
    if (!activeSide || isUnusedShell) {
      await get().createSideChat(messageId ? { messageId } : undefined);
      target = get().activeSideChatId;
      if (!target) return; // no model configured — config dialog is up
    }
    get().openSideChatPanel();
    set((s) => ({
      sideChatSeedBySession: { ...s.sideChatSeedBySession, [target as string]: trimmed },
    }));
  },

  drainSideChatSeed: (sessionId) => {
    set((s) => {
      if (!(sessionId in s.sideChatSeedBySession)) return {};
      const next = { ...s.sideChatSeedBySession };
      delete next[sessionId];
      return { sideChatSeedBySession: next };
    });
  },

  openSubagentTranscript: (sessionId, taskId) => {
    set({ pendingSubagentView: { sessionId, taskId }, rightOpen: true });
    // sidechat is a session-scoped tab — open it on the OWNING session (not
    // the global tab), so the transcript shows in that session's context.
    get().openSessionRightTab("sidechat", sessionId);
  },

  clearPendingSubagentView: () => {
    set({ pendingSubagentView: null });
  },

  setPendingBookmarkJump: (jump) => {
    set({ pendingBookmarkJump: jump });
  },

  clearPendingBookmarkJump: () => {
    set({ pendingBookmarkJump: null });
  },

  setCustomCommandsByProject: (projectId, commands) => {
    set((s) => ({
      customCommandsByProject: { ...s.customCommandsByProject, [projectId]: commands },
    }));
    void api.setting
      .set({ key: UI_CUSTOM_COMMANDS_BY_PROJECT_SETTING_KEY, value: JSON.stringify(get().customCommandsByProject) })
      .catch((err) => console.error("setting.set(customCommandsByProject) failed:", err));
  },

  addCustomCommand: (projectId, cmd) => {
    const prev = get().customCommandsByProject[projectId] ?? [];
    const next: CustomCommand = { ...cmd, id: `cmd-${Date.now().toString(36)}` };
    get().setCustomCommandsByProject(projectId, [...prev, next]);
  },

  updateCustomCommand: (projectId, cmd) => {
    const prev = get().customCommandsByProject[projectId] ?? [];
    get().setCustomCommandsByProject(
      projectId,
      prev.map((c) => (c.id === cmd.id ? cmd : c)),
    );
  },

  removeCustomCommand: (projectId, id) => {
    const prev = get().customCommandsByProject[projectId] ?? [];
    get().setCustomCommandsByProject(
      projectId,
      prev.filter((c) => c.id !== id),
    );
  },

  setBotFileWorkspace: (botId, workspaceId) => {
    set((s) => {
      if (!workspaceId) {
        if (!(botId in s.botFileWorkspaceByBot)) return s;
        const next = { ...s.botFileWorkspaceByBot };
        delete next[botId];
        return { botFileWorkspaceByBot: next };
      }
      if (s.botFileWorkspaceByBot[botId] === workspaceId) return s;
      return {
        botFileWorkspaceByBot: { ...s.botFileWorkspaceByBot, [botId]: workspaceId },
      };
    });
  },

  revealRightFilesPanel: () => {
    if (!isElectron) {
      set((s) => ({ mobileFilesRevealNonce: s.mobileFilesRevealNonce + 1 }));
      return;
    }
    const pre = get();
    const rightDrawerMode =
      !pre.rightOpen &&
      !pre.settingsOpen &&
      !pre.schedPageOpen &&
      !pre.browserPanelOpen &&
      !pre.widePanelOpen;
    set((s) => {
      const sid = s.activeSessionId;
      const curSessionTabs = sid ? s.sessionRightTabsBySession[sid] : undefined;
      const sessionTabsPatch =
        sid && curSessionTabs && curSessionTabs.active !== null
          ? {
              sessionRightTabsBySession: {
                ...s.sessionRightTabsBySession,
                [sid]: { ...curSessionTabs, active: null },
              },
            }
          : {};
      return {
        ...(rightDrawerMode
          ? { rightPeekOpen: true, leftPeekOpen: false }
          : { rightOpen: true }),
        rightPanelTab: "files" as const,
        ...sessionTabsPatch,
      };
    });
  },

  openFileInIde: (filePath, opts) => {
    if (!isElectron) {
      const segs = filePath.split(/[/\\]/);
      const name = segs[segs.length - 1] || filePath;
      set({
        mobileViewer: opts?.diff
          ? { kind: "diff", name, path: filePath, before: opts.before }
          : {
              kind: "file",
              name,
              path: filePath,
              ...(opts?.line != null ? { line: opts.line } : {}),
              ...(opts?.endLine != null ? { endLine: opts.endLine } : {}),
            },
      });
      return;
    }
    const pid = opts?.bucketKey ?? get().activeProjectId;
    if (!pid) return; // no active project - nothing to scope to
    const prev = get().ideOpenFilesByProject[pid] ?? [];
    const mode = get().ideEditorMode;
    const forceSidebar = opts?.forceSidebar === true;
    // Normalize for case-insensitive dedup on Windows/macOS: if the file is
    // already open under a different case (e.g. LSP returns `d:\foo` but the
    // file tree stored `D:\foo`), reuse the existing path string so we don't
    // create a duplicate tab. On Linux paths are case-sensitive as-is.
    const lowerFile = filePath.toLowerCase();
    const existing = prev.find((p) => p.toLowerCase() === lowerFile);
    const canonicalPath = existing ?? filePath;
    if (
      !navHistoryRevealing &&
      (opts?.line != null || canonicalPath !== (get().ideActiveFileByProject[pid] ?? null))
    ) {
      const outgoing = currentNavEntryFor(get, pid);
      if (outgoing) get().pushNavHistory(outgoing, pid);
    }
    const open =
      mode === "replace"
        ? [canonicalPath]
        : existing
          ? prev
          : [...prev, canonicalPath];
    if (mode === "replace") {
      const displayed = getDisplayedPath();
      for (const p of prev) {
        if (p !== canonicalPath && p !== displayed) disposeModel(p);
      }
    }
    const prevViewMode = get().ideFileViewModeByProject[pid] ?? {};
    const viewMode = { ...prevViewMode };
    if (opts?.diff) viewMode[canonicalPath] = "diff";
    else if (opts?.line != null) viewMode[canonicalPath] = "edit";
    else if (opts?.viewMode) viewMode[canonicalPath] = opts.viewMode;
    else if (
      !(canonicalPath in prevViewMode) &&
      (isMarkdownPath(canonicalPath) || isImagePath(canonicalPath) || isVideoPath(canonicalPath) || isPdfPath(canonicalPath) || isUnsupportedPath(canonicalPath))
    ) {
      viewMode[canonicalPath] = isMarkdownPath(canonicalPath) ? "wysiwyg" : "preview";
    }
    const prevDiffBefore = get().ideDiffBeforeByProject[pid] ?? {};
    const diffBefore =
      opts?.diff && opts.before != null
        ? { ...prevDiffBefore, [canonicalPath]: opts.before }
        : prevDiffBefore;
    const pre = get();
    const rightDrawerMode =
      !pre.rightOpen &&
      !pre.settingsOpen &&
      !pre.schedPageOpen &&
      !pre.browserPanelOpen &&
      !pre.widePanelOpen;
    const useSidebarPreview = forceSidebar || pre.tabsFilePreviewPlacement === "sidebar";
    set((s) => {
      const sid = s.activeSessionId;
      const curSessionTabs = sid ? s.sessionRightTabsBySession[sid] : undefined;
      const clearSessionTabPatch =
        useSidebarPreview && sid && curSessionTabs && curSessionTabs.active !== null
          ? {
              sessionRightTabsBySession: {
                ...s.sessionRightTabsBySession,
                [sid]: { ...curSessionTabs, active: null },
              },
            }
          : {};
      return {
        ideOpenFilesByProject: { ...s.ideOpenFilesByProject, [pid]: open },
        ideActiveFileByProject: { ...s.ideActiveFileByProject, [pid]: canonicalPath },
        ideFileViewModeByProject: { ...s.ideFileViewModeByProject, [pid]: viewMode },
        ideDiffBeforeByProject: { ...s.ideDiffBeforeByProject, [pid]: diffBefore },
        ...(!useSidebarPreview
          ? { activePluginPanelTab: null }
          : {}),
        ...(opts?.diff || rightDrawerMode ? {} : { ideFocusNonce: s.ideFocusNonce + 1 }),
        ...(!forceSidebar && s.tabsFilePreviewPlacement === "center"
          ? { centerTabFocus: "editor" as const }
          : {}),
        ...(useSidebarPreview
          ? {
              ...(rightDrawerMode
                ? { rightPeekOpen: true, leftPeekOpen: false }
                : { rightOpen: true }),
              rightPanelTab: "files" as const,
              ...clearSessionTabPatch,
              normalRightWidth: s.isRightPreviewExpanded ? s.normalRightWidth : s.rightWidth,
              rightWidth: clampRightWidth(
                Math.max(s.previewRightWidth, 950),
                centerRightRowWidth(s.leftOpen, s.leftWidthPct),
              ),
              isRightPreviewExpanded: true,
            }
          : {}),
        ...(opts?.line != null
          ? {
              idePendingReveal: {
                filePath: canonicalPath,
                line: opts.line,
                column: opts.column ?? 1,
                ...(opts.endLine != null && opts.endLine > opts.line
                  ? { endLine: opts.endLine }
                  : {}),
              },
              ideRevealNonce: s.ideRevealNonce + 1,
            }
          : {}),
      };
    });
    persistIdeBuckets(get);
  },

  clearIdePendingReveal: () => {
    if (get().idePendingReveal) set({ idePendingReveal: null });
  },

  pushNavHistory: (entry, bucketKey) => {
    const pid = bucketKey ?? get().activeProjectId;
    if (!pid) return;
    const back = get().navBackByProject[pid] ?? [];
    // Dedup a consecutive identical entry (guards against double-pushes when
    // a provider and openFileInIde both try to record the same jump origin).
    const top = back[back.length - 1];
    if (top && sameNavEntry(top, entry)) return;
    set((s) => ({
      navBackByProject: { ...s.navBackByProject, [pid]: [...back, entry].slice(-NAV_HISTORY_CAP) },
      // Any new navigation invalidates the forward stack (standard back/forward semantics).
      navForwardByProject: { ...s.navForwardByProject, [pid]: [] },
    }));
  },

  navigateBack: (opts) => {
    const pid = opts?.bucketKey ?? get().activeProjectId;
    if (!pid) return;
    const back = get().navBackByProject[pid] ?? [];
    if (back.length === 0) return;
    const target = back[back.length - 1];
    const cur = currentNavEntryFor(get, pid);
    const prevForward = get().navForwardByProject[pid] ?? [];
    const forward =
      cur && !sameNavEntry(cur, target)
        ? [...prevForward, cur].slice(-NAV_HISTORY_CAP)
        : prevForward;
    set((s) => ({
      navBackByProject: { ...s.navBackByProject, [pid]: back.slice(0, -1) },
      navForwardByProject: { ...s.navForwardByProject, [pid]: forward },
    }));
    navHistoryRevealing = true;
    try {
      get().openFileInIde(target.filePath, {
        line: target.line,
        column: target.column,
        bucketKey: opts?.bucketKey,
        forceSidebar: opts?.forceSidebar,
      });
    } finally {
      navHistoryRevealing = false;
    }
  },

  navigateForward: (opts) => {
    const pid = opts?.bucketKey ?? get().activeProjectId;
    if (!pid) return;
    const forward = get().navForwardByProject[pid] ?? [];
    if (forward.length === 0) return;
    const target = forward[forward.length - 1];
    const cur = currentNavEntryFor(get, pid);
    const prevBack = get().navBackByProject[pid] ?? [];
    const back =
      cur && !sameNavEntry(cur, target)
        ? [...prevBack, cur].slice(-NAV_HISTORY_CAP)
        : prevBack;
    set((s) => ({
      navBackByProject: { ...s.navBackByProject, [pid]: back },
      navForwardByProject: { ...s.navForwardByProject, [pid]: forward.slice(0, -1) },
    }));
    navHistoryRevealing = true;
    try {
      get().openFileInIde(target.filePath, {
        line: target.line,
        column: target.column,
        bucketKey: opts?.bucketKey,
        forceSidebar: opts?.forceSidebar,
      });
    } finally {
      navHistoryRevealing = false;
    }
  },

  closeFileInIde: (filePath, opts) => {
    const pid = opts?.bucketKey ?? get().activeProjectId;
    if (!pid) return;
    const prev = get().ideOpenFilesByProject[pid] ?? [];
    const idx = prev.indexOf(filePath);
    if (idx === -1) return; // not open — nothing to do
    const open = prev.filter((p) => p !== filePath);
    let active = get().ideActiveFileByProject[pid] ?? null;
    if (active === filePath) {
      active = open[idx - 1] ?? open[idx] ?? null;
    }
    if (getDisplayedPath() !== filePath) disposeModel(filePath);
    const prevViewMode = get().ideFileViewModeByProject[pid] ?? {};
    const viewMode = { ...prevViewMode };
    delete viewMode[filePath];
    const prevDiffBefore = get().ideDiffBeforeByProject[pid] ?? {};
    const diffBefore = { ...prevDiffBefore };
    delete diffBefore[filePath];
    const touchCenterFocus =
      !opts?.forceSidebar &&
      (pid === get().activeProjectId || get().activeProjectId === BOT_HOME_PROJECT_ID);
    set((s) => {
      const sid = s.activeSessionId;
      const planActive = !!(sid && s.planTabActiveBySession[sid]);
      return {
        ideOpenFilesByProject: { ...s.ideOpenFilesByProject, [pid]: open },
        ideActiveFileByProject: { ...s.ideActiveFileByProject, [pid]: active },
        ideFileViewModeByProject: { ...s.ideFileViewModeByProject, [pid]: viewMode },
        ideDiffBeforeByProject: { ...s.ideDiffBeforeByProject, [pid]: diffBefore },
        ...(touchCenterFocus && active == null && !planActive
          ? { centerTabFocus: "chat" as const }
          : {}),
      };
    });

    persistIdeBuckets(get);
  },

  replaceIdeFile: (prevPath, nextPath, opts) => {
    const pid = opts?.bucketKey ?? get().activeProjectId;
    if (!pid) return;
    const prev = get().ideOpenFilesByProject[pid] ?? [];
    const lowerPrev = prevPath.toLowerCase();
    const idx = prev.findIndex((p) => p.toLowerCase() === lowerPrev);
    if (idx === -1) {
      get().openFileInIde(nextPath, {
        bucketKey: opts?.bucketKey,
        forceSidebar: opts?.forceSidebar,
      });
      return;
    }
    const lowerNext = nextPath.toLowerCase();
    const existing = prev.find((p) => p.toLowerCase() === lowerNext);
    const canonicalNext = existing ?? nextPath;
    const open = prev.filter((p, i) => i !== idx && p !== canonicalNext);
    open.splice(Math.min(idx, open.length), 0, canonicalNext);
    if (getDisplayedPath() !== prevPath) disposeModel(prevPath);
    const prevViewMode = get().ideFileViewModeByProject[pid] ?? {};
    const viewMode = { ...prevViewMode };
    delete viewMode[prevPath];
    viewMode[canonicalNext] = "preview";
    const prevDiffBefore = get().ideDiffBeforeByProject[pid] ?? {};
    const diffBefore = { ...prevDiffBefore };
    delete diffBefore[prevPath];
    set((s) => ({
      ideOpenFilesByProject: { ...s.ideOpenFilesByProject, [pid]: open },
      ideActiveFileByProject: { ...s.ideActiveFileByProject, [pid]: canonicalNext },
      ideFileViewModeByProject: { ...s.ideFileViewModeByProject, [pid]: viewMode },
      ideDiffBeforeByProject: { ...s.ideDiffBeforeByProject, [pid]: diffBefore },
    }));

    persistIdeBuckets(get);
  },

  closeFilesUnderDir: (dirPath, opts) => {
    const pid = opts?.bucketKey ?? get().activeProjectId;
    if (!pid) return;
    const prefix = dirPath.endsWith("/") ? dirPath : dirPath + "/";
    const prevOpen = get().ideOpenFilesByProject[pid] ?? [];
    const removed = new Set(prevOpen.filter((p) => p.startsWith(prefix)));
    const open = prevOpen.filter((p) => !removed.has(p));
    let active = get().ideActiveFileByProject[pid] ?? null;
    if (active && removed.has(active)) {
      const idx = prevOpen.indexOf(active);
      active = open[idx - 1] ?? open[idx] ?? null;
    }
    const displayed = getDisplayedPath();
    for (const p of removed) {
      if (p !== displayed) disposeModel(p);
    }
    const prevViewMode = get().ideFileViewModeByProject[pid] ?? {};
    const viewMode: Record<string, FileViewMode> = {};
    for (const [k, v] of Object.entries(prevViewMode)) {
      if (!removed.has(k)) viewMode[k] = v;
    }
    const prevDiffBefore = get().ideDiffBeforeByProject[pid] ?? {};
    const diffBefore: Record<string, string> = {};
    for (const [k, v] of Object.entries(prevDiffBefore)) {
      if (!removed.has(k)) diffBefore[k] = v;
    }
    const dirKey = normalizeIdePathKey(dirPath);
    const prevExpanded = get().ideExpandedDirsByProject[pid] ?? [];
    const expanded = prevExpanded.filter((d) => {
      const dk = normalizeIdePathKey(d);
      return dk !== dirKey && !dk.startsWith(dirKey + "/");
    });
    const touchCenterFocus =
      !opts?.forceSidebar &&
      (pid === get().activeProjectId || get().activeProjectId === BOT_HOME_PROJECT_ID);
    set((s) => {
      const sid = s.activeSessionId;
      const planActive = !!(sid && s.planTabActiveBySession[sid]);
      return {
        ideOpenFilesByProject: { ...s.ideOpenFilesByProject, [pid]: open },
        ideActiveFileByProject: { ...s.ideActiveFileByProject, [pid]: active },
        ideFileViewModeByProject: { ...s.ideFileViewModeByProject, [pid]: viewMode },
        ideDiffBeforeByProject: { ...s.ideDiffBeforeByProject, [pid]: diffBefore },
        ideExpandedDirsByProject: { ...s.ideExpandedDirsByProject, [pid]: expanded },
        ...(touchCenterFocus && active == null && !planActive
          ? { centerTabFocus: "chat" as const }
          : {}),
      };
    });
    persistIdeBuckets(get);
  },

  renamePathInIde: (oldPath, newPath, isDir, bucketKey) => {
    const pid = bucketKey ?? get().activeProjectId;
    if (!pid) return;
    if (isDir) {
      const prefix = oldPath.endsWith("/") ? oldPath : oldPath + "/";
      const prevOpen = get().ideOpenFilesByProject[pid] ?? [];
      const hadDescendant = prevOpen.some((p) => p === oldPath || p.startsWith(prefix));
      const oldKey = normalizeIdePathKey(oldPath);
      const prevExpanded = get().ideExpandedDirsByProject[pid] ?? [];
      const hadExpanded = prevExpanded.some((d) => {
        const dk = normalizeIdePathKey(d);
        return dk === oldKey || dk.startsWith(oldKey + "/");
      });
      if (!hadDescendant && !hadExpanded) return;
      const displayedDir = getDisplayedPath();
      for (const p of prevOpen) {
        if (p !== displayedDir) disposeModel(p);
      }
      const open = prevOpen.map((p) => (p === oldPath ? newPath : p.startsWith(prefix) ? newPath + p.slice(oldPath.length) : p));
      let active = get().ideActiveFileByProject[pid] ?? null;
      if (active) {
        active = active === oldPath ? newPath : active.startsWith(prefix) ? newPath + active.slice(oldPath.length) : active;
      }
      const reKey = (obj: Record<string, FileViewMode> | Record<string, string>) => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(obj)) {
          if (k === oldPath) out[newPath] = v as string;
          else if (k.startsWith(prefix)) out[newPath + k.slice(oldPath.length)] = v as string;
          else out[k] = v as string;
        }
        return out;
      };
      const viewMode = reKey(get().ideFileViewModeByProject[pid] ?? {}) as Record<string, FileViewMode>;
      const diffBefore = reKey(get().ideDiffBeforeByProject[pid] ?? {});
      const expanded = prevExpanded.map((d) => {
        const dk = normalizeIdePathKey(d);
        if (dk === oldKey) return newPath;
        if (dk.startsWith(oldKey + "/")) return newPath + d.slice(oldPath.length);
        return d;
      });
      set((s) => ({
        ideOpenFilesByProject: { ...s.ideOpenFilesByProject, [pid]: open },
        ideActiveFileByProject: { ...s.ideActiveFileByProject, [pid]: active },
        ideFileViewModeByProject: { ...s.ideFileViewModeByProject, [pid]: viewMode },
        ideDiffBeforeByProject: { ...s.ideDiffBeforeByProject, [pid]: diffBefore },
        ideExpandedDirsByProject: { ...s.ideExpandedDirsByProject, [pid]: expanded },
      }));
      persistIdeBuckets(get);
      return;
    }
    const prevOpen = get().ideOpenFilesByProject[pid] ?? [];
    const idx = prevOpen.indexOf(oldPath);
    if (idx === -1) return;
    if (getDisplayedPath() !== oldPath) disposeModel(oldPath);
    const open = prevOpen.slice();
    open[idx] = newPath;
    let active = get().ideActiveFileByProject[pid] ?? null;
    if (active === oldPath) active = newPath;
    const reKey = <V>(obj: Record<string, V>): Record<string, V> => {
      if (!(oldPath in obj)) return obj;
      const out: Record<string, V> = {};
      for (const [k, v] of Object.entries(obj)) {
        out[k === oldPath ? newPath : k] = v;
      }
      return out;
    };
    const viewMode = reKey(get().ideFileViewModeByProject[pid] ?? {});
    const diffBefore = reKey(get().ideDiffBeforeByProject[pid] ?? {});
    set((s) => ({
      ideOpenFilesByProject: { ...s.ideOpenFilesByProject, [pid]: open },
      ideActiveFileByProject: { ...s.ideActiveFileByProject, [pid]: active },
      ideFileViewModeByProject: { ...s.ideFileViewModeByProject, [pid]: viewMode },
      ideDiffBeforeByProject: { ...s.ideDiffBeforeByProject, [pid]: diffBefore },
    }));
    persistIdeBuckets(get);
  },

  closeOtherFilesInIde: (keepFilePath, bucketKey) => {
    const pid = bucketKey ?? get().activeProjectId;
    if (!pid) return;
    const prev = get().ideOpenFilesByProject[pid] ?? [];
    if (!prev.includes(keepFilePath)) return;
    const open = [keepFilePath];
    const displayed = getDisplayedPath();
    for (const p of prev) {
      if (p !== keepFilePath && p !== displayed) disposeModel(p);
    }
    const prevViewMode = get().ideFileViewModeByProject[pid] ?? {};
    const viewMode: Record<string, FileViewMode> = {};
    if (keepFilePath in prevViewMode) viewMode[keepFilePath] = prevViewMode[keepFilePath];
    const prevDiffBefore = get().ideDiffBeforeByProject[pid] ?? {};
    const diffBefore: Record<string, string> = {};
    if (keepFilePath in prevDiffBefore) diffBefore[keepFilePath] = prevDiffBefore[keepFilePath];
    set((s) => ({
      ideOpenFilesByProject: { ...s.ideOpenFilesByProject, [pid]: open },
      ideActiveFileByProject: { ...s.ideActiveFileByProject, [pid]: keepFilePath },
      ideFileViewModeByProject: { ...s.ideFileViewModeByProject, [pid]: viewMode },
      ideDiffBeforeByProject: { ...s.ideDiffBeforeByProject, [pid]: diffBefore },
    }));
    persistIdeBuckets(get);
  },

  closeAllFilesInIde: (opts) => {
    const pid = opts?.bucketKey ?? get().activeProjectId;
    if (!pid) return;
    const prev = get().ideOpenFilesByProject[pid] ?? [];
    if (prev.length === 0) return;
    const displayed = getDisplayedPath();
    for (const p of prev) {
      if (p !== displayed) disposeModel(p);
    }
    const touchCenterFocus =
      !opts?.forceSidebar &&
      (pid === get().activeProjectId || get().activeProjectId === BOT_HOME_PROJECT_ID);
    set((s) => {
      const sid = s.activeSessionId;
      const planActive = !!(sid && s.planTabActiveBySession[sid]);
      return {
        ideOpenFilesByProject: { ...s.ideOpenFilesByProject, [pid]: [] },
        ideActiveFileByProject: { ...s.ideActiveFileByProject, [pid]: null },
        ideFileViewModeByProject: { ...s.ideFileViewModeByProject, [pid]: {} },
        ideDiffBeforeByProject: { ...s.ideDiffBeforeByProject, [pid]: {} },
        ...(touchCenterFocus && !planActive ? { centerTabFocus: "chat" as const } : {}),
      };
    });
    persistIdeBuckets(get);
  },

  setIdeActiveFile: (filePath, opts) => {
    const pid = opts?.bucketKey ?? get().activeProjectId;
    if (!pid) return;
    if (
      !navHistoryRevealing &&
      filePath !== (get().ideActiveFileByProject[pid] ?? null)
    ) {
      const outgoing = currentNavEntryFor(get, pid);
      if (outgoing) get().pushNavHistory(outgoing, pid);
    }
    const forceSidebar = opts?.forceSidebar === true;
    set((s) => ({
      ideActiveFileByProject: { ...s.ideActiveFileByProject, [pid]: filePath },
      ...(!forceSidebar ? { activePluginPanelTab: null } : {}),
      ...(!forceSidebar && s.displayMode === "tabs" && s.tabsFilePreviewPlacement === "center"
        ? { centerTabFocus: "editor" as const }
        : {}),
    }));
    persistIdeBuckets(get);
  },

  clearIdeActiveFile: (opts) => {
    const pid = opts?.bucketKey ?? get().activeProjectId;
    if (!pid) return;
    const touchCenterFocus =
      !opts?.forceSidebar &&
      (pid === get().activeProjectId || get().activeProjectId === BOT_HOME_PROJECT_ID);
    set((s) => ({
      ideActiveFileByProject: { ...s.ideActiveFileByProject, [pid]: null },
      ...(touchCenterFocus ? { centerTabFocus: "chat" as const } : {}),
      ...(s.isRightPreviewExpanded
        ? {
            rightWidth: s.normalRightWidth,
            isRightPreviewExpanded: false,
          }
        : {}),
    }));

    persistIdeBuckets(get);
  },

  /** Move an open file within the active project's editor tab strip.
   *  Mirrors `reorderTab` but scoped to ideOpenFilesByProject. */
  reorderIdeFile: (from, to, bucketKey) => {
    const pid = bucketKey ?? get().activeProjectId;
    if (!pid) return;
    const open = get().ideOpenFilesByProject[pid] ?? [];
    if (
      from === to ||
      from < 0 ||
      from >= open.length ||
      to < 0 ||
      to >= open.length
    ) {
      return;
    }
    const next = [...open];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    set((s) => ({
      ideOpenFilesByProject: { ...s.ideOpenFilesByProject, [pid]: next },
    }));
    persistIdeBuckets(get);
  },

  setIdeFileViewMode: (filePath, mode, bucketKey) => {
    const pid = bucketKey ?? get().activeProjectId;
    if (!pid) return;
    const prevViewMode = get().ideFileViewModeByProject[pid] ?? {};
    const viewMode = { ...prevViewMode, [filePath]: mode };
    set((s) => ({
      ideFileViewModeByProject: { ...s.ideFileViewModeByProject, [pid]: viewMode },
    }));
    // Not persisted (view mode is ephemeral — see the field doc).
  },

  setIdeEditorMode: (mode) => {
    // When switching to "replace", collapse the ACTIVE project's open-file
    // list to just the active file (if any) so the invariant "≤1 file open"
    // holds immediately for the project the user is looking at.
    if (mode === "replace") {
      const pid = get().activeProjectId;
      if (pid) {
        const active = get().ideActiveFileByProject[pid] ?? null;
        const open = active ? [active] : [];
        set((s) => ({
          ideEditorMode: mode,
          ideOpenFilesByProject: { ...s.ideOpenFilesByProject, [pid]: open },
        }));
        persistIdeBuckets(get);
      } else {
        set({ ideEditorMode: mode });
      }
    } else {
      set({ ideEditorMode: mode });
    }
    void api.setting
      .set({ key: UI_IDE_EDITOR_MODE_SETTING_KEY, value: mode })
      .catch((err) => console.error("setting.set(ideEditorMode) failed:", err));
  },

  setGitDiffOpenMode: (mode) => {
    set({ gitDiffOpenMode: mode });
    void api.setting
      .set({ key: UI_GIT_DIFF_OPEN_MODE_SETTING_KEY, value: mode })
      .catch((err) => console.error("setting.set(gitDiffOpenMode) failed:", err));
  },

  setDiffShowLineNumbers: (show) => {
    set({ diffShowLineNumbers: show });
    void api.setting
      .set({ key: UI_DIFF_SHOW_LINE_NUMBERS_SETTING_KEY, value: String(show) })
      .catch((err) => console.error("setting.set(diffShowLineNumbers) failed:", err));
  },

  openGitDiffDialogTab: (tab) => {
    set((s) => {
      // Dedup by file path: re-clicking the same file refreshes its snapshot
      // and moves it to the end (most-recent) rather than opening a duplicate.
      const existing = s.gitDiffDialogTabs.find((t) => t.id === tab.id);
      const tabs = existing
        ? s.gitDiffDialogTabs.map((t) => (t.id === tab.id ? { ...t, ...tab } : t))
        : [...s.gitDiffDialogTabs, tab];
      return {
        gitDiffDialogTabs: tabs,
        gitDiffDialogActiveId: tab.id,
        // Opening a tab always surfaces the dialog.
        gitDiffDialogOpen: true,
      };
    });
  },

  closeGitDiffDialogTab: (id) => {
    set((s) => {
      const idx = s.gitDiffDialogTabs.findIndex((t) => t.id === id);
      if (idx === -1) return {};
      const tabs = s.gitDiffDialogTabs.filter((t) => t.id !== id);
      // If the closed tab was active, shift to an adjacent one (prefer the
      // previous; otherwise the next; otherwise none).
      let activeId = s.gitDiffDialogActiveId;
      let open = s.gitDiffDialogOpen;
      if (activeId === id) {
        activeId = tabs[idx - 1]?.id ?? tabs[idx]?.id ?? null;
        // No tabs left -> close the dialog too.
        open = tabs.length > 0;
      }
      return { gitDiffDialogTabs: tabs, gitDiffDialogActiveId: activeId, gitDiffDialogOpen: open };
    });
  },

  setGitDiffDialogActive: (id) => {
    set({ gitDiffDialogActiveId: id });
  },

  setGitDiffDialogOpen: (open) => {
    set({ gitDiffDialogOpen: open });
  },

  setGitDiffDialogViewMode: (mode) => {
    set({ gitDiffDialogViewMode: mode });
  },

  toggleDirExpanded: (dirPath, bucketKey) => {
    const pid = bucketKey ?? get().activeProjectId;
    if (!pid) return;
    const targetKey = normalizeIdePathKey(dirPath);
    const prev = get().ideExpandedDirsByProject[pid] ?? [];
    const exists = prev.some((p) => normalizeIdePathKey(p) === targetKey);
    const open = exists
      ? prev.filter((p) => normalizeIdePathKey(p) !== targetKey)
      : [...prev, dirPath];
    set((s) => ({
      ideExpandedDirsByProject: { ...s.ideExpandedDirsByProject, [pid]: open },
    }));
    persistIdeBuckets(get);
  },

  setDirExpanded: (dirPath, open, bucketKey) => {
    const pid = bucketKey ?? get().activeProjectId;
    if (!pid) return;
    const targetKey = normalizeIdePathKey(dirPath);
    const prev = get().ideExpandedDirsByProject[pid] ?? [];
    const has = prev.some((p) => normalizeIdePathKey(p) === targetKey);
    let next: string[];
    if (open && !has) next = [...prev, dirPath];
    else if (!open && has) next = prev.filter((p) => normalizeIdePathKey(p) !== targetKey);
    else return; // already in the desired state
    set((s) => ({
      ideExpandedDirsByProject: { ...s.ideExpandedDirsByProject, [pid]: next },
    }));
    persistIdeBuckets(get);
  },

  saveFileContent: async (filePath, content) => {
    try {
      const { ok } = await api.file.writeFile({ filePath, content });
      return ok;
    } catch (err) {
      console.error("file.writeFile failed:", err);
      return false;
    }
  },

  saveIdeFilesFromModels: async (filePaths) => {
    const saved: string[] = [];
    for (const filePath of filePaths) {
      const value = getLatestContent(filePath);
      if (value === undefined) continue;
      const ok = await get().saveFileContent(filePath, value);
      if (ok) {
        updateBaseline(filePath, value);
        saved.push(filePath);
      }
    }
    return saved;
  },

  setGitDiffBefore: (filePath, before) => {
    get().setGitDiffPair(filePath, { before });
  },

  setGitDiffPair: (filePath, pair) => {
    const pid = get().activeProjectId;
    if (!pid) return;
    set((s) => ({
      gitDiffByProject: {
        ...s.gitDiffByProject,
        [pid]: { ...(s.gitDiffByProject[pid] ?? {}), [filePath]: pair },
      },
    }));
  },

  clearGitDiffBefore: (filePath) => {
    const pid = get().activeProjectId;
    if (!pid) return;
    set((s) => {
      const projMap = s.gitDiffByProject[pid];
      if (!projMap || !(filePath in projMap)) return {};
      const next = { ...projMap };
      delete next[filePath];
      return { gitDiffByProject: { ...s.gitDiffByProject, [pid]: next } };
    });
  },

  setCommitGenModel: (modelId) => {
    set({ commitGenModel: modelId });
    void api.setting
      .set({ key: UI_COMMIT_GEN_MODEL_SETTING_KEY, value: modelId ?? "" })
      .catch((err) => console.error("setting.set(commitGenModel) failed:", err));
  },

  setCommitGenPrompt: (prompt) => {
    set({ commitGenPrompt: prompt });
    void api.setting
      .set({ key: UI_COMMIT_GEN_PROMPT_SETTING_KEY, value: prompt })
      .catch((err) => console.error("setting.set(commitGenPrompt) failed:", err));
  },

  setConflictResolveModel: (modelId) => {
    set({ conflictResolveModel: modelId });
    void api.setting
      .set({ key: UI_CONFLICT_RESOLVE_MODEL_SETTING_KEY, value: modelId ?? "" })
      .catch((err) => console.error("setting.set(conflictResolveModel) failed:", err));
  },

  setTitleGenEnabled: (enabled) => {
    set({ titleGenEnabled: enabled });
    void api.setting
      .set({ key: UI_TITLE_GEN_ENABLED_SETTING_KEY, value: enabled ? "on" : "off" })
      .catch((err) => console.error("setting.set(titleGenEnabled) failed:", err));
  },

  setTitleGenModel: (modelId) => {
    set({ titleGenModel: modelId });
    void api.setting
      .set({ key: UI_TITLE_GEN_MODEL_SETTING_KEY, value: modelId ?? "" })
      .catch((err) => console.error("setting.set(titleGenModel) failed:", err));
  },

  setOutputStyle: (style) => {
    set({ outputStyle: style });
    void api.setting
      .set({ key: AGENT_OUTPUT_STYLE_SETTING_KEY, value: style ?? "" })
      .catch((err) => console.error("setting.set(outputStyle) failed:", err));
  },

  toggleCollapsedGitRepo: (repoPath) => {
    set((s) => {
      const next = { ...s.collapsedGitRepos };
      if (next[repoPath]) {
        delete next[repoPath]; // remove key when expanding
      } else {
        next[repoPath] = true;
      }
      void api.setting
        .set({ key: UI_GIT_COLLAPSED_REPOS_SETTING_KEY, value: JSON.stringify(next) })
        .catch((err) => console.error("setting.set(gitCollapsedRepos) failed:", err));
      return { collapsedGitRepos: next };
    });
  },
}));

// Whenever activeProjectId changes (via any path — selectProject, selectSession,
// openTab, closeTab, deleteProject, archiveProject, startSession, etc.), hide
// the outgoing project's native WebContentsView and exit pick mode so it can
// never bleed onto the newly active project's right panel.
useSessionStore.subscribe((state, prevState) => {
  if (state.activeProjectId === prevState.activeProjectId) return;
  const prevTab = prevState.browserActiveTabId
    ? prevState.browserTabs.find((t) => t.id === prevState.browserActiveTabId)
    : undefined;
  if (prevTab?.browserId) {
    if (prevTab.pickMode) {
      void api.browser.setPickMode({ browserId: prevTab.browserId, enabled: false });
    }
    void api.browser.hide({ browserId: prevTab.browserId });
  }
});

// Stable empty arrays (e.g. EMPTY_MESSAGES, EMPTY_TODOS) are exported
// directly at their declaration site (see the "Stable empty arrays" block
// above) so they can be imported individually without a re-export step.
