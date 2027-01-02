/**
 * Compact workspace switcher rendered at the top of `FilesPanel` inside Bot
 * chat contexts ONLY. Keeps `RightPanelRail` strictly at `h-10` (40px).
 *
 * Groups candidates into:
 *  1. Default bound project
 *  2. Other authorized projects
 *  3. Materialized Worker worktrees (cached status badge only — no git IPC)
 *  4. Bot home directory (`SOUL.md / MEMORY.md`)
 */
import { useMemo, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { cn } from "@renderer/lib/cn.js";
import {
  IconCheck,
  IconChevronDown,
  IconFolder,
  IconGitFork,
  IconHome,
  IconSearch,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { isElectron } from "@renderer/lib/platform.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import type {
  BotFileWorkspaceGroup,
  BotFileWorkspaceOption,
  BotWorktreeStatus,
} from "@renderer/lib/botFileWorkspaces.js";

function wtBadgeClass(status: BotWorktreeStatus): string {
  switch (status) {
    case "missing":
      return "bg-danger/15 text-danger";
    case "dirty":
      return "bg-warning/15 text-warning";
    case "merged":
      return "bg-success/15 text-success";
    case "unmerged":
      return "bg-accent/15 text-accent-strong";
    default:
      return "bg-surface-hover text-content-muted";
  }
}

function wtBadgeLabelKey(status: BotWorktreeStatus) {
  switch (status) {
    case "missing":
      return "ide.files.workspace.wtMissing" as const;
    case "dirty":
      return "ide.files.workspace.wtDirty" as const;
    case "merged":
      return "ide.files.workspace.wtMerged" as const;
    case "unmerged":
      return "ide.files.workspace.wtUnmerged" as const;
    default:
      return null;
  }
}

function WorkspaceIcon({ kind, size = 13 }: { kind: BotFileWorkspaceOption["kind"]; size?: number }) {
  if (kind === "worktree") {
    return <IconGitFork size={size} className="shrink-0 text-warning" />;
  }
  if (kind === "bot-home") {
    return <IconHome size={size} className="shrink-0 text-info" />;
  }
  return <IconFolder size={size} className="shrink-0 text-accent-strong" />;
}

export function BotWorkspaceSwitcher({
  options,
  activeOption,
  onSelect,
  onSearch,
  trailing,
}: {
  options: ReadonlyArray<BotFileWorkspaceOption>;
  activeOption: BotFileWorkspaceOption | null;
  onSelect: (option: BotFileWorkspaceOption) => void;
  onSearch?: () => void;
  trailing?: React.ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  useSuppressBrowserView(open, popupRef);

  const grouped = useMemo(() => {
    const order: BotFileWorkspaceGroup[] = ["default", "authorized", "worktree", "bot-home"];
    const buckets: Record<BotFileWorkspaceGroup, BotFileWorkspaceOption[]> = {
      default: [],
      authorized: [],
      worktree: [],
      "bot-home": [],
    };
    for (const opt of options) {
      buckets[opt.group].push(opt);
    }
    return order
      .filter((g) => buckets[g].length > 0)
      .map((g) => ({ group: g, items: buckets[g] }));
  }, [options]);

  const hasProjects = options.some((o) => o.kind === "project");

  const renderBadge = (opt: BotFileWorkspaceOption) => {
    if (opt.group === "default") {
      return (
        <span className="shrink-0 rounded bg-accent/15 px-1 py-0 text-[9.5px] font-semibold leading-[15px] text-accent-strong">
          {t("ide.files.workspace.badgeDefault")}
        </span>
      );
    }
    if (opt.kind === "worktree" && opt.worktreeStatus) {
      const key = wtBadgeLabelKey(opt.worktreeStatus);
      if (!key) return null;
      return (
        <span
          className={cn(
            "shrink-0 rounded px-1 py-0 text-[9.5px] font-semibold leading-[15px]",
            wtBadgeClass(opt.worktreeStatus),
          )}
        >
          {t(key)}
        </span>
      );
    }
    if (opt.kind === "bot-home") {
      return (
        <span className="shrink-0 rounded bg-surface-hover/80 px-1 py-0 text-[9.5px] font-medium leading-[15px] text-content-muted">
          {t("ide.files.workspace.badgeBotHome")}
        </span>
      );
    }
    return null;
  };

  const groupHeadingKey = (g: BotFileWorkspaceGroup) => {
    switch (g) {
      case "default":
        return "ide.files.workspace.groupDefault" as const;
      case "authorized":
        return "ide.files.workspace.groupAuthorized" as const;
      case "worktree":
        return "ide.files.workspace.groupWorktrees" as const;
      case "bot-home":
        return "ide.files.workspace.groupBotHome" as const;
    }
  };

  return (
    <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-edge bg-surface-card/70 px-2">
      <Menu.Root open={open} onOpenChange={setOpen}>
        <Menu.Trigger
          type="button"
          aria-label={t("ide.files.workspace.switchAria")}
          className={cn(
            "flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-edge bg-surface px-2 text-left transition-colors outline-none",
            "hover:border-accent/55 hover:bg-surface-card-item",
            open && "border-accent/65 bg-surface-card-item",
          )}
        >
          {activeOption ? (
            <>
              <WorkspaceIcon kind={activeOption.kind} size={13} />
              <span className="truncate text-[12px] font-semibold text-content">
                {activeOption.name}
              </span>
              {renderBadge(activeOption)}
              <span
                className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-content-subtle"
                title={activeOption.path}
              >
                {activeOption.kind === "worktree" && activeOption.branch
                  ? activeOption.branch
                  : activeOption.kind === "bot-home"
                    ? t("ide.files.workspace.sourceHintBotHome")
                    : ""}
              </span>
            </>
          ) : (
            <span className="truncate text-[12px] text-content-subtle">
              {t("ide.files.noProjectTitle")}
            </span>
          )}
          <IconChevronDown size={12} className="shrink-0 text-content-subtle" />
        </Menu.Trigger>

        <Menu.Portal>
          <Menu.Positioner
            side="bottom"
            align="start"
            sideOffset={5}
            collisionPadding={{ top: 8, right: 8, bottom: 8, left: 8 }}
            className="z-50"
          >
            <Menu.Popup
              ref={popupRef}
              className={cn(
                "flex max-h-[min(360px,calc(100dvh-140px))] w-[min(360px,calc(100vw-16px))] flex-col overflow-y-auto overscroll-contain rounded-[10px] border border-edge bg-surface p-1.5 shadow-2xl outline-none",
              )}
            >
              {grouped.map((sec, idx) => (
                <div key={sec.group}>
                  {idx > 0 && sec.group === "bot-home" && (
                    <div className="my-1.5 h-px bg-edge/65" />
                  )}
                  <div className="px-2 pb-1 pt-1 text-[10px] font-semibold tracking-wide text-content-subtle select-none">
                    {t(groupHeadingKey(sec.group))}
                  </div>
                  {sec.items.map((opt) => {
                    const selected = activeOption?.id === opt.id;
                    return (
                      <Menu.Item
                        key={opt.id}
                        onClick={() => onSelect(opt)}
                        className={cn(
                          "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left outline-none select-none transition-colors",
                          isElectron ? "py-1.5" : "min-h-[42px] py-2 active:bg-surface-hover",
                          "hover:bg-surface-hover/70 data-[highlighted]:bg-surface-hover/70",
                          selected && "bg-accent/10",
                        )}
                      >
                        <WorkspaceIcon kind={opt.kind} size={14} />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-semibold text-content">
                              {opt.name}
                            </span>
                            {renderBadge(opt)}
                          </div>
                          <div
                            className="truncate font-mono text-[10px] text-content-subtle"
                            title={opt.path}
                          >
                            {opt.kind === "bot-home"
                              ? `${opt.path} · ${t("ide.files.workspace.sourceHintBotHome")}`
                              : opt.branch
                                ? `${opt.branch} · ${opt.path}`
                                : opt.path}
                          </div>
                        </div>
                        {selected && (
                          <IconCheck size={13} className="shrink-0 text-accent-strong" />
                        )}
                      </Menu.Item>
                    );
                  })}
                </div>
              ))}

              {!hasProjects && (
                <div className="mt-1 border-t border-edge/60 px-2 pb-1 pt-2 text-[11px] text-content-subtle">
                  {t("ide.files.workspace.emptyProjectsHint")}
                </div>
              )}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>

      {onSearch && (
        <button
          type="button"
          onClick={onSearch}
          title={t("ide.files.searchFilesHint")}
          aria-label={t("ide.files.searchFiles")}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-edge/75 bg-surface text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        >
          <IconSearch size={13} />
        </button>
      )}
      {trailing}
    </div>
  );
}
