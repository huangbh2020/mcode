/**
 * Historical-session picker for referencing prior conversations in the composer
 * (across any provider). Mirrors FileMentionPicker's anchor positioning,
 * debounced search, multi-select checkboxes, and keyboard navigation.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Session } from "@contracts/session";
import { cn } from "@renderer/lib/cn.js";
import { isElectron } from "@renderer/lib/platform.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { api } from "@renderer/lib/api.js";
import { IconLoader2, IconMessages, IconSearch } from "@renderer/lib/icons.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import { formatRelativeTime } from "@renderer/lib/time.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";

export interface SessionReferencePickerProps {
  open: boolean;
  /** Active project id for the default "Current project" scope. */
  projectId: string | null;
  /** Active session id — excluded from candidates to prevent self-reference. */
  currentSessionId: string | null;
  /** Anchor rect (composer box) for fixed upward positioning. */
  anchorRect: DOMRect | null;
  /** Session ids already attached to the composer. */
  excludeSessionIds?: ReadonlyArray<string>;
  onPick: (sessions: Session[]) => void;
  onClose: () => void;
}

const DEBOUNCE_MS = 120;
const LIMIT = 40;
const MAX_SELECTABLE = 5;

export function SessionReferencePicker({
  open,
  projectId,
  currentSessionId,
  anchorRect,
  excludeSessionIds = [],
  onPick,
  onClose,
}: SessionReferencePickerProps) {
  const { t } = useI18n();
  const projects = useSessionStore((s) => s.projects);
  const providers = useSessionStore((s) => s.providers);
  const [scope, setScope] = useState<"project" | "all">("project");
  const [query, setQuery] = useState("");
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const reqIdRef = useRef(0);

  const exclude = useMemo(() => new Set(excludeSessionIds), [excludeSessionIds]);
  const remainingSlots = Math.max(0, MAX_SELECTABLE - exclude.size);
  const projectNameById = useMemo(
    () => new Map(projects.map((p) => [p.id, p.name])),
    [projects],
  );
  const providerNameById = useMemo(
    () => new Map(providers.map((p) => [p.id, p.displayName])),
    [providers],
  );

  useEffect(() => {
    if (open) {
      setSelected(new Set());
      setQuery("");
      setActiveIdx(0);
      setScope(projectId ? "project" : "all");
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open, projectId]);

  useEffect(() => {
    if (open) setActiveIdx(0);
  }, [open, query, scope]);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    const myId = ++reqIdRef.current;
    const timer = window.setTimeout(() => {
      const projectIds = scope === "project" && projectId ? [projectId] : undefined;
      void api.session
        .search({
          query: query.trim(),
          limit: LIMIT,
          projectIds,
          chatOnly: true,
        })
        .then((res) => {
          if (reqIdRef.current !== myId) return;
          const filtered = (res.sessions ?? []).filter(
            (s) => s.id !== currentSessionId && s.kind === "chat",
          );
          setSessions(filtered);
          setActiveIdx(0);
          setLoading(false);
        })
        .catch(() => {
          if (reqIdRef.current !== myId) return;
          setSessions([]);
          setLoading(false);
        });
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [open, scope, projectId, query, currentSessionId]);

  useEffect(() => {
    if (!open) return;
    const root = listRef.current;
    if (!root) return;
    const el = root.querySelector<HTMLElement>(`[data-idx="${activeIdx}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, open, sessions]);

  const toggleSession = useCallback(
    (sess: Session) => {
      if (exclude.has(sess.id)) return;
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(sess.id)) {
          next.delete(sess.id);
        } else if (next.size < remainingSlots) {
          next.add(sess.id);
        }
        return next;
      });
    },
    [exclude, remainingSlots],
  );

  const confirmPick = useCallback(() => {
    const picked = sessions.filter((s) => selected.has(s.id) && !exclude.has(s.id));
    if (picked.length > 0) {
      onPick(picked);
      return;
    }
    const cur = sessions[activeIdx];
    if (cur && !exclude.has(cur.id) && remainingSlots > 0) {
      onPick([cur]);
    }
  }, [sessions, selected, exclude, activeIdx, remainingSlots, onPick]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((i) => Math.min(Math.max(0, sessions.length - 1), i + 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((i) => Math.max(0, i - 1));
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        if (sessions.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        confirmPick();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, sessions, confirmPick, onClose]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (rootRef.current && !rootRef.current.contains(target)) onClose();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, onClose]);

  if (!open || !anchorRect) return null;

  const vv = window.visualViewport;
  const vvTop = vv?.offsetTop ?? 0;
  const vvLeft = vv?.offsetLeft ?? 0;
  const vvWidth = vv?.width ?? window.innerWidth;
  const vvHeight = vv?.height ?? window.innerHeight;
  const margin = 8;
  const availAbove = Math.max(0, anchorRect.top - margin - (vvTop + margin));
  const availBelow = Math.max(0, vvTop + vvHeight - margin - (anchorRect.bottom + margin));
  const placeAbove = availAbove >= 140 || availAbove >= availBelow;
  const maxHeight = Math.max(96, Math.min(288, placeAbove ? availAbove : availBelow));
  const maxViewportWidth = Math.max(200, vvWidth - margin * 2);
  const width = Math.min(Math.max(anchorRect.width, 320), 480, maxViewportWidth);
  const left = Math.min(
    Math.max(vvLeft + margin, anchorRect.left),
    Math.max(vvLeft + margin, vvLeft + vvWidth - width - margin),
  );

  return (
    <div
      ref={rootRef}
      className="fixed z-[70] flex flex-col overflow-hidden rounded-lg border border-edge bg-surface shadow-xl"
      style={{
        left,
        width,
        maxHeight,
        ...(placeAbove
          ? { bottom: Math.max(margin, window.innerHeight - anchorRect.top + margin) }
          : { top: Math.max(vvTop + margin, anchorRect.bottom + margin) }),
      }}
    >
      {/* Search input + confirm button */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-edge px-2 py-1">
        <IconSearch size={12} className="shrink-0 text-content-muted" />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("chat.sessionRef.searchPlaceholder")}
          className="h-6 flex-1 bg-transparent text-[12px] text-content outline-none placeholder:text-content-subtle"
        />
        {selected.size > 0 && (
          <button
            type="button"
            className="shrink-0 rounded bg-accent px-1.5 py-0.5 text-[10px] font-medium text-surface hover:brightness-110"
            onClick={confirmPick}
          >
            {t("chat.sessionRef.addN", { n: selected.size })}
          </button>
        )}
      </div>

      {/* Scope toggle: current project vs all projects */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-edge/60 bg-surface-muted/30 px-2 py-1 text-[11px]">
        <div className="flex items-center gap-1">
          {projectId && (
            <button
              type="button"
              onClick={() => setScope("project")}
              className={cn(
                "rounded px-1.5 py-0.5 transition-colors",
                scope === "project"
                  ? "bg-accent/15 font-medium text-accent"
                  : "text-content-muted hover:text-content",
              )}
            >
              {t("chat.sessionRef.scopeProject")}
            </button>
          )}
          <button
            type="button"
            onClick={() => setScope("all")}
            className={cn(
              "rounded px-1.5 py-0.5 transition-colors",
              scope === "all"
                ? "bg-accent/15 font-medium text-accent"
                : "text-content-muted hover:text-content",
            )}
          >
            {t("chat.sessionRef.scopeAll")}
          </button>
        </div>
        <span className="text-[10px] text-content-subtle">
          {t("chat.sessionRef.limitHint", {
            used: exclude.size + selected.size,
            max: MAX_SELECTABLE,
          })}
        </span>
      </div>

      {/* Session list */}
      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1">
        {loading && sessions.length === 0 ? (
          <div className="flex items-center justify-center gap-1.5 px-3 py-6 text-[12px] text-content-subtle">
            <IconLoader2 size={14} className="animate-spin" />
            {t("chat.sessionRef.searching")}
          </div>
        ) : sessions.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1 px-3 py-6 text-center text-[12px] text-content-subtle">
            <IconMessages size={18} className="opacity-50" />
            <span>{t("chat.sessionRef.empty")}</span>
          </div>
        ) : (
          sessions.map((sess, idx) => {
            const already = exclude.has(sess.id);
            const isSel = selected.has(sess.id);
            const isActive = idx === activeIdx;
            const atLimit = !isSel && !already && selected.size >= remainingSlots;
            const pIcon = getProviderIcon(sess.providerId);
            const PIcon = pIcon.Icon;
            const pName = providerNameById.get(sess.providerId) ?? sess.providerId;
            const projName =
              scope === "all" ? projectNameById.get(sess.projectId) : undefined;
            return (
              <button
                key={sess.id}
                type="button"
                data-idx={idx}
                disabled={already || atLimit}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => toggleSession(sess)}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors",
                  isActive
                    ? "bg-accent/15 text-content ring-1 ring-inset ring-accent/40"
                    : "text-content hover:bg-surface-hover",
                  (already || atLimit) && "opacity-50",
                )}
              >
                <span
                  className={cn(
                    "flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border text-[9px]",
                    isSel || already
                      ? "border-accent bg-accent text-surface"
                      : "border-edge text-transparent",
                  )}
                >
                  ✓
                </span>
                <PIcon size={14} className={cn("shrink-0", pIcon.color)} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{sess.title || "Chat"}</span>
                  <span className="flex items-center gap-1.5 truncate text-[10px] text-content-subtle">
                    <span>{pName}</span>
                    {projName && (
                      <>
                        <span>·</span>
                        <span className="truncate">{projName}</span>
                      </>
                    )}
                    <span>·</span>
                    <span className="shrink-0">{formatRelativeTime(sess.updatedAt)}</span>
                  </span>
                </span>
                {already && (
                  <span className="shrink-0 text-[10px] text-content-subtle">
                    {t("chat.mention.added")}
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>

      {isElectron && (
        <div className="flex items-center justify-between border-t border-edge px-2.5 py-1 text-[10px] text-content-subtle">
          <span>
            <kbd className="rounded border border-edge px-1">↑</kbd>
            <kbd className="ml-0.5 rounded border border-edge px-1">↓</kbd>{" "}
            {t("chat.kbd.navigate")}{" "}
            <kbd className="ml-1 rounded border border-edge px-1">↵</kbd>{" "}
            {t("chat.mention.confirm")}
          </span>
          <span>{t("chat.sessionRef.count", { n: sessions.length })}</span>
        </div>
      )}
    </div>
  );
}
