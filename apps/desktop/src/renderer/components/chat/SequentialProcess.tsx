/**
 * SequentialProcess — Scheme A「极简无框顺序收纳」过程展示组件。
 *
 * 设计要点（用户 2026-12-31 确认）：
 * - 回复头常驻：模型头像/名称 · 开始时间 · 耗时 · 安静状态点（纯问答同样保留，零呼吸/扫光）
 * - 过程流按到达顺序（FIFO）严格推进：
 *   - 运行中：`foldedBlocks = seq.slice(0, -1)` 收拢在一行无框摘要「已执行 N 步」中，
 *     仅最新一项 `activeBlock` 在下方极简无框外露（操作行用左侧细导轨，文字直接纯净正文）。
 *   - 完成后：全部过程项收拢进「已执行 N 步」摘要行，最终回复正文干净呈现。
 * - 人工交互 / 计划 / 改动文件 / 媒体 / 独立错误卡一律豁免，始终外显。
 * - 100+ 步长任务优化：展开体默认仅渲染最近 20 步，支持分类筛选（全部 / 文字 / 编辑 / 报错）、
 *   关键词搜索及「展开更早的 N 步」；筛选后仍保留真实原始序号（01, 02, ...）。
 * - 静谧稳态：无缩放弹跳、无旋转、无呼吸光晕、无飞入残影；等宽数字避免位数变化抖动。
 */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { toolDisplayName } from "@renderer/lib/toolNames.js";
import { useNow } from "@renderer/hooks/useNow.js";
import {
  IconBrain,
  IconChevronRight,
  IconAlertCircle,
  IconLoader2,
  IconMessage,
} from "@renderer/lib/icons.js";
import type { Block, TurnMeta } from "@renderer/stores/sessionStore.js";
import { isAutomationProposeTool } from "@contracts/automation";
import { ModelBadge } from "./ModelAvatar.js";
import { RenderErrorBoundary } from "./RenderErrorBoundary.js";

const WINDOW_LIMIT = 20;
const FILTER_BAR_THRESHOLD = 8;
const MICRO_DOTS_MAX = 14;

/** 仅 UI 分类染色与筛选用的编辑类工具名集合。 */
const SEQ_EDIT_TOOLS = new Set([
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "file_change",
]);

const SEQ_READ_TOOLS = new Set(["Read", "read"]);
const SEQ_GREP_TOOLS = new Set(["Grep", "grep", "Glob", "find", "ls"]);
const SEQ_BASH_TOOLS = new Set(["Bash", "bash", "PowerShell"]);

/** 需要始终外显、绝不收进「已执行 N 步」历史摘要的交互/结果工具。 */
const SEQ_EXEMPT_TOOLS = new Set([
  "Task",
  "task",
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
]);

export type SeqTone =
  | "think"
  | "read"
  | "grep"
  | "edit"
  | "bash"
  | "text"
  | "error"
  | "other";

export type SeqFilter = "all" | "text" | "edit" | "error";

export interface TurnReceiptStats {
  steps: number;
  files?: number;
  adds?: number;
  dels?: number;
}

/** Format clock HH:mm:ss matching MessageBlocks/ChatPane. */
export function formatSeqClock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Compact duration formatting (<1s, 12.3s, 1m 23s, 1h 05m). */
export function formatSeqDuration(ms: number): string {
  if (ms < 1000) return "<1s";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return `${m}m ${String(s).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${h}h ${String(mm).padStart(2, "0")}m`;
}

/** 判断某个块是否豁免顺序收纳（需要始终直接显示在外部）。 */
export function isExemptInteractiveBlock(block: Block): boolean {
  if (
    block.kind === "plan" ||
    block.kind === "turn-files" ||
    block.kind === "image" ||
    block.kind === "video" ||
    block.kind === "error" ||
    block.kind === "turn-incomplete"
  ) {
    return true;
  }
  if (
    block.kind === "tool_use" &&
    (SEQ_EXEMPT_TOOLS.has(block.toolName) || isAutomationProposeTool(block.toolName))
  ) {
    return true;
  }
  return false;
}

