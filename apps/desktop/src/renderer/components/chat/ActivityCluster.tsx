/**
 * ActivityCluster — 右侧边缘悬浮活动卡片组（Desktop）& 输入框上沿紧凑条（Mobile）。
 *
 * Desktop 端按类型竖排悬浮在对话流右侧边缘，彻底解放输入框上方空间：
 *   - 实时焦点（阻塞注意态 / 本地服务 / 运行中命令 / 子代理 / 子会话 / 定时任务）
 *   - 任务进度（todos 迷你进度条 + done/total）
 *   - 静态资产收纳（计划 / 书签 / 子会话 / 定时排期）
 *
 * 点击任意悬浮卡片向左侧弹出 ActivityPopoverCard；流式速率 (tok/s) 由
 * ComposerSpeedBadge 独立悬浮在输入框右上角。
 */
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { isElectron } from "@renderer/lib/platform.js";
import { useNow } from "@renderer/hooks/useNow.js";
import { STREAM_RATE_STALE_MS, type StreamRateSnapshot, type TodoItem } from "@renderer/stores/sessionStore.js";
import type { SubagentSnapshot, BashTaskSnapshot, ServiceSnapshot } from "@contracts/runtime";
import type { Session, SessionBookmark } from "@contracts/session";
import { ActivitySheet } from "@renderer/components/mobile/ActivitySheet.js";
import { IconCheck, IconChevronUp, IconClock, IconLayoutGrid, IconMessage, IconServer, IconTerminal2, IconX, PiRobot } from "@renderer/lib/icons.js";
import { ActivityPopoverCard } from "./ActivityPopoverCard.js";
import {
  primaryKind,
  useActivityTabs,
  type ActivityNodeKey,
  type PlanBlock,
} from "./activityShared.js";
import type { Automation } from "@contracts/automation";
import { isInFlightAutomation } from "@renderer/components/automation/automationFormat.js";

type ChipTone = "default" | "accent" | "warning" | "success";

/** Imperative handle letting other surfaces (the in-stream background bar)
 *  open the console on a node without going through a chip. */
export interface ActivityClusterHandle {
  openNode: (kind: ActivityNodeKey) => void;
}

function TrayChip({
  active,
  tone = "default",
  onClick,
  title,
  ariaExpanded,
  children,
}: {
  active?: boolean;
  tone?: ChipTone;
  onClick: () => void;
  title?: string;
  ariaExpanded?: boolean;
  children: ReactNode;
}) {
  const toneCls =
    tone === "warning"
      ? active
        ? "border-warning bg-surface/95 text-warning ring-2 ring-warning/25"
        : "border-warning/50 bg-surface/92 text-warning hover:bg-surface"
      : tone === "success"
        ? active
          ? "border-success bg-surface/95 text-success ring-2 ring-success/20"
          : "border-success/45 bg-surface/92 text-success hover:bg-surface"
        : tone === "accent"
          ? active
            ? "border-accent bg-surface/95 text-accent ring-2 ring-accent/20"
            : "border-accent/35 bg-surface/92 text-content hover:border-accent/55"
          : active
            ? "border-accent bg-surface/95 text-accent ring-2 ring-accent/20"
            : "border-edge-strong/80 bg-surface/92 text-content-muted hover:border-content-subtle/50 hover:text-content";

  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-haspopup="dialog"
      aria-expanded={ariaExpanded}
      className={cn(
        "pointer-events-auto inline-flex h-7 cursor-pointer select-none items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-[11.5px] font-medium shadow-[0_4px_14px_-4px_rgba(0,0,0,0.18)] backdrop-blur-md transition-all duration-150 active:scale-[0.98]",
        toneCls,
      )}
    >
      {children}
    </button>
  );
}

