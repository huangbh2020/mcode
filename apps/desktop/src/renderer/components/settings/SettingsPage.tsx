import { useEffect, useState, type ComponentType } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useI18n, type MessageId } from "@renderer/lib/i18n/index.js";
import { ThreePaneLayout } from "@renderer/components/layout/ThreePaneLayout.js";
import {
  IconSettings,
  IconPalette,
  IconKeyboard,
  IconRobot,
  IconSparkles,
  IconBell,
  IconBrandGit,
  IconBrandGithub,
  IconTerminal2,
  IconWorld,
  IconDeviceDesktop,
  IconCode,
  IconInfoCircle,
  IconChartBar,
  IconMicrophone,
  IconHandMove,
  IconPackage,
  IconPuzzle,
  McpIcon,
  type TablerIconProps,
} from "@renderer/lib/icons.js";
import { CustomModelsPanel } from "./CustomModelsPanel.js";
import { AgentsPanel } from "./AgentsPanel.js";
import { RuntimesPanel } from "./RuntimesPanel.js";
import { SkillsPanel } from "./SkillsPanel.js";
import { McpPanel } from "./McpPanel.js";
import { PluginsPanel } from "./PluginsPanel.js";
import { AppearancePanel } from "./AppearancePanel.js";
import { ShortcutsPanel } from "./ShortcutsPanel.js";
import { GesturesPanel } from "./GesturesPanel.js";
import { GeneralPanel } from "./GeneralPanel.js";
import { GitPanel } from "./GitPanel.js";
import { GitHubSettingsPanel } from "./GitHubSettingsPanel.js";
import { TerminalPanel } from "./TerminalPanel.js";
import { BrowserPanel } from "./BrowserPanel.js";
import { ComputerUsePanel } from "./DesktopControlSection.js";
import { LspLanguagesPanel } from "./LspLanguagesPanel.js";
import { NotificationsPanel } from "./NotificationsPanel.js";
import { VoicePanel } from "./VoicePanel.js";
import { UsagePanel } from "./UsagePanel.js";
import { AboutPanel } from "./AboutPanel.js";

/**
 * Settings page with a left functional menu + right content panel layout.
 *
 * Rendered as a sibling view to the workspace (toggled by `settingsOpen` in
 * the session store). Reuses the same ThreePaneLayout shell as the main
 * workspace - the only difference is the right sidebar is collapsed and the
 * left sidebar hosts the settings navigation instead of the project tree.
 *
 * The nav is grouped into 5 labeled clusters (通用 → AI 能力 → 输入与提醒 →
 * 工作台 → 系统) so 14 flat items don't read as one undifferentiated list;
 * the group eyebrow is inert (not selectable). Deep links via
 * `setSettingsOpen(true, sectionId)` still address individual items.
 *
 * Note: the legacy “Claude CLI 路径” panel was removed - the Agent SDK bundles
 * its own claude binary, so an externally-configured path is no longer used.
 */
type SectionId = "general" | "runtimes" | "custom-models" | "agents" | "skills" | "mcp" | "plugins" | "appearance" | "shortcuts" | "gestures" | "voice" | "notifications" | "git" | "github" | "terminal" | "browser" | "computer-use" | "lsp-languages" | "usage" | "about";

interface NavItem {
  id: SectionId;
  labelKey: MessageId;
  icon: ComponentType<TablerIconProps>;
}

interface NavGroup {
  labelKey: MessageId;
  items: NavItem[];
}

/** Settings nav sidebar width (px). Fixed — the workspace sidebar is now a
 *  percentage of the window (leftWidthPct) and no longer shares a width with
 *  the titlebar's retired left strip, so there's nothing to stay aligned
 *  with. 240px keeps labels comfortable while giving the content column (the
 *  main stage) as much room as possible. */
const SETTINGS_NAV_WIDTH = 240;

