/**
 * Command registry for the Cmd/Ctrl+K command palette AND the global
 * keyboard-shortcut system. This is the single source of truth for "what
 * actions the app exposes": each command is a self-contained definition with
 * a label (search target), a group (visual cluster), an icon, a `perform`
 * that runs against the live store, and optionally a `defaultAccelerator`
 * that binds it to a keyboard chord out of the box.
 *
 * The shortcut system layers user overrides on top of `defaultAccelerator`
 * (see `lib/shortcuts.ts`): the *effective* binding for a command is its
 * override if present, else its default. The palette and the global keydown
 * listener share the same `perform`, so rebinding a chord needs no code
 * change — `collectCommands(state, overrides)` injects the resolved chord
 * into `shortcutHint` for display.
 *
 * Static commands are a module-level constant (their `perform` reads the live
 * store via the argument, never capturing stale state). Dynamic commands
 * (e.g. "switch to session X") are produced by `collectCommands()`, which
 * merges the static list with per-store-state items.
 *
 * i18n: static entries store a `labelKey` (a MessageId) instead of a baked
 * label; `collectCommands` resolves it against the live store locale so the
 * label is translated at collection time and consumers keep receiving a
 * plain `label: string`. `keywords` deliberately keep BOTH languages — they
 * are search targets (matched by `commandMatches`), never rendered, so a
 * Chinese query still finds commands while the UI is in English.
 * `COMMAND_GROUPS` values stay as-is: they double as stable bucket
 * identifiers for the settings shortcuts panel.
 */
import type { ComponentType } from "react";
import type { Accelerator, Locale } from "@contracts/ipc";
import type { SessionState } from "@renderer/stores/sessionStore.js";
import type { TablerIconProps } from "@renderer/lib/icons.js";
import { api } from "@renderer/lib/api.js";
import { isMac } from "@renderer/lib/platform.js";
import { DEFAULT_SHORTCUTS } from "@renderer/lib/shortcuts.js";
import { translate, type MessageId } from "@renderer/lib/i18n/core.js";
import {
  IconPlus,
  IconList,
  IconLayoutSidebarLeftExpand,
  IconLayoutSidebarRightExpand,
  IconLayoutSidebarRight,
  IconLayoutColumns,
  IconSquare,
  IconTerminal2,
  IconWorld,
  IconMessageChatbot,
  IconFolder,
  IconGitBranch,
  IconListDetails,
  IconSettings,
  IconSun,
  IconMoon,
  IconSearch,
  IconKeyboard,
  IconX,
  IconArrowsExchange,
  IconArrowsMaximize,
  IconFocus,
  IconArrowLeft,
  IconArrowRight,
  IconMicrophone,
  IconClock,
} from "@renderer/lib/icons.js";

/** Visual grouping label shown as a section header in the palette. */
export const COMMAND_GROUPS = [
  "会话",
  "视图",
  "布局",
  "编辑器",
  "外观",
] as const;
export type CommandGroup = (typeof COMMAND_GROUPS)[number];

export interface CommandDef {
  /** Stable id for keying / dedup. Also the key into the shortcut bindings. */
  id: string;
  /** Display label — also the primary search target. */
  label: string;
  group: CommandGroup;
  /** Extra lowercase keywords matched by the filter (alongside the label). */
  keywords?: string[];
  /** Leading icon. */
  icon?: ComponentType<TablerIconProps>;
  /**
   * Default keyboard chord for this command. The effective binding is the
   * user's override (if any) falling back to this. Commands without a
   * `defaultAccelerator` simply have no shortcut until the user binds one.
   */
  defaultAccelerator?: Accelerator;
  /**
   * Effective chord for display, filled in by `collectCommands` from the
   * user's overrides + `defaultAccelerator`. Purely presentational; the
   * global keydown listener resolves bindings independently.
   */
  shortcutHint?: string;
  /** Run the command. Called with the live store so actions are fresh. */
  perform: (s: SessionState) => void | Promise<void>;
  /** Return false to hide the command for the current state. */
  available?: (s: SessionState) => boolean;
}

/* ───────────────────── static commands ───────────────────── */