/** 判断一个文本块是否为空白占位（不计入「已执行 N 步」也不外露空白行）。 */
export function isBlankTextBlock(block: Block): boolean {
  return block.kind === "text" && block.text.trim().length === 0;
}

function firstLinePreview(text: string, maxLen = 72): string {
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return "";
  return line.length > maxLen ? `${line.slice(0, maxLen)}…` : line;
}

interface SeqItemMeta {
  tone: SeqTone;
  label: string;
  target: string;
  searchText: string;
  isText: boolean;
  isEdit: boolean;
  isError: boolean;
}

function classifySeqItem(
  block: Block,
  t: ReturnType<typeof useI18n>["t"],
  getToolSummary: (name: string, input: unknown) => string,
): SeqItemMeta {
  if (block.kind === "thinking") {
    const preview = firstLinePreview(block.text, 64);
    return {
      tone: "think",
      label: t("chatStream.thinking"),
      target: preview,
      searchText: `${t("chatStream.thinking")} ${block.text}`.toLowerCase(),
      isText: false,
      isEdit: false,
      isError: false,
    };
  }
  if (block.kind === "text") {
    return {
      tone: "text",
      label: t("chatStream.seq.textStepLabel"),
      target: firstLinePreview(block.text, 64),
      searchText: block.text.toLowerCase(),
      isText: true,
      isEdit: false,
      isError: false,
    };
  }
  if (block.kind === "tool_use") {
    const displayName = toolDisplayName(t, block.toolName);
    const summary = getToolSummary(block.toolName, block.input);
    const isError = block.status === "error";
    const isEdit = SEQ_EDIT_TOOLS.has(block.toolName);
    const tone: SeqTone = isError
      ? "error"
      : isEdit
        ? "edit"
        : SEQ_READ_TOOLS.has(block.toolName)
          ? "read"
          : SEQ_GREP_TOOLS.has(block.toolName)
            ? "grep"
            : SEQ_BASH_TOOLS.has(block.toolName)
              ? "bash"
              : "other";
    const inputHaystack =
      typeof block.input === "string"
        ? block.input
        : (() => {
            try {
              return JSON.stringify(block.input ?? "");
            } catch {
              return "";
            }
          })();
    return {
      tone,
      label: displayName,
      target: summary,
      searchText: `${block.toolName} ${displayName} ${summary} ${inputHaystack}`.toLowerCase(),
      isText: false,
      isEdit,
      isError,
    };
  }
  return {
    tone: "other",
    label: block.kind,
    target: "",
    searchText: block.kind.toLowerCase(),
    isText: false,
    isEdit: false,
    isError: false,
  };
}

/** 稳定的块渲染 key（避免列表筛选或窗口变化时 React 错误复用节点）。 */
function seqBlockKey(block: Block, index: number): string {
  if (block.kind === "tool_use" && block.toolCallId) {
    return `t:${block.toolCallId}`;
  }
  return `${block.kind}:${index}`;
}

/* ────────────────── 回复头元信息（模型 · 开始时间 · 耗时 · 状态点） ────────────────── */

function InlineTurnMeta({
  turnMeta,
  completed,
  leadingAvatar,
  showStatus = true,
}: {
  turnMeta?: TurnMeta;
  completed: boolean;
  leadingAvatar?: ReactNode;
  showStatus?: boolean;
}) {
  const { t } = useI18n();
  const now = useNow(!completed);
  const startedAt = turnMeta?.startedAt ?? now;
  const end = completed ? (turnMeta?.endedAt ?? startedAt) : now;
  const duration = Math.max(0, end - startedAt);
  const hasModel = Boolean(turnMeta?.model);

  if (!turnMeta && !leadingAvatar) return null;

  return (
    <>
      {leadingAvatar}
      {hasModel && <ModelBadge model={turnMeta?.model} />}
      {hasModel && <span className="seq-turn-sep">·</span>}
      <span className="tabular-nums">{formatSeqClock(startedAt)}</span>
      <span className="seq-turn-sep">·</span>
      <span className="tabular-nums">{formatSeqDuration(duration)}</span>
      {showStatus && (
        <span
          className={cn(
            "seq-turn-status",
            completed ? "is-done" : "is-running",
          )}
        >
          {completed ? (
            <span className="seq-steady-dot" aria-hidden />
          ) : (
            <IconLoader2 size={10.5} className="shrink-0 animate-spin" aria-hidden />
          )}
          <span>
            {t(
              completed
                ? "chatStream.seq.statusDone"
                : "chatStream.seq.statusRunning",
            )}
          </span>
        </span>
      )}
    </>
  );
}

