import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@renderer/lib/cn.js";
import { copyText } from "@renderer/lib/clipboard.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import type { MdAnnotation, SelectionAnchor } from "@renderer/lib/mdAnnotations.js";
import {
  IconCheck,
  IconCopy,
  IconMessage,
  IconPencil,
  IconRotateClockwise,
  IconTrash,
  IconX,
} from "@renderer/lib/icons.js";

export interface PendingSelectionBarState {
  rect: { top: number; bottom: number; left: number; right: number };
  anchor: SelectionAnchor;
}

export type ActiveAnnotationPopoverState =
  | {
      kind: "new";
      rect: { top: number; bottom: number; left: number; right: number };
      anchor: SelectionAnchor;
    }
  | {
      kind: "view";
      rect: { top: number; bottom: number; left: number; right: number };
      annotation: MdAnnotation;
    };

/** Floating mini bar shown above a text selection in MarkdownPreviewPane. */
export function MarkdownSelectionActionBar({
  state,
  onStartAnnotate,
  onClose,
}: {
  state: PendingSelectionBarState;
  onStartAnnotate: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const barRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.altKey && (e.key === "m" || e.key === "M")) {
        e.preventDefault();
        onStartAnnotate();
      }
    };
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.toString().trim().length === 0) onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("scroll", onClose, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("scroll", onClose, true);
    };
  }, [onClose, onStartAnnotate]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(timer);
  }, [copied]);

  const handleCopy = async () => {
    if (await copyText(state.anchor.selectedText)) {
      setCopied(true);
    }
  };

  const centerX = (state.rect.left + state.rect.right) / 2;
  const clampedX = Math.min(Math.max(centerX, 80), window.innerWidth - 80);
  const above = state.rect.top > 48;
  const style: React.CSSProperties = {
    position: "fixed",
    left: clampedX,
    transform: "translateX(-50%)",
    ...(above
      ? { top: Math.max(state.rect.top - 36, 6) }
      : { top: state.rect.bottom + 8 }),
  };

  return createPortal(
    <div
      ref={barRef}
      style={style}
      onMouseDown={(e) => e.preventDefault()}
      className="animate-[bookmark-bar-in_120ms_ease-out] z-50 flex items-center gap-0.5 rounded-full border border-edge bg-surface/90 p-0.5 shadow-xl backdrop-blur-md"
    >
      <button
        type="button"
        onClick={() => void handleCopy()}
        title={copied ? t("ide.mdAnnotate.copied") : t("ide.mdAnnotate.copy")}
        className={cn(
          "flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition-colors",
          "text-content-muted hover:bg-surface-hover hover:text-content",
          copied && "text-accent",
        )}
      >
        {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
        <span>{copied ? t("ide.mdAnnotate.copied") : t("ide.mdAnnotate.copy")}</span>
      </button>
      <span className="h-3.5 w-px bg-edge/60" />
      <button
        type="button"
        onClick={onStartAnnotate}
        title={t("ide.mdAnnotate.addTitle")}
        className="flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold text-amber-500 transition-colors hover:bg-amber-500/10"
      >
        <IconMessage size={12} />
        <span>{t("ide.mdAnnotate.add")}</span>
      </button>
    </div>,
    document.body,
  );
}

/** Anchored popover for creating a new annotation or viewing/editing an
 *  existing one when clicking a highlighted `<mark>` in the preview. */