/** Focus state needed by `editorCenterTarget` — a narrow Pick so callers can
 *  pass any SessionState-shaped object. */
type CloseFocusState = Pick<
  SessionState,
  | "widePanelOpen"
  | "centerTabFocus"
  | "tabsFilePreviewPlacement"
  | "activeProjectId"
  | "ideActiveFileByProject"
  | "activeSessionId"
  | "planTabActiveBySession"
>;

/** What currently holds the unified center bar instead of the chat: the plan
 *  tab or an editor file. Mirrors the store's `isSessionChatOnScreen` rule —
 *  in full-center mode (`centerTabFocus === "editor"`) the editor covers the
 *  center; in `center-split` mode both sit side-by-side so the editor only
 *  wins when DOM focus is actually inside the editor pane. Null when the chat
 *  owns the close target. */
function editorCenterTarget(s: CloseFocusState): "file" | "plan" | null {
  if (s.widePanelOpen) {
    return null;
  }
  const sid = s.activeSessionId;
  const planActive = !!(sid && (s.planTabActiveBySession[sid] ?? false));
  const pid = s.activeProjectId;
  const activeFile = pid ? (s.ideActiveFileByProject[pid] ?? null) : null;

  if (s.tabsFilePreviewPlacement === "center-split") {
    const focusInEditor =
      typeof document !== "undefined" &&
      !!document.activeElement?.closest?.('[data-file-editor="true"], .monaco-editor');
    if (!focusInEditor) return null;
    if (planActive) return "plan";
    return activeFile ? "file" : null;
  }

  if (s.centerTabFocus !== "editor") {
    return null;
  }
  if (planActive) return "plan";
  if (s.tabsFilePreviewPlacement === "sidebar") return null;
  return activeFile ? "file" : null;
}

/** Internal shape: same as CommandDef but with a dictionary key instead of a
 *  baked label, resolved per-collect against the current UI locale. */
type StaticCommandDef = Omit<CommandDef, "label"> & {
  labelKey: MessageId;
  labelParams?: Record<string, string | number>;
};