export const TurnMetaHeader = memo(function TurnMetaHeader({
  turnMeta,
  completed,
  leadingAvatar,
  stepCount,
  showStatus = true,
  className,
}: {
  turnMeta?: TurnMeta;
  completed: boolean;
  leadingAvatar?: ReactNode;
  /** Optional current/total step count shown softly on the right. */
  stepCount?: number;
  showStatus?: boolean;
  className?: string;
}) {
  const { t } = useI18n();

  if (!turnMeta && !leadingAvatar) return null;

  return (
    <div className={cn("seq-turn-head", className)}>
      <div className="seq-turn-head-left">
        <InlineTurnMeta
          turnMeta={turnMeta}
          completed={completed}
          leadingAvatar={leadingAvatar}
          showStatus={showStatus}
        />
      </div>
      {stepCount !== undefined && stepCount > 0 && (
        <span className="shrink-0 tabular-nums text-content-subtle/75">
          {completed
            ? t("chatStream.seq.turnEnded")
            : t("chatStream.seq.stepProgress", { n: stepCount })}
        </span>
      )}
    </div>
  );
});

/* ────────────────── 已执行 N 步 · 与回合头合并的无框顺序历史折叠行 ────────────────── */

type SeqLegendBucket = "think" | "read" | "edit" | "bash" | "text" | "error" | "other";

const SEQ_LEGEND_ORDER: readonly SeqLegendBucket[] = [
  "think",
  "read",
  "edit",
  "bash",
  "text",
  "error",
  "other",
];

function toneToLegendBucket(tone: SeqTone): SeqLegendBucket {
  return tone === "grep" ? "read" : tone;
}

function legendLabelKey(bucket: SeqLegendBucket) {
  switch (bucket) {
    case "think":
      return "chatStream.seq.tone.think" as const;
    case "read":
      return "chatStream.seq.tone.read" as const;
    case "edit":
      return "chatStream.seq.tone.edit" as const;
    case "bash":
      return "chatStream.seq.tone.bash" as const;
    case "text":
      return "chatStream.seq.tone.text" as const;
    case "error":
      return "chatStream.seq.tone.error" as const;
    case "other":
      return "chatStream.seq.tone.other" as const;
  }
}

