/**
 * QuickReplyBar — quick-reply trigger + in-place phrase manager.
 *
 * Supports two display modes (persisted under `ui.quickReplies.displayMode`):
 *   - "composer" (default, Scheme B1): compact pill occupying the composer's
 *     top-right `-top-2.5 right-4 z-10` slot (mutually exclusive with
 *     `ComposerSpeedBadge`). Zero extra vertical height in the message stream;
 *     clicking opens an upward popover listing pinned phrases + a "Manage"
 *     view for full CRUD / drag reorder. Holding `Alt` on desktop previews
 *     pinned shortcuts `1–5` without stealing focus.
 *   - "inline": legacy stream-tail row docked inside LegendList's
 *     `ListFooterComponent` right below the last assistant message.
 *
 * Interaction contract:
 *   - "send" items send immediately ONLY when the composer is empty; if the
 *     composer already has a draft/tags/images, or the user holds Shift while
 *     clicking, the item degrades safely to inserting at the caret.
 *   - "insert" items fill/insert into the composer and focus it (supporting
 *     an optional `{cursor}` placeholder).
 *   - Desktop keyboard users can trigger pinned items 1–5 via `Alt+1`..`Alt+5`
 *     (`Alt+Shift+1..5` to force insert); holding `Alt` softly illuminates the
 *     keycap numbers on the pills (or opens a transient preview in B1 mode).
 */
import { useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { Popover } from "@base-ui/react/popover";
import type { QuickReplyAction, QuickReplyItem } from "@contracts/ipc";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { isElectron } from "@renderer/lib/platform.js";
import { useMobileBackHandler } from "@renderer/hooks/useMobileBackStack.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import {
  MAX_INLINE_QUICK_REPLIES,
  MAX_SHORTCUT_QUICK_REPLIES,
  createQuickReplyId,
  quickReplyDisplayLabel,
  resolveQuickReplies,
} from "@renderer/lib/quickReplies.js";
import {
  IconAdjustmentsHorizontal,
  IconBolt,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconDots,
  IconEdit,
  IconGripVertical,
  IconPencil,
  IconPin,
  IconPinFilled,
  IconPlus,
  IconRotateClockwise,
  IconSend2,
  IconTrash,
  IconX,
} from "@renderer/lib/icons.js";

export interface QuickReplyBarProps {
  /** Layout variant: "composer" (Scheme B1 top-right pill) or "inline" (stream-tail row). */
  variant?: "inline" | "composer";
  /** Whether this ChatPane is the currently focused/active session (gates Alt+1..5). */
  isActive: boolean;
  /** Whether the composer already contains typed text, tags, or images. */
  composerHasContent: boolean;
  /** Invoked when a quick reply is selected. `forceInsert` is true on Shift+click / Alt+Shift+N. */
  onPick: (item: QuickReplyItem, forceInsert: boolean) => void;
}

interface DraftForm {
  id: string | null; // null = creating new
  text: string;
  label: string;
  action: QuickReplyAction;
  pinned: boolean;
}