const STATIC_COMMANDS: StaticCommandDef[] = [
  // ── 会话 ──
  {
    id: "session.new",
    labelKey: "layout.newSession",
    group: "会话",
    keywords: ["new", "session", "chat", "thread", "新建", "对话"],
    icon: IconPlus,
    defaultAccelerator: DEFAULT_SHORTCUTS["session.new"],
    perform: (s) => {
      void s.startSession();
    },
    available: (s) => s.activeProjectId !== null,
  },
  {
    id: "session.prev-tab",
    labelKey: "lib.commands.prevSessionTab",
    group: "会话",
    keywords: ["previous", "prev", "session", "tab", "switch", "上一个", "前一个", "切换", "会话", "标签"],
    icon: IconArrowLeft,
    defaultAccelerator: DEFAULT_SHORTCUTS["session.prev-tab"],
    perform: (s) => {
      s.stepSessionTab(-1);
    },
    available: (s) => s.openTabs.length > 1,
  },
  {
    id: "session.next-tab",
    labelKey: "lib.commands.nextSessionTab",
    group: "会话",
    keywords: ["next", "session", "tab", "switch", "下一个", "后一个", "切换", "会话", "标签"],
    icon: IconArrowRight,
    defaultAccelerator: DEFAULT_SHORTCUTS["session.next-tab"],
    perform: (s) => {
      s.stepSessionTab(1);
    },
    available: (s) => s.openTabs.length > 1,
  },
  ...Array.from({ length: 9 }, (_, i): StaticCommandDef => {
    const n = i + 1;
    const id = `session.tab-${n}`;
    return {
      id,
      labelKey: n === 9 ? "lib.commands.switchTabLast" : "lib.commands.switchTabIndex",
      labelParams: n === 9 ? undefined : { n },
      group: "会话",
      keywords: ["tab", "session", "switch", "jump", String(n), "切换", "会话", "标签", "直达"],
      icon: IconList,
      defaultAccelerator: DEFAULT_SHORTCUTS[id],
      perform: (s) => {
        s.selectSessionTabByIndex(n);
      },
      available: (s) => (n === 9 ? s.openTabs.length > 0 : s.openTabs.length >= n),
    };
  }),
  {
    id: "tab.close",
    labelKey: "lib.commands.closeTab",
    group: "会话",
    keywords: ["close", "tab", "关闭", "标签"],
    icon: IconX,
    defaultAccelerator: DEFAULT_SHORTCUTS["tab.close"],
    perform: (s) => {
      // Unified center bar / split editor: close whichever tab kind owns the
      // close target (the focused plan/file tab when the editor holds focus,
      // else the active session tab).
      const target = editorCenterTarget(s);
      if (target === "plan" && s.activeSessionId) {
        s.closePlanDrawer(s.activeSessionId);
        return;
      }
      if (target === "file" && s.activeProjectId) {
        const activeFile = s.ideActiveFileByProject[s.activeProjectId];
        if (activeFile) {
          s.closeFileInIde(activeFile);
          return;
        }
      }
      if (s.activeSessionId) s.closeTab(s.activeSessionId);
    },
    available: (s) => {
      if (s.openTabs.length > 0) return true;
      if (!s.activeSessionId) return false;
      return s.orchWorkersById[s.activeSessionId]?.kind === "bot-worker";
    },
  },
  {
    id: "session.close",
    labelKey: "lib.commands.closeSession",
    group: "会话",
    keywords: ["close", "session", "chat", "thread", "关闭", "会话"],
    icon: IconX,
    // Unlike tab.close (a center-tab command, tabs display-mode only), this
    // always targets the ACTIVE SESSION — the semantic the default ↓→ mouse
    // gesture wants. Context-aware like tab.close though: while the editor
    // holds the center (a file or plan tab is focused, tabs mode only), the
    // first stroke closes THAT — the user is looking at the editor, so
    // "close" must not yank the session out from under it — and only falls
    // back to the session once the editor is empty. Closes via the same
    // closeTab action, so running-turn handling (detach, keep streaming) and
    // focus flow are identical.
    perform: (s) => {
      const target = editorCenterTarget(s);
      if (target === "plan" && s.activeSessionId) {
        s.closePlanDrawer(s.activeSessionId);
        return;
      }
      if (target === "file" && s.activeProjectId) {
        const file = s.ideActiveFileByProject[s.activeProjectId];
        if (file) {
          s.closeFileInIde(file);
          return;
        }
      }
      // If focus is currently inside the files panel, close the active file
      const focusInFiles =
        typeof document !== "undefined" &&
        !!document.activeElement?.closest?.('[data-files-panel="true"]');
      if (focusInFiles && s.activeProjectId) {
        const file = s.ideActiveFileByProject[s.activeProjectId];
        if (file) {
          s.closeFileInIde(file);
          return;
        }
      }
      if (s.activeSessionId) s.closeTab(s.activeSessionId);
    },
    available: (s) =>
      s.activeSessionId !== null || editorCenterTarget(s) !== null,
  },

  // ── 视图 ──
  {
    id: "command.palette",
    labelKey: "lib.commands.openPalette",
    group: "视图",
    keywords: ["command", "palette", "search", "命令", "面板"],
    icon: IconKeyboard,
    defaultAccelerator: DEFAULT_SHORTCUTS["command.palette"],
    perform: (s) => {
      s.setCommandPaletteOpen(!s.commandPaletteOpen);
    },
  },
  {
    id: "view.right-panel.files",
    labelKey: "lib.commands.rightPanelFiles",
    group: "视图",
    keywords: ["files", "right", "panel", "文件", "右栏"],
    icon: IconFolder,
    perform: (s) => {
      s.setRightPanelTab("files");
      s.setRightOpen(true);
    },
  },
  {
    id: "files.search",
    labelKey: "lib.commands.searchFiles",
    group: "视图",
    keywords: ["search", "files", "grep", "搜索", "查找", "文件"],
    icon: IconSearch,
    defaultAccelerator: DEFAULT_SHORTCUTS["files.search"],
    perform: (s) => {
      s.setSearchDialogOpen(true);
    },
    available: (s) => s.activeProjectId !== null,
  },
  {
    id: "view.right-panel.git",
    labelKey: "lib.commands.rightPanelGit",
    group: "视图",
    keywords: ["git", "right", "panel", "右栏"],
    icon: IconGitBranch,
    perform: (s) => {
      s.setRightPanelTab("git");
      s.setRightOpen(true);
    },
  },
  {
    id: "view.right-panel.turns",
    labelKey: "lib.commands.rightPanelTurns",
    group: "视图",
    keywords: ["turns", "flow", "timeline", "usage", "轮次", "流程", "时间线", "右栏"],
    icon: IconListDetails,
    perform: (s) => {
      // turns is a session-scoped tab — open it for the active session (the
      // rail's "+" menu does the same).
      s.openSessionRightTab("turns");
      s.setRightOpen(true);
    },
  },
  {
    id: "view.right-panel.prev-tab",
    labelKey: "lib.commands.rightPanelPrevTab",
    group: "视图",
    keywords: ["previous", "prev", "right", "panel", "tab", "switch", "右栏", "右侧", "上一个", "切换", "面板", "标签"],
    icon: IconArrowLeft,
    defaultAccelerator: DEFAULT_SHORTCUTS["view.right-panel.prev-tab"],
    perform: (s) => {
      // Park focus on the persistent RightPanel shell BEFORE stepping so
      // unmounting the outgoing tab body doesn't drop focus to document.body
      // and kick consecutive Alt+←/→ presses back to center session tabs.
      if (typeof document !== "undefined") {
        document.querySelector<HTMLElement>('[data-right-panel="true"]')?.focus({ preventScroll: true });
      }
      s.stepRightPanelTab(-1);
    },
    available: (s) =>
      (s.rightOpen || s.rightPeekOpen) &&
      !s.settingsOpen &&
      !s.schedPageOpen &&
      !s.browserPanelOpen,
  },
  {
    id: "view.right-panel.next-tab",
    labelKey: "lib.commands.rightPanelNextTab",
    group: "视图",
    keywords: ["next", "right", "panel", "tab", "switch", "右栏", "右侧", "下一个", "切换", "面板", "标签"],
    icon: IconArrowRight,
    defaultAccelerator: DEFAULT_SHORTCUTS["view.right-panel.next-tab"],
    perform: (s) => {
      if (typeof document !== "undefined") {
        document.querySelector<HTMLElement>('[data-right-panel="true"]')?.focus({ preventScroll: true });
      }
      s.stepRightPanelTab(1);
    },
    available: (s) =>
      (s.rightOpen || s.rightPeekOpen) &&
      !s.settingsOpen &&
      !s.schedPageOpen &&
      !s.browserPanelOpen,
  },
  {
    id: "view.settings",
    labelKey: "lib.commands.openSettings",
    group: "视图",
    keywords: ["settings", "preferences", "设置", "偏好"],
    icon: IconSettings,
    defaultAccelerator: DEFAULT_SHORTCUTS["view.settings"],
    perform: (s) => {
      s.setSettingsOpen(true);
    },
  },
  {
    id: "view.sched-center",
    labelKey: "lib.commands.openSchedCenter",
    group: "视图",
    keywords: ["schedule", "automation", "cron", "task", "定时", "任务", "自动化", "调度"],
    icon: IconClock,
    perform: (s) => {
      s.setSchedPageOpen(true);
    },
  },
  {
    id: "automation.new",
    labelKey: "lib.commands.newSchedTask",
    group: "会话",
    keywords: ["schedule", "new", "automation", "cron", "定时", "新建", "任务"],
    icon: IconClock,
    perform: (s) => {
      s.openSchedCenterEditor({ mode: "create" });
    },
  },
  {
    id: "chat.focus-input",
    labelKey: "lib.commands.focusComposer",
    group: "视图",
    keywords: ["focus", "chat", "input", "composer", "聚焦", "输入"],
    icon: IconFocus,
    defaultAccelerator: DEFAULT_SHORTCUTS["chat.focus-input"],
    perform: () => {
      // The composer is a Tiptap contentEditable; its inner .ProseMirror node
      // is the actual focusable element. Reaching it via querySelector keeps
      // this command decoupled from the composer's ref/imperative handle.
      const el = document.querySelector<HTMLElement>(
        ".composer-host .ProseMirror",
      );
      if (el) el.focus();
    },
  },

  // ── 布局 ──
  {
    id: "layout.toggle-left",
    labelKey: "lib.commands.toggleLeft",
    group: "布局",
    keywords: ["left", "sidebar", "toggle", "左侧", "侧栏"],
    icon: IconLayoutSidebarLeftExpand,
    defaultAccelerator: DEFAULT_SHORTCUTS["layout.toggle-left"],
    // Hidden while wide-panel (3:7) mode is on: the left sidebar is locked
    // closed there and must not be reopened via palette/shortcut.
    available: (s) => !s.widePanelOpen,
    perform: (s) => {
      s.setLeftOpen(!s.leftOpen);
    },
  },
  {
    id: "layout.toggle-right",
    labelKey: "lib.commands.toggleRight",
    group: "布局",
    keywords: ["right", "sidebar", "panel", "toggle", "右侧", "右栏"],
    icon: IconLayoutSidebarRightExpand,
    defaultAccelerator: DEFAULT_SHORTCUTS["layout.toggle-right"],
    perform: (s) => {
      s.setRightOpen(!s.rightOpen);
    },
  },
  {
    id: "layout.toggle-bottom-terminal",
    labelKey: "lib.commands.toggleTerminal",
    group: "布局",
    keywords: ["terminal", "sidebar", "toggle", "终端", "侧边栏"],
    icon: IconTerminal2,
    defaultAccelerator: DEFAULT_SHORTCUTS["layout.toggle-bottom-terminal"],
    perform: (s) => {
      if (s.terminalPosition === "bottom") {
        s.setBottomTerminalOpen(!s.bottomTerminalOpen);
      } else {
        if (!s.rightOpen) {
          s.setRightOpen(true);
          s.setRightPanelTab("terminal");
        } else if (s.rightPanelTab === "terminal") {
          s.setRightOpen(false);
        } else {
          s.setRightPanelTab("terminal");
        }
      }
    },
  },
  {
    id: "layout.toggle-browser",
    labelKey: "lib.commands.toggleBrowser",
    group: "布局",
    keywords: ["browser", "web", "toggle", "浏览器", "网页"],
    icon: IconWorld,
    defaultAccelerator: DEFAULT_SHORTCUTS["layout.toggle-browser"],
    perform: (s) => {
      // Browser is a fixed global right-panel tab. Toggle it on (opening the
      // right panel if closed); pressing again while showing returns to the
      // previous global tab.
      const sessActive = s.activeSessionId
        ? s.sessionRightTabsBySession[s.activeSessionId]?.active
        : null;
      const effTab = sessActive ?? s.rightPanelTab;
      if (s.browserPanelOpen) {
        s.setBrowserPanelOpen(false);
        return;
      }
      if (s.rightOpen && effTab === "browser") {
        s.setRightPanelTab(s.browserLastGlobalTab || "files");
      } else {
        s.setRightPanelTab("browser");
        s.setRightOpen(true);
      }
    },
  },
  {
    id: "sidechat.open",
    labelKey: "lib.commands.openSideChat",
    group: "布局",
    keywords: ["sidechat", "subsession", "sub-session", "quick ask", "question", "ask", "子会话", "问答", "提问", "快速问答"],
    icon: IconMessageChatbot,
    defaultAccelerator: DEFAULT_SHORTCUTS["sidechat.open"],
    perform: (s) => {
      // Reveal the right panel + focus the ask tab. No session is created —
      // creation is the explicit "+ 新建子会话" action inside the panel, so
      // the shortcut never litters hidden sessions on casual presses.
      s.openSideChatPanel();
    },
  },
  {
    id: "layout.toggle-wide-panel",
    labelKey: "lib.commands.toggleWide",
    group: "布局",
    keywords: ["wide", "panel", "fullscreen", "width", "宽屏", "全屏", "3:7", "右栏"],
    icon: IconArrowsMaximize,
    defaultAccelerator: DEFAULT_SHORTCUTS["layout.toggle-wide-panel"],
    perform: (s) => {
      // 3:7 layout: hide the left sidebar + center editor and show the chat
      // column + full right panel. Entering snapshots the layout for restore on
      // exit; the right panel keeps its current tab.
      s.setWidePanelOpen(!s.widePanelOpen);
    },
  },
  {
    id: "layout.editor-placement-center",
    labelKey: "lib.commands.editorPlacementCenter",
    group: "布局",
    keywords: ["editor", "placement", "layout", "center", "full", "编辑器", "中间", "独占", "标签"],
    icon: IconSquare,
    available: (s) => !s.widePanelOpen,
    perform: (s) => {
      s.setTabsFilePreviewPlacement("center");
    },
  },
  {
    id: "layout.editor-placement-center-split",
    labelKey: "lib.commands.editorPlacementCenterSplit",
    group: "布局",
    keywords: ["editor", "placement", "layout", "split", "side", "center", "编辑器", "分屏", "平分", "中间", "并排"],
    icon: IconLayoutColumns,
    available: (s) => !s.widePanelOpen,
    perform: (s) => {
      s.setTabsFilePreviewPlacement("center-split");
    },
  },
  {
    id: "layout.editor-placement-sidebar",
    labelKey: "lib.commands.editorPlacementSidebar",
    group: "布局",
    keywords: ["editor", "placement", "layout", "sidebar", "right", "preview", "编辑器", "右侧", "侧边栏", "双栏", "预览"],
    icon: IconLayoutSidebarRight,
    available: (s) => !s.widePanelOpen,
    perform: (s) => {
      s.setTabsFilePreviewPlacement("sidebar");
    },
  },

  // ── 编辑器 ──
  {
    id: "editor.nav-back",
    labelKey: "lib.commands.navBack",
    group: "编辑器",
    keywords: ["back", "navigate", "history", "editor", "返回", "上一处", "后退", "编辑器"],
    icon: IconArrowLeft,
    defaultAccelerator: DEFAULT_SHORTCUTS["editor.nav-back"],
    // Always listed (also in the shortcuts settings panel); performs a safe
    // no-op when the back stack is empty, like VS Code's navigateBack.
    perform: (s) => {
      s.navigateBack();
    },
  },
  {
    id: "editor.nav-forward",
    labelKey: "lib.commands.navForward",
    group: "编辑器",
    keywords: ["forward", "navigate", "history", "editor", "前进", "下一处", "编辑器"],
    icon: IconArrowRight,
    defaultAccelerator: DEFAULT_SHORTCUTS["editor.nav-forward"],
    perform: (s) => {
      s.navigateForward();
    },
  },

  // ── 外观 ──
  {
    id: "appearance.theme.light",
    labelKey: "lib.commands.themeLight",
    group: "外观",
    keywords: ["theme", "light", "主题", "浅色", "亮色"],
    icon: IconSun,
    perform: () => {
      void api.theme.set({ theme: "light" });
    },
  },
  {
    id: "appearance.theme.dark",
    labelKey: "lib.commands.themeDark",
    group: "外观",
    keywords: ["theme", "dark", "主题", "深色", "暗色"],
    icon: IconMoon,
    perform: () => {
      void api.theme.set({ theme: "dark" });
    },
  },
  {
    id: "appearance.theme.toggle",
    labelKey: "lib.commands.themeToggle",
    group: "外观",
    keywords: ["toggle", "theme", "切换", "主题"],
    icon: IconArrowsExchange,
    defaultAccelerator: DEFAULT_SHORTCUTS["appearance.theme.toggle"],
    perform: () => {
      // Derive the current effective theme from the <html> class set by
      // useTheme (kept in sync with the persisted preference + OS). Toggling
      // then writes the explicit opposite so it sticks across restarts.
      const isDark = document.documentElement.classList.contains("dark");
      void api.theme.set({ theme: isDark ? "light" : "dark" });
    },
  },
];

