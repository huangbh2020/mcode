/**
 * SchedPanel — dual-host scheduled task UI:
 *  - `variant="page"`  (fullscreen「定时任务中心」): de-noised left rail
 *    (search / project filter / active vs trash / hover toggle) + right main
 *    area (3-column meta summary / bound @plugins strip / prompt / run log,
 *    or full-bleed `AutomationWorkbenchForm` unified composer when creating/editing).
 *  - `variant="panel"` (compact right-panel「定时任务」tab): clean single-column
 *    list → drill-down task detail → drill-down run output (no cramped dual rail).
 */
import { useEffect, useMemo, useState } from "react";
import type { Automation, AutomationPluginRef, AutomationRunEntry } from "@contracts/automation";
import type { ChatMessage } from "@renderer/stores/sessionStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { formatDuration } from "@renderer/components/chat/activityShared.js";
import { ConfirmDialog } from "@renderer/components/ui/index.js";
import { ChatPane } from "@renderer/components/chat/ChatPane.js";
import {
  IconAlertTriangle,
  IconArrowLeft,
  IconBell,
  IconCheck,
  IconChevronRight,
  IconClock,
  IconCopy,
  IconExternalLink,
  IconFolder,
  IconMessages,
  IconPaperclip,
  IconPencil,
  IconPlayerPlay,
  IconPlayerStop,
  IconPlus,
  IconPuzzle,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconTrash,
  IconX,
} from "@renderer/lib/icons.js";
import { cn } from "@renderer/lib/cn.js";
import {
  describeSchedule,
  findRunAnchor,
  fmtClock,
  isInFlightAutomation,
  sortAutomations,
  statusMeta,
  taskNextLine,
} from "./automationFormat.js";
import {
  AutomationWorkbenchForm,
  type AutomationWorkbenchDraftSeed,
} from "./AutomationWorkbenchForm.js";

const EMPTY_RUNS: AutomationRunEntry[] = [];
const EMPTY_MESSAGES: ChatMessage[] = [];
const RUN_HISTORY_PAGE = 10;

function formatPluginRef(ref: AutomationPluginRef): string {
  return ref.mode === "plugin" ? `@${ref.prefix}` : `@${ref.prefix}:${ref.label}`;
}

function pluginRefKey(ref: AutomationPluginRef): string {
  return ref.mode === "plugin"
    ? `p:${ref.pluginKey}`
    : `i:${ref.pluginKey}:${ref.mentionId}:${ref.itemId}`;
}

function baseName(path: string): string {
  const segs = path.split(/[/\\]/);
  return segs[segs.length - 1] || path;
}

