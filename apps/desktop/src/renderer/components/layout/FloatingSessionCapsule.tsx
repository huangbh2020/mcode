import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertTriangle,
  IconArrowBackUp,
  IconChevronDown,
  IconChevronUp,
  IconX,
} from "@renderer/lib/icons.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import { projectDisplayColor } from "@renderer/lib/projectAvatar.js";
import { ProjectAvatar } from "./ProjectAvatar.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";

const STORAGE_KEY = "mcode.floatingSessionCapsulePos";
const DRAG_THRESHOLD_PX = 5;
const SNAP_RADIUS_PX = 96;
const PAD_LEFT = 14;
const PAD_RIGHT = 16;
const PAD_TOP = 10;
const PAD_BOTTOM = 12;

type Corner = "tl" | "tr" | "bl" | "br";

interface NormalizedPos {
  rx: number;
  ry: number;
}

interface StageRect {
  left: number;
  top: number;
  w: number;
  h: number;
}

export interface FloatingPanelRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function loadSavedPos(): NormalizedPos {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { rx: 1, ry: 1 };
    const parsed = JSON.parse(raw) as Partial<NormalizedPos>;
    if (
      typeof parsed.rx === "number" &&
      Number.isFinite(parsed.rx) &&
      typeof parsed.ry === "number" &&
      Number.isFinite(parsed.ry)
    ) {
      return {
        rx: Math.min(1, Math.max(0, parsed.rx)),
        ry: Math.min(1, Math.max(0, parsed.ry)),
      };
    }
  } catch {
    /* ignore */
  }
  return { rx: 1, ry: 1 };
}

function savePos(pos: NormalizedPos): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(pos));
  } catch {
    /* ignore */
  }
}