const NAV_GROUPS: NavGroup[] = [
  {
    labelKey: "settings.navGroup.general",
    items: [
      { id: "general", labelKey: "settings.nav.general", icon: IconSettings },
      { id: "appearance", labelKey: "settings.nav.appearance", icon: IconPalette },
    ],
  },
  {
    labelKey: "settings.navGroup.ai",
    items: [
      { id: "custom-models", labelKey: "settings.nav.customModels", icon: IconRobot },
      { id: "agents", labelKey: "orch.settings.panelTitle", icon: IconSparkles },
      { id: "runtimes", labelKey: "settings.nav.runtimes", icon: IconPackage },
      { id: "plugins", labelKey: "settings.nav.plugins", icon: IconPuzzle },
      { id: "skills", labelKey: "settings.nav.skills", icon: IconSparkles },
      { id: "mcp", labelKey: "settings.nav.mcp", icon: McpIcon },
    ],
  },
  {
    labelKey: "settings.navGroup.input",
    items: [
      { id: "voice", labelKey: "settings.nav.voice", icon: IconMicrophone },
      { id: "shortcuts", labelKey: "settings.nav.shortcuts", icon: IconKeyboard },
      { id: "gestures", labelKey: "settings.nav.gestures", icon: IconHandMove },
      { id: "notifications", labelKey: "settings.nav.notifications", icon: IconBell },
    ],
  },
  {
    labelKey: "settings.navGroup.workbench",
    items: [
      { id: "git", labelKey: "settings.nav.git", icon: IconBrandGit },
      { id: "github", labelKey: "github.tabName", icon: IconBrandGithub },
      { id: "terminal", labelKey: "settings.nav.terminal", icon: IconTerminal2 },
      { id: "browser", labelKey: "settings.nav.browser", icon: IconWorld },
      { id: "computer-use", labelKey: "settings.nav.computerUse", icon: IconDeviceDesktop },
      { id: "lsp-languages", labelKey: "settings.nav.lsp", icon: IconCode },
    ],
  },
  {
    labelKey: "settings.navGroup.system",
    items: [
      { id: "usage", labelKey: "settings.nav.usage", icon: IconChartBar },
      { id: "about", labelKey: "settings.nav.about", icon: IconInfoCircle },
    ],
  },
];

/** Temporarily hidden in settings nav (CustomPromptSection moved to General); flip to true to restore. */
const SHOW_ORCH_SETTINGS_TAB: boolean = false;

const VISIBLE_NAV_GROUPS: NavGroup[] = SHOW_ORCH_SETTINGS_TAB
  ? NAV_GROUPS
  : NAV_GROUPS.map((g) => ({
      ...g,
      items: g.items.filter((item) => item.id !== "agents"),
    }));

/** Flat nav items (group order preserved) — used to validate deep-link ids. */
const NAV_ITEMS: NavItem[] = VISIBLE_NAV_GROUPS.flatMap((g) => g.items);