export function MarkdownAnnotationPopover({
  state,
  onSaveNew,
  onUpdate,
  onDelete,
  onToggleStatus,
  onClose,
}: {
  state: ActiveAnnotationPopoverState;
  onSaveNew: (anchor: SelectionAnchor, comment: string) => void;
  onUpdate: (id: string, comment: string) => void;
  onDelete: (id: string) => void;
  onToggleStatus: (id: string, nextStatus: "draft" | "submitted") => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const isNew = state.kind === "new";
  const [editing, setEditing] = useState(isNew);
  const [draft, setDraft] = useState(isNew ? "" : state.annotation.comment);
  const [coords, setCoords] = useState<{ top: number; left: number }>({
    top: state.rect.bottom + 8,
    left: state.rect.left,
  });

  useEffect(() => {
    if (state.kind === "new") {
      setEditing(true);
      setDraft("");
    } else {
      setEditing(false);
      setDraft(state.annotation.comment);
    }
  }, [state]);

  useEffect(() => {
    if (editing) {
      // Focus on next frame so the portal is painted before focus moves.
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [editing, state]);

  useLayoutEffect(() => {
    const el = popRef.current;
    if (!el) return;
    const w = el.offsetWidth || 320;
    const h = el.offsetHeight || 180;
    const pad = 10;
    const left = Math.min(Math.max(state.rect.left, pad), window.innerWidth - w - pad);
    const fitsBelow = state.rect.bottom + 8 + h <= window.innerHeight - pad;
    const top = fitsBelow
      ? state.rect.bottom + 8
      : Math.max(pad, state.rect.top - 8 - h);
    setCoords({ top, left });
  }, [state, editing]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const quoteText =
    state.kind === "new" ? state.anchor.selectedText : state.annotation.selectedText;
  const lineStart =
    state.kind === "new" ? state.anchor.sourceLineStart : state.annotation.sourceLineStart;
  const headingPath =
    state.kind === "new" ? state.anchor.headingPath : state.annotation.headingPath;

  const handleSubmit = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (state.kind === "new") {
      onSaveNew(state.anchor, trimmed);
    } else {
      onUpdate(state.annotation.id, trimmed);
    }
    onClose();
  };

  const statusBadge = (() => {
    if (state.kind !== "view") return null;
    const st = state.annotation.status;
    if (st === "submitted") {
      return (
        <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-500">
          {t("ide.mdAnnotate.statusSubmitted")}
        </span>
      );
    }
    if (st === "changed") {
      return (
        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-500">
          {t("ide.mdAnnotate.statusChanged")}
        </span>
      );
    }
    return (
      <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-500">
        {t("ide.mdAnnotate.statusDraft")}
      </span>
    );
  })();

  return createPortal(
    <div
      ref={popRef}
      style={{ position: "fixed", top: coords.top, left: coords.left }}
      className="z-50 w-[320px] max-w-[calc(100vw-20px)] rounded-xl border border-edge bg-surface/95 p-3 shadow-2xl backdrop-blur-md"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <IconMessage size={13} className="shrink-0 text-amber-500" />
          <span className="truncate text-[11px] font-semibold text-content">
            {isNew ? t("ide.mdAnnotate.newTitle") : t("ide.mdAnnotate.editTitle")}
          </span>
          {statusBadge}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded p-0.5 text-content-subtle hover:bg-surface-hover hover:text-content"
          aria-label={t("ide.mdAnnotate.cancel")}
        >
          <IconX size={13} />
        </button>
      </div>

      {/* Excerpt of anchored text + line/heading hint */}
      <div className="mb-2.5 rounded-md border-l-2 border-amber-500 bg-surface-muted/60 px-2.5 py-1.5 text-[11px] text-content-muted">
        <p className="line-clamp-2 break-words italic">“{quoteText.trim()}”</p>
        {(headingPath || lineStart != null) && (
          <p className="mt-1 truncate text-[10px] text-content-subtle">
            {headingPath ? `${headingPath}` : ""}
            {headingPath && lineStart != null ? " · " : ""}
            {lineStart != null ? `L${lineStart}` : ""}
          </p>
        )}
      </div>

      {editing ? (
        <>
          <textarea
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                handleSubmit();
              }
            }}
            rows={3}
            placeholder={t("ide.mdAnnotate.placeholder")}
            className="w-full resize-none rounded-lg border border-edge bg-surface-input px-2.5 py-2 text-xs text-content placeholder:text-content-subtle focus:border-accent focus:outline-none"
          />
          <div className="mt-2 flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={isNew ? onClose : () => setEditing(false)}
              className="rounded-md px-2.5 py-1 text-[11px] text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
            >
              {t("ide.mdAnnotate.cancel")}
            </button>
            <button
              type="button"
              disabled={!draft.trim()}
              onClick={handleSubmit}
              className="rounded-md bg-accent px-3 py-1 text-[11px] font-medium text-white transition-colors hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {t("ide.mdAnnotate.save")}
            </button>
          </div>
        </>
      ) : (
        state.kind === "view" && (
          <>
            <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-content">
              {state.annotation.comment}
            </p>
            <div className="mt-3 flex items-center justify-between gap-1 border-t border-edge/60 pt-2">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setEditing(true)}
                  className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
                >
                  <IconPencil size={12} />
                  {t("ide.mdAnnotate.editTitle")}
                </button>
                {state.annotation.status !== "draft" && (
                  <button
                    type="button"
                    onClick={() => {
                      onToggleStatus(state.annotation.id, "draft");
                      onClose();
                    }}
                    className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
                  >
                    <IconRotateClockwise size={12} />
                    {t("ide.mdAnnotate.requeue")}
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  onDelete(state.annotation.id);
                  onClose();
                }}
                title={t("ide.mdAnnotate.resolve")}
                className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] text-danger/80 transition-colors hover:bg-danger/10 hover:text-danger"
              >
                <IconTrash size={12} />
                {t("ide.mdAnnotate.delete")}
              </button>
            </div>
          </>
        )
      )}
    </div>,
    document.body,
  );
}