/** 悬浮会话面板顶部的紧凑标题栏（用于承接真实 SessionSurface 时提供返回全屏与收起操作）。 */
export function FloatingSessionHeader({
  sessionId,
  onReturnToChat,
  onClose,
}: {
  sessionId: string;
  onReturnToChat: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const session = useSessionStore((s) => s.getSessionById(sessionId));
  const projects = useSessionStore((s) => s.projects);
  const projectColors = useSessionStore((s) => s.projectColors);
  const running = useSessionStore((s) => !!s.runningBySession[sessionId]);
  const project = useMemo(
    () => (session ? projects.find((p) => p.id === session.projectId) ?? null : null),
    [session, projects],
  );
  const { Icon: ProviderIcon, color: providerColor } = getProviderIcon(session?.providerId);
  const title = session?.title?.trim() || t("lib.untitledSession");

  return (
    <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-edge/80 bg-surface-card-header px-3 select-none">
      <div className="flex min-w-0 items-center gap-1.5">
        {project && (
          <ProjectAvatar
            name={project.name}
            color={projectDisplayColor(project, projectColors)}
          />
        )}
        <ProviderIcon size={12} className={cn("shrink-0", providerColor)} />
        <span className="truncate text-xs font-semibold text-content" title={title}>
          {title}
        </span>
        {running && (
          <span
            className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent"
            title={t("layout.capsule.streaming")}
          />
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={onReturnToChat}
          className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2 text-[11px] font-medium text-white transition-opacity hover:opacity-90"
        >
          <IconArrowBackUp size={12} stroke={2} />
          <span>{t("layout.backToChat")}</span>
        </button>
        <button
          type="button"
          onClick={onClose}
          title={t("layout.capsule.collapse")}
          aria-label={t("layout.capsule.collapse")}
          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        >
          <IconX size={13} />
        </button>
      </div>
    </div>
  );
}

interface Props {
  containerRef: React.RefObject<HTMLDivElement | null>;
  panelRef: React.RefObject<HTMLDivElement | null>;
  visible: boolean;
  expanded: boolean;
  onToggleExpanded: () => void;
  onReturnToChat: () => void;
  onPanelRectChange: (rect: FloatingPanelRect) => void;
}

/**
 * 全局工作区可拖动悬浮会话胶囊：
 *  - 当主对话被文件/Plan、右栏最大化、设置页或定时任务页遮挡时自动浮现；
 *  - 可跨左/中/右三栏在整个工作区行内自由拖拽与四角磁吸（fixed 坐标避开顶栏与边缘触发条）；
 *  - 实时呈现当前会话的运行/审批/提问状态；
 *  - 点击胶囊主体展开/收起真实会话面板（重叠侧边栏浏览器时自动几何级抑制 WebContentsView）；
 *  - 点击右侧「返回」按钮一键切回全屏对话。
 */
export function FloatingSessionCapsule({
  containerRef,
  panelRef,
  visible,
  expanded,
  onToggleExpanded,
  onReturnToChat,
  onPanelRectChange,
}: Props) {
  const { t } = useI18n();
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const session = useSessionStore((s) =>
    s.activeSessionId ? s.getSessionById(s.activeSessionId) : null,
  );
  const running = useSessionStore((s) =>
    s.activeSessionId ? !!s.runningBySession[s.activeSessionId] : false,
  );
  const pendingApprovalsAll = useSessionStore((s) => s.pendingApprovals);
  const pendingQuestion = useSessionStore((s) =>
    s.activeSessionId ? s.pendingQuestionBySession[s.activeSessionId] ?? null : null,
  );
  const pendingPlanApproval = useSessionStore((s) =>
    s.activeSessionId ? s.pendingPlanApprovalBySession[s.activeSessionId] ?? null : null,
  );

  const sessionApprovals = useMemo(
    () =>
      activeSessionId
        ? pendingApprovalsAll.filter((a) => a.sessionId === activeSessionId)
        : [],
    [pendingApprovalsAll, activeSessionId],
  );

  const { Icon: ProviderIcon, color: providerColor } = getProviderIcon(session?.providerId);
  const sessionTitle = session?.title?.trim() || t("lib.untitledSession");

  const capsuleRef = useRef<HTMLDivElement>(null);

  const [normPos, setNormPos] = useState<NormalizedPos>(() => loadSavedPos());
  const [stageRect, setStageRect] = useState<StageRect>({ left: 3, top: 43, w: 1000, h: 600 });
  const [capSize, setCapSize] = useState<{ w: number; h: number }>({ w: 230, h: 38 });
  const [dragging, setDragging] = useState(false);
  const [hotCorner, setHotCorner] = useState<Corner | null>(null);

  // 展开的会话面板若覆盖到右侧边栏原生 WebContentsView，几何级抑制之。
  useSuppressBrowserView(visible && expanded, panelRef);

  const dragRef = useRef<{
    startX: number;
    startY: number;
    origPxX: number;
    origPxY: number;
    moved: boolean;
    pointerId: number;
  } | null>(null);

  useEffect(() => {
    if (!visible) {
      setDragging(false);
      setHotCorner(null);
    }
  }, [visible]);

  // Measure workspace container & capsule dimensions so fixed coordinates track resizes.
  useLayoutEffect(() => {
    if (!visible) return;
    const container = containerRef.current;
    const cap = capsuleRef.current;
    if (!container) return;

    const measure = () => {
      const cr = container.getBoundingClientRect();
      if (cr.width > 0 && cr.height > 0) {
        const next: StageRect = {
          left: Math.round(cr.left),
          top: Math.round(cr.top),
          w: Math.round(cr.width),
          h: Math.round(cr.height),
        };
        setStageRect((prev) =>
          prev.left === next.left &&
          prev.top === next.top &&
          prev.w === next.w &&
          prev.h === next.h
            ? prev
            : next,
        );
      }
      if (cap) {
        const br = cap.getBoundingClientRect();
        if (br.width > 0 && br.height > 0) {
          setCapSize((prev) =>
            prev.w === Math.round(br.width) && prev.h === Math.round(br.height)
              ? prev
              : { w: Math.round(br.width), h: Math.round(br.height) },
          );
        }
      }
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(container);
    if (cap) ro.observe(cap);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [
    visible,
    containerRef,
    sessionTitle,
    running,
    sessionApprovals.length,
    pendingQuestion,
    pendingPlanApproval,
  ]);

  const bounds = useMemo(() => {
    const maxX = Math.max(PAD_LEFT, stageRect.w - capSize.w - PAD_RIGHT);
    const maxY = Math.max(PAD_TOP, stageRect.h - capSize.h - PAD_BOTTOM);
    const spanX = Math.max(1, maxX - PAD_LEFT);
    const spanY = Math.max(1, maxY - PAD_TOP);
    return { maxX, maxY, spanX, spanY };
  }, [stageRect.w, stageRect.h, capSize]);

  const pixelPos = useMemo(
    () => ({
      x: Math.round(PAD_LEFT + normPos.rx * bounds.spanX),
      y: Math.round(PAD_TOP + normPos.ry * bounds.spanY),
    }),
    [normPos, bounds],
  );

  const openUpward = pixelPos.y > stageRect.h * 0.45;
  const alignRight = pixelPos.x > stageRect.w * 0.45;

  // Compute quadrant-aware floating panel geometry in viewport (fixed) coordinates.
  const panelRect = useMemo<FloatingPanelRect>(() => {
    const margin = 12;
    const width = Math.min(540, Math.max(320, stageRect.w - margin * 2));
    const maxAbove = Math.max(240, pixelPos.y - 8 - margin);
    const maxBelow = Math.max(240, stageRect.h - (pixelPos.y + capSize.h + 8) - margin);
    const availableH = openUpward ? maxAbove : maxBelow;
    const height = Math.min(560, availableH);

    const rawLocalLeft = alignRight ? pixelPos.x + capSize.w - width : pixelPos.x;
    const localLeft = Math.max(margin, Math.min(stageRect.w - width - margin, rawLocalLeft));
    const rawLocalTop = openUpward ? pixelPos.y - height - 8 : pixelPos.y + capSize.h + 8;
    const localTop = Math.max(margin, Math.min(stageRect.h - height - margin, rawLocalTop));

    return {
      left: Math.round(stageRect.left + localLeft),
      top: Math.round(stageRect.top + localTop),
      width: Math.round(width),
      height: Math.round(height),
    };
  }, [stageRect, capSize, pixelPos, openUpward, alignRight]);

  useLayoutEffect(() => {
    if (!visible) return;
    onPanelRectChange(panelRect);
  }, [visible, panelRect, onPanelRectChange]);

  const nearestSnapCorner = useCallback(
    (x: number, y: number): Corner | null => {
      const cx = x + capSize.w / 2;
      const cy = y + capSize.h / 2;
      const targets: Record<Corner, [number, number]> = {
        tl: [PAD_LEFT + capSize.w / 2, PAD_TOP + capSize.h / 2],
        tr: [bounds.maxX + capSize.w / 2, PAD_TOP + capSize.h / 2],
        bl: [PAD_LEFT + capSize.w / 2, bounds.maxY + capSize.h / 2],
        br: [bounds.maxX + capSize.w / 2, bounds.maxY + capSize.h / 2],
      };
      let best: Corner | null = null;
      let bestDist = Infinity;
      for (const corner of ["tl", "tr", "bl", "br"] as const) {
        const [tx, ty] = targets[corner];
        const dist = Math.hypot(cx - tx, cy - ty);
        if (dist < SNAP_RADIUS_PX && dist < bestDist) {
          best = corner;
          bestDist = dist;
        }
      }
      return best;
    },
    [capSize, bounds],
  );

  const cornerToNorm = (corner: Corner): NormalizedPos => ({
    rx: corner === "tr" || corner === "br" ? 1 : 0,
    ry: corner === "bl" || corner === "br" ? 1 : 0,
  });

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (e.target instanceof Element && e.target.closest("button")) return;
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origPxX: pixelPos.x,
      origPxY: pixelPos.y,
      moved: false,
      pointerId: e.pointerId,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
      d.moved = true;
      setDragging(true);
    }
    if (d.moved) {
      const clampedX = Math.min(bounds.maxX, Math.max(PAD_LEFT, d.origPxX + dx));
      const clampedY = Math.min(bounds.maxY, Math.max(PAD_TOP, d.origPxY + dy));
      setNormPos({
        rx: (clampedX - PAD_LEFT) / bounds.spanX,
        ry: (clampedY - PAD_TOP) / bounds.spanY,
      });
      setHotCorner(nearestSnapCorner(clampedX, clampedY));
    }
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(d.pointerId)) {
        e.currentTarget.releasePointerCapture(d.pointerId);
      }
    } catch {
      /* ignore */
    }
    setDragging(false);

    if (d.moved) {
      const dx = e.clientX - d.startX;
      const dy = e.clientY - d.startY;
      const clampedX = Math.min(bounds.maxX, Math.max(PAD_LEFT, d.origPxX + dx));
      const clampedY = Math.min(bounds.maxY, Math.max(PAD_TOP, d.origPxY + dy));
      const snap = nearestSnapCorner(clampedX, clampedY);
      const next = snap
        ? cornerToNorm(snap)
        : {
            rx: (clampedX - PAD_LEFT) / bounds.spanX,
            ry: (clampedY - PAD_TOP) / bounds.spanY,
          };
      setNormPos(next);
      savePos(next);
      setHotCorner(null);
    } else {
      onToggleExpanded();
    }
  };

  if (!visible || !activeSessionId) return null;

  const hasAttention =
    sessionApprovals.length > 0 || pendingQuestion !== null || pendingPlanApproval !== null;

  const statusText =
    sessionApprovals.length > 0
      ? t("layout.capsule.pendingApproval", { n: sessionApprovals.length })
      : pendingQuestion
        ? t("layout.capsule.pendingQuestion")
        : pendingPlanApproval
          ? t("layout.capsule.pendingPlan")
          : running
            ? t("layout.capsule.streaming")
            : null;

  const ExpandChevron = openUpward
    ? expanded
      ? IconChevronDown
      : IconChevronUp
    : expanded
      ? IconChevronUp
      : IconChevronDown;

  return (
    <>
      {/* 拖拽时在工作区四角显示磁吸指示区 */}
      {dragging && (
        <div
          style={{
            left: stageRect.left,
            top: stageRect.top,
            width: stageRect.w,
            height: stageRect.h,
          }}
          className="pointer-events-none fixed z-[40]"
        >
          {(
            [
              ["tl", "left-3.5 top-2.5", "layout.capsule.snapTL"],
              ["tr", "right-4 top-2.5", "layout.capsule.snapTR"],
              ["bl", "left-3.5 bottom-3", "layout.capsule.snapBL"],
              ["br", "right-4 bottom-3", "layout.capsule.snapBR"],
            ] as const
          ).map(([corner, posClass, labelKey]) => (
            <div
              key={corner}
              className={cn(
                "absolute flex h-9 w-24 items-center justify-center rounded-xl border border-dashed text-[10.5px] font-medium transition-all",
                posClass,
                hotCorner === corner
                  ? "border-accent bg-accent/20 text-accent"
                  : "border-accent/55 bg-accent/10 text-accent/80",
              )}
            >
              {t(labelKey)}
            </div>
          ))}
        </div>
      )}

      {/* 全局工作区悬浮会话胶囊本体（z-[42] 高于三栏与设置/定时任务遮罩，低于抽屉 z-[45] 与弹窗 z-50） */}
      <div
        style={{
          left: stageRect.left + pixelPos.x,
          top: stageRect.top + pixelPos.y,
        }}
        className={cn(
          "fixed z-[42]",
          !dragging && "transition-[left,top] duration-200 ease-out",
        )}
      >
        <div
          ref={capsuleRef}
          role="button"
          tabIndex={0}
          aria-expanded={expanded}
          data-expanded={expanded ? "1" : undefined}
          data-dragging={dragging ? "1" : undefined}
          data-attention={hasAttention ? "1" : undefined}
          title={t("layout.capsule.dragHint")}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onToggleExpanded();
            }
          }}
          className={cn(
            "floating-session-capsule group flex h-9 max-w-[320px] select-none items-center gap-2 rounded-full border bg-surface/95 px-2.5 backdrop-blur-md transition-all",
            dragging
              ? "scale-[1.03] cursor-grabbing"
              : "cursor-grab hover:-translate-y-0.5",
          )}
        >
          {/* 拖拽抓手点阵 */}
          <span
            aria-hidden
            className="grid shrink-0 grid-cols-2 gap-[2px] opacity-45 group-hover:opacity-75"
          >
            <span className="h-[2.5px] w-[2.5px] rounded-full bg-content-subtle" />
            <span className="h-[2.5px] w-[2.5px] rounded-full bg-content-subtle" />
            <span className="h-[2.5px] w-[2.5px] rounded-full bg-content-subtle" />
            <span className="h-[2.5px] w-[2.5px] rounded-full bg-content-subtle" />
            <span className="h-[2.5px] w-[2.5px] rounded-full bg-content-subtle" />
            <span className="h-[2.5px] w-[2.5px] rounded-full bg-content-subtle" />
          </span>

          {/* 状态指示球 */}
          <span
            className={cn(
              "relative flex h-5 w-5 shrink-0 items-center justify-center rounded-full",
              hasAttention
                ? "bg-warning/15 text-warning"
                : running
                  ? "bg-accent/15 text-accent"
                  : "bg-surface-muted text-content",
            )}
          >
            {(running || hasAttention) && (
              <span
                aria-hidden
                className={cn(
                  "absolute inset-0 animate-ping rounded-full opacity-40",
                  hasAttention ? "bg-warning" : "bg-accent",
                )}
              />
            )}
            {hasAttention ? (
              <IconAlertTriangle size={11} className="relative" />
            ) : (
              <ProviderIcon size={11} className={cn("relative", providerColor)} />
            )}
          </span>

          {/* 会话名称 / 实时状态 + 展开指示箭头 */}
          <div className="flex min-w-0 flex-col leading-tight">
            <span className="max-w-[140px] truncate text-[11.5px] font-medium text-content">
              {sessionTitle}
            </span>
            {statusText && (
              <span
                className={cn(
                  "max-w-[140px] truncate text-[10px]",
                  hasAttention ? "font-semibold text-warning" : "font-medium text-accent",
                )}
              >
                {statusText}
              </span>
            )}
          </div>

          <ExpandChevron size={13} className="shrink-0 text-content-subtle" />

          {/* 快捷返回全屏对话按钮 */}
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onReturnToChat();
            }}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-edge/80 bg-surface-card-header px-2 text-[11px] font-medium text-content transition-colors hover:border-accent hover:bg-accent hover:text-white"
          >
            <IconArrowBackUp size={12} stroke={2} />
            <span>{t("layout.capsule.returnShort")}</span>
          </button>
        </div>
      </div>
    </>
  );
}