export function SettingsPage() {
  const { t } = useI18n();
  const setSettingsOpen = useSessionStore((s) => s.setSettingsOpen);
  // SettingsPage mounts fresh each time the modal opens (App.tsx conditionally
  // renders it on `settingsOpen`), so this useState reads the requested
  // section once per open. Callers pass a section via setSettingsOpen(true, id)
  // — e.g. the composer's "管理模型…" entry targets "custom-models" / "pi-models".
  // A plain gear click (no section) restores the last-viewed section
  // (settingsLastSection, persisted in the settings table); first-ever open
  // lands on the first nav item ("常规").
  const settingsSection = useSessionStore((s) => s.settingsSection);
  const settingsLastSection = useSessionStore((s) => s.settingsLastSection);
  const setSettingsLastSection = useSessionStore((s) => s.setSettingsLastSection);
  const normalizedTargetSection = settingsSection?.startsWith("custom-models:")
    ? "custom-models"
    : settingsSection;
  const [active, setActive] = useState<SectionId>(
    () =>
      ([normalizedTargetSection, settingsLastSection].find(
        (id): id is SectionId => !!id && NAV_ITEMS.some((n) => n.id === id),
      ) ?? NAV_ITEMS[0].id),
  );

  // Remember the section the user lands on (clicked nav item or deep link) so
  // the next plain open returns to it. The store action early-returns on
  // same-value, so a no-navigation open writes nothing.
  useEffect(() => {
    setSettingsLastSection(active);
  }, [active, setSettingsLastSection]);

  // Esc returns to the workspace (preserves the modal's keyboard shortcut).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSettingsOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setSettingsOpen]);

  return (
    <ThreePaneLayout
      left={
        <nav
          className="px-2 py-3"
          style={{ fontSize: "var(--right-panel-font-size)" }}
        >
          {VISIBLE_NAV_GROUPS.map((group, gi) => (
            <div key={group.labelKey} className={gi === 0 ? "pb-1" : "pb-1 pt-4"}>
              <div className="px-3 pb-1 text-[0.7143em] font-medium uppercase tracking-wider text-content-subtle">
                {t(group.labelKey)}
              </div>
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const isActive = item.id === active;
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      onClick={() => setActive(item.id)}
                      className={cn(
                        "relative flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left transition-colors",
                        isActive
                          ? "bg-accent/15 font-medium text-accent"
                          : "text-content-muted hover:bg-surface-hover/70 hover:text-content",
                      )}
                    >
                      {isActive && (
                        <span className="absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-accent" />
                      )}
                      <Icon
                        size={16}
                        className={cn(
                          "shrink-0",
                          isActive ? "text-accent" : "text-content-subtle",
                        )}
                      />
                      {t(item.labelKey)}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>
      }
      center={
        <div
          // `h-full` (not flex-1) is required here: the parent in
          // ThreePaneLayout is a non-flex `overflow-hidden` box, so `flex-1`
          // was inert and this wrapper fell back to content height. That broke
          // the height chain — child panels using `h-full` couldn't resolve,
          // their internal `overflow-y-auto` regions never scrolled, and tall
          // content (e.g. a long skill list) pushed the bottom "新建" button
          // off-screen (clipped by the outer overflow-hidden). h-full makes this
          // wrapper a definite height so child panels fill it and scroll
          // internally; overflow-y-auto still lets non-internal-scroll panels
          // (Git/Terminal/About) scroll when their content is tall.
          //
          // NO top padding: Chromium anchors a `sticky top-0` child below the
          // scroll container's padding-top, so a `py-5` here left a 20px strip
          // above the stuck PanelHeader where scrolling content showed through.
          // The initial 20px gap comes from PanelHeader's own `mt-5` instead —
          // a sticky element's self-margin positions it at rest but does not
          // offset where it sticks.
          className="min-h-0 h-full overflow-y-auto px-6 pb-5"
          style={{ fontSize: "var(--right-panel-font-size)" }}
        >
          {active === "general" && <GeneralPanel />}
          {active === "appearance" && <AppearancePanel />}
          {active === "custom-models" && <CustomModelsPanel />}
          {SHOW_ORCH_SETTINGS_TAB && active === "agents" && <AgentsPanel />}
          {active === "shortcuts" && <ShortcutsPanel />}
          {active === "gestures" && <GesturesPanel />}
          {active === "voice" && <VoicePanel />}
          {active === "skills" && <SkillsPanel />}
          {active === "runtimes" && <RuntimesPanel />}
          {active === "mcp" && <McpPanel />}
          {active === "plugins" && <PluginsPanel />}
          {active === "notifications" && <NotificationsPanel />}
          {active === "git" && <GitPanel />}
          {active === "github" && <GitHubSettingsPanel />}
          {active === "terminal" && <TerminalPanel />}
          {active === "browser" && <BrowserPanel />}
          {active === "computer-use" && <ComputerUsePanel />}
          {active === "lsp-languages" && <LspLanguagesPanel />}
          {active === "usage" && <UsagePanel />}
          {active === "about" && <AboutPanel />}
        </div>
      }
      right={null}
      leftOpen
      rightOpen={false}
      leftWidth={SETTINGS_NAV_WIDTH}
    />
  );
}