/* ───────────────────── dynamic commands ───────────────────── */

/** Resolve a static command's display label. session.close is context-aware
 *  (it closes the focused file/plan while the editor holds the center), so
 *  its label resolves against the live state — the palette and the gesture
 *  badge must name what the command will actually do right now. */
function commandLabel(
  cmd: StaticCommandDef,
  s: SessionState,
  locale: Locale,
): string {
  if (cmd.id === "session.close") {
    switch (editorCenterTarget(s)) {
      case "file":
        return translate(locale, "lib.commands.closeFocusedFile");
      case "plan":
        return translate(locale, "lib.commands.closeFocusedPlan");
      default:
        return translate(locale, "lib.commands.closeSession");
    }
  }
  return translate(locale, cmd.labelKey, cmd.labelParams);
}

/** Build the full command list for the current store state.
 *
 *  Merges the static commands with dynamic "switch to session X" entries
 *  (one per session in the active project's loaded page). `s` is the live
 *  store snapshot — the palette passes `useSessionStore.getState()` so
 *  `perform` runs against fresh actions.
 *
 *  `overrides` (optional) injects each command's *effective* shortcut into
 *  `shortcutHint` for display: the user's override if present, else the
 *  command's `defaultAccelerator`. The global keydown listener resolves
 *  bindings from the same source, so what the palette shows always matches
 *  what the keyboard does. Rendering is platform-aware (⌘ on mac, Ctrl
 *  elsewhere) via `acceleratorToDisplayString`. */