export function SchedPanel({
  variant = "panel",
  openSessionInWorkspace,
}: {
  variant?: "panel" | "page";
  openSessionInWorkspace?: (sessionId: string) => void;
} = {}) {
  const { t } = useI18n();
  const isPage = variant === "page";
  const automations = useSessionStore((s) => s.automations);
  const selectedId = useSessionStore((s) => s.schedSelectedId);
  const filterParent = useSessionStore((s) => s.schedFilterParent);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const projects = useSessionStore((s) => s.projects);
  const providers = useSessionStore((s) => s.providers);
  const pluginApps = useSessionStore((s) => s.pluginApps);
  const schedEditorRequest = useSessionStore((s) => s.schedEditorRequest);

  const setSchedSelected = useSessionStore((s) => s.setSchedSelected);
  const setAutomationEnabled = useSessionStore((s) => s.setAutomationEnabled);
  const deleteAutomation = useSessionStore((s) => s.deleteAutomation);
  const restoreAutomation = useSessionStore((s) => s.restoreAutomation);
  const runAutomationNow = useSessionStore((s) => s.runAutomationNow);
  const stopAutomationRun = useSessionStore((s) => s.stopAutomationRun);
  const prefetchSessionMessages = useSessionStore((s) => s.prefetchSessionMessages);
  const openTab = useSessionStore((s) => s.openTab);
  const setSettingsOpen = useSessionStore((s) => s.setSettingsOpen);
  const setSchedPageOpen = useSessionStore((s) => s.setSchedPageOpen);
  const openSchedCenterEditor = useSessionStore((s) => s.openSchedCenterEditor);
  const clearSchedEditorRequest = useSessionStore((s) => s.clearSchedEditorRequest);

  const projectNameById = useMemo(
    () => new Map(projects.map((p) => [p.id, p.name])),
    [projects],
  );
  const providerLabelById = useMemo(
    () => new Map(providers.map((p) => [p.id, p.displayName])),
    [providers],
  );
  const enabledPluginKeys = useMemo(
    () => new Set(pluginApps.filter((p) => p.enabled && p.approved).map((p) => p.key)),
    [pluginApps],
  );

  // Page-only filters & editor state
  const [listTab, setListTab] = useState<"active" | "deleted">("active");
  const [searchQuery, setSearchQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [editorState, setEditorState] = useState<{
    open: boolean;
    task: Automation | null;
    seed: AutomationWorkbenchDraftSeed | null;
  }>({ open: false, task: null, seed: null });

  // Compact panel scope toggle ("session" vs "all") and drill-down state
  const [panelScope, setPanelScope] = useState<"session" | "all">("session");
  const [panelDetailId, setPanelDetailId] = useState<string | null>(null);

  // Run instance output drill-down (shared)
  const [viewedRunAt, setViewedRunAt] = useState<number | null>(null);
  const [runsVisible, setRunsVisible] = useState(RUN_HISTORY_PAGE);

  // Confirm dialogs
  const [softDeleteTarget, setSoftDeleteTarget] = useState<Automation | null>(null);
  const [permDeleteTarget, setPermDeleteTarget] = useState<Automation | null>(null);

  // Consume one-shot create/edit requests triggered from proposal card or right panel
  useEffect(() => {
    if (!isPage || !schedEditorRequest) return;
    if (schedEditorRequest.mode === "edit" && schedEditorRequest.taskId) {
      const target = automations.find((a) => a.id === schedEditorRequest.taskId) ?? null;
      setEditorState({ open: true, task: target, seed: null });
    } else {
      setEditorState({
        open: true,
        task: null,
        seed: schedEditorRequest.draft ?? null,
      });
    }
    clearSchedEditorRequest();
  }, [isPage, schedEditorRequest, automations, clearSchedEditorRequest]);

  // Derived scope for compact panel
  const activeSessionScope = useMemo(() => {
    const st = useSessionStore.getState();
    const active = activeSessionId ? st.getSessionById(activeSessionId) : undefined;
    if (!active) return null;
    return active.kind === "automation" ? (active.parentSessionId ?? active.id) : active.id;
  }, [activeSessionId]);

  const effectivePanelParent = filterParent ?? activeSessionScope;
  const activeTasksAll = useMemo(
    () => sortAutomations(automations.filter((a) => a.deletedAt == null)),
    [automations],
  );
  const deletedTasksAll = useMemo(
    () => automations.filter((a) => a.deletedAt != null),
    [automations],
  );

  const runningCount = useMemo(
    () => activeTasksAll.filter(isInFlightAutomation).length,
    [activeTasksAll],
  );
  const enabledCount = useMemo(
    () => activeTasksAll.filter((a) => a.enabled).length,
    [activeTasksAll],
  );

  // Filtered list for page rail
  const pageList = useMemo(() => {
    let base = listTab === "active" ? activeTasksAll : deletedTasksAll;
    if (projectFilter !== "all") base = base.filter((a) => a.projectId === projectFilter);
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      base = base.filter((a) => {
        if (a.title.toLowerCase().includes(q)) return true;
        if (a.prompt.toLowerCase().includes(q)) return true;
        return (a.pluginRefs ?? []).some((r) => formatPluginRef(r).toLowerCase().includes(q));
      });
    }
    return base;
  }, [listTab, activeTasksAll, deletedTasksAll, projectFilter, searchQuery]);

  // Filtered list for compact panel
  const panelList = useMemo(() => {
    if (panelScope === "all" || !effectivePanelParent) return activeTasksAll;
    return activeTasksAll.filter((a) => a.parentSessionId === effectivePanelParent);
  }, [panelScope, effectivePanelParent, activeTasksAll]);

  const selected: Automation | null = useMemo(() => {
    if (isPage) {
      if (selectedId) {
        const hit = pageList.find((a) => a.id === selectedId);
        if (hit) return hit;
      }
      return pageList[0] ?? null;
    }
    if (panelDetailId) {
      return activeTasksAll.find((a) => a.id === panelDetailId) ?? null;
    }
    return null;
  }, [isPage, selectedId, pageList, panelDetailId, activeTasksAll]);

  const taskSessionId = selected?.taskSessionId ?? null;
  useEffect(() => {
    if (taskSessionId) void prefetchSessionMessages(taskSessionId);
  }, [taskSessionId, prefetchSessionMessages]);

  useEffect(() => {
    setViewedRunAt(null);
    setRunsVisible(RUN_HISTORY_PAGE);
  }, [selected?.id]);

  const messages =
    useSessionStore((s) => (taskSessionId ? s.messagesBySession[taskSessionId] : undefined)) ??
    EMPTY_MESSAGES;

  // Layered Escape navigation for the fullscreen page:
  // pickers/dialogs consume Escape first (defaultPrevented / open overlay),
  // then instance output → editor → exit page back to workspace.
  useEffect(() => {
    if (!isPage) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector("[data-popup-open], [role='dialog']")) {
        return;
      }
      if (viewedRunAt != null) {
        setViewedRunAt(null);
      } else if (editorState.open) {
        setEditorState({ open: false, task: null, seed: null });
      } else {
        setSchedPageOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isPage, viewedRunAt, editorState.open, setSchedPageOpen]);

  const openEditorInCenter = (task: Automation | null) => {
    if (isPage) {
      setViewedRunAt(null);
      setEditorState({ open: true, task, seed: null });
    } else if (task) {
      openSchedCenterEditor({ mode: "edit", taskId: task.id });
    } else {
      const st = useSessionStore.getState();
      const active = activeSessionId ? st.getSessionById(activeSessionId) : undefined;
      openSchedCenterEditor({
        mode: "create",
        draft: {
          projectId: active?.projectId ?? st.activeProjectId ?? null,
          parentSessionId: active?.kind === "chat" ? active.id : null,
          providerId: st.providerId,
          model: st.model,
          customModelId: st.customModelId,
          antigravityAccountId:
            active?.antigravityAccountId ?? st.antigravityActiveAccountId ?? null,
          effort: st.effort,
          permissionMode: st.permissionMode,
        },
      });
    }
  };

  /* ── Compact Single-Column Right-Panel Variant ── */
  if (!isPage) {
    if (selected && viewedRunAt != null) {
      return (
        <InstanceOutputDetailView
          task={selected}
          firedAt={viewedRunAt}
          messages={messages}
          onBack={() => setViewedRunAt(null)}
          onOpenSession={() => {
            if (!selected.taskSessionId) return;
            if (openSessionInWorkspace) openSessionInWorkspace(selected.taskSessionId);
            else void openTab(selected.taskSessionId);
          }}
        />
      );
    }

    if (selected) {
      const runLog = selected.runLog ?? EMPTY_RUNS;
      const runsNewest = [...runLog].reverse().slice(0, 12);
      const isRunning = isInFlightAutomation(selected);
      const meta = statusMeta(selected.enabled ? selected.lastStatus : null);
      return (
        <div className="flex h-full min-h-0 flex-col bg-surface">
          <div className="flex shrink-0 flex-col gap-2 border-b border-edge/60 px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setPanelDetailId(null)}
                className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-content-muted hover:bg-surface-hover hover:text-content"
              >
                <IconArrowLeft size={13} />
                <span>{t("automation.panel.backList")}</span>
              </button>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => openEditorInCenter(selected)}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-edge bg-surface px-2 text-[11px] font-medium text-content-muted hover:bg-surface-hover hover:text-content"
                >
                  <IconPencil size={11} />
                  <span>{t("automation.edit")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSchedSelected(selected.id);
                    setSchedPageOpen(true);
                  }}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-accent/30 bg-accent/10 px-2 text-[11px] font-medium text-accent hover:bg-accent/15"
                >
                  <IconExternalLink size={11} />
                  <span>{t("automation.panel.fullscreen")}</span>
                </button>
              </div>
            </div>
            <div className="flex items-center justify-between gap-2">
              <h3 className="truncate text-[13px] font-semibold text-content">{selected.title}</h3>
              <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold", meta.badgeClass)}>
                {meta.label}
              </span>
            </div>
            <div className="truncate text-[11px] text-content-subtle">
              {describeSchedule(selected.schedule)} · {selected.model}
            </div>
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
            {(selected.pluginRefs ?? []).length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {selected.pluginRefs.map((ref) => {
                  const online = enabledPluginKeys.has(ref.pluginKey);
                  return (
                    <span
                      key={pluginRefKey(ref)}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] font-semibold",
                        online
                          ? "border-info/30 bg-info/10 text-info"
                          : "border-warning/35 bg-warning/10 text-warning",
                      )}
                    >
                      <IconPuzzle size={10} />
                      {formatPluginRef(ref)}
                    </span>
                  );
                })}
              </div>
            )}

            <div className="rounded-xl border border-edge/60 bg-surface-card-well p-2.5 text-xs leading-relaxed text-content whitespace-pre-wrap select-text">
              {selected.prompt}
            </div>

            <div className="flex items-center justify-between pt-1">
              <span className="text-xs font-semibold text-content">
                {t("automation.instancesTitle")} ({runLog.length})
              </span>
              {isRunning ? (
                <button
                  type="button"
                  onClick={() => void stopAutomationRun(selected.id)}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-danger/30 bg-danger/10 px-2 text-[11px] font-medium text-danger hover:bg-danger/20"
                >
                  <IconPlayerStop size={11} />
                  <span>{t("automation.stopRun")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void runAutomationNow(selected.id)}
                  className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2 text-[11px] font-medium text-surface hover:brightness-110"
                >
                  <IconPlayerPlay size={11} />
                  <span>{t("automation.runNow")}</span>
                </button>
              )}
            </div>

            {runsNewest.length === 0 ? (
              <div className="py-6 text-center text-xs text-content-subtle">
                {t("automation.noInstances")}
              </div>
            ) : (
              <div className="space-y-1.5">
                {runsNewest.map((entry, idx) => {
                  const number = runLog.length - idx;
                  const rm = statusMeta(entry.status ?? null);
                  return (
                    <button
                      key={`${entry.firedAt}:${idx}`}
                      type="button"
                      onClick={() => setViewedRunAt(entry.firedAt)}
                      className="flex w-full items-center justify-between gap-2 rounded-xl border border-edge/60 bg-surface-card px-2.5 py-2 text-left transition-colors hover:border-accent/45 hover:bg-surface"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-content">
                          #{number} · {fmtClock(entry.firedAt)}
                        </div>
                        <div className="truncate text-[10.5px] text-content-subtle">
                          {entry.durationMs !== undefined ? formatDuration(entry.durationMs) : ""}
                          {entry.pluginFailed?.length
                            ? ` · ⚠ ${t("automation.runPluginDegraded", { items: entry.pluginFailed.join(", ") })}`
                            : entry.pluginCount
                              ? ` · ${t("automation.runPluginOk", { n: entry.pluginCount })}`
                              : ""}
                        </div>
                      </div>
                      <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold", rm.badgeClass)}>
                        {rm.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      );
    }

    return (
      <div className="flex h-full min-h-0 flex-col bg-surface">
        <div className="flex shrink-0 flex-col gap-2 border-b border-edge/60 px-3 py-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-content">{t("automation.taskListTitle")}</span>
            <button
              type="button"
              onClick={() => openEditorInCenter(null)}
              className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2 text-[11px] font-semibold text-surface hover:brightness-110"
            >
              <IconPlus size={11} />
              <span>{t("automation.newTask")}</span>
            </button>
          </div>
          <div className="grid grid-cols-2 gap-0.5 rounded-xl border border-edge/50 bg-surface-muted/70 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setPanelScope("session")}
              className={cn(
                "rounded-[9px] py-1 font-medium transition-all",
                panelScope === "session"
                  ? "border border-edge/60 bg-surface text-content shadow-xs"
                  : "text-content-muted hover:text-content",
              )}
            >
              {t("automation.panel.scopeSession")}
            </button>
            <button
              type="button"
              onClick={() => setPanelScope("all")}
              className={cn(
                "rounded-[9px] py-1 font-medium transition-all",
                panelScope === "all"
                  ? "border border-edge/60 bg-surface text-content shadow-xs"
                  : "text-content-muted hover:text-content",
              )}
            >
              {t("automation.panel.scopeAll")} ({activeTasksAll.length})
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2">
          {panelList.length === 0 ? (
            <div className="px-3 py-10 text-center text-xs text-content-subtle">
              {panelScope === "session"
                ? t("automation.emptyScopeTasks")
                : t("automation.emptyActiveTasks")}
            </div>
          ) : (
            panelList.map((task) => {
              const meta = statusMeta(task.enabled ? task.lastStatus : null);
              const live = isInFlightAutomation(task);
              return (
                <div
                  key={task.id}
                  onClick={() => setPanelDetailId(task.id)}
                  className="flex cursor-pointer flex-col gap-1.5 rounded-xl border border-edge/65 bg-surface-card p-2.5 transition-all hover:border-accent/45 hover:bg-surface"
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={cn(
                        "h-2 w-2 shrink-0 rounded-full",
                        live ? "animate-pulse bg-accent" : task.enabled ? meta.dotClass : "bg-content-subtle/40",
                      )}
                    />
                    <span className="min-w-0 flex-1 truncate text-xs font-semibold text-content">
                      {task.title}
                    </span>
                    <ToggleSwitch
                      small
                      checked={task.enabled}
                      onToggle={() => void setAutomationEnabled(task.id, !task.enabled)}
                    />
                  </div>
                  <div className="truncate text-[11px] text-content-subtle">
                    {describeSchedule(task.schedule)} · {task.model}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap gap-1">
                      {(task.pluginRefs ?? []).slice(0, 2).map((ref) => (
                        <span
                          key={pluginRefKey(ref)}
                          className="inline-flex items-center gap-0.5 rounded bg-info/10 px-1.5 py-0.5 text-[10px] font-semibold text-info"
                        >
                          <IconPuzzle size={9} />
                          {formatPluginRef(ref)}
                        </span>
                      ))}
                    </div>
                    <span className="shrink-0 text-[10.5px] text-content-subtle">
                      {t("automation.panel.detail")} ›
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="shrink-0 border-t border-edge/60 px-2.5 py-2">
          <button
            type="button"
            onClick={() => setSchedPageOpen(true)}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
          >
            <span>{t("automation.openCenterAll")}</span>
            <IconExternalLink size={12} />
          </button>
        </div>
      </div>
    );
  }

  /* ── Fullscreen Scheduled Tasks Center (`variant="page"`) ── */
  const runLog = selected?.runLog ?? EMPTY_RUNS;
  const runsNewestFirst = [...runLog].reverse();
  const runsShown = runsNewestFirst.slice(0, runsVisible);
  const runsHidden = runsNewestFirst.length - runsShown.length;
  const isRunning = selected ? isInFlightAutomation(selected) : false;
  const hasOfflinePlugin = (selected?.pluginRefs ?? []).some(
    (r) => !enabledPluginKeys.has(r.pluginKey),
  );

  const isCreating = editorState.open && editorState.task === null;
  const editingTaskId = editorState.open ? (editorState.task?.id ?? null) : null;

  return (
    <div className="flex h-full min-h-0 flex-1 gap-[3px] bg-surface-muted">
      {/* Left Navigation Rail (floating rounded card matching SettingsPage) */}
      <aside className="flex w-[292px] shrink-0 flex-col overflow-hidden rounded-xl border border-edge bg-surface">
        {/* Rail Header: compact stats + primary "+ 新建" trigger (no duplicate full-width header) */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-edge/60 px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="text-xs font-semibold text-content">
              {t("automation.taskListTitle")}
            </span>
            <span className="rounded-full border border-edge/80 bg-surface-muted/70 px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums text-content-muted">
              {enabledCount}/{activeTasksAll.length}
            </span>
            {runningCount > 0 && (
              <span
                className="inline-flex items-center gap-1 rounded-full border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-[10px] font-semibold text-accent"
                title={t("automation.centerStatsRunning", { n: runningCount })}
              >
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
                {runningCount}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => openEditorInCenter(null)}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2.5 text-xs font-semibold transition-all",
              isCreating
                ? "border border-accent/40 bg-accent/15 text-accent"
                : "bg-accent text-surface shadow-xs hover:brightness-110",
            )}
          >
            <IconPlus size={13} />
            <span>{t("automation.newTask")}</span>
          </button>
        </div>

        {/* Search, project filter & active/trash tabs */}
        <div className="flex shrink-0 flex-col gap-2 border-b border-edge/60 p-3">
          <div className="flex h-8 items-center gap-2 rounded-lg border border-edge bg-surface-card-well px-2.5 focus-within:border-accent focus-within:bg-surface">
            <IconSearch size={13} className="shrink-0 text-content-subtle" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t("automation.searchPlaceholder")}
              className="min-w-0 flex-1 bg-transparent text-xs text-content outline-none placeholder:text-content-subtle"
            />
          </div>
          <select
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
            className="h-7 rounded-lg border border-edge bg-surface px-2 text-[11.5px] text-content-muted outline-none focus:border-accent"
          >
            <option value="all">
              {t("automation.allProjects")} ({projects.length})
            </option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <div className="grid grid-cols-2 gap-0.5 rounded-xl border border-edge/50 bg-surface-muted/70 p-0.5 text-[11.5px]">
            <button
              type="button"
              onClick={() => {
                setListTab("active");
                setEditorState({ open: false, task: null, seed: null });
                if (activeTasksAll[0]) setSchedSelected(activeTasksAll[0].id);
              }}
              className={cn(
                "rounded-[9px] py-1 font-medium transition-all",
                listTab === "active"
                  ? "border border-edge/60 bg-surface text-content shadow-xs"
                  : "text-content-muted hover:text-content",
              )}
            >
              {t("automation.tabActive")} ({activeTasksAll.length})
            </button>
            <button
              type="button"
              onClick={() => {
                setListTab("deleted");
                setEditorState({ open: false, task: null, seed: null });
                if (deletedTasksAll[0]) setSchedSelected(deletedTasksAll[0].id);
              }}
              className={cn(
                "rounded-[9px] py-1 font-medium transition-all",
                listTab === "deleted"
                  ? "border border-edge/60 bg-surface text-content shadow-xs"
                  : "text-content-muted hover:text-content",
              )}
            >
              {t("automation.tabDeleted")} ({deletedTasksAll.length})
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
          {/* Active draft placeholder row while creating a new task */}
          {isCreating && (
            <div className="relative flex items-center gap-2 rounded-xl border border-accent/45 bg-accent/10 p-2.5 pl-3 shadow-xs">
              <div className="absolute bottom-2.5 left-0 top-2.5 w-[3px] rounded-r-full bg-accent" />
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-accent/15 text-accent">
                <IconPlus size={12} />
              </span>
              <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-accent">
                {t("automation.newTaskFull")}
              </span>
            </div>
          )}

          {pageList.length === 0 && !isCreating ? (
            <div className="px-3 py-10 text-center text-xs text-content-subtle">
              {listTab === "active"
                ? t("automation.emptyActiveTasks")
                : t("automation.emptyDeletedTasks")}
            </div>
          ) : (
            pageList.map((task) => {
              const isSel = !isCreating && (editingTaskId ? editingTaskId === task.id : selected?.id === task.id);
              const isDel = task.deletedAt != null;
              const live = isInFlightAutomation(task);
              const meta = statusMeta(task.enabled ? task.lastStatus : null);
              const projName = projectNameById.get(task.projectId) ?? null;
              return (
                <div
                  key={task.id}
                  onClick={() => {
                    if (editorState.open) {
                      setEditorState({ open: false, task: null, seed: null });
                    }
                    setViewedRunAt(null);
                    setSchedSelected(task.id);
                  }}
                  className={cn(
                    "group relative flex cursor-pointer flex-col gap-1.5 rounded-xl border p-2.5 pl-3 transition-all",
                    isSel
                      ? "border-edge bg-surface-card shadow-apple-card"
                      : "border-transparent hover:border-edge/50 hover:bg-surface-muted/55",
                  )}
                >
                  {isSel && (
                    <div className="absolute bottom-2.5 left-0 top-2.5 w-[3px] rounded-r-full bg-accent" />
                  )}
                  <div className="flex items-center gap-2">
                    <span
                      className={cn(
                        "h-2 w-2 shrink-0 rounded-full",
                        isDel
                          ? "bg-content-subtle/40"
                          : live
                            ? "animate-pulse bg-accent"
                              : task.enabled
                                ? meta.dotClass
                                : "bg-content-subtle/40",
                        )}
                      />
                      <span
                        className={cn(
                          "min-w-0 flex-1 truncate text-[12.5px] font-semibold",
                          isDel
                            ? "text-content-muted line-through"
                            : task.enabled
                              ? "text-content"
                              : "text-content-muted",
                        )}
                        title={task.title}
                      >
                        {task.title}
                      </span>
                      {!isDel && (
                        <div
                          className={cn(
                            "shrink-0 transition-opacity",
                            isSel ? "opacity-100" : "opacity-0 group-hover:opacity-100",
                          )}
                        >
                          <ToggleSwitch
                            small
                            checked={task.enabled}
                            onToggle={() => void setAutomationEnabled(task.id, !task.enabled)}
                          />
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 pl-4 text-[11px] text-content-subtle">
                      <span className="truncate">
                        {isDel
                          ? t("automation.deletedAt", { time: fmtClock(task.deletedAt ?? 0) })
                          : describeSchedule(task.schedule)}
                      </span>
                      {!isDel && task.model && (
                        <>
                          <span>·</span>
                          <span className="truncate font-mono text-[10.5px]">{task.model}</span>
                        </>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1 pl-4">
                      {(task.pluginRefs ?? []).slice(0, 2).map((ref) => (
                        <span
                          key={pluginRefKey(ref)}
                          className={cn(
                            "inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-semibold",
                            enabledPluginKeys.has(ref.pluginKey)
                              ? "bg-info/10 text-info"
                              : "bg-warning/10 text-warning",
                          )}
                        >
                          <IconPuzzle size={9} />
                          {formatPluginRef(ref)}
                        </span>
                      ))}
                      {projName && (
                        <span className="inline-flex items-center gap-0.5 text-[10px] text-content-subtle">
                          <IconFolder size={10} />
                          <span className="max-w-[100px] truncate">{projName}</span>
                        </span>
                      )}
                      {!task.enabled && !isDel && (
                        <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[9.5px] text-content-subtle">
                          {t("automation.pausedLabel")}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </aside>

      {/* Right Stage (floating rounded card): Create/Edit Workbench, Run Output, or Task Detail */}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-edge bg-surface">
        {editorState.open ? (
          <AutomationWorkbenchForm
            task={editorState.task}
            seedDraft={editorState.seed}
            onCancel={() => setEditorState({ open: false, task: null, seed: null })}
            onSaved={(saved) => {
              setEditorState({ open: false, task: null, seed: null });
              setListTab("active");
              setSchedSelected(saved.id);
            }}
          />
        ) : !selected ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-surface-card-well/30 p-6 text-center text-content-subtle">
            <IconClock size={32} className="opacity-35" />
            <p className="text-xs">{t("automation.selectTaskHint")}</p>
            <button
              type="button"
              onClick={() => openEditorInCenter(null)}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-semibold text-surface hover:brightness-110"
            >
              <IconPlus size={13} />
              <span>{t("automation.newTaskFull")}</span>
            </button>
          </div>
        ) : viewedRunAt != null ? (
          <InstanceOutputDetailView
            task={selected}
            firedAt={viewedRunAt}
            messages={messages}
            variant="page"
            onBack={() => setViewedRunAt(null)}
            onOpenSession={() => {
              if (!selected.taskSessionId) return;
              if (openSessionInWorkspace) openSessionInWorkspace(selected.taskSessionId);
              else void openTab(selected.taskSessionId);
            }}
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col bg-surface-card-well/40">
              {/* Task Header */}
              <div className="flex shrink-0 items-center justify-between gap-4 border-b border-edge/70 bg-surface px-5 py-3.5">
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent/25 bg-accent/10 text-accent">
                    <IconClock size={17} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <h2
                        className={cn(
                          "truncate text-[15px] font-bold text-content",
                          selected.deletedAt && "line-through opacity-75",
                        )}
                      >
                        {selected.title}
                      </h2>
                      <span
                        className={cn(
                          "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold",
                          statusMeta(selected.enabled ? selected.lastStatus : null).badgeClass,
                        )}
                      >
                        {isRunning && (
                          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
                        )}
                        {statusMeta(selected.enabled ? selected.lastStatus : null).label}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[11.5px] text-content-subtle">
                      {t("automation.sourceLabel")}:{" "}
                      {selected.parentSessionId
                        ? t("automation.sourceChat")
                        : t("automation.sourceManual")}
                      {" · "}
                      {t("automation.fieldKeep")} {selected.keepRuns} {t("automation.fieldKeepUnit")}
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {!selected.deletedAt ? (
                    <>
                      <div className="mr-1 flex items-center gap-1.5 text-xs text-content-muted">
                        <span>
                          {selected.enabled
                            ? t("automation.enabledLabel")
                            : t("automation.pausedLabel")}
                        </span>
                        <ToggleSwitch
                          checked={selected.enabled}
                          onToggle={() =>
                            void setAutomationEnabled(selected.id, !selected.enabled)
                          }
                        />
                      </div>
                      {isRunning ? (
                        <button
                          type="button"
                          onClick={() => void stopAutomationRun(selected.id)}
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-danger/30 bg-danger/10 px-3 text-xs font-semibold text-danger hover:bg-danger/20"
                        >
                          <IconPlayerStop size={12} />
                          <span>{t("automation.stopRun")}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void runAutomationNow(selected.id)}
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-edge bg-surface px-3 text-xs font-semibold text-content hover:bg-surface-hover"
                        >
                          <IconPlayerPlay size={12} className="text-accent" />
                          <span>{t("automation.runNow")}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => openEditorInCenter(selected)}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-edge bg-surface px-3 text-xs font-semibold text-content hover:bg-surface-hover"
                      >
                        <IconPencil size={12} />
                        <span>{t("automation.edit")}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setSoftDeleteTarget(selected)}
                        title={t("automation.delete")}
                        className="flex h-8 w-8 items-center justify-center rounded-lg border border-edge bg-surface text-content-subtle hover:border-danger/30 hover:bg-danger/10 hover:text-danger"
                      >
                        <IconTrash size={13} />
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => void restoreAutomation(selected.id)}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-accent/30 bg-accent/10 px-3 text-xs font-semibold text-accent hover:bg-accent/20"
                      >
                        <IconRefresh size={12} />
                        <span>{t("automation.restore")}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setPermDeleteTarget(selected)}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-danger/30 bg-danger/10 px-3 text-xs font-semibold text-danger hover:bg-danger/20"
                      >
                        <IconTrash size={12} />
                        <span>{t("automation.permanentDelete")}</span>
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* Detail Scroll Body */}
              <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-5">
                {/* 3-Column Metadata Summary */}
                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
                  <div className="rounded-xl border border-edge/70 bg-surface p-3 shadow-apple-card">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold text-content-subtle">
                      <IconClock size={12} />
                      <span>{t("automation.metaSchedule")}</span>
                    </div>
                    <div className="mt-1 truncate text-[13px] font-bold text-content">
                      {describeSchedule(selected.schedule)}
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-content-subtle">
                      {taskNextLine(selected) ?? t("automation.pausedLabel")}
                    </div>
                  </div>
                  <div className="rounded-xl border border-edge/70 bg-surface p-3 shadow-apple-card">
                    <div className="text-[11px] font-semibold text-content-subtle">
                      {t("automation.metaModel")}
                    </div>
                    <div className="mt-1 truncate font-mono text-[12.5px] font-bold text-content">
                      {(providerLabelById.get(selected.providerId) ?? selected.providerId)} ·{" "}
                      {selected.model}
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-content-subtle">
                      {t("automation.segmentEffort")}: {selected.effort} ·{" "}
                      {t("automation.segmentPermission")}: {selected.permissionMode}
                    </div>
                  </div>
                  <div className="rounded-xl border border-edge/70 bg-surface p-3 shadow-apple-card">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold text-content-subtle">
                      <IconFolder size={12} />
                      <span>{t("automation.metaProject")}</span>
                    </div>
                    <div className="mt-1 truncate text-[13px] font-bold text-content">
                      {projectNameById.get(selected.projectId) ?? selected.projectId}
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-content-subtle">
                      {t("automation.runCount", { n: runLog.length })}
                      {selected.webhookConfig?.enabled && (
                        <span className="ml-1.5 inline-flex items-center gap-0.5 text-accent">
                          · <IconBell size={10} />
                          <span>{t("automation.webhook.title")}</span>
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Bound @plugins & Context Strip */}
                <div className="flex flex-wrap items-center gap-2 rounded-xl border border-edge/70 bg-surface px-3.5 py-2.5 shadow-apple-card">
                  <span className="mr-1 inline-flex items-center gap-1 text-[11.5px] font-semibold text-content-muted">
                    <IconPaperclip size={12} />
                    <span>{t("automation.contextTitle")}</span>
                  </span>
                  {(selected.pluginRefs ?? []).map((ref) => {
                    const online = enabledPluginKeys.has(ref.pluginKey);
                    return (
                      <span
                        key={pluginRefKey(ref)}
                        className={cn(
                          "inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-semibold",
                          online
                            ? "border-info/30 bg-info/10 text-info"
                            : "border-warning/35 bg-warning/10 text-warning",
                        )}
                      >
                        {online ? <IconPuzzle size={11} /> : <IconAlertTriangle size={11} />}
                        <span>{formatPluginRef(ref)}</span>
                        <span className="text-[10px] opacity-80">
                          ·{" "}
                          {ref.mode === "plugin"
                            ? t("automation.pluginWholeBadge")
                            : t("automation.pluginItemBadge")}{" "}
                          ·{" "}
                          {online ? t("automation.pluginOnline") : t("automation.pluginOffline")}
                        </span>
                      </span>
                    );
                  })}
                  {selected.filePaths.map((p) => (
                    <span
                      key={p}
                      title={p}
                      className="inline-flex items-center gap-1 rounded-lg border border-success/30 bg-success/10 px-2 py-0.5 text-[11px] font-medium text-success"
                    >
                      <IconPaperclip size={10} />@{baseName(p)}
                    </span>
                  ))}
                  {selected.skillNames.map((s) => (
                    <span
                      key={s}
                      className="inline-flex items-center gap-1 rounded-lg border border-accent/30 bg-accent/10 px-2 py-0.5 text-[11px] font-semibold text-accent"
                    >
                      <IconSparkles size={10} />/{s}
                    </span>
                  ))}
                  {(selected.pluginRefs ?? []).length === 0 &&
                    selected.filePaths.length === 0 &&
                    selected.skillNames.length === 0 && (
                      <span className="text-[11.5px] text-content-subtle">
                        {t("automation.contextEmpty")}
                      </span>
                    )}
                  {hasOfflinePlugin && (
                    <button
                      type="button"
                      onClick={() => {
                        setSchedPageOpen(false);
                        setSettingsOpen(true, "plugins");
                      }}
                      className="ml-auto rounded-md border border-warning/40 bg-warning/10 px-2 py-0.5 text-[11px] font-semibold text-warning hover:bg-warning/20"
                    >
                      {t("automation.managePlugins")} →
                    </button>
                  )}
                </div>

                {/* Task Prompt Card */}
                {selected.prompt && <TaskPromptCard prompt={selected.prompt} />}

                {/* Run Instances Card */}
                <div className="rounded-2xl border border-edge/70 bg-surface p-4 shadow-apple-card">
                  <div className="flex items-center justify-between border-b border-edge/40 pb-2.5">
                    <span className="text-xs font-semibold text-content">
                      {t("automation.instancesTitle")}
                    </span>
                    <span className="font-mono text-xs text-content-subtle">
                      {t("automation.runCount", { n: runLog.length })}
                    </span>
                  </div>

                  {runsShown.length === 0 ? (
                    <div className="py-10 text-center text-xs text-content-subtle">
                      {t("automation.noInstances")}
                    </div>
                  ) : (
                    <div className="mt-2.5 space-y-1.5">
                      {runsShown.map((entry, i) => {
                        const number = runLog.length - i;
                        const entryMeta = statusMeta(entry.status ?? null);
                        const live =
                          entry.status === "running" || entry.status === "waiting-approval";
                        return (
                          <button
                            key={`${entry.firedAt}:${i}`}
                            type="button"
                            onClick={() => setViewedRunAt(entry.firedAt)}
                            className={cn(
                              "group flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition-all",
                              live
                                ? "border-accent/35 bg-accent/10 hover:bg-accent/15"
                                : "border-transparent bg-surface-card-well/45 hover:border-edge/70 hover:bg-surface-muted/60",
                            )}
                          >
                            <div className="flex min-w-0 items-center gap-2.5">
                              <span className="w-8 shrink-0 font-mono text-xs font-semibold text-content-subtle">
                                #{number}
                              </span>
                              <span
                                className={cn(
                                  "h-2 w-2 shrink-0 rounded-full",
                                  live ? "animate-pulse bg-accent" : entryMeta.dotClass,
                                )}
                              />
                              <span className="text-xs font-semibold text-content">
                                {fmtClock(entry.firedAt)}
                              </span>
                              {entry.durationMs !== undefined && (
                                <span className="text-[11px] text-content-subtle">
                                  · {formatDuration(entry.durationMs)}
                                </span>
                              )}
                              {entry.manual && (
                                <span className="rounded border border-edge/60 bg-surface px-1.5 py-0.5 text-[10px] text-content-muted">
                                  {t("automation.runs.trigger.manual")}
                                </span>
                              )}
                              {entry.pluginFailed && entry.pluginFailed.length > 0 ? (
                                <span className="inline-flex items-center gap-1 rounded border border-warning/30 bg-warning/10 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                                  <IconAlertTriangle size={10} />
                                  {t("automation.runPluginDegraded", {
                                    items: entry.pluginFailed.join(", "),
                                  })}
                                </span>
                              ) : entry.pluginCount && entry.pluginCount > 0 ? (
                                <span className="inline-flex items-center gap-1 rounded bg-info/10 px-1.5 py-0.5 text-[10px] font-semibold text-info">
                                  <IconPuzzle size={10} />
                                  {t("automation.runPluginOk", { n: entry.pluginCount })}
                                </span>
                              ) : null}
                            </div>

                            <div className="flex shrink-0 items-center gap-2">
                              <span
                                className={cn(
                                  "rounded-full px-2 py-0.5 text-[10px] font-semibold",
                                  entryMeta.badgeClass,
                                )}
                              >
                                {entryMeta.label}
                              </span>
                              <span className="text-xs text-content-subtle transition-transform group-hover:translate-x-0.5 group-hover:text-content">
                                {t("automation.instanceViewOutput")} →
                              </span>
                            </div>
                          </button>
                        );
                      })}
                      {runsHidden > 0 && (
                        <button
                          type="button"
                          onClick={() => setRunsVisible((v) => v + RUN_HISTORY_PAGE)}
                          className="mt-2 w-full rounded-xl border border-edge/70 bg-surface-muted/30 py-2 text-xs font-medium text-content-muted hover:bg-surface-hover hover:text-content"
                        >
                          {t("layout.loadMore")} ({runsHidden})
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
      </main>

      {/* Confirm dialogs */}
      <ConfirmDialog
        open={softDeleteTarget != null}
        title={t("automation.softDeleteConfirmTitle")}
        description={t("automation.softDeleteConfirmBody")}
        confirmText={t("common.delete")}
        onOpenChange={(open) => {
          if (!open) setSoftDeleteTarget(null);
        }}
        onConfirm={() => {
          if (softDeleteTarget) void deleteAutomation(softDeleteTarget.id, false);
        }}
      />
      <ConfirmDialog
        open={permDeleteTarget != null}
        danger
        title={t("automation.permanentDeleteConfirmTitle")}
        description={t("automation.permanentDeleteConfirmBody", {
          title: permDeleteTarget?.title ?? "",
        })}
        confirmText={t("automation.permanentDelete")}
        onOpenChange={(open) => {
          if (!open) setPermDeleteTarget(null);
        }}
        onConfirm={() => {
          if (permDeleteTarget) void deleteAutomation(permDeleteTarget.id, true);
        }}
      />
    </div>
  );
}

function ToggleSwitch({
  checked,
  small = false,
  onToggle,
}: {
  checked: boolean;
  small?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      className={cn(
        "relative shrink-0 rounded-full transition-colors",
        small ? "h-4 w-7" : "h-5 w-9",
        checked ? "bg-accent" : "bg-edge",
      )}
    >
      <span
        className={cn(
          "absolute top-0.5 rounded-full bg-white shadow-xs transition-transform",
          small ? "h-3 w-3" : "h-4 w-4",
          checked ? (small ? "translate-x-3.5" : "translate-x-4.5") : "translate-x-0.5",
        )}
      />
    </button>
  );
}

function TaskPromptCard({ prompt }: { prompt: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard.writeText(prompt);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="shrink-0 rounded-2xl border border-edge/70 bg-surface p-4 shadow-apple-card">
      <div className="flex items-center justify-between border-b border-edge/40 pb-2.5">
        <span className="text-xs font-semibold text-content">
          {t("automation.card.taskPrompt")}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="flex h-6 items-center gap-1 rounded-lg border border-edge/60 bg-surface-muted/40 px-2 text-[11px] font-medium text-content-muted hover:bg-surface-hover hover:text-content"
        >
          {copied ? (
            <>
              <IconCheck size={11} className="text-accent" />
              <span className="text-accent">{t("common.copied")}</span>
            </>
          ) : (
            <>
              <IconCopy size={11} />
              <span>{t("common.copy")}</span>
            </>
          )}
        </button>
      </div>
      <div className="mt-2.5 max-h-40 overflow-y-auto rounded-xl border border-edge/50 bg-surface-card-well p-3 font-mono text-xs leading-relaxed text-content whitespace-pre-wrap select-text">
        {prompt}
      </div>
    </div>
  );
}

function InstanceOutputDetailView({
  task,
  firedAt,
  messages,
  variant = "panel",
  onBack,
  onOpenSession,
}: {
  task: Automation;
  firedAt: number;
  messages: ReadonlyArray<ChatMessage>;
  variant?: "panel" | "page";
  onBack: () => void;
  onOpenSession: () => void;
}) {
  const { t } = useI18n();
  const stopAutomationRun = useSessionStore((s) => s.stopAutomationRun);

  const runLog = task.runLog ?? EMPTY_RUNS;
  const entryIndex = runLog.findIndex((e) => e.firedAt === firedAt);
  const entry = entryIndex >= 0 ? runLog[entryIndex] : null;
  const instanceNumber = entryIndex >= 0 ? entryIndex + 1 : 1;
  const meta = statusMeta(entry?.status ?? task.lastStatus);
  const isRunning = entry?.status === "running" || entry?.status === "waiting-approval";

  const anchor = useMemo(() => findRunAnchor(messages, firedAt), [messages, firedAt]);
  const targetMessageId = anchor?.id ?? null;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-surface">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-edge/70 bg-surface px-3.5">
        {variant === "panel" && (
          <button
            type="button"
            onClick={onBack}
            title={t("automation.backToInstances")}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-content-muted hover:bg-surface-hover hover:text-content"
          >
            <IconArrowLeft size={15} />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            {variant === "page" ? (
              <div className="flex min-w-0 items-center gap-1 text-xs">
                <button
                  type="button"
                  onClick={onBack}
                  className="max-w-[220px] truncate font-medium text-content-muted transition-colors hover:text-content"
                  title={t("automation.backToInstances")}
                >
                  {task.title}
                </button>
                <IconChevronRight size={12} className="shrink-0 text-content-subtle" />
                <span className="truncate font-semibold text-content">
                  {t("automation.instanceDetailTitle", { n: instanceNumber })}
                </span>
              </div>
            ) : (
              <span className="truncate text-xs font-semibold text-content">
                {task.title} · {t("automation.instanceDetailTitle", { n: instanceNumber })}
              </span>
            )}
            <span className={cn("rounded-full px-1.5 py-0.5 text-[9.5px] font-semibold", meta.badgeClass)}>
              {isRunning && (
                <span className="mr-1 inline-block size-1.5 animate-pulse rounded-full bg-current" />
              )}
              {meta.label}
            </span>
          </div>
          <div className="flex items-center gap-1.5 text-[10.5px] text-content-subtle">
            <span>{fmtClock(firedAt)}</span>
            {entry?.durationMs !== undefined && <span>· {formatDuration(entry.durationMs)}</span>}
            {entry?.pluginFailed?.length ? (
              <span className="text-warning">
                · {t("automation.runPluginDegraded", { items: entry.pluginFailed.join(", ") })}
              </span>
            ) : entry?.pluginCount ? (
              <span className="text-info">
                · {t("automation.runPluginOk", { n: entry.pluginCount })}
              </span>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {isRunning && (
            <button
              type="button"
              onClick={() => void stopAutomationRun(task.id)}
              className="flex h-7 items-center gap-1 rounded-md border border-danger/30 bg-danger/10 px-2 text-xs font-medium text-danger hover:bg-danger/20"
            >
              <IconPlayerStop size={11} />
              <span className="hidden sm:inline">{t("automation.stopRun")}</span>
            </button>
          )}
          {task.taskSessionId && (
            <button
              type="button"
              onClick={onOpenSession}
              className="flex h-7 items-center gap-1 rounded-md px-2 text-xs text-content-muted hover:bg-surface-hover hover:text-content"
            >
              <IconMessages size={13} />
              <span className="hidden sm:inline">{t("automation.openInSession")}</span>
            </button>
          )}
          {variant === "page" && (
            <button
              type="button"
              onClick={onBack}
              title={t("automation.backToInstances")}
              aria-label={t("automation.backToInstances")}
              className="flex h-7 w-7 items-center justify-center rounded-md text-content-muted hover:bg-surface-hover hover:text-content"
            >
              <IconX size={14} />
            </button>
          )}
        </div>
      </div>
      <div className="min-h-0 flex-1">
        {task.taskSessionId ? (
          <ChatPane
            sessionId={task.taskSessionId}
            isActive
            chipsMode="collapsed"
            hideComposer
            targetMessageId={targetMessageId}
          />
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-content-subtle">
            {t("automation.taskSessionMissing")}
          </div>
        )}
      </div>
    </div>
  );
}