function DockCard({
  active,
  tone = "default",
  onClick,
  title,
  ariaExpanded,
  children,
}: {
  active?: boolean;
  tone?: ChipTone;
  onClick: () => void;
  title?: string;
  ariaExpanded?: boolean;
  children: ReactNode;
}) {
  const toneCls =
    tone === "warning"
      ? active
        ? "border-warning bg-warning/20 text-warning ring-2 ring-warning/25"
        : "border-warning/45 bg-warning/10 text-warning hover:border-warning hover:bg-warning/15"
      : tone === "success"
        ? active
          ? "border-success bg-success/15 text-success ring-2 ring-success/20"
          : "border-success/35 bg-surface/90 text-content hover:border-success/60"
        : tone === "accent"
          ? active
            ? "border-accent bg-accent/15 text-accent ring-2 ring-accent/20"
            : "border-accent/30 bg-surface/90 text-content hover:border-accent/65"
          : active
            ? "border-accent bg-surface text-accent ring-2 ring-accent/20"
            : "border-edge-strong/80 bg-surface/90 text-content-muted hover:border-accent/55 hover:text-content";

  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-haspopup="dialog"
      aria-expanded={ariaExpanded}
      className={cn(
        "pointer-events-auto inline-flex h-8 cursor-pointer select-none items-center gap-1.5 whitespace-nowrap rounded-xl border px-2.5 text-[11.5px] font-medium shadow-[0_6px_20px_-6px_rgba(0,0,0,0.14)] backdrop-blur-md transition-all duration-150 hover:-translate-x-0.5 active:scale-[0.98]",
        toneCls,
      )}
    >
      {children}
    </button>
  );
}

/** 默认收起文字标签，仅保留图标与数字；悬停右侧停靠区或展开详情时平滑展开。 */
function DockLabel({
  expanded,
  children,
}: {
  expanded: boolean;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "grid overflow-hidden transition-[grid-template-columns,opacity,margin] duration-200 ease-out",
        expanded ? "ml-0.5 grid-cols-[1fr] opacity-100" : "-ml-1 grid-cols-[0fr] opacity-0",
      )}
    >
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}

/** 悬浮在输入框右上角的流式生成速率浮标（仅流式输出期间显示）。 */
export function ComposerSpeedBadge({
  streamRate,
}: {
  streamRate: StreamRateSnapshot | null;
}) {
  const { t } = useI18n();
  const now = useNow();
  const rateFresh = !!streamRate && now - streamRate.lastDeltaAt <= STREAM_RATE_STALE_MS;
  if (!rateFresh || !streamRate) return null;
  const rateText = t("chatStream.streamRate", {
    n:
      streamRate.tokensPerSec >= 100
        ? String(Math.round(streamRate.tokensPerSec))
        : streamRate.tokensPerSec.toFixed(1),
  });
  return (
    <div
      className="pointer-events-auto absolute -top-2.5 right-4 z-10 inline-flex h-[22px] items-center gap-1.5 rounded-full border border-edge-strong bg-surface px-2.5 font-mono text-[11px] font-semibold tabular-nums text-accent shadow-sm"
      title={t("chatStream.streamRateHint")}
    >
      <span className="apple-live-dot bg-accent" />
      <span>{rateText}</span>
    </div>
  );
}