export function collectCommands(s: SessionState): CommandDef[] {
  const locale = s.locale;
  const cmds: CommandDef[] = STATIC_COMMANDS.filter(
    (c) => !c.available || c.available(s),
  ).map((c) => ({ ...c, label: commandLabel(c, s, locale) }));

  // Dynamic: "switch to session" — one per session in the active project's
  // currently-loaded page. Rendered under the 会话 group so the user can
  // fuzzy-jump to any open thread.
  const pid = s.activeProjectId;
  const sessions = pid ? s.sessionsByProject[pid] ?? [] : [];
  for (const sess of sessions) {
    const title = sess.title?.trim() || translate(locale, "lib.untitledSession");
    cmds.push({
      id: `session.switch.${sess.id}`,
      label: translate(locale, "lib.commands.switchToSession", { title }),
      group: "会话",
      keywords: ["switch", "session", "open", "tab", "切换", "跳转", title],
      icon: IconList,
      perform: (store) => {
        void store.openTab(sess.id);
      },
    });
  }

  return cmds;
}

/** Resolve a static command's display label by id, WITHOUT the `available`
 *  filtering `collectCommands` applies — for surfaces that must name a
 *  command even while it's currently filtered out (the mouse-gesture badge,
 *  conflict prompts). Dynamic `session.switch.*` ids and unknowns return
 *  null; callers fall back to whatever they have. Pass the live store state
 *  (the gesture hook has it) so the context-aware session.close names its
 *  actual target in the current center-pane state; without it the label
 *  falls back to the default "close session" wording. */
