import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import type { MessageId } from "@renderer/lib/i18n/core.js";
import { api } from "@renderer/lib/api.js";
import { isElectron } from "@renderer/lib/platform.js";
import type { OrchestrationRun, TaskNode } from "@contracts/orchestration";
import { Dialog } from "@renderer/components/ui/index.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { OrchWorkerConsole, orchFormatDuration as fmtDur, orchTaskTitle as titleOf } from "./OrchWorkerConsole.js";
import {
  dropVerdict,
  planEdgeDelete,
  planEdgeMove,
  taskEditable,
  type CommitPlan,
  type DraggedEnd,
  type DropVerdict,
} from "@renderer/lib/orchGraph.js";
import {
  IconArrowsMaximize,
  IconCheck,
  IconFocus,
  IconGitFork,
  IconMinus,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlayerStop,
  IconPlus,
  IconRefresh,
  IconSparkles,
  IconX,
} from "@renderer/lib/icons.js";

/**
 * 编排画布 —— 聊天流内的任务 DAG 卡片(自动编排流第②-④步的载体)。
 *
 * 块数据只锚定 runId/goal(会话重开后从持久化消息原样恢复);节点与运行
 * 状态实时读 `orchRunsBySession`(main 的 run.updated 推送 → ingestOrchEvent
 * 已驱动更新),run 不在内存时经 `ensureOrchRun` 按 id 拉取,超出本地保留
 * 上限(最近 50 条)则降级为「已归档」占位卡。
 *
 * 布局:按 deps 分层(layer = 1 + max(dep.layer)),同层纵向居中;依赖边是
 * 全幅 SVG 上的三次贝塞尔(随上游完成:虚线流动 → 变绿),节点卡绝对定位
 * 在 SVG 之上。默认自适应缩放(Fit-to-View)完整展示全图,支持手动缩放、
 * 拖拽空白平移及全屏放大弹层查看/编辑。
 */

const NODE_W = 176;
const NODE_H = 98;
const GAP_X = 52;
const GAP_Y = 26;
const PAD = 20;
const MIN_BODY_H = 220;
const MAX_INLINE_BODY_H = 520;
const MIN_ZOOM = 0.45;
const MAX_ZOOM = 1.5;
const ZOOM_STEP = 0.15;

interface CanvasLayout {
  pos: Map<string, { x: number; y: number }>;
  addPos: { x: number; y: number };
  width: number;
  height: number;
}

function taskElapsed(task: TaskNode, now: number): number | null {
  const d = task.dispatches[task.dispatches.length - 1];
  if (!d) return null;
  return (task.status === "running" ? now : (d.endedAt ?? now)) - d.injectedAt;
}

/** 拖拽会话:一条被抓住的边或端口。 */
interface DragState {
  fixed: string;
  dragged: string;
  role: DraggedEnd;
  hover: string | null;
  x: number;
  y: number;
  originX: number;
  originY: number;
  edgeKey?: string;
}

/** 空白平移会话。 */
interface PanState {
  startX: number;
  startY: number;
  scrollLeft: number;
  scrollTop: number;
  moved: boolean;
}

/** 点击 vs 拖拽的位移阈值(px)。 */
const CLICK_SLOP = 5;

/** 边的几何(oc-inner 坐标):上游右缘中点 → 下游左缘中点。 */
function edgeGeometry(
  pos: Map<string, { x: number; y: number }>,
  upstream: string,
  downstream: string,
): { x1: number; y1: number; x2: number; y2: number } | null {
  const a = pos.get(upstream);
  const b = pos.get(downstream);
  if (!a || !b) return null;
  return { x1: a.x + NODE_W, y1: a.y + NODE_H / 2, x2: b.x - 4, y2: b.y + NODE_H / 2 };
}

function edgePath(g: { x1: number; y1: number; x2: number; y2: number }): string {
  const mx = (g.x1 + g.x2) / 2;
  return `M ${g.x1} ${g.y1} C ${mx} ${g.y1}, ${mx} ${g.y2}, ${g.x2} ${g.y2}`;
}

/** 根据容器尺寸与 DAG 尺寸计算 Fit-to-View 比例与手动缩放控制器。 */
function useCanvasZoom(
  bodyRef: RefObject<HTMLDivElement | null>,
  layout: CanvasLayout,
  expanded: boolean,
) {
  const [viewport, setViewport] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [fitMode, setFitMode] = useState(true);
  const [manualZoom, setManualZoom] = useState(1);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => {
      setViewport({ w: el.clientWidth, h: el.clientHeight });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [bodyRef, expanded, layout.width, layout.height]);

  const fitScale = useMemo(() => {
    if (layout.width <= 0 || layout.height <= 0 || viewport.w <= 0) return 1;
    if (expanded) {
      const availW = Math.max(200, viewport.w - 24);
      const availH = Math.max(200, viewport.h - 24);
      const s = Math.min(availW / layout.width, availH / layout.height);
      return Math.min(1.15, Math.max(MIN_ZOOM, s));
    }
    const availW = Math.max(200, viewport.w - 12);
    const wScale = availW / layout.width;
    const hScale = MAX_INLINE_BODY_H / layout.height;
    return Math.min(1, Math.max(0.48, Math.min(wScale, hScale)));
  }, [layout.width, layout.height, viewport.w, viewport.h, expanded]);

  const scale = fitMode ? fitScale : manualZoom;

  const zoomIn = useCallback(() => {
    setFitMode(false);
    setManualZoom((prev) => {
      const base = fitMode ? fitScale : prev;
      return Math.min(MAX_ZOOM, Math.round((base + ZOOM_STEP) * 100) / 100);
    });
  }, [fitMode, fitScale]);

  const zoomOut = useCallback(() => {
    setFitMode(false);
    setManualZoom((prev) => {
      const base = fitMode ? fitScale : prev;
      return Math.max(MIN_ZOOM, Math.round((base - ZOOM_STEP) * 100) / 100);
    });
  }, [fitMode, fitScale]);

  const zoomReset = useCallback(() => {
    setFitMode(false);
    setManualZoom(1);
  }, []);

  const zoomFit = useCallback(() => {
    setFitMode(true);
  }, []);

  return { scale, fitMode, zoomIn, zoomOut, zoomReset, zoomFit };
}

