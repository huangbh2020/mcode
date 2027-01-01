import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import { useSessionStore, selectGitPanelSplitLayout } from "@renderer/stores/sessionStore.js";
import type { GitRepo } from "@contracts/ipc";
import { GitRepoCard } from "./GitRepoCard.js";
import { GitHistoryView } from "./GitHistoryView.js";
import { WorktreeManagerPanel } from "./WorktreeManagerPanel.js";
import { Divider } from "@renderer/components/layout/Divider.js";
import {
  IconGitBranch,
  IconGitCommit,
  IconGitFork,
  IconLoader2,
  IconRefresh,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useActiveFilesWorkspace } from "@renderer/lib/activeFilesWorkspace.js";
import {
  resolveSelectedBotWorkspace,
  type BotFileWorkspaceOption,
} from "@renderer/lib/botFileWorkspaces.js";
import { BotWorkspaceSwitcher } from "./BotWorkspaceSwitcher.js";

const EMPTY_OPTIONS: BotFileWorkspaceOption[] = [];

const GitDiffPreviewPane = lazy(() =>
  import("./GitDiffPreviewPane.js").then((m) => ({ default: m.GitDiffPreviewPane })),
);

type GitSubTab = "changes" | "history" | "worktrees";

/** Minimum GitPanel width (px) required to render the side-by-side split diff
 *  stage. Below this threshold the panel smoothly collapses to single-column
 *  cards so neither side gets squeezed unreadable. */
const MIN_SPLIT_WIDTH_PX = 680;

/**
 * Git panel — the right-panel "Git" tab body.
 *
 * Sub-tabs:
 *   - 更改: working-tree status / stage / commit via {@link GitRepoCard}
 *   - 历史: commit log + per-commit file list via {@link GitHistoryView}
 *   - 工作树: isolated agent-session worktree cleanup via {@link WorktreeManagerPanel}
 *
 * Sub-tabs are lazily mounted on first visit and kept alive via CSS `hidden`
 * so switching to History to inspect past commits never discards an in-progress
 * commit message, operation log, or scroll position.
 */