export function commandDisplayName(
  id: string,
  locale: Locale,
  state?: SessionState,
): string | null {
  const cmd = STATIC_COMMANDS.find((c) => c.id === id);
  if (!cmd) return null;
  if (state) return commandLabel(cmd, state, locale);
  return translate(locale, cmd.labelKey, cmd.labelParams);
}

/** Look up a static command's group / icon / defaultAccelerator metadata
 *  regardless of `available`. Used by settings panels for filtered-out rows. */
export function staticCommandMeta(
  id: string,
): (Pick<CommandDef, "group" | "icon" | "defaultAccelerator"> & { order: number }) | null {
  const idx = STATIC_COMMANDS.findIndex((c) => c.id === id);
  if (idx === -1) return null;
  const cmd = STATIC_COMMANDS[idx];
  return {
    order: idx,
    group: cmd.group,
    icon: cmd.icon,
    defaultAccelerator: cmd.defaultAccelerator,
  };
}

/** Case-insensitive substring match against a command's label + keywords.
 *  An empty query matches everything. */
export function commandMatches(cmd: CommandDef, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (cmd.label.toLowerCase().includes(q)) return true;
  return (cmd.keywords ?? []).some((k) => k.toLowerCase().includes(q));
}

/** Re-exported for the settings panel + shortcut listener. The platform
 *  label is also handy for UI hints ("hold ⌘/Ctrl to…"). */
export { isMac };
