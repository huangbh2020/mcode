/**
 * Project-file picker for composer @-mentions and the "add context" button.
 *
 * Anchored above the composer (fixed position from an anchor rect). Loads
 * candidates via `api.file.search` with a debounced query. Keyboard:
 * ↑↓ move, Enter/Tab confirm, Esc close.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { isElectron } from "@renderer/lib/platform.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { api } from "@renderer/lib/api.js";
import { IconDatabase, IconLoader2, IconPaperclip, IconPuzzle, IconSearch, IconUpload } from "@renderer/lib/icons.js";
import { FileTypeIcon } from "@renderer/lib/fileIcon.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import type {
  FileSearchEntry,
  LocalizedText,
  PluginMentionCandidate,
  PluginMentionDescriptor,
} from "@contracts/ipc";

export type FileMentionPickerMode = "mention" | "attach";

function resolveLoc(text: LocalizedText | undefined, locale: "zh" | "en"): string {
  if (!text) return "";
  if (typeof text === "string") return text;
  return locale === "en" ? text.en : text.zh;
}

function badgeToneClass(tone: "neutral" | "info" | "success" | "warning" | "danger" | undefined): string {
  switch (tone) {
    case "danger":
      return "bg-rose-500/15 text-rose-500 border-rose-500/25";
    case "warning":
      return "bg-amber-500/15 text-amber-500 border-amber-500/25";
    case "success":
      return "bg-emerald-500/15 text-emerald-500 border-emerald-500/25";
    case "info":
      return "bg-sky-500/15 text-sky-500 border-sky-500/25";
    default:
      return "bg-surface-muted text-content-subtle border-edge";
  }
}

export interface FileMentionPickerProps {
  open: boolean;
  /** Project root absolute path; null shows an empty-state tip. */
  projectPath: string | null;
  /** Filter query (without the leading @). Used in "mention" mode; ignored in
   *  "attach" mode, which owns its own search input. */
  query?: string;
  /** Anchor rect (composer box or textarea) for positioning. */
  anchorRect: DOMRect | null;
  mode: FileMentionPickerMode;
  /** Paths already attached — shown muted / skipped on pick when attach. */
  excludePaths?: ReadonlyArray<string>;
  onPick: (files: FileSearchEntry[]) => void;
  /** Called when the user selects a plugin `@<prefix>` trigger row to enter
   *  scoped search (e.g. `@db:`). */
  onSelectPluginPrefix?: (descriptor: PluginMentionDescriptor) => void;
  /** Optional: when provided, clicking a plugin row body (or pressing Enter)
   *  binds the WHOLE plugin immediately, while a trailing button drills into
   *  `@<prefix>:` to pick a concrete data item. */
  onSelectWholePlugin?: (descriptor: PluginMentionDescriptor) => void;
  /** Optional: also list `chat:tools`-only plugins (without `chat:mention`)
   *  so scheduled tasks can bind them as whole-plugin tool activations. */
  includeToolOnlyPlugins?: boolean;
  /** Called when the user picks a concrete plugin mention candidate. */
  onPickPluginMention?: (
    descriptor: PluginMentionDescriptor,
    candidate: PluginMentionCandidate,
  ) => void;
  /** Optional mobile upload trigger when `mode === "attach"` and `!isElectron`. */
  onPickMobileUpload?: () => void;
  onClose: () => void;
}

const DEBOUNCE_MS = 120;
const LIMIT = 60;