export function GitPanel() {
  const { t } = useI18n();
  const [subTab, setSubTab] = useState<GitSubTab>("changes");
  const [visitedTabs, setVisitedTabs] = useState<Record<GitSubTab, boolean>>({
    changes: true,
    history: false,
    worktrees: false,
  });

  const switchSubTab = useCallback((next: GitSubTab) => {
    setSubTab(next);
    setVisitedTabs((prev) => (prev[next] ? prev : { ...prev, [next]: true }));
  }, []);

  const gitDiffSplitPct = useSessionStore((s) => s.gitDiffSplitPct);
  const adjustGitDiffSplitPct = useSessionStore((s) => s.adjustGitDiffSplitPct);
  const resetGitDiffSplitPct = useSessionStore((s) => s.resetGitDiffSplitPct);
  const rootRef = useRef<HTMLDivElement>(null);
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const prefersSplitLayout = useSessionStore(selectGitPanelSplitLayout);

  // Container-width responsive gate for split layout.
  const [containerWideEnough, setContainerWideEnough] = useState(true);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = (w: number) => {
      if (w > 0) setContainerWideEnough(w >= MIN_SPLIT_WIDTH_PX);
    };
    update(el.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) update(entry.contentRect.width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const isSplitLayout = prefersSplitLayout && containerWideEnough;

  const handleSplitResize = (deltaPx: number) => {
    const el = splitContainerRef.current;
    if (!el) return;
    const w = el.getBoundingClientRect().width;
    if (w <= 0) return;
    adjustGitDiffSplitPct((deltaPx / w) * 100);
  };

  const {
    isBotContext,
    bot,
    path: activeFilesPath,
    options: botWorkspaceOptions,
    activeOption: activeBotOption,
  } = useActiveFilesWorkspace();
  const botId = bot?.id ?? null;
  const setBotFileWorkspace = useSessionStore((s) => s.setBotFileWorkspace);

  // Bot home folders (`~/.mcode/bots/<slug>`) are never git repositories;
  // exclude them from the Git panel switcher and fall back to the default
  // project or first worktree if FilesPanel is currently browsing Bot home.
  const gitWorkspaceOptions = useMemo<BotFileWorkspaceOption[]>(
    () =>
      isBotContext
        ? botWorkspaceOptions.filter((o) => o.kind !== "bot-home")
        : EMPTY_OPTIONS,
    [isBotContext, botWorkspaceOptions],
  );
  const activeGitOption = useMemo(
    () =>
      isBotContext
        ? resolveSelectedBotWorkspace(gitWorkspaceOptions, activeBotOption?.id ?? null)
        : null,
    [isBotContext, gitWorkspaceOptions, activeBotOption?.id],
  );
  const projectPath = isBotContext ? (activeGitOption?.path ?? null) : activeFilesPath;

  const [repos, setRepos] = useState<GitRepo[]>([]);
  const [loading, setLoading] = useState(true);
  const scanReqIdRef = useRef(0);

  const activeRepoPaths = useMemo(() => new Set(repos.map((r) => r.path)), [repos]);

  const scan = useCallback(async (path: string, force = false) => {
    const reqId = ++scanReqIdRef.current;
    setLoading(true);
    try {
      const { repos: found } = await api.git.discoverRepos({ projectPath: path, force });
      if (scanReqIdRef.current !== reqId) return;
      setRepos(found);
    } catch {
      if (scanReqIdRef.current !== reqId) return;
      setRepos([]);
    } finally {
      if (scanReqIdRef.current === reqId) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!projectPath) {
      scanReqIdRef.current += 1;
      setRepos([]);
      setLoading(false);
      return;
    }
    setRepos([]);
    void scan(projectPath, false);
  }, [projectPath, scan]);

  const handleSelectBotWorkspace = useCallback(
    (opt: BotFileWorkspaceOption) => {
      if (!botId) return;
      setBotFileWorkspace(botId, opt.id);
    },
    [botId, setBotFileWorkspace],
  );

  const switcherBar =
    isBotContext && bot ? (
      <BotWorkspaceSwitcher
        options={gitWorkspaceOptions}
        activeOption={activeGitOption}
        onSelect={handleSelectBotWorkspace}
      />
    ) : null;

  // Show the shared left diff stage in split mode for both Changes and History
  // tabs; Worktrees takes the full width since it has no diff preview.
  const showSplitDiffStage = isSplitLayout && subTab !== "worktrees";

  let body: ReactNode;
  if (!projectPath) {
    body = (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <IconGitBranch size={20} className="text-content-subtle" />
        <p className="[font-size:var(--right-panel-font-size)] text-content-muted">
          {t("ide.files.noProjectTitle")}
        </p>
        <p className="[font-size:var(--right-panel-font-size)] text-content-subtle">
          {isBotContext
            ? t("ide.files.workspace.emptyProjectsHint")
            : t("ide.git.noProjectHint")}
        </p>
      </div>
    );
  } else if (loading) {
    body = (
      <div className="flex items-center gap-1.5 px-3 py-2 [font-size:var(--right-panel-font-size)] text-content-subtle">
        <IconLoader2 size={12} className="animate-spin" />
        {t("ide.git.scanning")}
      </div>
    );
  } else if (repos.length === 0) {
    body = (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <IconGitBranch size={20} className="text-content-subtle" />
        <p className="[font-size:var(--right-panel-font-size)] text-content-muted">
          {t("ide.git.noRepos")}
        </p>
        <p className="[font-size:var(--right-panel-font-size)] text-content-subtle">
          {t("ide.git.noReposHint", { path: projectPath })}
        </p>
        <button
          type="button"
          onClick={() => void scan(projectPath, true)}
          className="mt-1 flex items-center gap-1 rounded px-2 py-1 [font-size:var(--right-panel-font-size)] text-content-muted hover:bg-surface-hover"
        >
          <IconRefresh size={11} /> {t("ide.git.rescan")}
        </button>
      </div>
    );
  } else {
    body = (
      <>
        {/* Sub-tab strip: 更改 | 历史 | 工作树 + rescan */}
        <div className="flex h-10 shrink-0 items-center border-b border-edge">
          <SubTabButton
            active={subTab === "changes"}
            onClick={() => switchSubTab("changes")}
            icon={<IconGitBranch size={12} />}
            label={t("ide.git.changes")}
          />
          <SubTabButton
            active={subTab === "history"}
            onClick={() => switchSubTab("history")}
            icon={<IconGitCommit size={12} />}
            label={t("ide.git.history")}
          />
          <SubTabButton
            active={subTab === "worktrees"}
            onClick={() => switchSubTab("worktrees")}
            icon={<IconGitFork size={12} />}
            label={t("ide.git.worktreeTab")}
          />
          <div className="ml-auto flex items-center gap-1 px-1.5">
            <span className="[font-size:var(--rp-fs-xxs)] text-content-subtle">
              {t("ide.git.repoCount", { n: repos.length })}
            </span>
            <button
              type="button"
              onClick={() => void scan(projectPath, true)}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 [font-size:var(--right-panel-font-size)] text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
              title={t("ide.git.rescanRepos")}
            >
              <IconRefresh size={12} />
            </button>
          </div>
        </div>

        {/* Main body: optional left live-diff stage + kept-alive sub-tab bodies */}
        <div ref={splitContainerRef} className="flex min-h-0 flex-1 w-full overflow-hidden">
          {showSplitDiffStage && (
            <>
              <div
                className="flex min-h-0 min-w-0 flex-col overflow-hidden bg-surface"
                style={{ flexGrow: 0, flexBasis: `${gitDiffSplitPct}%` }}
              >
                <Suspense
                  fallback={
                    <div className="flex h-full items-center justify-center text-content-subtle">
                      <IconLoader2 size={16} className="animate-spin" />
                    </div>
                  }
                >
                  <GitDiffPreviewPane activeRepoPaths={activeRepoPaths} />
                </Suspense>
              </div>
              <Divider
                orientation="vertical"
                onResize={handleSplitResize}
                onDoubleClick={resetGitDiffSplitPct}
              />
            </>
          )}

          {/* Right column (or full width in single-column / worktrees view) */}
          <div
            className={cn(
              "flex min-h-0 min-w-0 flex-col overflow-hidden bg-surface",
              showSplitDiffStage ? "border-l border-edge" : "flex-1",
            )}
            style={
              showSplitDiffStage
                ? { flexGrow: 0, flexBasis: `${100 - gitDiffSplitPct}%` }
                : undefined
            }
          >
            {/* Changes tab (kept alive) */}
            <div
              className={cn(
                "min-h-0 flex-1 overflow-y-auto p-2",
                subTab !== "changes" && "hidden",
              )}
            >
              <div className="space-y-2">
                {repos.map((repo) => (
                  <GitRepoCard
                    key={repo.path}
                    repo={repo}
                    splitPreview={isSplitLayout}
                  />
                ))}
              </div>
            </div>

            {/* History tab (lazily mounted on first visit, then kept alive) */}
            {visitedTabs.history && (
              <div
                className={cn(
                  "min-h-0 flex-1 flex flex-col",
                  subTab !== "history" && "hidden",
                )}
              >
                <GitHistoryView repos={repos} splitPreview={isSplitLayout} />
              </div>
            )}

            {/* Worktrees tab (lazily mounted on first visit, then kept alive) */}
            {visitedTabs.worktrees && (
              <div
                className={cn(
                  "min-h-0 flex-1 flex flex-col",
                  subTab !== "worktrees" && "hidden",
                )}
              >
                <WorktreeManagerPanel repos={repos} />
              </div>
            )}
          </div>
        </div>
      </>
    );
  }

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col">
      {switcherBar}
      {body}
    </div>
  );
}

function SubTabButton({
  active,
  onClick,
  icon,
  label,
}: {
  active: boolean;
  onClick: () => void;
  icon: ReactNode;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex h-full items-center gap-1 px-3 [font-size:var(--right-panel-font-size)] font-medium transition-colors",
        active
          ? "border-b-2 border-accent text-content"
          : "border-b-2 border-transparent text-content-subtle hover:text-content-muted",
      )}
    >
      {icon}
      {label}
    </button>
  );
}