export function QuickReplyBar({
  variant = "inline",
  isActive,
  composerHasContent,
  onPick,
}: QuickReplyBarProps) {
  const isComposerVariant = variant === "composer";
  const { t } = useI18n();
  const locale = useSessionStore((s) => s.locale);
  const config = useSessionStore((s) => s.quickRepliesConfig);
  const setConfig = useSessionStore((s) => s.setQuickRepliesConfig);

  const [popoverOpen, setPopoverOpen] = useState(false);
  const [popoverView, setPopoverView] = useState<"pick" | "manage">(
    isComposerVariant ? "pick" : "manage",
  );
  const [altHeld, setAltHeld] = useState(false);
  const [form, setForm] = useState<DraftForm | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [pickingId, setPickingId] = useState<string | null>(null);

  const popupRef = useRef<HTMLDivElement>(null);
  const textInputRef = useRef<HTMLTextAreaElement>(null);
  const pickLockTimerRef = useRef<number | null>(null);
  useSuppressBrowserView(popoverOpen, popupRef);

  const items = useMemo(() => resolveQuickReplies(config, locale), [config, locale]);
  const pinnedItems = useMemo(
    () => items.filter((item) => item.pinned).slice(0, MAX_INLINE_QUICK_REPLIES),
    [items],
  );
  const isCustomized = config.items !== null;

  // Keep popover view synchronized if display mode switches while mounted.
  useEffect(() => {
    setPopoverView(isComposerVariant ? "pick" : "manage");
    setPopoverOpen(false);
    setForm(null);
    setDraggedId(null);
    setDragOverId(null);
  }, [isComposerVariant]);

  // Cleanup debounce timer on unmount.
  useEffect(() => {
    return () => {
      if (pickLockTimerRef.current !== null) {
        window.clearTimeout(pickLockTimerRef.current);
      }
    };
  }, []);

  // Auto-focus the text field when opening the inline add/edit form.
  useEffect(() => {
    if (!form) return;
    const raf = requestAnimationFrame(() => {
      textInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [form?.id, form !== null]);

  // Reset transient editing state when the popover closes.
  const handlePopoverOpenChange = (next: boolean) => {
    setPopoverOpen(next);
    if (!next) {
      setPopoverView(isComposerVariant ? "pick" : "manage");
      setForm(null);
      setDraggedId(null);
      setDragOverId(null);
    }
  };

  useMobileBackHandler(popoverOpen, () => handlePopoverOpenChange(false));

  // Safe pick wrapper with brief double-click guard for direct sends.
  const triggerPick = (item: QuickReplyItem, forceInsert: boolean) => {
    const willSend = item.action === "send" && !forceInsert && !composerHasContent;
    if (willSend) {
      if (pickingId !== null) return;
      setPickingId(item.id);
      if (pickLockTimerRef.current !== null) {
        window.clearTimeout(pickLockTimerRef.current);
      }
      pickLockTimerRef.current = window.setTimeout(() => {
        setPickingId(null);
        pickLockTimerRef.current = null;
      }, 400);
    }
    onPick(item, forceInsert);
  };

  // Desktop keyboard shortcuts: Alt+1..5 (Alt+Shift+1..5 forces insert) +
  // holding Alt reveals keycap numbers on the inline pills.
  const onPickRef = useRef(triggerPick);
  onPickRef.current = triggerPick;
  const pinnedRef = useRef(pinnedItems);
  pinnedRef.current = pinnedItems;

  useEffect(() => {
    if (!isActive || !isElectron || popoverOpen) {
      setAltHeld(false);
      return;
    }
    const isChatContext = (): boolean => {
      if (document.querySelector('[role="dialog"]')) return false;
      const active = document.activeElement as HTMLElement | null;
      if (!active || active === document.body) return true;
      if (active.closest("[data-chat-root]")) return true;
      const tag = active.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || active.isContentEditable) return false;
      return true;
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Alt" && !e.ctrlKey && !e.metaKey) {
        if (isChatContext() && pinnedRef.current.length > 0) setAltHeld(true);
        return;
      }
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      const match = /^Digit([1-5])$/.exec(e.code);
      if (!match) return;
      const idx = Number(match[1]) - 1;
      if (idx < 0 || idx >= MAX_SHORTCUT_QUICK_REPLIES) return;
      const target = pinnedRef.current[idx];
      if (!target) return;
      if (!isChatContext()) return;
      e.preventDefault();
      e.stopPropagation();
      setAltHeld(false);
      onPickRef.current(target, e.shiftKey);
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Alt") setAltHeld(false);
    };
    const handleBlur = () => setAltHeld(false);

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
      window.removeEventListener("blur", handleBlur);
    };
  }, [isActive, popoverOpen]);

  // ── CRUD helpers (materialize defaults on first edit) ──
  const commitItems = (nextItems: QuickReplyItem[]) => {
    setConfig({ ...config, items: nextItems });
  };

  const handleTogglePin = (id: string) => {
    commitItems(
      items.map((item) => (item.id === id ? { ...item, pinned: !item.pinned } : item)),
    );
  };

  const handleToggleAction = (id: string) => {
    commitItems(
      items.map((item) =>
        item.id === id
          ? { ...item, action: item.action === "send" ? "insert" : "send" }
          : item,
      ),
    );
  };

  const handleDelete = (id: string) => {
    commitItems(items.filter((item) => item.id !== id));
    if (form?.id === id) setForm(null);
  };

  const handleResetDefaults = () => {
    setConfig({ ...config, items: null });
    setForm(null);
  };

  const handleStartAdd = () => {
    setForm({
      id: null,
      text: "",
      label: "",
      action: "send",
      pinned: pinnedItems.length < MAX_INLINE_QUICK_REPLIES,
    });
  };

  const handleStartEdit = (item: QuickReplyItem) => {
    setForm({
      id: item.id,
      text: item.text,
      label: item.label ?? "",
      action: item.action,
      pinned: item.pinned,
    });
  };

  const handleSaveForm = () => {
    if (!form) return;
    const text = form.text.trim();
    if (!text) return;
    const label = form.label.trim() || undefined;
    if (form.id === null) {
      const next: QuickReplyItem = {
        id: createQuickReplyId(),
        text,
        ...(label ? { label } : {}),
        action: form.action,
        pinned: form.pinned,
      };
      commitItems([...items, next]);
    } else {
      commitItems(
        items.map((item) =>
          item.id === form.id
            ? {
                ...item,
                text,
                ...(label ? { label } : { label: undefined }),
                action: form.action,
                pinned: form.pinned,
              }
            : item,
        ),
      );
    }
    setForm(null);
  };

  const handleReorder = (targetId: string) => {
    if (!draggedId || draggedId === targetId) return;
    const fromIdx = items.findIndex((i) => i.id === draggedId);
    const toIdx = items.findIndex((i) => i.id === targetId);
    if (fromIdx === -1 || toIdx === -1) return;
    const next = [...items];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    commitItems(next);
  };

  const handleMoveStep = (id: string, delta: -1 | 1) => {
    const idx = items.findIndex((i) => i.id === id);
    const target = idx + delta;
    if (idx === -1 || target < 0 || target >= items.length) return;
    const next = [...items];
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved);
    commitItems(next);
  };

  const buildTooltip = (item: QuickReplyItem, shortcutIdx: number | null): string => {
    const label = quickReplyDisplayLabel(item);
    const preview =
      label !== item.text ? `${item.text}\n` : "";
    const shortcutSuffix =
      isElectron && shortcutIdx !== null
        ? ` · Alt+${shortcutIdx + 1}`
        : "";
    if (item.action === "send" && composerHasContent) {
      return `${preview}${t("chatStream.quickReply.tipInsertHasDraft")}${shortcutSuffix}`;
    }
    if (item.action === "send") {
      return `${preview}${t("chatStream.quickReply.tipSend")}${shortcutSuffix}`;
    }
    return `${preview}${t("chatStream.quickReply.tipInsert")}${shortcutSuffix}`;
  };

  const handlePillClick = (item: QuickReplyItem, e: MouseEvent<HTMLButtonElement>) => {
    triggerPick(item, e.shiftKey);
  };

  const renderPopoverContent = () => {
    const isManageView = !isComposerVariant || popoverView === "manage";
    const hasUnpinned = items.length > pinnedItems.length;

    return (
      <>
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-edge/70 bg-surface-card/50 px-3 py-2">
          <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-content">
            {isComposerVariant && (
              <IconBolt size={12.5} className="shrink-0 text-accent" />
            )}
            <span>{t("chatStream.quickReply.title")}</span>
          </span>
          <div className="flex items-center gap-1">
            {isManageView && isCustomized && (
              <button
                type="button"
                onClick={handleResetDefaults}
                title={t("chatStream.quickReply.resetDefaults")}
                className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
              >
                <IconRotateClockwise size={12} />
                <span>{t("chatStream.quickReply.reset")}</span>
              </button>
            )}
            {isManageView && (
              <button
                type="button"
                onClick={handleStartAdd}
                className="inline-flex h-6 items-center gap-1 rounded-md bg-accent/12 px-2 text-[11px] font-medium text-accent transition-colors hover:bg-accent/20"
              >
                <IconPlus size={12} />
                <span>{t("chatStream.quickReply.add")}</span>
              </button>
            )}
            {isComposerVariant && (
              <button
                type="button"
                onClick={() => {
                  setForm(null);
                  setDraggedId(null);
                  setDragOverId(null);
                  setPopoverView((cur) => (cur === "manage" ? "pick" : "manage"));
                }}
                className={cn(
                  "inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium transition-colors",
                  isManageView
                    ? "bg-surface-hover text-content"
                    : "text-content-subtle hover:bg-surface-hover hover:text-content",
                )}
              >
                {isManageView ? (
                  <span>{t("chatStream.quickReply.done")}</span>
                ) : (
                  <>
                    <IconAdjustmentsHorizontal size={12} />
                    <span>{t("chatStream.quickReply.manage")}</span>
                  </>
                )}
              </button>
            )}
            {isComposerVariant && (
              <button
                type="button"
                onClick={() => handlePopoverOpenChange(false)}
                title={t("common.close")}
                aria-label={t("common.close")}
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
              >
                <IconX size={13} />
              </button>
            )}
          </div>
        </div>

        {/* Inline Add / Edit Form (manage view only) */}
        {isManageView && form && (
          <div className="max-h-[45dvh] shrink-0 space-y-2 overflow-y-auto overscroll-contain border-b border-edge/70 bg-surface-card/60 p-2.5">
            <textarea
              ref={textInputRef}
              rows={2}
              maxLength={500}
              value={form.text}
              onChange={(e) => setForm({ ...form, text: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleSaveForm();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setForm(null);
                }
              }}
              placeholder={t("chatStream.quickReply.textPlaceholder")}
              className="w-full resize-none rounded-lg border border-edge bg-surface px-2.5 py-1.5 text-[12px] leading-relaxed text-content outline-none placeholder:text-content-subtle focus:border-accent/60"
            />
            <input
              type="text"
              maxLength={60}
              value={form.label}
              onChange={(e) => setForm({ ...form, label: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleSaveForm();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setForm(null);
                }
              }}
              placeholder={t("chatStream.quickReply.labelPlaceholder")}
              className="w-full rounded-lg border border-edge bg-surface px-2.5 py-1 text-[11.5px] text-content outline-none placeholder:text-content-subtle focus:border-accent/60"
            />
            <div className="flex items-center justify-between gap-2 pt-0.5">
              {/* Action mode toggle */}
              <div className="inline-flex rounded-lg border border-edge bg-surface p-0.5">
                <button
                  type="button"
                  onClick={() => setForm({ ...form, action: "send" })}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                    form.action === "send"
                      ? "bg-accent/15 text-accent"
                      : "text-content-subtle hover:text-content",
                  )}
                >
                  <IconSend2 size={11} />
                  <span>{t("chatStream.quickReply.modeSend")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setForm({ ...form, action: "insert" })}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                    form.action === "insert"
                      ? "bg-accent/15 text-accent"
                      : "text-content-subtle hover:text-content",
                  )}
                >
                  <IconPencil size={11} />
                  <span>{t("chatStream.quickReply.modeInsert")}</span>
                </button>
              </div>

              {/* Pin toggle + Save / Cancel */}
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setForm({ ...form, pinned: !form.pinned })}
                  title={t("chatStream.quickReply.pinToggle")}
                  className={cn(
                    "inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors",
                    form.pinned
                      ? "bg-accent/15 text-accent"
                      : "text-content-subtle hover:bg-surface-hover hover:text-content",
                  )}
                >
                  {form.pinned ? <IconPinFilled size={12} /> : <IconPin size={12} />}
                </button>
                <button
                  type="button"
                  onClick={() => setForm(null)}
                  title={t("common.cancel")}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
                >
                  <IconX size={13} />
                </button>
                <button
                  type="button"
                  disabled={!form.text.trim()}
                  onClick={handleSaveForm}
                  title={t("common.save")}
                  className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2 text-[11px] font-medium text-surface transition-opacity hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <IconCheck size={12} />
                  <span>{t("common.save")}</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Body: quick-pick list (B1 default) or full management list */}
        {!isManageView ? (
          <div className="min-h-0 max-h-[300px] flex-1 overflow-y-auto overscroll-contain p-1.5">
            {pinnedItems.length === 0 ? (
              <div className="space-y-1.5 px-3 py-6 text-center">
                <div className="text-[12px] font-medium text-content-muted">
                  {t("chatStream.quickReply.noPinned")}
                </div>
                <div className="text-[11px] text-content-subtle">
                  {t("chatStream.quickReply.noPinnedHint")}
                </div>
              </div>
            ) : (
              <div className="space-y-0.5">
                {pinnedItems.map((item, idx) => {
                  const willSend = item.action === "send" && !composerHasContent;
                  const shortcutIdx = idx < MAX_SHORTCUT_QUICK_REPLIES ? idx : null;
                  const disabled = pickingId !== null && willSend;
                  const displayLabel = quickReplyDisplayLabel(item);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      disabled={disabled}
                      onClick={(e) => {
                        triggerPick(item, e.shiftKey);
                        handlePopoverOpenChange(false);
                      }}
                      title={buildTooltip(item, shortcutIdx)}
                      className={cn(
                        "group flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-surface-hover/80 active:scale-[0.99] disabled:cursor-wait disabled:opacity-60",
                        isElectron ? "py-1.5" : "min-h-[40px] py-2",
                      )}
                    >
                      {willSend ? (
                        <IconSend2
                          size={12}
                          className="shrink-0 text-content-subtle transition-colors group-hover:text-accent"
                        />
                      ) : (
                        <IconPencil
                          size={12}
                          className="shrink-0 text-content-subtle transition-colors group-hover:text-accent"
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12px] font-medium text-content">
                          {displayLabel}
                        </div>
                        {item.label?.trim() && item.label.trim() !== item.text && (
                          <div className="truncate text-[10.5px] text-content-subtle">
                            {item.text}
                          </div>
                        )}
                      </div>
                      {isElectron && shortcutIdx !== null && (
                        <kbd className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded border border-edge/80 bg-surface-muted/70 px-1 font-mono text-[10px] leading-none text-content-subtle">
                          {shortcutIdx + 1}
                        </kbd>
                      )}
                      <span
                        className={cn(
                          "inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium",
                          willSend
                            ? "bg-accent/12 text-accent-strong"
                            : "bg-surface-muted text-content-muted",
                        )}
                      >
                        {willSend
                          ? t("chatStream.quickReply.badgeSend")
                          : t("chatStream.quickReply.badgeInsert")}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div className="min-h-0 max-h-[300px] flex-1 overflow-y-auto overscroll-contain p-1.5">
            {items.length === 0 ? (
              <div className="py-6 text-center text-[12px] text-content-subtle">
                {t("chatStream.quickReply.empty")}
              </div>
            ) : (
              <div className="space-y-0.5">
                {items.map((item, itemIdx) => {
                  const isDragging = draggedId === item.id;
                  const isDragOver = dragOverId === item.id && draggedId !== item.id;
                  return (
                    <div
                      key={item.id}
                      draggable={isElectron}
                      onDragStart={(e: DragEvent<HTMLDivElement>) => {
                        setDraggedId(item.id);
                        e.dataTransfer.effectAllowed = "move";
                        try {
                          e.dataTransfer.setData("text/plain", item.id);
                        } catch {
                          /* noop */
                        }
                      }}
                      onDragOver={(e: DragEvent<HTMLDivElement>) => {
                        e.preventDefault();
                        if (draggedId && draggedId !== item.id) {
                          setDragOverId(item.id);
                        }
                      }}
                      onDragLeave={(e: DragEvent<HTMLDivElement>) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                          setDragOverId((cur) => (cur === item.id ? null : cur));
                        }
                      }}
                      onDrop={(e: DragEvent<HTMLDivElement>) => {
                        e.preventDefault();
                        handleReorder(item.id);
                      }}
                      onDragEnd={() => {
                        setDraggedId(null);
                        setDragOverId(null);
                      }}
                      className={cn(
                        "group flex items-center gap-1 rounded-lg px-1.5 transition-colors hover:bg-surface-hover/80",
                        isElectron ? "py-1.5" : "min-h-[40px] py-2",
                        isDragging && "opacity-40",
                        isDragOver && "bg-accent/8 ring-1 ring-accent/60",
                      )}
                    >
                      {isElectron ? (
                        <IconGripVertical
                          size={12}
                          className="shrink-0 cursor-grab text-content-subtle opacity-35 group-hover:opacity-75"
                        />
                      ) : (
                        <div className="flex shrink-0 flex-col">
                          <button
                            type="button"
                            disabled={itemIdx === 0}
                            onClick={() => handleMoveStep(item.id, -1)}
                            title={t("chatStream.quickReply.moveUp")}
                            aria-label={t("chatStream.quickReply.moveUp")}
                            className="flex h-4 w-5 items-center justify-center rounded text-content-subtle active:bg-surface-hover disabled:opacity-25"
                          >
                            <IconChevronUp size={11} />
                          </button>
                          <button
                            type="button"
                            disabled={itemIdx === items.length - 1}
                            onClick={() => handleMoveStep(item.id, 1)}
                            title={t("chatStream.quickReply.moveDown")}
                            aria-label={t("chatStream.quickReply.moveDown")}
                            className="flex h-4 w-5 items-center justify-center rounded text-content-subtle active:bg-surface-hover disabled:opacity-25"
                          >
                            <IconChevronDown size={11} />
                          </button>
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          triggerPick(item, e.shiftKey);
                          handlePopoverOpenChange(false);
                        }}
                        title={item.text}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="truncate text-[12px] font-medium text-content">
                          {quickReplyDisplayLabel(item)}
                        </div>
                        {item.label?.trim() && item.label.trim() !== item.text && (
                          <div className="truncate text-[10.5px] text-content-subtle">
                            {item.text}
                          </div>
                        )}
                      </button>

                      {/* Quick-toggle action badge */}
                      <button
                        type="button"
                        onClick={() => handleToggleAction(item.id)}
                        title={t("chatStream.quickReply.toggleActionTip")}
                        className={cn(
                          "inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                          item.action === "send"
                            ? "bg-accent/12 text-accent-strong hover:bg-accent/20"
                            : "bg-surface-muted text-content-muted hover:bg-edge/60 hover:text-content",
                        )}
                      >
                        {item.action === "send" ? (
                          <>
                            <IconSend2 size={10} />
                            <span>{t("chatStream.quickReply.badgeSend")}</span>
                          </>
                        ) : (
                          <>
                            <IconPencil size={10} />
                            <span>{t("chatStream.quickReply.badgeInsert")}</span>
                          </>
                        )}
                      </button>

                      {/* Pin / Edit / Delete */}
                      <button
                        type="button"
                        onClick={() => handleTogglePin(item.id)}
                        title={t("chatStream.quickReply.pinToggle")}
                        className={cn(
                          "inline-flex shrink-0 items-center justify-center rounded-md transition-colors",
                          isElectron ? "h-6 w-6" : "h-7 w-7",
                          item.pinned
                            ? "text-accent hover:bg-accent/12"
                            : "text-content-subtle opacity-50 hover:bg-surface-muted hover:text-content hover:opacity-100",
                        )}
                      >
                        {item.pinned ? <IconPinFilled size={12} /> : <IconPin size={12} />}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleStartEdit(item)}
                        title={t("common.edit")}
                        className={cn(
                          "inline-flex shrink-0 items-center justify-center rounded-md text-content-subtle transition-all hover:bg-surface-muted hover:text-content focus:opacity-100",
                          isElectron
                            ? "h-6 w-6 opacity-0 group-hover:opacity-100"
                            : "h-7 w-7 opacity-80 active:bg-surface-hover",
                        )}
                      >
                        <IconEdit size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDelete(item.id)}
                        title={t("common.delete")}
                        className={cn(
                          "inline-flex shrink-0 items-center justify-center rounded-md text-content-subtle transition-all hover:bg-danger/15 hover:text-danger focus:opacity-100",
                          isElectron
                            ? "h-6 w-6 opacity-0 group-hover:opacity-100"
                            : "h-7 w-7 opacity-80 active:bg-danger/15",
                        )}
                      >
                        <IconTrash size={12} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Footer hint */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-edge/60 bg-surface-card/40 px-3 py-1.5 text-[10.5px] text-content-subtle">
          <span className="min-w-0 truncate">
            {isElectron
              ? t("chatStream.quickReply.footerHint")
              : t("chatStream.quickReply.footerHintMobile")}
          </span>
          {!isManageView && hasUnpinned && (
            <button
              type="button"
              onClick={() => setPopoverView("manage")}
              className="shrink-0 font-medium text-accent-strong transition-opacity hover:opacity-80"
            >
              {t("chatStream.quickReply.manageAllCount", { n: items.length })}
            </button>
          )}
        </div>
      </>
    );
  };

  // ── Scheme B1: compact pill occupying Composer's top-right badge slot ──
  if (isComposerVariant) {
    const showAltPreview = isElectron && altHeld && !popoverOpen && pinnedItems.length > 0;
    return (
      <div
        className={cn(
          "pointer-events-auto absolute z-10",
          isElectron ? "-top-2.5 right-4" : "-top-3 right-3",
        )}
        data-testid="quick-reply-bar"
      >
        {/* Lightweight non-blocking shortcut preview while holding Alt */}
        {showAltPreview && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute bottom-[calc(100%+6px)] right-0 z-40 w-[268px] max-w-[calc(100vw-24px)] overflow-hidden rounded-xl border border-edge bg-surface/95 shadow-xl backdrop-blur-md"
          >
            <div className="space-y-0.5 p-1.5">
              {pinnedItems.slice(0, MAX_SHORTCUT_QUICK_REPLIES).map((item, idx) => {
                const willSend = item.action === "send" && !composerHasContent;
                return (
                  <div
                    key={item.id}
                    className="flex items-center gap-2 rounded-lg px-2 py-1 text-[11.5px]"
                  >
                    <kbd className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded border border-accent/40 bg-accent/12 px-1 font-mono text-[10px] font-medium leading-none text-accent-strong">
                      {idx + 1}
                    </kbd>
                    {willSend ? (
                      <IconSend2 size={11} className="shrink-0 text-accent/80" />
                    ) : (
                      <IconPencil size={11} className="shrink-0 text-content-subtle" />
                    )}
                    <span className="min-w-0 flex-1 truncate text-content">
                      {quickReplyDisplayLabel(item)}
                    </span>
                  </div>
                );
              })}
            </div>
            <div className="border-t border-edge/60 bg-surface-card/45 px-2.5 py-1 text-[10px] text-content-subtle">
              {t("chatStream.quickReply.altPreviewHint")}
            </div>
          </div>
        )}

        <Popover.Root open={popoverOpen} onOpenChange={handlePopoverOpenChange}>
          <Popover.Trigger
            render={
              <button
                type="button"
                title={isElectron ? t("chatStream.quickReply.pillTitle") : t("chatStream.quickReply.title")}
                aria-label={t("chatStream.quickReply.title")}
              />
            }
            className={cn(
              "inline-flex cursor-pointer select-none items-center justify-center gap-1 rounded-full border bg-surface text-[11px] font-medium shadow-sm transition-all duration-150 active:scale-[0.97]",
              isElectron ? "h-[22px] px-2.5" : "h-[26px] px-2",
              popoverOpen || altHeld
                ? "border-accent/60 text-accent-strong"
                : "border-edge text-content-muted hover:border-accent/50 hover:text-accent-strong",
            )}
          >
            <IconBolt size={11} className="shrink-0" />
            <span>{t("chatStream.quickReply.title")}</span>
            {isElectron && (
              <IconChevronUp
                size={10}
                className={cn(
                  "shrink-0 opacity-70 transition-transform duration-150",
                  popoverOpen && "rotate-180",
                )}
              />
            )}
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner
              side="top"
              align="end"
              sideOffset={8}
              collisionPadding={{ top: 12, right: 8, bottom: 12, left: 8 }}
              className="z-50"
            >
              <Popover.Popup
                ref={popupRef}
                className={cn(
                  "z-50 flex max-h-[min(var(--available-height,calc(100dvh-24px)),calc(100dvh-env(safe-area-inset-top,0px)-24px))] w-[348px] max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-xl border border-edge bg-surface shadow-2xl",
                  "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
                  "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
                  "transition-[transform,opacity] duration-100",
                )}
              >
                {renderPopoverContent()}
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </div>
    );
  }

  // ── Legacy inline mode: stream-tail full row of pinned pills ──
  return (
    <div
      className="quick-reply-bar px-[var(--chat-gutter)] pb-2.5 pt-2"
      data-testid="quick-reply-bar"
    >
      <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-1.5">
        {pinnedItems.map((item, idx) => {
          const willSend = item.action === "send" && !composerHasContent;
          const shortcutIdx = idx < MAX_SHORTCUT_QUICK_REPLIES ? idx : null;
          const disabled = pickingId !== null && willSend;
          return (
            <button
              key={item.id}
              type="button"
              disabled={disabled}
              onClick={(e) => handlePillClick(item, e)}
              title={buildTooltip(item, shortcutIdx)}
              className={cn(
                "sk-quick-pill group inline-flex max-w-full cursor-pointer select-none items-center gap-1.5 rounded-full border px-2.5 text-[12px] leading-none transition-all duration-150",
                isElectron ? "h-7" : "min-h-[32px] py-1",
                "border-edge/70 bg-surface-card/70 text-content-muted",
                "hover:border-accent/45 hover:bg-accent/8 hover:text-content active:scale-[0.97]",
                "disabled:cursor-wait disabled:opacity-60",
              )}
            >
              {willSend ? (
                <IconSend2
                  size={11}
                  className="shrink-0 opacity-50 transition-colors group-hover:text-accent group-hover:opacity-95"
                />
              ) : (
                <IconPencil
                  size={11}
                  className="shrink-0 opacity-50 transition-colors group-hover:text-accent group-hover:opacity-95"
                />
              )}
              <span className="max-w-[220px] truncate">{quickReplyDisplayLabel(item)}</span>
              {altHeld && shortcutIdx !== null && (
                <kbd className="ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded border border-accent/35 bg-accent/12 px-1 font-mono text-[10px] font-medium leading-none text-accent-strong">
                  {shortcutIdx + 1}
                </kbd>
              )}
            </button>
          );
        })}

        {/* In-place phrase library & editor popover */}
        <Popover.Root open={popoverOpen} onOpenChange={handlePopoverOpenChange}>
          <Popover.Trigger
            render={
              <button
                type="button"
                title={t("chatStream.quickReply.manageTitle")}
                aria-label={t("chatStream.quickReply.manageTitle")}
              />
            }
            className={cn(
              "inline-flex h-7 cursor-pointer select-none items-center justify-center gap-1 rounded-full border transition-all duration-150 active:scale-[0.97]",
              "border-edge/50 bg-surface-card/45 text-content-subtle hover:border-edge hover:bg-surface-hover hover:text-content",
              pinnedItems.length > 0 ? "w-7" : "px-2.5 text-[12px]",
            )}
          >
            {pinnedItems.length > 0 ? (
              <IconDots size={13} />
            ) : (
              <>
                <IconPlus size={12} />
                <span>{t("chatStream.quickReply.title")}</span>
              </>
            )}
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner
              side="top"
              align="start"
              sideOffset={6}
              collisionPadding={{ top: 12, right: 8, bottom: 12, left: 8 }}
              className="z-50"
            >
              <Popover.Popup
                ref={popupRef}
                className={cn(
                  "z-50 flex max-h-[min(var(--available-height,calc(100dvh-24px)),calc(100dvh-env(safe-area-inset-top,0px)-24px))] w-[356px] max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-xl border border-edge bg-surface shadow-2xl",
                  "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
                  "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
                  "transition-[transform,opacity] duration-100",
                )}
              >
                {renderPopoverContent()}
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </div>
    </div>
  );
}
