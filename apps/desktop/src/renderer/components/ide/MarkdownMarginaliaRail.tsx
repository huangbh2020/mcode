import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { basename, relativePath } from "@renderer/lib/path.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { ideDirtyTracker } from "./OpenTabsBar.js";
import {
  getAnnotationOrderMap,
  sortFileAnnotations,
  type MdAnnotation,
} from "@renderer/lib/mdAnnotations.js";
import {
  IconArrowRight,
  IconCheck,
  IconColumns3,
  IconFileText,
  IconMessagePlus,
  IconPencil,
  IconRotateClockwise,
  IconSparkles,
  IconTrash,
  IconX,
} from "@renderer/lib/icons.js";

const EMPTY_ANNOTATIONS: MdAnnotation[] = [];

/** Shared hook reading active project's annotations + exposing the batch inject
 *  handler so both the top Review Hub Pill and the right Marginalia Rail share
 *  identical state and behavior. */
function useProjectAnnotations() {
  const { t } = useI18n();
  const pid = useSessionStore((s) => s.activeProjectId);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const annotations = useSessionStore((s) =>
    pid ? s.mdAnnotationsByProject[pid] ?? EMPTY_ANNOTATIONS : EMPTY_ANNOTATIONS,
  );
  const enqueueChatAnnotations = useSessionStore((s) => s.enqueueChatAnnotations);
  const markMdAnnotationsStatus = useSessionStore((s) => s.markMdAnnotationsStatus);

  const drafts = useMemo(
    () => annotations.filter((a) => a.status === "draft"),
    [annotations],
  );

  const draftFileCount = useMemo(
    () => new Set(drafts.map((a) => a.filePath)).size,
    [drafts],
  );

  const resolvedCount = annotations.length - drafts.length;

  const injectDraftsToChat = useCallback(() => {
    if (drafts.length === 0) return;
    if (!activeSessionId) {
      useToastStore.getState().push({
        kind: "info",
        title: t("ide.mdAnnotate.noSessionToast"),
      });
      return;
    }
    // Best-effort flush unsaved edits on annotated files so the AI reads
    // the exact disk content matching the user's inline annotations.
    const dirtyPaths = [...new Set(drafts.map((d) => d.filePath))].filter((p) =>
      ideDirtyTracker.has(p),
    );
    if (dirtyPaths.length > 0) {
      void useSessionStore
        .getState()
        .saveIdeFilesFromModels(dirtyPaths)
        .then((saved) => {
          saved.forEach((p) => ideDirtyTracker.set(p, false));
        });
    }
    enqueueChatAnnotations(drafts);
    markMdAnnotationsStatus(
      drafts.map((d) => d.id),
      "submitted",
    );
    useToastStore.getState().push({
      kind: "info",
      title: t("ide.mdAnnotate.addedToast", { n: drafts.length }),
    });
  }, [drafts, activeSessionId, enqueueChatAnnotations, markMdAnnotationsStatus, t]);

  return {
    annotations,
    drafts,
    draftFileCount,
    resolvedCount,
    injectDraftsToChat,
  };
}

/** Always-visible pill in EditorToolbar when previewing Markdown.
 *  - At 0 annotations: compact `✦ 批注` discoverability affordance.
 *  - With annotations: full Review Hub Pill with pending count, rail toggle,
 *    optional Diff shortcut, and one-click batch inject CTA. */