export function FileMentionPicker({
  open,
  projectPath,
  query,
  anchorRect,
  mode,
  excludePaths = [],
  onPick,
  onSelectPluginPrefix,
  onSelectWholePlugin,
  includeToolOnlyPlugins = false,
  onPickPluginMention,
  onPickMobileUpload,
  onClose,
}: FileMentionPickerProps) {
  const { t, locale } = useI18n();
  const pluginApps = useSessionStore((s) => s.pluginApps);
  const [files, setFiles] = useState<FileSearchEntry[]>([]);
  const [pluginCandidates, setPluginCandidates] = useState<PluginMentionCandidate[]>([]);
  const [pluginError, setPluginError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  // attach mode owns a local search input (no textarea to drive it).
  const [localQuery, setLocalQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const reqIdRef = useRef(0);
  const exclude = new Set(excludePaths);

  const effectiveQuery = mode === "attach" ? localQuery : query ?? "";

  // Compute disambiguated plugin mention descriptors from enabled/approved plugins.
  const pluginMentions = useMemo<Array<PluginMentionDescriptor & { hasItems: boolean }>>(() => {
    if (mode !== "mention") return [];
    const raw: Array<{
      pluginKey: string;
      pluginId: string;
      displayName: LocalizedText;
      mentionId: string;
      prefix: string;
      title: LocalizedText;
      description?: LocalizedText;
      icon?: string;
      resolvedIcon?: PluginMentionDescriptor["resolvedIcon"];
      hasItems: boolean;
    }> = [];
    for (const p of pluginApps) {
      if (!p.enabled || !p.approved) continue;
      const canMention = p.capabilities.includes("chat:mention") && (p.mentions?.length ?? 0) > 0;
      if (canMention) {
        for (const m of p.mentions ?? []) {
          raw.push({
            pluginKey: p.key,
            pluginId: p.id,
            displayName: p.displayName,
            mentionId: m.id,
            prefix: m.prefix,
            title: m.title,
            description: m.description,
            icon: m.icon,
            resolvedIcon: p.resolvedIcon,
            hasItems: true,
          });
        }
      } else if (includeToolOnlyPlugins && p.capabilities.includes("chat:tools")) {
        raw.push({
          pluginKey: p.key,
          pluginId: p.id,
          displayName: p.displayName,
          mentionId: "__tools__",
          prefix: p.id.toLowerCase(),
          title: p.displayName,
          description: p.description,
          resolvedIcon: p.resolvedIcon,
          hasItems: false,
        });
      }
    }
    const counts = new Map<string, number>();
    for (const r of raw) counts.set(r.prefix, (counts.get(r.prefix) ?? 0) + 1);
    return raw.map((r) => {
      const needsDisambiguation = (counts.get(r.prefix) ?? 0) > 1;
      return {
        ...r,
        needsDisambiguation,
        effectivePrefix: needsDisambiguation ? `${r.pluginId}.${r.prefix}` : r.prefix,
      };
    });
  }, [mode, pluginApps, includeToolOnlyPlugins]);

  // Detect scoped plugin query (`@db:` or `@db:users`).
  const scopedPlugin = useMemo<{ descriptor: PluginMentionDescriptor; subQuery: string } | null>(() => {
    if (mode !== "mention") return null;
    const colon = effectiveQuery.indexOf(":");
    if (colon <= 0) return null;
    const typedPrefix = effectiveQuery.slice(0, colon).toLowerCase();
    const hit =
      pluginMentions.find((d) => d.hasItems && d.effectivePrefix.toLowerCase() === typedPrefix) ??
      pluginMentions.find((d) => d.hasItems && d.prefix.toLowerCase() === typedPrefix);
    if (!hit) return null;
    return { descriptor: hit, subQuery: effectiveQuery.slice(colon + 1) };
  }, [mode, effectiveQuery, pluginMentions]);

  // Matching plugin triggers in top-level `@` / `@db` mode.
  const matchingPluginTriggers = useMemo<Array<PluginMentionDescriptor & { hasItems: boolean }>>(() => {
    if (mode !== "mention" || scopedPlugin) return [];
    const q = effectiveQuery.trim().toLowerCase();
    if (!q) return pluginMentions;
    return pluginMentions.filter((d) => {
      const title = resolveLoc(d.title, locale).toLowerCase();
      return (
        d.effectivePrefix.toLowerCase().includes(q) ||
        d.prefix.toLowerCase().includes(q) ||
        title.includes(q)
      );
    });
  }, [mode, scopedPlugin, effectiveQuery, pluginMentions, locale]);

  const totalItems = scopedPlugin
    ? pluginCandidates.length
    : matchingPluginTriggers.length + files.length;

  // Reset transient state when reopened.
  useEffect(() => {
    if (open) {
      setSelected(new Set());
      setLocalQuery("");
      setActiveIdx(0);
      if (mode === "attach") {
        // Focus the inline search input shortly after mount.
        requestAnimationFrame(() => inputRef.current?.focus());
      }
    }
  }, [open, mode]);

  // Keep the selection on the first row while the user types, mirroring the
  // SlashCommandPicker. The debounced search also resets on result, but this
  // covers the gap between keystroke and result arrival so the highlight
  // doesn't linger on a now-stale row index.
  useEffect(() => {
    if (open) setActiveIdx(0);
  }, [open, effectiveQuery]);

  // Debounced search driven by the effective query (scoped plugin OR project files).
  useEffect(() => {
    if (!open) return;
    if (scopedPlugin) {
      if (!isElectron) {
        setPluginCandidates([]);
        setPluginError(null);
        setLoading(false);
        return;
      }
      setLoading(true);
      setPluginError(null);
      const myId = ++reqIdRef.current;
      const timer = window.setTimeout(() => {
        void api.pluginApps
          .searchMention({
            pluginKey: scopedPlugin.descriptor.pluginKey,
            mentionId: scopedPlugin.descriptor.mentionId,
            query: scopedPlugin.subQuery,
            limit: 20,
          })
          .then((res) => {
            if (reqIdRef.current !== myId) return;
            if (res.ok) {
              setPluginCandidates(res.candidates ?? []);
              setPluginError(null);
            } else {
              setPluginCandidates([]);
              setPluginError(res.error ?? "Failed to search");
            }
            setActiveIdx(0);
            setLoading(false);
          })
          .catch((err) => {
            if (reqIdRef.current !== myId) return;
            setPluginCandidates([]);
            setPluginError(err instanceof Error ? err.message : String(err));
            setLoading(false);
          });
      }, DEBOUNCE_MS);
      return () => window.clearTimeout(timer);
    }

    setPluginCandidates([]);
    setPluginError(null);
    if (!projectPath) {
      setFiles([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    const myId = ++reqIdRef.current;
    const t = window.setTimeout(() => {
      void api.file
        .search({
          projectPath,
          query: effectiveQuery.trim() || undefined,
          limit: LIMIT,
        })
        .then((res) => {
          if (reqIdRef.current !== myId) return;
          setFiles(res.files ?? []);
          setActiveIdx(0);
          setLoading(false);
        })
        .catch(() => {
          if (reqIdRef.current !== myId) return;
          setFiles([]);
          setLoading(false);
        });
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [open, projectPath, effectiveQuery, scopedPlugin]);

  // Keep active row in view.
  useEffect(() => {
    if (!open) return;
    const root = listRef.current;
    if (!root) return;
    const el = root.querySelector<HTMLElement>(`[data-idx="${activeIdx}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, open, files]);

  const confirmMention = useCallback(
    (file: FileSearchEntry) => {
      onPick([file]);
    },
    [onPick],
  );

  const toggleAttach = useCallback((file: FileSearchEntry) => {
    if (exclude.has(file.path)) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(file.path)) next.delete(file.path);
      else next.add(file.path);
      return next;
    });
  }, [exclude]);

  const confirmAttach = useCallback(() => {
    const picked = files.filter((f) => selected.has(f.path) && !exclude.has(f.path));
    if (picked.length === 0 && files[activeIdx] && !exclude.has(files[activeIdx].path)) {
      onPick([files[activeIdx]]);
      return;
    }
    if (picked.length > 0) onPick(picked);
  }, [files, selected, exclude, activeIdx, onPick]);

  /** Open the native OS file picker so the user can attach files from OUTSIDE
   *  the project root (unlike `file.search`, which main scopes to known
   *  projects). Selected paths are mapped to `FileSearchEntry`-shaped objects
   *  and forwarded via `onPick` — the same callback the in-project attach flow
   *  uses — so downstream tag creation / dedup / chip rendering is unchanged.
   *  `relativePath` is set to the full path (there's no project root to relativize
   *  against); the chip only shows `name` anyway. */
  const handlePickExternal = useCallback(async () => {
    const { paths } = await api.pickFiles({});
    if (paths.length === 0) return; // user canceled
    const mapped: FileSearchEntry[] = paths.map((p) => {
      const segs = p.split(/[/\\]/);
      return { name: segs[segs.length - 1] || p, path: p, relativePath: p };
    });
    onPick(mapped);
  }, [onPick]);

  // Keyboard handling is owned by the parent textarea (so focus stays there),
  // but we expose an imperative-style handler via a window event is overkill —
  // parent calls nothing; instead parent wires keydown and we listen via
  // a custom callback ref pattern. For simplicity the parent passes key events
  // through `onKeyDownFromParent` by calling the exported helper… Actually we
  // attach a capturing keydown on window while open so arrows work even if
  // focus is on the attach button.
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
        setActiveIdx((i) => Math.min(Math.max(0, totalItems - 1), i + 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((i) => Math.max(0, i - 1));
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        if (totalItems === 0) return;
        e.preventDefault();
        e.stopPropagation();
        if (scopedPlugin) {
          const cand = pluginCandidates[activeIdx];
          if (cand && onPickPluginMention) {
            onPickPluginMention(scopedPlugin.descriptor, cand);
          }
          return;
        }
        if (mode === "mention") {
          if (activeIdx < matchingPluginTriggers.length) {
            const desc = matchingPluginTriggers[activeIdx];
            if (desc) {
              if (onSelectWholePlugin) onSelectWholePlugin(desc);
              else if (desc.hasItems && onSelectPluginPrefix) onSelectPluginPrefix(desc);
            }
            return;
          }
          const f = files[activeIdx - matchingPluginTriggers.length];
          if (f) confirmMention(f);
        } else {
          confirmAttach();
        }
      }
    };
    // Capture so we beat textarea Enter-to-send.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [
    open,
    files,
    totalItems,
    activeIdx,
    mode,
    scopedPlugin,
    pluginCandidates,
    matchingPluginTriggers,
    confirmMention,
    confirmAttach,
    onSelectPluginPrefix,
    onSelectWholePlugin,
    onPickPluginMention,
    onClose,
  ]);

  // Click outside the picker to close. Mirrors the ModelDropdown / TagPopover
  // pattern (document mousedown + ref.contains). Escape is already handled by
  // the capturing keydown listener above, so this only covers pointer
  // dismissal. Runs while open; cleaned up on close/unmount.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (rootRef.current && !rootRef.current.contains(t)) onClose();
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
  const maxHeight = Math.max(96, Math.min(256, placeAbove ? availAbove : availBelow));
  const maxViewportWidth = Math.max(200, vvWidth - margin * 2);
  const width = Math.min(Math.max(anchorRect.width, 280), 480, maxViewportWidth);
  const left = Math.min(
    Math.max(vvLeft + margin, anchorRect.left),
    Math.max(vvLeft + margin, vvLeft + vvWidth - width - margin),
  );

  return (
    <div
      ref={rootRef}
      className={cn(
        "fixed z-[70] flex flex-col overflow-hidden rounded-lg border border-edge bg-surface shadow-xl",
      )}
      style={{
        left,
        width,
        maxHeight,
        ...(placeAbove
          ? { bottom: Math.max(margin, window.innerHeight - anchorRect.top + margin) }
          : { top: Math.max(vvTop + margin, anchorRect.bottom + margin) }),
      }}
      // In mention mode, prevent mousedown from stealing focus from the
      // textarea (keyboard stays there). In attach mode we WANT focus in our
      // own search input, so let default through.
      onMouseDown={mode === "mention" ? (e) => e.preventDefault() : undefined}
    >
      {mode === "attach" ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-edge px-2 py-1">
          <IconSearch size={12} className="shrink-0 text-content-muted" />
          <input
            ref={inputRef}
            value={localQuery}
            onChange={(e) => setLocalQuery(e.target.value)}
            placeholder={t("chat.mention.searchPlaceholder")}
            className="h-6 flex-1 bg-transparent text-[12px] text-content outline-none placeholder:text-content-subtle"
          />
          {selected.size > 0 && (
            <button
              type="button"
              className="shrink-0 rounded bg-accent px-1.5 py-0.5 text-[10px] font-medium text-surface hover:brightness-110"
              onClick={confirmAttach}
            >
              {t("chat.mention.addN", { n: selected.size })}
            </button>
          )}
        </div>
      ) : (
        <div className="flex items-center gap-1.5 border-b border-edge px-2.5 py-1.5 text-[11px] text-content-muted">
          {scopedPlugin ? (
            <>
              <IconDatabase size={12} className="shrink-0 text-accent opacity-80" />
              <span className="truncate font-medium text-content">
                @{scopedPlugin.descriptor.effectivePrefix}:
              </span>
              <span className="truncate text-content-subtle">
                {resolveLoc(scopedPlugin.descriptor.title, locale)}
                {scopedPlugin.subQuery ? ` · ${scopedPlugin.subQuery}` : ""}
              </span>
            </>
          ) : (
            <>
              <IconPaperclip size={12} className="shrink-0 opacity-70" />
              <span className="truncate">
                {t("chat.mention.header")}{effectiveQuery ? ` · ${effectiveQuery}` : ""}
              </span>
            </>
          )}
        </div>
      )}

      {mode === "attach" && (isElectron || onPickMobileUpload) && (
        <button
          type="button"
          onClick={() => {
            if (isElectron) {
              void handlePickExternal();
            } else if (onPickMobileUpload) {
              onClose();
              onPickMobileUpload();
            }
          }}
          className={cn(
            "mx-1.5 mt-1.5 flex items-center gap-1.5 rounded-md border border-dashed border-edge px-2 py-1.5 text-left text-[12px] text-content-muted",
            "transition-colors hover:border-accent/60 hover:bg-accent/10 hover:text-accent",
          )}
          title={t(isElectron ? "chat.mention.externalTitle" : "chat.mention.mobileUploadPick")}
        >
          <IconUpload size={14} className="shrink-0" />
          <span className="flex-1">
            {t(isElectron ? "chat.mention.externalPick" : "chat.mention.mobileUploadPick")}
          </span>
          <span className="text-[10px] text-content-subtle">
            {t(isElectron ? "chat.mention.externalHint" : "chat.mention.mobileUploadHint")}
          </span>
        </button>
      )}

      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1">
        {scopedPlugin ? (
          loading && pluginCandidates.length === 0 ? (
            <div className="flex items-center justify-center gap-1.5 px-3 py-6 text-[12px] text-content-subtle">
              <IconLoader2 size={14} className="animate-spin" />
              {t("chat.mention.searching")}
            </div>
          ) : pluginError ? (
            <div className="px-3 py-5 text-center text-[12px] text-rose-500">
              {pluginError}
            </div>
          ) : pluginCandidates.length === 0 ? (
            <div className="px-3 py-6 text-center text-[12px] text-content-subtle">
              {t("chat.mention.noMatch")}
            </div>
          ) : (
            pluginCandidates.map((cand, idx) => {
              const prevGroup = idx > 0 ? pluginCandidates[idx - 1]?.group : undefined;
              const showGroup = Boolean(cand.group) && cand.group !== prevGroup;
              const isActive = idx === activeIdx;
              return (
                <div key={cand.id}>
                  {showGroup && (
                    <div className="px-2 pb-0.5 pt-1.5 text-[10px] font-medium uppercase tracking-wide text-content-subtle">
                      {cand.group}
                    </div>
                  )}
                  <button
                    type="button"
                    data-idx={idx}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => onPickPluginMention?.(scopedPlugin.descriptor, cand)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors",
                      isActive
                        ? "bg-accent/15 text-content ring-1 ring-inset ring-accent/40"
                        : "text-content hover:bg-surface-hover",
                    )}
                  >
                    <IconDatabase size={14} className="shrink-0 text-accent/80" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{cand.label}</span>
                      {cand.detail && (
                        <span className="block truncate text-[10px] text-content-subtle">
                          {cand.detail}
                        </span>
                      )}
                    </span>
                    {cand.badge && (
                      <span
                        className={cn(
                          "shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium",
                          badgeToneClass(cand.badge.tone),
                        )}
                      >
                        {cand.badge.text}
                      </span>
                    )}
                  </button>
                </div>
              );
            })
          )
        ) : (
          <>
            {matchingPluginTriggers.length > 0 && (
              <div className="mb-1 border-b border-edge/60 pb-1">
                {matchingPluginTriggers.map((desc, idx) => {
                  const isActive = idx === activeIdx;
                  return (
                    <div
                      key={`${desc.pluginKey}:${desc.mentionId}`}
                      data-idx={idx}
                      onMouseEnter={() => setActiveIdx(idx)}
                      onClick={() => {
                        if (onSelectWholePlugin) onSelectWholePlugin(desc);
                        else if (desc.hasItems) onSelectPluginPrefix?.(desc);
                      }}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors",
                        isActive
                          ? "bg-accent/15 text-content ring-1 ring-inset ring-accent/40"
                          : "text-content hover:bg-surface-hover",
                      )}
                    >
                      <IconPuzzle size={15} className="shrink-0 text-info" />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 truncate font-medium">
                          <span className="font-mono text-info">@{desc.effectivePrefix}{onSelectWholePlugin ? "" : ":"}</span>
                          <span>{resolveLoc(desc.title, locale)}</span>
                        </span>
                        {desc.description && (
                          <span className="block truncate text-[10px] text-content-subtle">
                            {resolveLoc(desc.description, locale)}
                          </span>
                        )}
                      </span>
                      {desc.needsDisambiguation && (
                        <span className="shrink-0 rounded border border-edge px-1 py-0.5 font-mono text-[10px] text-content-subtle">
                          {desc.pluginId}
                        </span>
                      )}
                      {onSelectWholePlugin && desc.hasItems && onSelectPluginPrefix && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectPluginPrefix(desc);
                          }}
                          className="shrink-0 rounded-md border border-edge bg-surface px-1.5 py-0.5 text-[10px] font-medium text-content-muted transition-colors hover:border-info/50 hover:bg-info/10 hover:text-info"
                        >
                          {t("automation.mention.pickItem")} ›
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {!projectPath ? (
              matchingPluginTriggers.length === 0 && (
                <div className="px-3 py-6 text-center text-[12px] text-content-subtle">
                  {t("chat.mention.openProjectFirst")}
                </div>
              )
            ) : loading && files.length === 0 ? (
              <div className="flex items-center justify-center gap-1.5 px-3 py-6 text-[12px] text-content-subtle">
                <IconLoader2 size={14} className="animate-spin" />
                {t("chat.mention.searching")}
              </div>
            ) : files.length === 0 ? (
              matchingPluginTriggers.length === 0 && (
                <div className="px-3 py-6 text-center text-[12px] text-content-subtle">
                  {t("chat.mention.noMatch")}
                </div>
              )
            ) : (
              files.map((f, fIdx) => {
                const idx = matchingPluginTriggers.length + fIdx;
                const already = exclude.has(f.path);
                const isActive = idx === activeIdx;
                const isSel = selected.has(f.path);
                return (
                  <button
                    key={f.path}
                    type="button"
                    data-idx={idx}
                    disabled={already && mode === "mention"}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => {
                      if (mode === "mention") {
                        if (!already) confirmMention(f);
                      } else {
                        toggleAttach(f);
                      }
                    }}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors",
                      isActive
                        ? "bg-accent/15 text-content ring-1 ring-inset ring-accent/40"
                        : "text-content hover:bg-surface-hover",
                      already && "opacity-50",
                    )}
                  >
                    {mode === "attach" && (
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
                    )}
                    <FileTypeIcon path={f.path} size={16} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{f.name}</span>
                      <span className="block truncate text-[10px] text-content-subtle">
                        {f.relativePath}
                      </span>
                    </span>
                    {already && (
                      <span className="shrink-0 text-[10px] text-content-subtle">{t("chat.mention.added")}</span>
                    )}
                  </button>
                );
              })
            )}
          </>
        )}
      </div>

      {isElectron && (
        <div className="flex items-center justify-between border-t border-edge px-2.5 py-1 text-[10px] text-content-subtle">
          <span>
            <kbd className="rounded border border-edge px-1">↑</kbd>
            <kbd className="ml-0.5 rounded border border-edge px-1">↓</kbd>
            {" "}{t("chat.kbd.navigate")}{" "}
            <kbd className="ml-1 rounded border border-edge px-1">↵</kbd>
            {" "}
            {mode === "attach" ? t("chat.mention.confirm") : t("chat.mention.select")}
          </span>
          <span>{t("chat.mention.count", { n: totalItems })}</span>
        </div>
      )}
    </div>
  );
}