export function ActivityCluster({
  subagents,
  todos,
  planBlocks,
  bookmarks,
  bashTasks,
  services,
  sideChats,
  sideChatRunningIds,
  onOpenSideChat,
  automations = [],
  waiting,
  isBookmarkStale,
  onPickBookmark,
  onRemoveBookmark,
  onRenameBookmark,
  onPickSubagent,
  onPickPlan,
  onStopBashTask,
  onClearSettledCommands,
  onClearSettledSubagents,
  onStopService,
  onOpenService,
  onOpenSchedPanel,
  onNewSched,
  bookmarkNodeRef,
  handleRef,
}: {
  subagents: SubagentSnapshot[];
  todos: TodoItem[];
  planBlocks: PlanBlock[];
  bookmarks: SessionBookmark[];
  bashTasks?: BashTaskSnapshot[];
  services?: ServiceSnapshot[];
  sideChats?: Session[];
  sideChatRunningIds?: ReadonlySet<string>;
  onOpenSideChat?: (s: Session) => void;
  automations?: Automation[];
  waiting?: boolean;
  isBookmarkStale?: (b: SessionBookmark) => boolean;
  onPickBookmark?: (b: SessionBookmark) => void;
  onRemoveBookmark?: (b: SessionBookmark) => void;
  onRenameBookmark?: (b: SessionBookmark, title: string) => void;
  onPickSubagent?: (agent: SubagentSnapshot) => void;
  onPickPlan: (plan: string) => void;
  onStopBashTask?: (task: BashTaskSnapshot) => void;
  onClearSettledCommands?: () => void;
  onClearSettledSubagents?: () => void;
  onStopService?: (service: ServiceSnapshot) => void;
  onOpenService?: (service: ServiceSnapshot) => void;
  onOpenSchedPanel?: () => void;
  onNewSched?: () => void;
  bookmarkNodeRef?: RefObject<HTMLDivElement | null>;
  /** Imperative handle (openNode) for the in-stream background bar. */
  handleRef?: RefObject<ActivityClusterHandle | null>;
}) {
  const { t } = useI18n();
  const [openKind, setOpenKind] = useState<ActivityNodeKey | null>(null);
  const [dockHovered, setDockHovered] = useState(false);
  const [sheetNode, setSheetNode] = useState<ActivityNodeKey | null>(null);
  const { tabs, setTab } = useActivityTabs();
  const panelRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  // Publish the imperative opener (desktop opens the popover console; the
  // mobile sheet fallback toggles the sheet node). Keep the ref fresh on
  // every render — consumers call it after mount, not during.
  useEffect(() => {
    if (!handleRef) return;
    handleRef.current = {
      openNode: (kind) => {
        if (!isElectron) setSheetNode((prev) => (prev === kind ? null : kind));
        else setOpenKind(kind);
      },
    };
    return () => {
      handleRef.current = null;
    };
  }, [handleRef]);

  // Escape / outside-press dismissal (capture phase) — desktop inline popover
  // ONLY. The mobile `ActivitySheet` portals to `document.body` (outside
  // `rootRef` and `panelRef`) and manages its own backdrop/Escape/Back-button
  // dismissal; running this listener while `sheetNode` is open caused ANY
  // touch inside the sheet to close it immediately.
  useEffect(() => {
    if (!openKind) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenKind(null);
      }
    };
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || rootRef.current?.contains(target)) return;
      setOpenKind(null);
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onDown, true);
    };
  }, [openKind]);

  const commands = bashTasks ?? [];
  const serviceList = services ?? [];
  const sideChatList = sideChats ?? [];
  const inFlightSched = automations.filter(isInFlightAutomation);

  const hasAny =
    subagents.length > 0 ||
    todos.length > 0 ||
    planBlocks.length > 0 ||
    bookmarks.length > 0 ||
    commands.length > 0 ||
    serviceList.length > 0 ||
    sideChatList.length > 0 ||
    automations.length > 0;
  if (!hasAny) return null;

  const running = subagents.filter((a) => a.status === "running");
  const failed = subagents.filter((a) => a.status === "failed");
  const runningCommands = commands.filter((c) => c.status === "running");
  const failedCommands = commands.filter((c) => c.status === "failed" || c.status === "killed");
  const backgroundedCommands = commands.filter((c) => c.isBackgrounded);
  const runningSideChats = sideChatList.filter((s) => sideChatRunningIds?.has(s.id));
  const done = todos.filter((x) => x.status === "completed").length;
  const pct = todos.length > 0 ? Math.round((done / todos.length) * 100) : 0;
  const primary = primaryKind(subagents, todos, planBlocks, bookmarks, commands, serviceList);

  const attn =
    !!waiting ||
    (running.length === 0 && failed.length > 0) ||
    (runningCommands.length === 0 && failedCommands.length > 0);
  const attnTarget: ActivityNodeKey = waiting
    ? primary
    : runningCommands.length === 0 && failedCommands.length > 0
      ? "commands"
      : "subagents";
  const attnText = waiting
    ? t("chatStream.activity.cluster.waiting")
    : runningCommands.length === 0 && failedCommands.length > 0
      ? t("chatStream.activity.cluster.commandsFailed", { n: failedCommands.length })
      : t("chatStream.activity.cluster.failed", { n: failed.length });

  const assetsCount =
    planBlocks.length + bookmarks.length + sideChatList.length + automations.length;

  const openConsole = (kind: ActivityNodeKey) => {
    if (!isElectron) {
      setSheetNode((prev) => (prev === kind ? null : kind));
      return;
    }
    setOpenKind((prev) => (prev === kind ? null : kind));
  };

  // Mobile / web shell: float compact trigger pills in the top-right corner
  // of the message stream so the composer stays uncluttered and full-height.
  if (!isElectron) {
    const hasSpecificMobileChip =
      attn ||
      running.length > 0 ||
      serviceList.length > 0 ||
      runningCommands.length > 0 ||
      todos.length > 0;
    return (
      <>
        <div
          ref={rootRef}
          className="pointer-events-none absolute right-2.5 top-2 z-30 flex max-w-[calc(100%-20px)] flex-wrap items-center justify-end gap-1.5"
        >
          <div ref={bookmarkNodeRef} className="pointer-events-none flex flex-wrap items-center justify-end gap-1.5">
            {attn && (
              <TrayChip tone="warning" onClick={() => openConsole(attnTarget)}>
                <span className="apple-live-dot bg-warning" />
                <span>{attnText}</span>
              </TrayChip>
            )}
            {serviceList.length > 0 && (
              <TrayChip tone="success" onClick={() => openConsole("services")}>
                <IconServer size={12} className="shrink-0" />
                <span className="font-mono font-semibold">:{serviceList[0].port}</span>
                {serviceList.length > 1 && <span>+{serviceList.length - 1}</span>}
              </TrayChip>
            )}
            {runningCommands.length > 0 && (
              <TrayChip tone="accent" onClick={() => openConsole("commands")}>
                <IconTerminal2 size={12} className="shrink-0" />
                <span>{runningCommands.length}</span>
              </TrayChip>
            )}
            {running.length > 0 && (
              <TrayChip tone="accent" onClick={() => openConsole("subagents")}>
                <span className="apple-live-dot bg-warning" />
                <span>{t("chatStream.activity.cluster.running", { n: running.length })}</span>
              </TrayChip>
            )}
            {todos.length > 0 && (
              <TrayChip tone={pct === 100 ? "success" : "accent"} onClick={() => openConsole("tasks")}>
                {pct === 100 ? (
                  <IconCheck size={12} strokeWidth={2.5} className="shrink-0 text-success" />
                ) : (
                  <span className="h-1.5 w-4 shrink-0 overflow-hidden rounded-full bg-edge">
                    <span className="block h-full rounded-full bg-accent transition-all duration-300" style={{ width: `${pct}%` }} />
                  </span>
                )}
                <span className="font-mono font-semibold">{done}/{todos.length}</span>
                <span>{t("chatStream.activity.node.tasks")}</span>
              </TrayChip>
            )}
            {!hasSpecificMobileChip && (
              <TrayChip onClick={() => openConsole(primary)}>
                <IconLayoutGrid size={12} className="shrink-0" />
                <span>{assetsCount > 0 ? assetsCount : t("chatStream.activity.cluster.aria")}</span>
              </TrayChip>
            )}
          </div>
        </div>
        {sheetNode && (
          <ActivitySheet
            node={sheetNode}
            onPickNode={setSheetNode}
            subagents={subagents}
            todos={todos}
            planBlocks={planBlocks}
            bookmarks={bookmarks}
            bashTasks={commands}
            onStopBashTask={onStopBashTask}
            onClearSettledCommands={
              onClearSettledCommands
                ? () => {
                    onClearSettledCommands();
                    if (runningCommands.length === 0) setSheetNode(null);
                  }
                : undefined
            }
            onClearSettledSubagents={
              onClearSettledSubagents
                ? () => {
                    onClearSettledSubagents();
                    if (running.length === 0) setSheetNode(null);
                  }
                : undefined
            }
            services={serviceList}
            onStopService={onStopService}
            sideChats={sideChatList}
            sideChatRunningIds={sideChatRunningIds}
            isBookmarkStale={isBookmarkStale}
            tabs={tabs}
            onTabChange={setTab}
            onClose={() => setSheetNode(null)}
            onPickPlan={onPickPlan}
            onPickBookmark={onPickBookmark}
            onRemoveBookmark={onRemoveBookmark}
          />
        )}
      </>
    );
  }

  const dockExpanded = dockHovered || openKind !== null;

  return (
    <div
      ref={rootRef}
      onMouseEnter={() => setDockHovered(true)}
      onMouseLeave={() => setDockHovered(false)}
      className="pointer-events-none absolute right-3 top-1/2 z-30 flex -translate-y-1/2 flex-col items-end gap-1.5"
    >
      {/* 1. 注意/阻塞态 */}
      {attn && (() => {
        const attnClear = waiting
          ? undefined
          : attnTarget === "commands"
            ? onClearSettledCommands
              ? () => {
                  onClearSettledCommands();
                  if (openKind === "commands" && runningCommands.length === 0) setOpenKind(null);
                }
              : undefined
            : onClearSettledSubagents
              ? () => {
                  onClearSettledSubagents();
                  if (openKind === "subagents" && running.length === 0) setOpenKind(null);
                }
              : undefined;
        return attnClear ? (
          <div
            className={cn(
              "pointer-events-auto inline-flex h-8 select-none items-center rounded-xl border text-[11.5px] font-medium shadow-[0_6px_20px_-6px_rgba(0,0,0,0.14)] backdrop-blur-md transition-all duration-150 hover:-translate-x-0.5",
              openKind === attnTarget
                ? "border-warning bg-warning/20 text-warning ring-2 ring-warning/25"
                : "border-warning/45 bg-warning/10 text-warning hover:border-warning hover:bg-warning/15",
            )}
          >
            <button
              type="button"
              onClick={() => openConsole(attnTarget)}
              title={attnText}
              aria-haspopup="dialog"
              aria-expanded={openKind === attnTarget}
              className="inline-flex h-full cursor-pointer items-center gap-1.5 whitespace-nowrap pl-2.5 pr-1.5 active:scale-[0.98]"
            >
              <span className="apple-live-dot bg-warning" />
              <span>{attnText}</span>
            </button>
            <button
              type="button"
              onClick={attnClear}
              title={t("chatStream.activity.clearSettledTitle")}
              aria-label={t("chatStream.activity.clearSettledTitle")}
              className="mr-1 grid h-5 w-5 shrink-0 cursor-pointer place-items-center rounded-md text-warning/75 transition-colors hover:bg-warning/20 hover:text-warning active:scale-95"
            >
              <IconX size={11} />
            </button>
          </div>
        ) : (
          <DockCard
            tone="warning"
            active={openKind === attnTarget}
            ariaExpanded={openKind === attnTarget}
            onClick={() => openConsole(attnTarget)}
            title={attnText}
          >
            <span className="apple-live-dot bg-warning" />
            <span>{attnText}</span>
          </DockCard>
        );
      })()}

      {/* 2. 实时服务 */}
      {serviceList.length > 0 && (
        <DockCard
          tone="success"
          active={openKind === "services"}
          ariaExpanded={openKind === "services"}
          onClick={() => openConsole("services")}
          title={`:${serviceList[0]?.port ?? 3000}`}
        >
          <IconServer size={12} className="shrink-0 text-success" />
          <span className="font-mono font-semibold">:{serviceList[0]?.port ?? 3000}</span>
          {serviceList.length > 1 && <span className="opacity-75">+{serviceList.length - 1}</span>}
        </DockCard>
      )}

      {/* 3. 运行中命令（有已结算后台命令时保留轻量入口以便查看日志） */}
      {runningCommands.length > 0 ? (
        <DockCard
          tone="accent"
          active={openKind === "commands"}
          ariaExpanded={openKind === "commands"}
          onClick={() => openConsole("commands")}
          title={t("chatStream.activity.deck.shortCommands", { n: runningCommands.length })}
        >
          <span className="apple-live-dot bg-accent" />
          <IconTerminal2 size={12} className="shrink-0 text-accent" />
          <span className="font-mono font-semibold tabular-nums">{runningCommands.length}</span>
          <DockLabel expanded={dockExpanded}>
            {t("chatStream.activity.deck.shortCommands", { n: runningCommands.length })}
          </DockLabel>
        </DockCard>
      ) : backgroundedCommands.length > 0 && attnTarget !== "commands" ? (
        <DockCard
          active={openKind === "commands"}
          ariaExpanded={openKind === "commands"}
          onClick={() => openConsole("commands")}
          title={t("chatStream.activity.deck.shortCommands", { n: backgroundedCommands.length })}
        >
          <IconTerminal2 size={12} className="shrink-0" />
          <span className="font-mono font-semibold tabular-nums">{backgroundedCommands.length}</span>
          <DockLabel expanded={dockExpanded}>
            {t("chatStream.activity.deck.shortCommands", { n: backgroundedCommands.length })}
          </DockLabel>
        </DockCard>
      ) : null}

      {/* 4. 子代理（运行中突出；仅历史时轻量展示） */}
      {running.length > 0 ? (
        <DockCard
          tone="accent"
          active={openKind === "subagents"}
          ariaExpanded={openKind === "subagents"}
          onClick={() => openConsole("subagents")}
          title={t("chatStream.activity.cluster.running", { n: running.length })}
        >
          <span className="apple-live-dot bg-warning" />
          <PiRobot size={12} className="shrink-0" />
          <span className="font-mono font-semibold tabular-nums">{running.length}</span>
          <DockLabel expanded={dockExpanded}>
            {t("chatStream.activity.cluster.running", { n: running.length })}
          </DockLabel>
        </DockCard>
      ) : subagents.length > 0 && !attn ? (
        <DockCard
          active={openKind === "subagents"}
          ariaExpanded={openKind === "subagents"}
          onClick={() => openConsole("subagents")}
          title={t("chatStream.activity.deck.shortAgents", { n: subagents.length })}
        >
          <PiRobot size={12} className="shrink-0" />
          <span className="font-mono font-semibold tabular-nums">{subagents.length}</span>
          <DockLabel expanded={dockExpanded}>
            {t("chatStream.activity.deck.shortAgents", { n: subagents.length })}
          </DockLabel>
        </DockCard>
      ) : null}

      {/* 5. 运行中子会话 */}
      {runningSideChats.length > 0 && (
        <DockCard
          tone="accent"
          active={openKind === "sidechats"}
          ariaExpanded={openKind === "sidechats"}
          onClick={() => openConsole("sidechats")}
          title={t("chatStream.activity.deck.shortSideChats", { n: runningSideChats.length })}
        >
          <span className="apple-live-dot bg-indigo-500 dark:bg-indigo-400" />
          <IconMessage size={12} className="shrink-0" />
          <span className="font-mono font-semibold tabular-nums">{runningSideChats.length}</span>
          <DockLabel expanded={dockExpanded}>
            {t("chatStream.activity.deck.shortSideChats", { n: runningSideChats.length })}
          </DockLabel>
        </DockCard>
      )}

      {/* 6. 执行中定时任务 */}
      {inFlightSched.length > 0 && (
        <DockCard
          tone="accent"
          active={openKind === "sched"}
          ariaExpanded={openKind === "sched"}
          onClick={() => openConsole("sched")}
          title={t("chatStream.activity.cluster.schedRunning")}
        >
          <span className="apple-live-dot bg-sky-400" />
          <IconClock size={12} className="shrink-0 text-sky-500" />
          <DockLabel expanded={dockExpanded}>
            {t("chatStream.activity.cluster.schedRunning")}
          </DockLabel>
        </DockCard>
      )}

      {/* 7. 任务进度 */}
      {todos.length > 0 && (
        <DockCard
          tone={pct === 100 ? "success" : "accent"}
          active={openKind === "tasks"}
          ariaExpanded={openKind === "tasks"}
          onClick={() => openConsole("tasks")}
          title={`${done}/${todos.length} (${pct}%)`}
        >
          {pct === 100 ? (
            <IconCheck size={12} strokeWidth={2.5} className="shrink-0 text-success" />
          ) : (
            <span className="h-1.5 w-5 shrink-0 overflow-hidden rounded-full bg-edge">
              <span className="block h-full rounded-full bg-accent transition-all duration-300" style={{ width: `${pct}%` }} />
            </span>
          )}
          <span className="font-mono font-semibold tabular-nums">
            {done}/{todos.length}
          </span>
          <DockLabel expanded={dockExpanded}>
            <span className="text-content-muted">{t("chatStream.activity.node.tasks")}</span>
          </DockLabel>
        </DockCard>
      )}

      {/* 8. 静态资产收纳 */}
      {assetsCount > 0 && (
        <div ref={bookmarkNodeRef} className="pointer-events-auto">
          <DockCard
            active={openKind === "overview"}
            ariaExpanded={openKind === "overview"}
            onClick={() => openConsole("overview")}
            title={t("chatStream.activity.deck.assetsCount", { n: assetsCount })}
          >
            <IconLayoutGrid size={12} className="shrink-0" />
            <span className="font-mono font-semibold tabular-nums">{assetsCount}</span>
            <DockLabel expanded={dockExpanded}>
              <span className="inline-flex items-center gap-1">
                <span>{t("chatStream.activity.deck.assets")}</span>
                <IconChevronUp
                  size={11}
                  className={cn("-rotate-90 transition-transform duration-150", openKind === "overview" && "rotate-90")}
                />
              </span>
            </DockLabel>
          </DockCard>
        </div>
      )}

      {/* ── 向左侧弹出的专属详情卡片 ── */}
      {openKind && (
        <div
          ref={panelRef}
          className="pointer-events-auto absolute right-[calc(100%+10px)] top-1/2 z-40 -translate-y-1/2 animate-[capsule-pop-in_180ms_cubic-bezier(0.22,1,0.36,1)]"
        >
          <ActivityPopoverCard
            node={openKind}
            subagents={subagents}
            todos={todos}
            planBlocks={planBlocks}
            bookmarks={bookmarks}
            bashTasks={commands}
            services={serviceList}
            sideChats={sideChatList}
            sideChatRunningIds={sideChatRunningIds}
            automations={automations}
            isBookmarkStale={isBookmarkStale}
            onClose={() => setOpenKind(null)}
            onPickPlan={onPickPlan}
            onPickSubagent={onPickSubagent}
            onStopBashTask={onStopBashTask}
            onClearSettledCommands={
              onClearSettledCommands
                ? () => {
                    onClearSettledCommands();
                    if (runningCommands.length === 0) setOpenKind(null);
                  }
                : undefined
            }
            onClearSettledSubagents={
              onClearSettledSubagents
                ? () => {
                    onClearSettledSubagents();
                    if (running.length === 0) setOpenKind(null);
                  }
                : undefined
            }
            onStopService={onStopService}
            onOpenService={onOpenService}
            onPickBookmark={onPickBookmark}
            onRemoveBookmark={onRemoveBookmark}
            onRenameBookmark={onRenameBookmark}
            onOpenSideChat={onOpenSideChat}
            onOpenSchedPanel={onOpenSchedPanel}
            onNewSched={onNewSched}
          />
        </div>
      )}
    </div>
  );
}