export function MarkdownReviewHubPill({
  canDiff,
  onOpenDiff,
}: {
  canDiff: boolean;
  onOpenDiff: () => void;
}) {
  const { t } = useI18n();
  const { annotations, drafts, draftFileCount, injectDraftsToChat } = useProjectAnnotations();
  const railOpen = useSessionStore((s) => s.mdAnnotationRailOpen);
  const toggleRail = useSessionStore((s) => s.toggleMdAnnotationRail);

  if (annotations.length === 0) {
    return (
      <button
        type="button"
        onClick={toggleRail}
        title={t("ide.mdAnnotate.discoverHint")}
        className={cn(
          "mr-1 inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 text-[11px] font-medium transition-colors",
          railOpen
            ? "border-amber-500/45 bg-amber-500/12 text-amber-500"
            : "border-edge/80 bg-surface text-content-muted hover:border-edge hover:bg-surface-hover hover:text-content",
        )}
      >
        <IconSparkles size={11} className="text-amber-500" />
        <span>{t("ide.mdAnnotate.discoverPill")}</span>
      </button>
    );
  }

  return (
    <div className="mr-1 inline-flex h-6 shrink-0 items-center gap-0.5 rounded-full border border-edge bg-surface pl-2 pr-0.5 shadow-2xs">
      <span
        className={cn(
          "h-1.5 w-1.5 shrink-0 rounded-full",
          drafts.length > 0
            ? "bg-amber-500 ring-2 ring-amber-500/25"
            : "bg-sky-500 ring-2 ring-sky-500/25",
        )}
      />
      <button
        type="button"
        onClick={toggleRail}
        title={railOpen ? t("ide.mdAnnotate.collapseList") : t("ide.mdAnnotate.expandList")}
        className="flex items-center gap-1 px-1 text-[11px] text-content-muted transition-colors hover:text-content"
      >
        <span className="font-semibold tabular-nums text-content">{drafts.length}</span>
        <span className="hidden lg:inline">
          {t("ide.mdAnnotate.hubSummary", { files: draftFileCount || 1 })}
        </span>
      </button>
      <span className="h-3 w-px bg-edge/70" />
      <button
        type="button"
        onClick={toggleRail}
        title={railOpen ? t("ide.mdAnnotate.collapseList") : t("ide.mdAnnotate.expandList")}
        className={cn(
          "h-5 rounded-full px-1.5 text-[10.5px] font-medium transition-colors",
          railOpen
            ? "bg-surface-muted text-content"
            : "text-content-subtle hover:bg-surface-hover hover:text-content",
        )}
      >
        {t("ide.mdAnnotate.railToggle")}
      </button>
      {canDiff && (
        <button
          type="button"
          onClick={onOpenDiff}
          title={t("ide.mdAnnotate.viewDiff")}
          className="inline-flex h-5 items-center gap-1 rounded-full px-1.5 text-[10.5px] text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
        >
          <IconColumns3 size={11} />
          <span className="hidden xl:inline">Diff</span>
        </button>
      )}
      <button
        type="button"
        disabled={drafts.length === 0}
        onClick={injectDraftsToChat}
        title={drafts.length === 0 ? t("ide.mdAnnotate.sendToChatEmpty") : t("ide.mdAnnotate.hubCta")}
        className="inline-flex h-5 items-center gap-0.5 rounded-full bg-accent px-2 text-[10.5px] font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
      >
        <span className="hidden sm:inline">{t("ide.mdAnnotate.hubCta")}</span>
        <IconArrowRight size={11} />
      </button>
    </div>
  );
}

/** Adaptive Marginalia Rail:
 *  - Wide preview (`overlay = false`): docked cleanly beside centered prose.
 *  - Narrow preview (`overlay = true`): floats as a frosted glass drawer over
 *    the right edge so Markdown prose never gets squeezed. */
