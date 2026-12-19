/**
 * QuickReplyBar — stream-tail quick-reply strip + in-place phrase manager.
 *
 * Docked inside LegendList's `ListFooterComponent` right below the last
 * assistant message when the turn is idle and no decision card owns the
 * composer. Keeping it at the tail of the stream:
 *   - minimizes eye/pointer travel right after reading the model's question,
 *   - avoids competing with the composer-top ActivityCluster tray,
 *   - naturally disappears the moment the user sends a message or a turn runs.
 *
 * Interaction contract:
 *   - "send" items send immediately ONLY when the composer is empty; if the
 *     composer already has a draft/tags/images, or the user holds Shift while
 *     clicking, the item degrades safely to inserting at the caret.
 *   - "insert" items fill/insert into the composer and focus it (supporting
 *     an optional `{cursor}` placeholder).
 *   - Desktop keyboard users can trigger pinned items 1–5 via `Alt+1`..`Alt+5`
 *     (`Alt+Shift+1..5` to force insert); holding `Alt` softly illuminates the
 *     keycap numbers on the pills.
 */
import { useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { Popover } from "@base-ui/react/popover";
import type { QuickReplyAction, QuickReplyItem } from "@contracts/ipc";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { isElectron } from "@renderer/lib/platform.js";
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
  IconCheck,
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
  isActive,
  composerHasContent,
  onPick,
}: QuickReplyBarProps) {
  const { t } = useI18n();
  const locale = useSessionStore((s) => s.locale);
  const config = useSessionStore((s) => s.quickRepliesConfig);
  const setConfig = useSessionStore((s) => s.setQuickRepliesConfig);

  const [popoverOpen, setPopoverOpen] = useState(false);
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
      setForm(null);
      setDraggedId(null);
      setDragOverId(null);
    }
  };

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
                "sk-quick-pill group inline-flex h-7 max-w-full cursor-pointer select-none items-center gap-1.5 rounded-full border px-2.5 text-[12px] leading-none transition-all duration-150",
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
                <kbd className="ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded border border-accent/35 bg-accent/12 px-1 font-mono text-[10px] font-medium leading-none text-accent">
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
                {/* Header */}
                <div className="flex shrink-0 items-center justify-between border-b border-edge/70 px-3 py-2">
                  <span className="text-[12px] font-semibold text-content">
                    {t("chatStream.quickReply.title")}
                  </span>
                  <div className="flex items-center gap-1">
                    {isCustomized && (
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
                    <button
                      type="button"
                      onClick={handleStartAdd}
                      className="inline-flex h-6 items-center gap-1 rounded-md bg-accent/12 px-2 text-[11px] font-medium text-accent transition-colors hover:bg-accent/20"
                    >
                      <IconPlus size={12} />
                      <span>{t("chatStream.quickReply.add")}</span>
                    </button>
                  </div>
                </div>

                {/* Inline Add / Edit Form */}
                {form && (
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

                {/* Phrase list */}
                <div className="min-h-0 max-h-[300px] flex-1 overflow-y-auto overscroll-contain p-1.5">
                  {items.length === 0 ? (
                    <div className="py-6 text-center text-[12px] text-content-subtle">
                      {t("chatStream.quickReply.empty")}
                    </div>
                  ) : (
                    <div className="space-y-0.5">
                      {items.map((item) => {
                        const isDragging = draggedId === item.id;
                        const isDragOver = dragOverId === item.id && draggedId !== item.id;
                        return (
                          <div
                            key={item.id}
                            draggable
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
                              "group flex items-center gap-1 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-surface-hover/80",
                              isDragging && "opacity-40",
                              isDragOver && "ring-1 ring-accent/60 bg-accent/8",
                            )}
                          >
                            <IconGripVertical
                              size={12}
                              className="shrink-0 cursor-grab text-content-subtle opacity-35 group-hover:opacity-75"
                            />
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
                                  ? "bg-accent/12 text-accent hover:bg-accent/20"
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
                                "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors",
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
                              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-content-subtle opacity-0 transition-all hover:bg-surface-muted hover:text-content group-hover:opacity-100 focus:opacity-100"
                            >
                              <IconEdit size={12} />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDelete(item.id)}
                              title={t("common.delete")}
                              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-content-subtle opacity-0 transition-all hover:bg-danger/15 hover:text-danger group-hover:opacity-100 focus:opacity-100"
                            >
                              <IconTrash size={12} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Footer hint */}
                <div className="shrink-0 border-t border-edge/60 bg-surface-card/40 px-3 py-1.5 text-[10.5px] text-content-subtle">
                  {t("chatStream.quickReply.footerHint")}
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </div>
    </div>
  );
}