/** 缩放工具条(内嵌画布头部 & 全屏弹层头部共用)。 */
function ZoomControls({
  scale,
  fitMode,
  onFit,
  onZoomIn,
  onZoomOut,
  onReset,
  onExpand,
}: {
  scale: number;
  fitMode: boolean;
  onFit: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onReset: () => void;
  onExpand?: () => void;
}) {
  const { t } = useI18n();
  const pct = `${Math.round(scale * 100)}%`;
  return (
    <div className="oc-zoom" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        className={cn("oc-zoom-btn oc-zoom-fit", fitMode && "active")}
        onClick={onFit}
        title={t("orch.canvas.zoomFitHint")}
      >
        <IconFocus size={11} />
        <span>{t("orch.canvas.zoomFit")}</span>
      </button>
      <span className="oc-zoom-sep" aria-hidden />
      <button
        type="button"
        className="oc-zoom-btn"
        onClick={onZoomOut}
        disabled={!fitMode && scale <= MIN_ZOOM + 0.01}
        title={t("orch.canvas.zoomOut")}
        aria-label={t("orch.canvas.zoomOut")}
      >
        <IconMinus size={11} />
      </button>
      <button
        type="button"
        className="oc-zoom-pct"
        onClick={onReset}
        title={t("orch.canvas.zoomReset")}
      >
        {pct}
      </button>
      <button
        type="button"
        className="oc-zoom-btn"
        onClick={onZoomIn}
        disabled={!fitMode && scale >= MAX_ZOOM - 0.01}
        title={t("orch.canvas.zoomIn")}
        aria-label={t("orch.canvas.zoomIn")}
      >
        <IconPlus size={11} />
      </button>
      {onExpand && (
        <>
          <span className="oc-zoom-sep" aria-hidden />
          <button
            type="button"
            className="oc-zoom-btn"
            onClick={onExpand}
            title={t("orch.canvas.expandHint")}
            aria-label={t("orch.canvas.expand")}
          >
            <IconArrowsMaximize size={11} />
          </button>
        </>
      )}
    </div>
  );
}

/** 画布交互舞台(依赖边 SVG + 节点卡 + 拖线编辑 + 缩放补偿 + 空白平移)。
 *  同时供内嵌画布与全屏放大弹层复用,markerIdPrefix 隔离 SVG defs id。 */