export function MarkdownMarginaliaRail({
  filePath,
  projectPath,
  overlay,
  activeId,
  hoveredId,
  onHover,
  onSelectLocal,
  onClose,
}: {
  filePath: string;
  projectPath: string;
  overlay: boolean;
  activeId: string | null;
  hoveredId: string | null;
  onHover: (id: string | null) => void;
  onSelectLocal: (id: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [scope, setScope] = useState<"file" | "all">("file");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const railOpen = useSessionStore((s) => s.mdAnnotationRailOpen);
  const { annotations, drafts, resolvedCount, injectDraftsToChat } = useProjectAnnotations();
  const updateMdAnnotation = useSessionStore((s) => s.updateMdAnnotation);
  const removeMdAnnotation = useSessionStore((s) => s.removeMdAnnotation);
  const clearMdAnnotations = useSessionStore((s) => s.clearMdAnnotations);
  const markMdAnnotationsStatus = useSessionStore((s) => s.markMdAnnotationsStatus);
  const jumpToMdAnnotation = useSessionStore((s) => s.jumpToMdAnnotation);

  // Dismiss narrow overlay drawer on Escape.
  useEffect(() => {
    if (!overlay || !railOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [overlay, railOpen, onClose]);

  // Scroll the active card into view inside the rail when the user clicks an
  // inline <mark> in the document.
  useEffect(() => {
    if (!activeId || !railOpen) return;
    const el = cardRefs.current.get(activeId);
    el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [activeId, railOpen]);

  const { hereCount, groups, orderByFile } = useMemo(() => {
    const byFile = new Map<string, MdAnnotation[]>();
    for (const ann of annotations) {
      const list = byFile.get(ann.filePath);
      if (list) list.push(ann);
      else byFile.set(ann.filePath, [ann]);
    }

    const orderMap = new Map<string, Map<string, number>>();
    for (const [fp, list] of byFile.entries()) {
      orderMap.set(fp, getAnnotationOrderMap(list));
    }

    const currentList = sortFileAnnotations(byFile.get(filePath) ?? []);
    const builtGroups: Array<{ filePath: string; isCurrent: boolean; items: MdAnnotation[] }> = [];

    if (scope === "file") {
      if (currentList.length > 0) {
        builtGroups.push({ filePath, isCurrent: true, items: currentList });
      }
    } else {
      if (currentList.length > 0) {
        builtGroups.push({ filePath, isCurrent: true, items: currentList });
      }
      for (const [fp, list] of byFile.entries()) {
        if (fp === filePath) continue;
        builtGroups.push({
          filePath: fp,
          isCurrent: false,
          items: sortFileAnnotations(list),
        });
      }
    }

    return {
      hereCount: currentList.length,
      groups: builtGroups,
      orderByFile: orderMap,
    };
  }, [annotations, filePath, scope]);

  if (!railOpen) return null;

  const startEditing = (ann: MdAnnotation) => {
    setEditingId(ann.id);
    setEditDraft(ann.comment);
  };

  const commitEdit = (id: string) => {
    const trimmed = editDraft.trim();
    if (trimmed) {
      updateMdAnnotation(id, { comment: trimmed });
    }
    setEditingId(null);
  };

  const handleInject = () => {
    injectDraftsToChat();
    if (overlay) onClose();
  };

  const panel = (
    <aside
      className={cn(
        "flex flex-col overflow-hidden",
        overlay
          ? "absolute bottom-2.5 right-2.5 top-2.5 z-20 w-[min(304px,calc(100%-20px))] rounded-xl border border-edge bg-surface/95 shadow-2xl backdrop-blur-md"
          : "w-[280px] shrink-0 border-l border-edge bg-surface-muted/35",
      )}
    >
      {/* Rail Header */}
      <div className="shrink-0 space-y-2 border-b border-edge px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-[11.5px] font-semibold text-content">
            <IconSparkles size={13} className="text-amber-500" />
            <span>{t("ide.mdAnnotate.railTitle")}</span>
          </span>
          <div className="flex items-center gap-1">
            {annotations.length > 0 &&
              (resolvedCount > 0 ? (
                <button
                  type="button"
                  onClick={() => clearMdAnnotations({ onlyResolved: true })}
                  className="rounded px-1.5 py-0.5 text-[10.5px] text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
                >
                  {t("ide.mdAnnotate.clearResolved")}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => clearMdAnnotations()}
                  className="rounded px-1.5 py-0.5 text-[10.5px] text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
                >
                  {t("ide.mdAnnotate.clearAll")}
                </button>
              ))}
            <button
              type="button"
              onClick={onClose}
              title={t("ide.mdAnnotate.collapseList")}
              className="rounded p-0.5 text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
            >
              <IconX size={13} />
            </button>
          </div>
        </div>

        {/* Scope segmented control: Current File vs All Files */}
        {annotations.length > 0 && (
          <div className="grid grid-cols-2 rounded-lg border border-edge bg-surface-muted p-0.5">
            <button
              type="button"
              onClick={() => setScope("file")}
              className={cn(
                "h-6 rounded-md text-[11px] font-medium transition-all",
                scope === "file"
                  ? "bg-surface text-content shadow-2xs"
                  : "text-content-subtle hover:text-content",
              )}
            >
              {t("ide.mdAnnotate.scopeFile", { n: hereCount })}
            </button>
            <button
              type="button"
              onClick={() => setScope("all")}
              className={cn(
                "h-6 rounded-md text-[11px] font-medium transition-all",
                scope === "all"
                  ? "bg-surface text-content shadow-2xs"
                  : "text-content-subtle hover:text-content",
              )}
            >
              {t("ide.mdAnnotate.scopeAll", { n: annotations.length })}
            </button>
          </div>
        )}
      </div>

      {/* Cards List or 3-Step Empty Onboarding Card */}
      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
        {annotations.length === 0 ? (
          <div className="rounded-xl border border-edge/80 bg-surface-card p-3.5 shadow-2xs">
            <div className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold text-content">
              <IconSparkles size={13} className="text-amber-500" />
              <span>{t("ide.mdAnnotate.guideTitle")}</span>
            </div>
            <p className="mb-3 text-[11px] leading-relaxed text-content-muted">
              {t("ide.mdAnnotate.guideSubtitle")}
            </p>
            <ol className="space-y-2 text-[11px] text-content-muted">
              <li className="flex items-start gap-2">
                <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-[10px] font-bold text-amber-500">
                  1
                </span>
                <span>{t("ide.mdAnnotate.guideStep1")}</span>
              </li>
              <li className="flex items-start gap-2">
                <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-[10px] font-bold text-amber-500">
                  2
                </span>
                <span>{t("ide.mdAnnotate.guideStep2")}</span>
              </li>
              <li className="flex items-start gap-2">
                <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-accent/15 text-[10px] font-bold text-accent">
                  3
                </span>
                <span>{t("ide.mdAnnotate.guideStep3")}</span>
              </li>
            </ol>
          </div>
        ) : groups.length === 0 ? (
          <div className="px-3 py-8 text-center text-[11.5px] leading-relaxed text-content-subtle">
            <p>{t("ide.mdAnnotate.emptyCurrentFile")}</p>
            <button
              type="button"
              onClick={() => setScope("all")}
              className="mt-2 rounded-md border border-edge bg-surface px-2.5 py-1 text-[11px] font-medium text-accent transition-colors hover:bg-surface-hover"
            >
              {t("ide.mdAnnotate.switchToAll", { n: annotations.length })}
            </button>
          </div>
        ) : (
          groups.map((group) => {
            const rel = relativePath(projectPath, group.filePath) || basename(group.filePath);
            const fileOrders = orderByFile.get(group.filePath);
            return (
              <div key={group.filePath} className="space-y-2">
                {scope === "all" && (
                  <div className="flex items-center justify-between gap-1.5 px-0.5 text-[10.5px] font-semibold text-content-subtle">
                    <span className="flex min-w-0 items-center gap-1 truncate" title={group.filePath}>
                      <IconFileText size={11} className="shrink-0" />
                      <span className="truncate">{rel}</span>
                    </span>
                    {group.isCurrent && (
                      <span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.2 text-[9.5px] text-accent">
                        {t("ide.mdAnnotate.currentFileBadge")}
                      </span>
                    )}
                  </div>
                )}

                {group.items.map((ann) => {
                  const ordinal = fileOrders?.get(ann.id);
                  const isActive = ann.id === activeId;
                  const isHovered = ann.id === hoveredId;
                  const isEditing = editingId === ann.id;
                  const barTone =
                    ann.status === "submitted"
                      ? "before:bg-sky-500"
                      : ann.status === "changed"
                        ? "before:bg-emerald-500"
                        : "before:bg-amber-500";
                  const idxTone =
                    ann.status === "submitted"
                      ? "bg-sky-500/15 text-sky-500"
                      : ann.status === "changed"
                        ? "bg-emerald-500/15 text-emerald-500"
                        : "bg-amber-500/15 text-amber-500";

                  return (
                    <div
                      key={ann.id}
                      ref={(el) => {
                        if (el) cardRefs.current.set(ann.id, el);
                        else cardRefs.current.delete(ann.id);
                      }}
                      onMouseEnter={() => onHover(ann.id)}
                      onMouseLeave={() => onHover(null)}
                      onClick={() => {
                        if (isEditing) return;
                        if (group.isCurrent) onSelectLocal(ann.id);
                        else jumpToMdAnnotation(ann.filePath, ann.id);
                        if (overlay) onClose();
                      }}
                      className={cn(
                        "group relative cursor-pointer rounded-xl border bg-surface-card px-3 py-2.5 pl-3.5 shadow-2xs transition-all",
                        "before:absolute before:bottom-2.5 before:left-0 before:top-2.5 before:w-[3px] before:rounded-r-full",
                        barTone,
                        isActive
                          ? "border-accent/60 ring-1 ring-accent/30 shadow-sm"
                          : isHovered
                            ? "-translate-x-0.5 border-edge bg-surface-hover/50 shadow-sm"
                            : "border-edge/80 hover:-translate-x-0.5 hover:border-edge hover:shadow-sm",
                      )}
                    >
                      {/* Card Header */}
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span
                            className={cn(
                              "inline-flex h-[17px] min-w-[17px] shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-bold",
                              idxTone,
                            )}
                          >
                            {ordinal ?? "•"}
                          </span>
                          {ann.sourceLineStart != null && (
                            <span className="font-mono text-[10px] text-content-subtle">
                              L{ann.sourceLineStart}
                            </span>
                          )}
                          {ann.headingPath && (
                            <span className="truncate text-[10px] text-content-subtle" title={ann.headingPath}>
                              {ann.headingPath.split(" > ").pop()}
                            </span>
                          )}
                        </div>
                        <span className={cn("shrink-0 rounded-full px-1.5 py-0.2 text-[9.5px] font-medium", idxTone)}>
                          {ann.status === "submitted"
                            ? t("ide.mdAnnotate.statusSubmitted")
                            : ann.status === "changed"
                              ? t("ide.mdAnnotate.statusChanged")
                              : t("ide.mdAnnotate.statusDraft")}
                        </span>
                      </div>

                      {/* Quote Excerpt */}
                      <p className="mb-1.5 line-clamp-2 border-l-2 border-edge pl-2 text-[11px] italic text-content-subtle">
                        “{ann.selectedText.replace(/\s+/g, " ").trim()}”
                      </p>

                      {/* Comment Body or Inline Editor */}
                      {isEditing ? (
                        <div
                          className="space-y-1.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <textarea
                            autoFocus
                            value={editDraft}
                            onChange={(e) => setEditDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                                e.preventDefault();
                                commitEdit(ann.id);
                              } else if (e.key === "Escape") {
                                setEditingId(null);
                              }
                            }}
                            rows={3}
                            className="w-full resize-none rounded-lg border border-edge bg-surface-input px-2 py-1.5 text-xs text-content focus:border-accent focus:outline-none"
                          />
                          <div className="flex justify-end gap-1">
                            <button
                              type="button"
                              onClick={() => setEditingId(null)}
                              className="rounded px-2 py-0.5 text-[10.5px] text-content-muted hover:bg-surface-hover"
                            >
                              {t("ide.mdAnnotate.cancel")}
                            </button>
                            <button
                              type="button"
                              disabled={!editDraft.trim()}
                              onClick={() => commitEdit(ann.id)}
                              className="inline-flex items-center gap-0.5 rounded bg-accent px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-accent/90 disabled:opacity-40"
                            >
                              <IconCheck size={11} />
                              {t("ide.mdAnnotate.save")}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <p className="whitespace-pre-wrap break-words text-[12px] leading-relaxed text-content">
                            {ann.comment}
                          </p>
                          <div className="mt-2 flex items-center justify-end gap-1 border-t border-dashed border-edge/60 pt-1.5 opacity-70 transition-opacity group-hover:opacity-100">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                startEditing(ann);
                              }}
                              title={t("ide.mdAnnotate.editTitle")}
                              className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10.5px] text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
                            >
                              <IconPencil size={11} />
                              <span>{t("ide.mdAnnotate.editBtn")}</span>
                            </button>
                            {ann.status !== "draft" && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  markMdAnnotationsStatus([ann.id], "draft");
                                }}
                                title={t("ide.mdAnnotate.requeue")}
                                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10.5px] text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
                              >
                                <IconRotateClockwise size={11} />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                removeMdAnnotation(ann.id);
                              }}
                              title={t("ide.mdAnnotate.resolve")}
                              className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10.5px] text-content-subtle transition-colors hover:bg-danger/10 hover:text-danger"
                            >
                              <IconTrash size={11} />
                              <span>{t("ide.mdAnnotate.delete")}</span>
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })
        )}
      </div>

      {/* Rail Footer Primary CTA */}
      {annotations.length > 0 && (
        <div className="shrink-0 border-t border-edge bg-surface px-3 py-2.5">
          <button
            type="button"
            disabled={drafts.length === 0}
            onClick={handleInject}
            title={drafts.length === 0 ? t("ide.mdAnnotate.sendToChatEmpty") : undefined}
            className={cn(
              "flex h-8 w-full items-center justify-center gap-1.5 rounded-lg text-[11.5px] font-semibold transition-all",
              "bg-accent text-white shadow-xs hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-45",
            )}
          >
            <IconSparkles size={13} />
            <span>{t("ide.mdAnnotate.sendToChat", { n: drafts.length })}</span>
            <IconArrowRight size={13} />
          </button>
        </div>
      )}
    </aside>
  );

  if (overlay) {
    return (
      <>
        {/* Subtle click-away scrim so clicking prose dismisses the floating sheet */}
        <div
          aria-hidden="true"
          onClick={onClose}
          className="absolute inset-0 z-10 bg-black/[0.04] transition-opacity"
        />
        {panel}
      </>
    );
  }

  return panel;
}

/** Right-edge floating gutter anchor dots shown when the Marginalia Rail is
 *  collapsed, giving an instant visual cue of where annotations sit and a
 *  one-click shortcut to reopen & locate. */
export function MarkdownGutterDots({
  annotations,
  onClickDot,
}: {
  annotations: readonly MdAnnotation[];
  onClickDot: (id: string) => void;
}) {
  const railOpen = useSessionStore((s) => s.mdAnnotationRailOpen);
  const sorted = useMemo(() => sortFileAnnotations(annotations), [annotations]);

  if (railOpen || sorted.length === 0) return null;

  return (
    <div className="absolute right-2.5 top-4 z-10 flex flex-col gap-1.5">
      {sorted.map((ann, idx) => (
        <button
          key={ann.id}
          type="button"
          onClick={() => onClickDot(ann.id)}
          title={ann.comment}
          className={cn(
            "flex h-5 w-5 items-center justify-center rounded-full border border-edge bg-surface/90 text-[10px] font-bold shadow-sm backdrop-blur-md transition-transform hover:scale-110",
            ann.status === "submitted"
              ? "text-sky-500 hover:border-sky-500"
              : ann.status === "changed"
                ? "text-emerald-500 hover:border-emerald-500"
                : "text-amber-500 hover:border-amber-500",
          )}
        >
          {idx + 1}
        </button>
      ))}
    </div>
  );
}

/** Quick-annotate affordance floated in the dedicated left gutter beside the
 *  currently hovered Markdown block. Positioned strictly outside the prose
 *  column with an invisible hover bridge so it never overlaps text or flickers
 *  when moving the pointer from the block into the gutter. */
export function MarkdownBlockAddButton({
  top,
  left,
  blockTop,
  blockHeight,
  onClick,
}: {
  top: number;
  left: number;
  blockTop: number;
  blockHeight: number;
  onClick: () => void;
}) {
  const { t } = useI18n();
  const [buttonHovered, setButtonHovered] = useState(false);

  // Reset hover state if the target block shifts (e.g. sliding down the gutter)
  useEffect(() => {
    setButtonHovered(false);
  }, [top, blockTop]);

  // Flip tooltip below only for the very first block near the top padding edge
  const placeTooltipBelow = top < 28;

  return (
    <>
      {buttonHovered && blockHeight > 0 && (
        <div
          aria-hidden="true"
          style={{ top: blockTop, left: -6, height: Math.max(18, blockHeight) }}
          className="pointer-events-none absolute z-10 w-[2px] rounded-full bg-amber-500/65 transition-opacity duration-150 dark:bg-amber-400/65"
        />
      )}
      <div
        data-no-annotate="true"
        style={{ top, left }}
        className="absolute z-20 pr-2.5"
      >
        <button
          type="button"
          data-no-annotate="true"
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => setButtonHovered(true)}
          onMouseLeave={() => setButtonHovered(false)}
          onClick={onClick}
          aria-label={t("ide.mdAnnotate.blockAddTitle")}
          className={cn(
            "flex h-[26px] w-[26px] cursor-pointer items-center justify-center rounded-lg border transition-all duration-150",
            "border-amber-500/45 bg-amber-500/12 text-amber-600 shadow-xs",
            "dark:border-amber-400/40 dark:bg-amber-400/15 dark:text-amber-400",
            "hover:scale-105 hover:border-amber-500 hover:bg-amber-500 hover:text-white hover:shadow-md",
            "dark:hover:border-amber-400 dark:hover:bg-amber-400 dark:hover:text-zinc-950",
            "active:scale-95",
          )}
        >
          <IconMessagePlus size={15} stroke={1.9} />
        </button>
        <span
          role="tooltip"
          className={cn(
            "pointer-events-none absolute left-0 z-30 whitespace-nowrap rounded-md border border-edge bg-surface/95 px-2 py-0.5 text-[11px] font-medium text-content shadow-md backdrop-blur-sm transition-all duration-150",
            placeTooltipBelow ? "top-full mt-1.5" : "bottom-full mb-1.5",
            buttonHovered ? "translate-y-0 opacity-100" : "translate-y-0.5 opacity-0",
          )}
        >
          {t("ide.mdAnnotate.blockAddTitle")}
        </span>
      </div>
    </>
  );
}