export const SequentialHistoryRow = memo(function SequentialHistoryRow({
  blocks,
  completed,
  turnMeta,
  leadingAvatar,
  showStatus = true,
  stats,
  defaultOpen = false,
  onToggleCollapse,
  renderBlock,
  renderToolIcon,
  getToolSummary,
}: {
  /** Strictly arrival-ordered process blocks folded behind the summary line. */
  blocks: Block[];
  completed: boolean;
  /** When provided, model/clock/duration/status merge directly into this single clickable header row. */
  turnMeta?: TurnMeta;
  leadingAvatar?: ReactNode;
  showStatus?: boolean;
  stats?: TurnReceiptStats;
  defaultOpen?: boolean;
  onToggleCollapse?: () => void;
  renderBlock: (
    block: Block,
    opts: { liveTurn?: boolean; thinkingActive?: boolean; defaultOpen?: boolean },
  ) => ReactNode;
  renderToolIcon: (name: string, className?: string) => ReactNode;
  getToolSummary: (name: string, input: unknown) => string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const [bodyMounted, setBodyMounted] = useState(defaultOpen);
  const [filter, setFilter] = useState<SeqFilter>("all");
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [dotsAnchor, setDotsAnchor] = useState<{
    right: number;
    top: number;
    bottom: number;
    placeBelow: boolean;
  } | null>(null);
  const [hoveredDotKey, setHoveredDotKey] = useState<string | null>(null);
  const dotsRef = useRef<HTMLSpanElement>(null);

  const openDotsPopover = () => {
    const rect = dotsRef.current?.getBoundingClientRect();
    if (!rect) return;
    setDotsAnchor({
      right: Math.max(8, window.innerWidth - rect.right),
      top: rect.top,
      bottom: rect.bottom,
      placeBelow: rect.top < 110,
    });
  };

  useEffect(() => {
    if (!dotsAnchor) return;
    if (open) {
      setDotsAnchor(null);
      setHoveredDotKey(null);
      return;
    }
    const dismiss = () => {
      setDotsAnchor(null);
      setHoveredDotKey(null);
    };
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [dotsAnchor, open]);

  // Lazy unmount drawer contents after CSS collapse transition finishes, keeping
  // long settled conversations lightweight in the DOM.
  useEffect(() => {
    if (open) {
      setBodyMounted(true);
      return;
    }
    const timer = window.setTimeout(() => setBodyMounted(false), 240);
    return () => window.clearTimeout(timer);
  }, [open]);

  const classified = useMemo(
    () =>
      blocks.map((block, origIdx) => ({
        block,
        origIdx,
        key: seqBlockKey(block, origIdx),
        meta: classifySeqItem(block, t, getToolSummary),
      })),
    [blocks, t, getToolSummary],
  );

  const counts = useMemo(() => {
    let text = 0;
    let edit = 0;
    let error = 0;
    for (const item of classified) {
      if (item.meta.isText) text++;
      if (item.meta.isEdit) edit++;
      if (item.meta.isError) error++;
    }
    return { total: classified.length, text, edit, error };
  }, [classified]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (filter === "all" && !q) return classified;
    return classified.filter((item) => {
      if (filter === "text" && !item.meta.isText) return false;
      if (filter === "edit" && !item.meta.isEdit) return false;
      if (filter === "error" && !item.meta.isError) return false;
      if (q && !item.meta.searchText.includes(q)) return false;
      return true;
    });
  }, [classified, filter, search]);

  const dotLegend = useMemo(() => {
    const countsByBucket = new Map<SeqLegendBucket, number>();
    for (const item of classified) {
      const b = toneToLegendBucket(item.meta.tone);
      countsByBucket.set(b, (countsByBucket.get(b) ?? 0) + 1);
    }
    return SEQ_LEGEND_ORDER.filter((b) => countsByBucket.has(b)).map((b) => ({
      bucket: b,
      count: countsByBucket.get(b)!,
    }));
  }, [classified]);

  if (blocks.length === 0) return null;

  const isWindowed = !showAll && filtered.length > WINDOW_LIMIT && !search.trim();
  const visibleRows = isWindowed ? filtered.slice(-WINDOW_LIMIT) : filtered;
  const hiddenCount = filtered.length - visibleRows.length;
  const lastItem = classified[classified.length - 1];
  const microDots = classified.slice(-MICRO_DOTS_MAX);
  const hoveredDotItem = hoveredDotKey
    ? (microDots.find((it) => it.key === hoveredDotKey) ?? null)
    : null;

  const toggleDetail = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const prevLabel = lastItem
    ? lastItem.meta.isText
      ? t("chatStream.seq.textStepLabel")
      : lastItem.meta.target
        ? `${lastItem.meta.label} ${lastItem.meta.target}`
        : lastItem.meta.label
    : "";

  return (
    <div className="seq-history" data-open={open ? "true" : "false"}>
      <button
        type="button"
        className="seq-history-head"
        aria-expanded={open}
        onClick={() => {
          onToggleCollapse?.();
          setOpen((v) => !v);
        }}
      >
        <div className="seq-history-head-left">
          <span className="seq-fold-caret" aria-hidden>
            <IconChevronRight size={12} />
          </span>
          {(turnMeta || leadingAvatar) && (
            <>
              <InlineTurnMeta
                turnMeta={turnMeta}
                completed={completed}
                leadingAvatar={leadingAvatar}
                showStatus={showStatus}
              />
              <span className="seq-turn-sep">·</span>
            </>
          )}
          <span className="seq-history-title tabular-nums">
            {t("chatStream.seq.executed", { n: counts.total })}
          </span>
          {completed ? (
            <>
              {counts.text > 0 && (
                <>
                  <span className="seq-turn-sep">·</span>
                  <span className="text-content-subtle">
                    {t("chatStream.seq.notesCount", { n: counts.text })}
                  </span>
                </>
              )}
              {counts.error > 0 && (
                <>
                  <span className="seq-turn-sep">·</span>
                  <span className="font-semibold text-danger">
                    {t("chatStream.seq.failedCount", { n: counts.error })}
                  </span>
                </>
              )}
              {!!stats?.files && stats.files > 0 && (
                <>
                  <span className="seq-turn-sep">·</span>
                  <span className="text-content-subtle">
                    {t("chatStream.filesChanged", { n: stats.files })}
                  </span>
                </>
              )}
              {!!stats?.adds && stats.adds > 0 && (
                <span className="font-semibold text-success tabular-nums">
                  +{stats.adds}
                </span>
              )}
              {!!stats?.dels && stats.dels > 0 && (
                <span className="font-semibold text-danger tabular-nums">
                  −{stats.dels}
                </span>
              )}
            </>
          ) : (
            <>
              {counts.error > 0 && (
                <>
                  <span className="seq-turn-sep">·</span>
                  <span className="font-semibold text-danger">
                    {t("chatStream.seq.failedCount", { n: counts.error })}
                  </span>
                </>
              )}
              {prevLabel && (
                <>
                  <span className="seq-turn-sep">·</span>
                  <span className="seq-history-prev truncate">
                    {t("chatStream.seq.prevStep", { label: prevLabel })}
                  </span>
                </>
              )}
            </>
          )}
        </div>
        <div className="seq-history-head-right">
          {!open && (
            <span
              ref={dotsRef}
              className="seq-micro-dots"
              onMouseEnter={openDotsPopover}
              onMouseLeave={() => {
                setDotsAnchor(null);
                setHoveredDotKey(null);
              }}
            >
              {microDots.map((it) => (
                <span
                  key={it.key}
                  className="seq-micro-dot-hit"
                  onMouseEnter={() => {
                    if (!dotsAnchor) openDotsPopover();
                    setHoveredDotKey(it.key);
                  }}
                  onMouseLeave={() =>
                    setHoveredDotKey((cur) => (cur === it.key ? null : cur))
                  }
                >
                  <span className={cn("seq-micro-dot", `is-${it.meta.tone}`)} />
                </span>
              ))}
              {dotsAnchor &&
                typeof document !== "undefined" &&
                createPortal(
                  <span
                    className="seq-micro-popover"
                    role="tooltip"
                    style={
                      dotsAnchor.placeBelow
                        ? {
                            position: "fixed",
                            right: dotsAnchor.right,
                            top: dotsAnchor.bottom + 6,
                          }
                        : {
                            position: "fixed",
                            right: dotsAnchor.right,
                            bottom: window.innerHeight - dotsAnchor.top + 6,
                          }
                    }
                  >
                    {hoveredDotItem && (
                      <span className="seq-micro-popover-step">
                        <span
                          className={cn(
                            "seq-micro-dot shrink-0",
                            `is-${hoveredDotItem.meta.tone}`,
                          )}
                        />
                        <span className="shrink-0 font-mono text-[10.5px] text-content-subtle tabular-nums">
                          #{String(hoveredDotItem.origIdx + 1).padStart(2, "0")}
                        </span>
                        <span className="min-w-0 truncate font-medium text-content">
                          {hoveredDotItem.meta.target
                            ? `${hoveredDotItem.meta.label} · ${hoveredDotItem.meta.target}`
                            : hoveredDotItem.meta.label}
                        </span>
                      </span>
                    )}
                    <span className="seq-micro-popover-title block">
                      {counts.total > microDots.length
                        ? t("chatStream.seq.dotLegendTitle", {
                            shown: microDots.length,
                            total: counts.total,
                          })
                        : t("chatStream.seq.dotLegendTitleAll", {
                            total: counts.total,
                          })}
                    </span>
                    <span className="seq-micro-popover-grid">
                      {dotLegend.map(({ bucket, count }) => (
                        <span key={bucket} className="seq-micro-popover-item">
                          <span className={cn("seq-micro-dot shrink-0", `is-${bucket}`)} />
                          <span>{t(legendLabelKey(bucket))}</span>
                          <span className="font-mono text-[10px] text-content-subtle tabular-nums">
                            {count}
                          </span>
                        </span>
                      ))}
                    </span>
                  </span>,
                  document.body,
                )}
            </span>
          )}
          <span className="shrink-0">
            {t(open ? "chatStream.seq.collapse" : "chatStream.seq.expand")}
          </span>
        </div>
      </button>

      {bodyMounted && (
        <div className="seq-drawer" data-open={open ? "true" : "false"}>
          <div className="seq-drawer-inner">
            <div className="seq-drawer-rail">
              {counts.total >= FILTER_BAR_THRESHOLD && (
                <div className="seq-toolbar">
                  <div className="seq-filter-tabs">
                    <button
                      type="button"
                      className={cn("seq-filter-chip", filter === "all" && "active")}
                      onClick={() => {
                        setFilter("all");
                        setShowAll(false);
                      }}
                    >
                      {t("chatStream.seq.filterAll", { n: counts.total })}
                    </button>
                    {counts.text > 0 && (
                      <button
                        type="button"
                        className={cn("seq-filter-chip", filter === "text" && "active")}
                        onClick={() => {
                          setFilter("text");
                          setShowAll(false);
                        }}
                      >
                        {t("chatStream.seq.filterText", { n: counts.text })}
                      </button>
                    )}
                    {counts.edit > 0 && (
                      <button
                        type="button"
                        className={cn("seq-filter-chip", filter === "edit" && "active")}
                        onClick={() => {
                          setFilter("edit");
                          setShowAll(false);
                        }}
                      >
                        {t("chatStream.seq.filterEdit", { n: counts.edit })}
                      </button>
                    )}
                    {counts.error > 0 && (
                      <button
                        type="button"
                        className={cn(
                          "seq-filter-chip is-err",
                          filter === "error" && "active",
                        )}
                        onClick={() => {
                          setFilter("error");
                          setShowAll(false);
                        }}
                      >
                        {t("chatStream.seq.filterError", { n: counts.error })}
                      </button>
                    )}
                  </div>
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={t("chatStream.seq.searchPlaceholder")}
                    className="seq-search"
                  />
                </div>
              )}

              <div className="seq-items-list">
                <div className="seq-order-hint">
                  <span>{t("chatStream.seq.orderHint")}</span>
                  <span className="tabular-nums">
                    {visibleRows.length} / {filtered.length}
                  </span>
                </div>

                {hiddenCount > 0 ? (
                  <button
                    type="button"
                    className="seq-show-older"
                    onClick={() => setShowAll(true)}
                  >
                    {t("chatStream.seq.showOlder", {
                      n: hiddenCount,
                      limit: WINDOW_LIMIT,
                    })}
                  </button>
                ) : (
                  showAll &&
                  filtered.length > WINDOW_LIMIT && (
                    <button
                      type="button"
                      className="seq-show-older"
                      onClick={() => setShowAll(false)}
                    >
                      {t("chatStream.seq.showRecent", { limit: WINDOW_LIMIT })}
                    </button>
                  )
                )}

                {visibleRows.length === 0 ? (
                  <div className="py-3 text-center text-[12px] text-content-subtle">
                    {t("chatStream.seq.noMatches")}
                  </div>
                ) : (
                  visibleRows.map(({ block, origIdx, key, meta }) => {
                    const num = String(origIdx + 1).padStart(2, "0");
                    if (meta.isText) {
                      return (
                        <div key={key} className="seq-item is-text">
                          <span className="seq-item-num tabular-nums">{num}</span>
                          <div className="seq-item-prose">
                            <RenderErrorBoundary>
                              {renderBlock(block, {
                                liveTurn: false,
                                thinkingActive: false,
                                defaultOpen: false,
                              })}
                            </RenderErrorBoundary>
                          </div>
                        </div>
                      );
                    }
                    const expanded = expandedKeys.has(key);
                    return (
                      <div
                        key={key}
                        className={cn("seq-item", meta.isError && "is-error")}
                      >
                        <span className="seq-item-num tabular-nums">{num}</span>
                        <div className="min-w-0">
                          <div className="seq-item-row">
                            <div className="seq-item-row-left">
                              <span
                                className={cn("seq-inline-ico", `is-${meta.tone}`)}
                                aria-hidden
                              >
                                {block.kind === "thinking" ? (
                                  <IconBrain size={12.5} />
                                ) : meta.isError ? (
                                  <IconAlertCircle size={12.5} />
                                ) : block.kind === "tool_use" ? (
                                  renderToolIcon(block.toolName)
                                ) : (
                                  <IconMessage size={12.5} />
                                )}
                              </span>
                              <span className="seq-item-verb">{meta.label}</span>
                              {meta.target && (
                                <span className="seq-item-target font-mono">
                                  {meta.target}
                                </span>
                              )}
                            </div>
                            <button
                              type="button"
                              className="seq-detail-btn"
                              onClick={() => toggleDetail(key)}
                            >
                              {t(
                                expanded
                                  ? "chatStream.seq.hideDetail"
                                  : "chatStream.seq.detail",
                              )}
                            </button>
                          </div>
                          {expanded && (
                            <div className="seq-item-detail">
                              <RenderErrorBoundary>
                                {renderBlock(block, {
                                  liveTurn: false,
                                  thinkingActive: false,
                                  defaultOpen: true,
                                })}
                              </RenderErrorBoundary>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

/* ────────────────── 当前唯一外露项（极简无框，稳态防抖） ────────────────── */

export const ActiveStepView = memo(function ActiveStepView({
  block,
  stepIndex,
  renderBlock,
  getToolSummary,
}: {
  block: Block;
  /** Original 0-based index in the turn's sequential block list, keeping the
   *  inner card key distinct across consecutive non-tool steps while staying
   *  stable during streaming updates of the same step. */
  stepIndex?: number;
  renderBlock: (
    block: Block,
    opts: { liveTurn?: boolean; thinkingActive?: boolean; defaultOpen?: boolean },
  ) => ReactNode;
  renderToolIcon?: (name: string, className?: string) => ReactNode;
  getToolSummary: (name: string, input: unknown) => string;
}) {
  const { t } = useI18n();
  const blockKey = seqBlockKey(block, stepIndex ?? 0);

  // 中途给用户看的文字：纯净正文，零边框、零标签、零强调条。
  if (block.kind === "text") {
    return (
      <div className="seq-active-prose">
        <RenderErrorBoundary key={blockKey}>
          {renderBlock(block, {
            liveTurn: true,
            thinkingActive: false,
            defaultOpen: true,
          })}
        </RenderErrorBoundary>
      </div>
    );
  }

  // 直接复用 BlockView（保留完整 diff / FileLink / 命令输出 / 思考折叠），
  // 默认收起详情（defaultOpen: false）仅保留单行标题与状态，避免流式执行期间
  // 因内容行数高低不一造成页面跳动；以 blockKey 隔离不同步骤，保证同一操作
  // 流式更新时保留用户手动展开/收起状态，且不把上一操作的状态泄漏到新操作。
  const meta = classifySeqItem(block, t, getToolSummary);

  return (
    <div className={cn("seq-active-stage", `is-${meta.tone}`)}>
      <RenderErrorBoundary key={blockKey}>
        {renderBlock(block, {
          liveTurn: true,
          thinkingActive: block.kind === "thinking",
          defaultOpen: false,
        })}
      </RenderErrorBoundary>
    </div>
  );
});