function OrchCanvasStage({
  run,
  layout,
  scale,
  expanded,
  bodyRef,
  markerIdPrefix,
  selectedNodeId,
  selectedEdge,
  modelLabelOf,
  onAddTask,
  onSelectNode,
  onSelectEdge,
}: {
  run: OrchestrationRun;
  layout: CanvasLayout;
  scale: number;
  expanded: boolean;
  bodyRef: RefObject<HTMLDivElement | null>;
  markerIdPrefix: string;
  selectedNodeId: string | null;
  selectedEdge: { upstream: string; downstream: string } | null;
  modelLabelOf: (task: TaskNode) => string;
  onAddTask: () => void;
  onSelectNode: (runId: string, taskId: string | null) => void;
  onSelectEdge: (runId: string, upstream: string, downstream: string) => void;
}) {
  const { t } = useI18n();
  const [hoverEdge, setHoverEdge] = useState<string | null>(null);
  const [hoverNode, setHoverNode] = useState<string | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [panning, setPanning] = useState(false);
  const [committing, setCommitting] = useState(false);
  const dragRef = useRef<DragState | null>(null);
  const panRef = useRef<PanState | null>(null);
  const innerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    dragRef.current = drag;
  }, [drag]);

  /** 节点中心近似命中(oc-inner 未缩放坐标系)。 */
  const taskAt = useCallback(
    (x: number, y: number): string | null => {
      for (const task of run.tasks) {
        const p = layout.pos.get(task.id);
        if (!p) continue;
        if (x >= p.x && x <= p.x + NODE_W && y >= p.y && y <= p.y + NODE_H) return task.id;
      }
      return null;
    },
    [run.tasks, layout.pos],
  );

  /** 指针屏幕坐标 → oc-inner 未缩放坐标(严格除以 scale)。 */
  const innerPoint = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const el = innerRef.current;
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const safeScale = scale > 0 ? scale : 1;
      return { x: (clientX - r.left) / safeScale, y: (clientY - r.top) / safeScale };
    },
    [scale],
  );

  const verdicts = useMemo(() => {
    const map = new Map<string, DropVerdict>();
    if (!drag) return map;
    for (const task of run.tasks) {
      map.set(task.id, dropVerdict(run.tasks, drag.fixed, drag.dragged, task.id, drag.role));
    }
    return map;
  }, [drag, run.tasks]);

  const commit = useCallback(
    async (plan: CommitPlan, runIdArg: string) => {
      if (plan.mutations.length === 0) return;
      setCommitting(true);
      const done: typeof plan.rollback = [];
      try {
        for (const m of plan.mutations) {
          await api.orch.updateTask({ runId: runIdArg, taskId: m.taskId, deps: m.deps });
          done.push(plan.rollback.find((r) => r.taskId === m.taskId) ?? { taskId: m.taskId, deps: m.deps });
        }
      } catch (err) {
        console.error("orch edge edit failed:", err);
        useToastStore.getState().push({ kind: "error", title: t("orch.edge.dropFailed"), body: (err as Error).message });
        for (const r of done.reverse()) {
          try {
            await api.orch.updateTask({ runId: runIdArg, taskId: r.taskId, deps: r.deps });
          } catch {
            // 回滚失败:run.updated 快照与后端权威仍一致。
          }
        }
      } finally {
        setCommitting(false);
      }
    },
    [t],
  );

  const onBodyPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || dragRef.current) return;
    const target = e.target as HTMLElement;
    if (target.closest(".oc-node, .oc-add-node, .oc-edge-hit, .oc-edge-handle, .oc-edge-del, button")) {
      return;
    }
    const body = bodyRef.current;
    if (!body) return;
    panRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: body.scrollLeft,
      scrollTop: body.scrollTop,
      moved: false,
    };
  }, [bodyRef]);

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const cur = dragRef.current;
      if (cur) {
        const p = innerPoint(e.clientX, e.clientY);
        if (!p) return;
        const next: DragState = { ...cur, ...p, hover: taskAt(p.x, p.y) };
        dragRef.current = next;
        setDrag(next);
        return;
      }
      const pan = panRef.current;
      const body = bodyRef.current;
      if (pan && body) {
        const dx = e.clientX - pan.startX;
        const dy = e.clientY - pan.startY;
        if (!pan.moved && Math.hypot(dx, dy) >= CLICK_SLOP) {
          pan.moved = true;
          setPanning(true);
        }
        if (pan.moved) {
          body.scrollLeft = pan.scrollLeft - dx;
          body.scrollTop = pan.scrollTop - dy;
        }
      }
    },
    [innerPoint, taskAt, bodyRef],
  );

  const onPointerUp = useCallback(
    (e: React.PointerEvent) => {
      const cur = dragRef.current;
      if (cur) {
        const p = innerPoint(e.clientX, e.clientY);
        const target = p ? taskAt(p.x, p.y) : null;
        setDrag(null);
        dragRef.current = null;
        const moved = p ? Math.hypot(p.x - cur.originX, p.y - cur.originY) : Infinity;
        if (moved < CLICK_SLOP) {
          if (cur.edgeKey) {
            const [upstream, downstream] = cur.edgeKey.split("->");
            onSelectEdge(run.id, upstream, downstream);
          }
          return;
        }
        if (target === null || target === cur.dragged) return;
        const verdict = dropVerdict(run.tasks, cur.fixed, cur.dragged, target, cur.role);
        if (!verdict.ok) {
          const key: Record<Exclude<typeof verdict.reason, never>, string> = {
            self: t("orch.edge.dropSelf"),
            locked: t("orch.edge.dropLocked"),
            cycle: t("orch.edge.dropCycle"),
            depth: t("orch.edge.dropDepth", { n: 4 }),
            duplicate: t("orch.edge.dropDup"),
          };
          useToastStore.getState().push({ kind: "warning", title: key[verdict.reason] });
          return;
        }
        void commit(planEdgeMove(run.tasks, cur.fixed, cur.dragged, target, cur.role), run.id);
        return;
      }
      const pan = panRef.current;
      if (pan) {
        panRef.current = null;
        setPanning(false);
        if (!pan.moved) {
          onSelectNode(run.id, null);
        }
      }
    },
    [innerPoint, taskAt, run.id, run.tasks, commit, t, onSelectEdge, onSelectNode],
  );

  useEffect(() => {
    if (!drag) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setDrag(null);
        dragRef.current = null;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drag]);

  const edgeLocked = useCallback(
    (upstream: string, downstream: string): boolean => {
      const u = run.tasks.find((x) => x.id === upstream);
      const d = run.tasks.find((x) => x.id === downstream);
      return !u || !d || !taskEditable(u) || !taskEditable(d);
    },
    [run.tasks],
  );

  const now = Date.now();
  const taskById = (id: string) => run.tasks.find((x) => x.id === id);

  const dragGeom = (() => {
    if (!drag) return null;
    const a = layout.pos.get(drag.fixed);
    const h = drag.hover ? layout.pos.get(drag.hover) : undefined;
    if (!a) return null;
    const fxLeft = { x: a.x - 4, y: a.y + NODE_H / 2 };
    const fxRight = { x: a.x + NODE_W, y: a.y + NODE_H / 2 };
    const hLeft = h ? { x: h.x - 4, y: h.y + NODE_H / 2 } : null;
    const hRight = h ? { x: h.x + NODE_W, y: h.y + NODE_H / 2 } : null;
    if (drag.role === "downstream") {
      return { x1: fxRight.x, y1: fxRight.y, x2: hLeft?.x ?? drag.x, y2: hLeft?.y ?? drag.y };
    }
    return { x1: hRight?.x ?? drag.x, y1: hRight?.y ?? drag.y, x2: fxLeft.x, y2: fxLeft.y };
  })();
  const dragTargetOk = drag?.hover ? verdicts.get(drag.hover)?.ok === true : false;
  const markerId = `oc-arw-${markerIdPrefix}-${run.id}`;

  return (
    <div
      ref={bodyRef}
      className={cn("oc-body", expanded && "oc-body-expanded")}
      data-dragging={drag ? "1" : undefined}
      data-panning={panning ? "1" : undefined}
      onPointerDown={onBodyPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerLeave={(e) => {
        if (dragRef.current) onPointerUp(e);
        if (panRef.current) {
          panRef.current = null;
          setPanning(false);
        }
      }}
    >
      <div
        className="oc-stage-wrap"
        style={{
          width: Math.ceil(layout.width * scale),
          height: Math.ceil(layout.height * scale),
        }}
      >
        <div
          className="oc-inner"
          ref={innerRef}
          style={{
            width: layout.width,
            height: layout.height,
            transform: scale === 1 ? undefined : `scale(${scale})`,
            transformOrigin: "0 0",
          }}
        >
          <svg className="oc-edges" width={layout.width} height={layout.height}>
            <defs>
              <marker id={markerId} viewBox="0 0 8 8" refX={7} refY={4} markerWidth={7} markerHeight={7} orient="auto">
                <path d="M0 0L8 4L0 8z" fill="currentColor" />
              </marker>
            </defs>
            {run.tasks.flatMap((task) =>
              task.deps.map((dep) => {
                const g = edgeGeometry(layout.pos, dep, task.id);
                if (!g) return null;
                const edgeKey = `${dep}->${task.id}`;
                const upstreamDone = taskById(dep)?.status === "completed";
                const cls = task.status === "completed" ? "done" : upstreamDone ? "flow" : "";
                const locked = edgeLocked(dep, task.id);
                const hovered = hoverEdge === edgeKey && !drag && !locked && !committing;
                const isDraggedEdge =
                  drag != null &&
                  drag.dragged !== drag.fixed &&
                  ((drag.role === "downstream" && task.id === drag.dragged && dep === drag.fixed) ||
                    (drag.role === "upstream" && dep === drag.dragged && task.id === drag.fixed));
                const midX = (g.x1 + g.x2) / 2;
                const midY = (g.y1 + g.y2) / 2;
                return (
                  <g key={edgeKey} className={cn("oc-edge-g", hovered && "hovered", locked && "locked")}>
                    <path
                      className={cn("oc-edge-hit", locked && "locked")}
                      d={edgePath(g)}
                      onPointerEnter={() => !drag && setHoverEdge(edgeKey)}
                      onPointerLeave={() => setHoverEdge((c) => (c === edgeKey ? null : c))}
                      onPointerDown={(e) => {
                        if (committing) return;
                        e.preventDefault();
                        e.stopPropagation();
                        (e.target as Element).releasePointerCapture?.(e.pointerId);
                        const p = innerPoint(e.clientX, e.clientY);
                        if (!p) return;
                        if (locked) {
                          onSelectEdge(run.id, dep, task.id);
                          return;
                        }
                        const nearDownstream =
                          Math.abs(p.x - g.x2) + Math.abs(p.y - g.y2) < Math.abs(p.x - g.x1) + Math.abs(p.y - g.y1);
                        const next: DragState = nearDownstream
                          ? { fixed: dep, dragged: task.id, role: "downstream", hover: task.id, x: p.x, y: p.y, originX: p.x, originY: p.y, edgeKey }
                          : { fixed: task.id, dragged: dep, role: "upstream", hover: dep, x: p.x, y: p.y, originX: p.x, originY: p.y, edgeKey };
                        dragRef.current = next;
                        setDrag(next);
                      }}
                    />
                    <path
                      className={cn(
                        "oc-edge",
                        cls,
                        selectedEdge?.upstream === dep && selectedEdge?.downstream === task.id && "selected",
                        hovered && "hovered",
                        locked && "locked",
                        isDraggedEdge && "ghost",
                      )}
                      d={edgePath(g)}
                      markerEnd={`url(#${markerId})`}
                    />
                    {hovered && (
                      <>
                        <circle
                          className="oc-edge-handle"
                          cx={g.x1}
                          cy={g.y1}
                          r={5}
                          onPointerDown={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const next: DragState = {
                              fixed: task.id,
                              dragged: dep,
                              role: "upstream",
                              hover: dep,
                              x: g.x1,
                              y: g.y1,
                              originX: g.x1,
                              originY: g.y1,
                            };
                            dragRef.current = next;
                            setDrag(next);
                          }}
                        />
                        <circle
                          className="oc-edge-handle"
                          cx={g.x2}
                          cy={g.y2}
                          r={5}
                          onPointerDown={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const next: DragState = {
                              fixed: dep,
                              dragged: task.id,
                              role: "downstream",
                              hover: task.id,
                              x: g.x2,
                              y: g.y2,
                              originX: g.x2,
                              originY: g.y2,
                            };
                            dragRef.current = next;
                            setDrag(next);
                          }}
                        />
                        <g
                          className="oc-edge-del"
                          transform={`translate(${midX}, ${midY})`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setHoverEdge(null);
                            void commit(planEdgeDelete(run.tasks, dep, task.id), run.id);
                          }}
                        >
                          <circle r={8} />
                          <path d="M-3.2,-3.2 L3.2,3.2 M3.2,-3.2 L-3.2,3.2" />
                        </g>
                      </>
                    )}
                  </g>
                );
              }),
            )}
            {dragGeom && (
              <path
                className={cn("oc-edge-rubber", dragTargetOk ? "ok" : "no")}
                d={edgePath(dragGeom)}
                markerEnd={`url(#${markerId})`}
              />
            )}
          </svg>

          {run.tasks.map((task) => {
            const a = layout.pos.get(task.id);
            if (!a) return null;
            const elapsed = taskElapsed(task, now);
            const verdict = drag ? verdicts.get(task.id) : undefined;
            const isDragSelf = drag?.dragged === task.id && drag.dragged !== drag.fixed;
            const dimmed = drag != null && !verdict?.ok && !isDragSelf;
            const lit = drag != null && verdict?.ok === true && !isDragSelf;
            const editableTask = taskEditable(task);
            const showPorts = editableTask && !committing && (drag != null || hoverEdge != null || hoverNode === task.id);
            return (
              <div
                key={task.id}
                data-task-id={task.id}
                className={cn(
                  "oc-node",
                  task.status === "running" && "running",
                  task.status === "completed" && "done",
                  task.status === "canceled" && "canceled",
                  task.status === "failed" && "failed",
                  task.status === "blocked" && "failed",
                  selectedNodeId === task.id && "selected",
                  dimmed && "oc-drop-dim",
                  lit && "oc-drop-ok",
                  drag?.hover === task.id && "oc-drop-hover",
                  !drag && "oc-node-anim",
                )}
                style={{ left: a.x, top: a.y, width: NODE_W, height: NODE_H }}
                onPointerEnter={() => !drag && setHoverNode(task.id)}
                onPointerLeave={() => setHoverNode((c) => (c === task.id ? null : c))}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectNode(run.id, task.id);
                }}
              >
                {showPorts && (
                  <>
                    <span
                      className="oc-port oc-port-in"
                      title={t("orch.canvas.hint")}
                      onPointerDown={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const pt = innerPoint(e.clientX, e.clientY);
                        if (!pt) return;
                        const next: DragState = {
                          fixed: task.id,
                          dragged: task.id,
                          role: "upstream",
                          hover: task.id,
                          x: pt.x,
                          y: pt.y,
                          originX: pt.x,
                          originY: pt.y,
                        };
                        dragRef.current = next;
                        setDrag(next);
                      }}
                    />
                    <span
                      className="oc-port oc-port-out"
                      onPointerDown={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const pt = innerPoint(e.clientX, e.clientY);
                        if (!pt) return;
                        const next: DragState = {
                          fixed: task.id,
                          dragged: task.id,
                          role: "downstream",
                          hover: task.id,
                          x: pt.x,
                          y: pt.y,
                          originX: pt.x,
                          originY: pt.y,
                        };
                        dragRef.current = next;
                        setDrag(next);
                      }}
                    />
                  </>
                )}
                <div className="oc-node-top">
                  <span className="oc-node-id">{task.id}</span>
                  {task.variantGroup && <span className="oc-node-variant">{task.variantGroup}</span>}
                  <span className="oc-node-st">
                    {task.status === "running" && <span className="oc-spin" />}
                    {task.status === "completed" && <IconCheck size={12} />}
                    {(task.status === "failed" || task.status === "blocked") && <IconX size={12} />}
                    <span>
                      {task.status === "running" && elapsed != null && fmtDur(elapsed)}
                      {task.status === "completed" && elapsed != null && fmtDur(elapsed)}
                      {task.status === "paused" && t("orch.canvas.status.paused")}
                      {(task.status === "failed" || task.status === "blocked") && t("orch.canvas.status.failed")}
                      {task.status === "canceled" && t("orch.canvas.status.canceled")}
                    </span>
                  </span>
                </div>
                <div className="oc-node-title" title={task.spec}>
                  {titleOf(task)}
                </div>
                <div className="oc-node-sub" title={modelLabelOf(task)}>
                  <span className={cn(!task.providerId && !task.model && "oc-node-unassigned")}>
                    {modelLabelOf(task)}
                  </span>
                </div>
                <div className="oc-node-foot">
                  <div className="oc-node-bar">
                    <i
                      className={cn(task.status === "running" && "indeterminate")}
                      style={{ width: task.status === "completed" ? "100%" : undefined }}
                    />
                  </div>
                  {(task.status === "completed" || task.status === "running") && task.result?.usage && (
                    <span>
                      {t("orch.canvas.tokens", {
                        n: ((task.result.usage.inputTokens ?? 0) + (task.result.usage.outputTokens ?? 0)).toLocaleString(),
                      })}
                    </span>
                  )}
                </div>
              </div>
            );
          })}

          {isElectron && (
            <button
              type="button"
              className="oc-add-node"
              style={{ left: layout.addPos.x, top: layout.addPos.y, width: NODE_W, height: NODE_H }}
              title={selectedNodeId ? t("orch.canvas.addChild") : undefined}
              onClick={(e) => {
                e.stopPropagation();
                onAddTask();
              }}
            >
              <IconPlus size={13} />
              {t("orch.canvas.addTask")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function OrchCanvasBlock({ runId, goal }: { canvasId: string; runId: string; goal: string }) {
  const { t } = useI18n();
  const runsMap = useSessionStore((s) => s.orchRunsBySession);
  const customModels = useSessionStore((s) => s.customModels);
  const providers = useSessionStore((s) => s.providers);
  const ensureOrchRun = useSessionStore((s) => s.ensureOrchRun);
  const selectOrchNode = useSessionStore((s) => s.selectOrchNode);
  const selectOrchEdge = useSessionStore((s) => s.selectOrchEdge);
  const orchRunControl = useSessionStore((s) => s.orchRunControl);
  const orchUpdateRun = useSessionStore((s) => s.orchUpdateRun);
  const setOrchAuto = useSessionStore((s) => s.setOrchAuto);
  const supportsPlanning = useSessionStore((s) => {
    const pid = s.providerId;
    const p = s.providers.find((x) => x.id === pid);
    return p ? Boolean(p.capabilities.supportsOrchestrationPlanning) : true;
  });
  const selectedNodeId = useSessionStore((s) =>
    s.orchNodeSelection?.runId === runId ? s.orchNodeSelection.taskId : null,
  );
  const selection = useSessionStore((s) => s.orchNodeSelection);
  const selectedEdge =
    selection?.runId === runId && selection.taskId === null && selection.edge ? selection.edge : null;

  const run = useMemo(() => {
    for (const list of Object.values(runsMap)) {
      const hit = list.find((r) => r.id === runId);
      if (hit) return hit;
    }
    return undefined;
  }, [runsMap, runId]);

  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    if (hydrated || run || !isElectron) return;
    setHydrated(true);
    void ensureOrchRun(runId);
  }, [hydrated, run, runId, ensureOrchRun]);

  // 运行中:秒级心跳刷新节点耗时。
  const [, setTick] = useState(0);
  const anyRunning = run?.tasks.some((x) => x.status === "running" || x.status === "dispatched") ?? false;
  useEffect(() => {
    if (!anyRunning) return;
    const iv = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(iv);
  }, [anyRunning]);

  const layout = useMemo<CanvasLayout>(() => {
    if (!run) return { pos: new Map(), addPos: { x: 0, y: 0 }, width: 0, height: 0 };
    const layerOf = new Map<string, number>();
    const layerOfNode = (id: string): number => {
      const memo = layerOf.get(id);
      if (memo !== undefined) return memo;
      const task = run.tasks.find((x) => x.id === id);
      const l =
        !task || task.deps.length === 0
          ? 0
          : 1 + Math.max(...task.deps.map((d) => layerOfNode(d)));
      layerOf.set(id, l);
      return l;
    };
    run.tasks.forEach((x) => layerOfNode(x.id));
    const byLayer: TaskNode[][] = [];
    for (const x of run.tasks) {
      const l = layerOf.get(x.id) ?? 0;
      (byLayer[l] ??= []).push(x);
    }
    const maxLayer = Math.max(0, byLayer.length - 1);
    const rows = Math.max(1, ...byLayer.map((c) => c.length ?? 0));
    const contentH = rows * NODE_H + Math.max(0, rows - 1) * GAP_Y + PAD * 2;
    const height = Math.max(MIN_BODY_H, contentH);
    const colCount = isElectron ? maxLayer + 2 : maxLayer + 1;
    const width = PAD * 2 + colCount * NODE_W + Math.max(0, colCount - 1) * GAP_X;
    const pos = new Map<string, { x: number; y: number }>();
    byLayer.forEach((col, li) => {
      const totalH = col.length * NODE_H + Math.max(0, col.length - 1) * GAP_Y;
      const y0 = Math.max(PAD, (height - totalH) / 2);
      col.forEach((x, ri) => {
        pos.set(x.id, { x: PAD + li * (NODE_W + GAP_X), y: y0 + ri * (NODE_H + GAP_Y) });
      });
    });
    const lastCol = byLayer[maxLayer] ?? [];
    const lastTotal = lastCol.length * NODE_H + Math.max(0, lastCol.length - 1) * GAP_Y;
    const lastY0 = Math.max(PAD, (height - lastTotal) / 2);
    const addPos = {
      x: PAD + (maxLayer + 1) * (NODE_W + GAP_X),
      y: lastY0 + Math.max(0, (lastCol.length - 1) * (NODE_H + GAP_Y)) / 2,
    };
    return { pos, addPos, width, height };
  }, [run]);

  const [expanded, setExpanded] = useState(false);
  const inlineBodyRef = useRef<HTMLDivElement>(null);
  const modalBodyRef = useRef<HTMLDivElement>(null);
  const inlineZoom = useCanvasZoom(inlineBodyRef, layout, false);
  const modalZoom = useCanvasZoom(modalBodyRef, layout, true);

  const modelLabelOf = useCallback(
    (task: TaskNode): string => {
      if (task.providerId) {
        if (task.customModelId) {
          const cfg = customModels.find((c) => c.id === task.customModelId);
          if (cfg) return task.model && task.model !== "default" ? `${cfg.name} · ${task.model}` : cfg.name;
        }
        const displayName = providers.find((p) => p.id === task.providerId)?.displayName ?? task.providerId;
        if (task.model && task.model !== "default") return `${displayName} · ${task.model}`;
        return displayName;
      }
      return t("orch.canvas.nodeUnassigned");
    },
    [customModels, providers, t],
  );

  if (!run) {
    return (
      <div className="oc-archived" data-archived="1">
        <div className="oc-archived-title">{t("orch.canvas.archived")}</div>
        <div className="oc-archived-desc">{goal}</div>
        <div className="oc-archived-desc">{t("orch.canvas.archivedDesc")}</div>
      </div>
    );
  }

  const doneCount = run.tasks.filter((x) => x.status === "completed").length;

  const statusChip = () => {
    const map: Record<string, { key: MessageId; cls: string }> = {
      planning: { key: "orch.canvas.status.planning", cls: "planning" },
      running: { key: "orch.canvas.status.running", cls: "running" },
      paused: { key: "orch.canvas.status.paused", cls: "paused" },
      completed: { key: "orch.canvas.status.completed", cls: "done" },
      failed: { key: "orch.canvas.status.failed", cls: "failed" },
      canceled: { key: "orch.canvas.status.canceled", cls: "canceled" },
    };
    const m = map[run.status];
    return (
      <span className={cn("oc-status", m.cls)}>
        {run.status === "running" && <span className="oc-dot" />}
        {t(m.key, { n: run.tasks.length })}
      </span>
    );
  };

  const runButton = () => {
    if (!isElectron) return null;
    const btn = (action: "start" | "pause" | "resume" | "cancel" | "restart", label: string, icon: ReactNode, cls: string) => (
      <button
        type="button"
        className={cn("oc-btn", cls)}
        onClick={(e) => {
          e.stopPropagation();
          void orchRunControl(run.id, action);
        }}
      >
        {icon}
        {label}
      </button>
    );
    switch (run.status) {
      case "planning":
        return btn("start", t("orch.canvas.run"), <IconPlayerPlay size={13} fill="currentColor" />, "primary");
      case "running":
        return (
          <>
            {btn("pause", t("orch.canvas.pause"), <IconPlayerPause size={13} fill="currentColor" />, "warn")}
            {btn("cancel", t("orch.canvas.stop"), <IconPlayerStop size={13} fill="currentColor" />, "danger")}
          </>
        );
      case "paused":
        return (
          <>
            {btn("resume", t("orch.canvas.resume"), <IconPlayerPlay size={13} fill="currentColor" />, "primary")}
            {btn("cancel", t("orch.canvas.stop"), <IconPlayerStop size={13} fill="currentColor" />, "danger")}
          </>
        );
      default:
        return btn("restart", t("orch.canvas.restart"), <IconRefresh size={13} />, "primary");
    }
  };

  const addTask = () => {
    const parent = selectedNodeId;
    void api.orch
      .addTasks({
        runId: run.id,
        tasks: [
          {
            id: `n${Date.now().toString(36)}`,
            spec: goal || t("orch.node.spec"),
            deps: parent ? [parent] : [],
            profileId: null,
            customModelId: null,
            providerId: null,
            model: null,
            effort: null,
            permissionMode: null,
            reviewOf: null,
            variantGroup: null,
            tags: [],
            runner: "agent",
          },
        ],
      })
      .then(({ run: updated }) => {
        const fresh = updated.tasks.filter((x) => !run.tasks.some((old) => old.id === x.id));
        if (fresh.length > 0) selectOrchNode(run.id, fresh[0].id);
      })
      .catch((err) => console.error("orch.addTasks failed:", err));
  };

  const worktreeControl =
    isElectron && run.status === "planning" ? (
      <label
        className="inline-flex items-center gap-1 rounded-md border border-edge bg-surface px-1.5 py-0.5 text-[11px] text-content-muted"
        title={t("orch.worktree.hint")}
        onClick={(e) => e.stopPropagation()}
      >
        <IconGitFork size={11} className="shrink-0 text-content-subtle" />
        <select
          value={run.worktreePolicy}
          onChange={(e) =>
            void orchUpdateRun(run.id, {
              worktreePolicy: e.target.value as "auto" | "always_new" | "active_only",
            })
          }
          className="bg-transparent text-[11px] text-content outline-none"
        >
          <option value="auto">{t("orch.worktree.auto")}</option>
          <option value="always_new">{t("orch.worktree.alwaysNew")}</option>
          <option value="active_only">{t("orch.worktree.activeOnly")}</option>
        </select>
      </label>
    ) : (
      <span
        className="inline-flex items-center gap-1 rounded-md border border-edge/60 px-1.5 py-0.5 text-[10.5px] text-content-subtle"
        title={t("orch.worktree.hint")}
      >
        <IconGitFork size={10} />
        {run.worktreePolicy === "always_new"
          ? t("orch.worktree.alwaysNew")
          : run.worktreePolicy === "active_only"
            ? t("orch.worktree.activeOnly")
            : t("orch.worktree.auto")}
      </span>
    );

  const actionButtons = (
    <div className="oc-actions">
      {isElectron && run.status === "planning" && supportsPlanning && (
        <button
          type="button"
          className="oc-btn"
          title={t("orch.canvas.reviseHint")}
          onClick={(e) => {
            e.stopPropagation();
            setOrchAuto(run.parentSessionId, true);
            setExpanded(false);
            useToastStore.getState().push({
              kind: "info",
              title: t("orch.canvas.reviseReady"),
            });
          }}
        >
          <IconSparkles size={12} />
          {t("orch.canvas.revise")}
        </button>
      )}
      {isElectron && (
        <button
          type="button"
          className="oc-btn"
          title={selectedNodeId ? t("orch.canvas.addChild") : undefined}
          onClick={(e) => {
            e.stopPropagation();
            addTask();
          }}
        >
          <IconPlus size={13} />
          {t("orch.canvas.addTask")}
        </button>
      )}
      {runButton()}
    </div>
  );

  const displayTitle = goal || run.title;

  return (
    <>
      <div
        className="orch-canvas"
        data-orch-canvas-run={run.id}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        {/* ── 两行头部:第一行完整标题 + 状态/进度;第二行隔离策略/缩放 + 操作钮 ── */}
        <div className="oc-head">
          <div className="oc-head-row">
            <span className="oc-title" title={displayTitle}>
              {displayTitle}
            </span>
            {statusChip()}
            <span className="oc-stats">
              {t("orch.canvas.stats", { done: doneCount, total: run.tasks.length })}
            </span>
          </div>
          <div className="oc-head-bar">
            <div className="oc-head-left">
              {worktreeControl}
              <ZoomControls
                scale={inlineZoom.scale}
                fitMode={inlineZoom.fitMode}
                onFit={inlineZoom.zoomFit}
                onZoomIn={inlineZoom.zoomIn}
                onZoomOut={inlineZoom.zoomOut}
                onReset={inlineZoom.zoomReset}
                onExpand={() => setExpanded(true)}
              />
            </div>
            {actionButtons}
          </div>
        </div>
        <div className="oc-progress">
          <i style={{ width: `${run.tasks.length > 0 ? (doneCount / run.tasks.length) * 100 : 0}%` }} />
        </div>

        {/* ── 画布主体 ── */}
        <OrchCanvasStage
          run={run}
          layout={layout}
          scale={inlineZoom.scale}
          expanded={false}
          bodyRef={inlineBodyRef}
          markerIdPrefix="inline"
          selectedNodeId={selectedNodeId}
          selectedEdge={selectedEdge}
          modelLabelOf={modelLabelOf}
          onAddTask={addTask}
          onSelectNode={selectOrchNode}
          onSelectEdge={selectOrchEdge}
        />

        {/* ── 内联 worker 控制台:运行中的 agent 任务实时输出 ── */}
        {(() => {
          const active = run.tasks.filter(
            (x) => (x.status === "running" || x.status === "dispatched") && x.runner === "agent",
          );
          if (active.length === 0) return null;
          return (
            <div className="oc-consoles">
              <div className="oc-consoles-label">{t("orch.console.title")}</div>
              {active.map((task) => {
                const d = task.dispatches[task.dispatches.length - 1];
                return <OrchWorkerConsole key={`${task.id}:${d?.dispatchId ?? "none"}`} task={task} />;
              })}
            </div>
          );
        })()}

        {/* ── 脚注:图例 + 提示 ── */}
        <div className="oc-foot">
          <span className="oc-lg">
            <i className="pending" />
            {t("orch.canvas.legendPending")}
          </span>
          <span className="oc-lg">
            <i className="running" />
            {t("orch.canvas.legendRunning")}
          </span>
          <span className="oc-lg">
            <i className="done" />
            {t("orch.canvas.legendDone")}
          </span>
          <span className="oc-hint" title={t("orch.edge.hint")}>
            {t("orch.canvas.hint")}
          </span>
        </div>
      </div>

      {/* ── 全屏放大查看/编辑弹层 ── */}
      <Dialog.Root open={expanded} onOpenChange={setExpanded}>
        <Dialog.Portal>
          <Dialog.Backdrop />
          <Dialog.Popup className="flex h-[84vh] w-[92vw] max-w-[1400px] flex-col overflow-hidden p-0">
            <div className="flex min-h-0 flex-1 flex-col" data-chat-root="">
              <div className="oc-head pr-10">
                <div className="oc-head-row">
                  <Dialog.Title className="oc-title" title={displayTitle}>
                    {displayTitle}
                  </Dialog.Title>
                  {statusChip()}
                  <span className="oc-stats">
                    {t("orch.canvas.stats", { done: doneCount, total: run.tasks.length })}
                  </span>
                </div>
                <div className="oc-head-bar">
                  <div className="oc-head-left">
                    {worktreeControl}
                    <ZoomControls
                      scale={modalZoom.scale}
                      fitMode={modalZoom.fitMode}
                      onFit={modalZoom.zoomFit}
                      onZoomIn={modalZoom.zoomIn}
                      onZoomOut={modalZoom.zoomOut}
                      onReset={modalZoom.zoomReset}
                    />
                  </div>
                  {actionButtons}
                </div>
              </div>
              <Dialog.Close />
              <div className="oc-progress">
                <i style={{ width: `${run.tasks.length > 0 ? (doneCount / run.tasks.length) * 100 : 0}%` }} />
              </div>
              <OrchCanvasStage
                run={run}
                layout={layout}
                scale={modalZoom.scale}
                expanded
                bodyRef={modalBodyRef}
                markerIdPrefix="modal"
                selectedNodeId={selectedNodeId}
                selectedEdge={selectedEdge}
                modelLabelOf={modelLabelOf}
                onAddTask={addTask}
                onSelectNode={(rid, tid) => {
                  selectOrchNode(rid, tid);
                  // 全屏弹层下点击节点:同步选中右栏详情后自动收起弹层便于立即编辑配置。
                  if (tid) setExpanded(false);
                }}
                onSelectEdge={(rid, u, d) => {
                  selectOrchEdge(rid, u, d);
                  setExpanded(false);
                }}
              />
              <div className="oc-foot">
                <span className="oc-lg">
                  <i className="pending" />
                  {t("orch.canvas.legendPending")}
                </span>
                <span className="oc-lg">
                  <i className="running" />
                  {t("orch.canvas.legendRunning")}
                </span>
                <span className="oc-lg">
                  <i className="done" />
                  {t("orch.canvas.legendDone")}
                </span>
                <span className="oc-hint" title={t("orch.edge.hint")}>
                  {t("orch.canvas.hint")}
                </span>
              </div>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
