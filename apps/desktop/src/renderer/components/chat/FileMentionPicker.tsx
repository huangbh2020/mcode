/**
 * Project-file picker for composer @-mentions and the "add context" button.
 *
 * Anchored above the composer (fixed position from an anchor rect). Loads
 * candidates via `api.file.search` with a debounced query. Keyboard:
 * ↑↓ move, Tab/Shift+Tab (or ←→ with empty query) switch tabs, Enter confirm,
 * Esc exit scoped drill-in or close.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { isElectron } from "@renderer/lib/platform.js";
import { useMobileBackHandler } from "@renderer/hooks/useMobileBackStack.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { getAuthorizedBotProjects } from "@renderer/lib/botFileWorkspaces.js";
import { api } from "@renderer/lib/api.js";
import {
  IconBell,
  IconCheck,
  IconChevronLeft,
  IconDatabase,
  IconFolder,
  IconLoader2,
  IconPaperclip,
  IconPuzzle,
  IconRobot,
  IconSearch,
  IconSettings,
  IconUpload,
  IconX,
} from "@renderer/lib/icons.js";
import { FileTypeIcon } from "@renderer/lib/fileIcon.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { BotAvatarView } from "@renderer/components/bots/BotAvatarView.js";
import type { Bot } from "@contracts/bot";
import type { Project } from "@contracts/session";
import type {
  FileSearchEntry,
  LocalizedText,
  PluginMentionCandidate,
  PluginMentionDescriptor,
  WebhookChannel,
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
  /** Called when the user clicks "choose channel" on the built-in `@notify` row
   *  to enter scoped `@notify:` channel selection. */
  onSelectWebhookNotifyPrefix?: () => void;
  /** Called when the user selects `@notify` (null = all enabled channels) or a
   *  specific webhook channel from `@notify:<query>`. */
  onPickWebhookNotify?: (channel: WebhookChannel | null) => void;
  /** Called when the user exits a scoped `@<prefix>:` or `@notify:` drill-in
   *  view back to the top-level category tabs (via the Back button or Esc). */
  onExitScopedMention?: () => void;
  /** Optional mobile upload trigger when `mode === "attach"` and `!isElectron`. */
  onPickMobileUpload?: () => void;
  /** Bot-contact mode: when true, replaces project-file search with the Bot's
   *  authorized projects (`@project`) while preserving `@plugin` and `@notify`
   *  mentions in the same unified picker. */
  botMode?: boolean;
  /** Active Bot contact (when `botMode` is true) — determines authorized projects. */
  bot?: Bot | null;
  /** Project IDs already attached in the composer (shown with a checkmark). */
  selectedBotProjectIds?: ReadonlyArray<string>;
  /** Called when the user picks an authorized Bot project (`@project`). */
  onPickBotProject?: (project: Project) => void;
  /** Peer Bot IDs already attached in the composer (shown with a checkmark). */
  selectedPeerBotIds?: ReadonlyArray<string>;
  /** Called when the user picks another Bot to delegate work to (`@PeerBot`). */
  onPickPeerBot?: (peerBot: Bot) => void;
  onClose: () => void;
}

const DEBOUNCE_MS = 120;
const LIMIT = 60;

type MentionTabKey = "all" | "bot" | "project" | "file" | "plugin" | "notify";
type PluginMentionEntry = PluginMentionDescriptor & { hasItems: boolean };

const EMPTY_BOTS: Bot[] = [];
const EMPTY_PROJECTS: Project[] = [];
const EMPTY_PLUGINS: PluginMentionEntry[] = [];
const EMPTY_FILES: FileSearchEntry[] = [];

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
  onSelectWebhookNotifyPrefix,
  onPickWebhookNotify,
  onExitScopedMention,
  onPickMobileUpload,
  botMode = false,
  bot = null,
  selectedBotProjectIds = [],
  onPickBotProject,
  selectedPeerBotIds = [],
  onPickPeerBot,
  onClose,
}: FileMentionPickerProps) {
  const { t, locale } = useI18n();
  const pluginApps = useSessionStore((s) => s.pluginApps);
  const allProjects = useSessionStore((s) => s.projects);
  const allBots = useBotStore((s) => s.bots);
  const openBotDetail = useBotStore((s) => s.openBotDetail);
  const [files, setFiles] = useState<FileSearchEntry[]>([]);
  const [pluginCandidates, setPluginCandidates] = useState<PluginMentionCandidate[]>([]);
  const [pluginError, setPluginError] = useState<string | null>(null);
  const [webhookChannels, setWebhookChannels] = useState<WebhookChannel[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [activeTab, setActiveTab] = useState<MentionTabKey>("all");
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

  // Load enabled webhook channels when opened in mention mode with webhook support.
  useEffect(() => {
    if (!open || mode !== "mention" || !onPickWebhookNotify || !isElectron) return;
    let cancelled = false;
    void api.notification
      .webhookList()
      .then((res) => {
        if (cancelled) return;
        setWebhookChannels(res.channels.filter((c) => c.enabled));
      })
      .catch(() => {
        if (!cancelled) setWebhookChannels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, mode, onPickWebhookNotify]);

  // Detect scoped built-in `@notify:` / `@webhook:` channel query.
  const scopedWebhookNotify = useMemo<{ subQuery: string } | null>(() => {
    if (mode !== "mention" || !onPickWebhookNotify || webhookChannels.length === 0) return null;
    const colon = effectiveQuery.indexOf(":");
    if (colon <= 0) return null;
    const typedPrefix = effectiveQuery.slice(0, colon).toLowerCase();
    if (typedPrefix !== "notify" && typedPrefix !== "webhook") return null;
    return { subQuery: effectiveQuery.slice(colon + 1) };
  }, [mode, onPickWebhookNotify, webhookChannels.length, effectiveQuery]);

  type WebhookCandidateItem =
    | { kind: "all" }
    | { kind: "channel"; channel: WebhookChannel };

  const webhookCandidates = useMemo<WebhookCandidateItem[]>(() => {
    if (!scopedWebhookNotify) return [];
    const q = scopedWebhookNotify.subQuery.trim().toLowerCase();
    const out: WebhookCandidateItem[] = [];
    const allLabel = t("chatStream.webhook.mentionAllChannels").toLowerCase();
    if (!q || "all".includes(q) || "全部".includes(q) || allLabel.includes(q)) {
      out.push({ kind: "all" });
    }
    for (const ch of webhookChannels) {
      if (!q || ch.name.toLowerCase().includes(q) || ch.kind.toLowerCase().includes(q)) {
        out.push({ kind: "channel", channel: ch });
      }
    }
    return out;
  }, [scopedWebhookNotify, webhookChannels, t]);

  // Top-level `@notify` trigger visibility in mention mode.
  const showWebhookTrigger = useMemo(() => {
    if (mode !== "mention" || !onPickWebhookNotify || webhookChannels.length === 0) return false;
    if (scopedPlugin || scopedWebhookNotify) return false;
    const q = effectiveQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      "notify".includes(q) ||
      "webhook".includes(q) ||
      "提醒".includes(q) ||
      "通知".includes(q) ||
      webhookChannels.some((c) => c.name.toLowerCase().includes(q))
    );
  }, [mode, onPickWebhookNotify, webhookChannels, scopedPlugin, scopedWebhookNotify, effectiveQuery]);

  const webhookOffset = showWebhookTrigger ? 1 : 0;

  // Bot-only peer Bots eligible for delegation (excludes self and paused bots).
  const availablePeerBots = useMemo<Bot[]>(() => {
    if (!botMode || mode !== "mention" || !bot || !onPickPeerBot) return [];
    return allBots.filter((b) => b.id !== bot.id && !b.paused);
  }, [botMode, mode, bot, onPickPeerBot, allBots]);

  const matchingPeerBots = useMemo<Bot[]>(() => {
    if (!botMode || mode !== "mention" || scopedPlugin || scopedWebhookNotify) return [];
    const q = effectiveQuery.trim().toLowerCase();
    if (!q) return availablePeerBots;
    return availablePeerBots.filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        b.slug.toLowerCase().includes(q) ||
        b.description.toLowerCase().includes(q),
    );
  }, [botMode, mode, scopedPlugin, scopedWebhookNotify, effectiveQuery, availablePeerBots]);

  const selectedPeerBotSet = useMemo(
    () => new Set(selectedPeerBotIds),
    [selectedPeerBotIds],
  );

  // Bot-only authorized projects (pinned with default bound project first).
  // Completely empty for regular non-Bot chats (`botMode === false`).
  const authorizedBotProjects = useMemo<Project[]>(() => {
    if (!botMode || mode !== "mention" || !bot) return [];
    return getAuthorizedBotProjects(bot, allProjects);
  }, [botMode, mode, bot, allProjects]);

  const matchingBotProjects = useMemo<Project[]>(() => {
    if (!botMode || mode !== "mention" || scopedPlugin || scopedWebhookNotify) return [];
    const q = effectiveQuery.trim().toLowerCase();
    if (!q) return authorizedBotProjects;
    return authorizedBotProjects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q),
    );
  }, [botMode, mode, scopedPlugin, scopedWebhookNotify, effectiveQuery, authorizedBotProjects]);

  const selectedBotProjectSet = useMemo(
    () => new Set(selectedBotProjectIds),
    [selectedBotProjectIds],
  );

  // Matching plugin triggers in top-level `@` / `@db` mode.
  const matchingPluginTriggers = useMemo<PluginMentionEntry[]>(() => {
    if (mode !== "mention" || scopedPlugin || scopedWebhookNotify) return [];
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
  }, [mode, scopedPlugin, scopedWebhookNotify, effectiveQuery, pluginMentions, locale]);

  // Build top category tabs:
  // - Bot mode: always expose all 4 real sources + All for predictable navigation.
  // - Normal mode: only show tabs when plugins or webhook channels exist alongside files.
  const hasAnyPlugins = pluginMentions.length > 0;
  const hasAnyNotify = Boolean(onPickWebhookNotify) && webhookChannels.length > 0;
  const isBotMention = botMode && mode === "mention";

  const countBot = matchingPeerBots.length;
  const countProject = matchingBotProjects.length;
  const countPlugin = matchingPluginTriggers.length;
  const countNotify = showWebhookTrigger ? 1 : 0;
  const countFile = isBotMention ? 0 : files.length;
  const countAll = countBot + countProject + countPlugin + countNotify + countFile;

  const mentionTabs = useMemo<Array<{ key: MentionTabKey; label: string; count: number }>>(() => {
    if (mode !== "mention") return [];
    if (isBotMention) {
      const list: Array<{ key: MentionTabKey; label: string; count: number }> = [
        { key: "all", label: t("chat.mention.tabAll"), count: countAll },
        { key: "bot", label: t("bots.projectMention.tabBots"), count: countBot },
        { key: "project", label: t("bots.projectMention.tabProjects"), count: countProject },
      ];
      // On desktop expose all 4 sources for predictable Tab cycling; on mobile
      // hide empty desktop-only plugin/notify tabs so the strip fits 360px cleanly.
      if (isElectron || hasAnyPlugins || countPlugin > 0) {
        list.push({ key: "plugin", label: t("chat.mention.tabPlugins"), count: countPlugin });
      }
      if (isElectron || hasAnyNotify || countNotify > 0) {
        list.push({ key: "notify", label: t("chat.mention.tabNotify"), count: countNotify });
      }
      return list;
    }
    if (!hasAnyPlugins && !hasAnyNotify) return [];
    const list: Array<{ key: MentionTabKey; label: string; count: number }> = [
      { key: "all", label: t("chat.mention.tabAll"), count: countAll },
      { key: "file", label: t("chat.mention.tabFiles"), count: countFile },
    ];
    if (hasAnyPlugins) {
      list.push({ key: "plugin", label: t("chat.mention.tabPlugins"), count: countPlugin });
    }
    if (hasAnyNotify) {
      list.push({ key: "notify", label: t("chat.mention.tabNotify"), count: countNotify });
    }
    return list;
  }, [
    mode,
    isBotMention,
    hasAnyPlugins,
    hasAnyNotify,
    countAll,
    countBot,
    countProject,
    countPlugin,
    countNotify,
    countFile,
    t,
  ]);

  const showTabs =
    mode === "mention" && !scopedPlugin && !scopedWebhookNotify && mentionTabs.length > 1;
  const resolvedTab: MentionTabKey = mentionTabs.some((tab) => tab.key === activeTab)
    ? activeTab
    : "all";

  const visiblePeerBots =
    isBotMention && (resolvedTab === "all" || resolvedTab === "bot")
      ? matchingPeerBots
      : EMPTY_BOTS;
  const visibleBotProjects =
    isBotMention && (resolvedTab === "all" || resolvedTab === "project")
      ? matchingBotProjects
      : EMPTY_PROJECTS;
  const showVisibleWebhook =
    showWebhookTrigger && (resolvedTab === "all" || resolvedTab === "notify");
  const visiblePluginTriggers =
    resolvedTab === "all" || resolvedTab === "plugin"
      ? matchingPluginTriggers
      : EMPTY_PLUGINS;
  const visibleFiles =
    !isBotMention && (resolvedTab === "all" || resolvedTab === "file")
      ? files
      : EMPTY_FILES;

  const peerBotsOffset = visiblePeerBots.length;
  const botProjectsOffset = visibleBotProjects.length;
  const visibleWebhookOffset = showVisibleWebhook ? 1 : 0;

  const totalItems = scopedWebhookNotify
    ? webhookCandidates.length
    : scopedPlugin
      ? pluginCandidates.length
      : peerBotsOffset +
        botProjectsOffset +
        visibleWebhookOffset +
        visiblePluginTriggers.length +
        visibleFiles.length;

  // Reset transient state when reopened (preserve activeTab across scoped drill-in/back).
  useEffect(() => {
    if (open) {
      setSelected(new Set());
      setLocalQuery("");
      setActiveIdx(0);
      setActiveTab("all");
      if (mode === "attach") {
        // Focus the inline search input shortly after mount.
        requestAnimationFrame(() => inputRef.current?.focus());
      }
    }
  }, [open, mode]);

  // Keep the selection on the first row while the user types or switches tabs.
  useEffect(() => {
    if (open) setActiveIdx(0);
  }, [open, effectiveQuery, resolvedTab]);

  // Debounced search driven by the effective query (scoped plugin OR project files).
  useEffect(() => {
    if (!open) return;
    if (scopedWebhookNotify) {
      setPluginCandidates([]);
      setPluginError(null);
      setLoading(false);
      return;
    }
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
    // Bot contact chats list authorized projects + plugins + @notify, never
    // Bot-home files, so skip `api.file.search` in mention mode.
    if ((botMode && mode === "mention") || !projectPath) {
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
  }, [open, projectPath, effectiveQuery, scopedPlugin, scopedWebhookNotify, botMode, mode]);

  // Keep active row in view.
  useEffect(() => {
    if (!open) return;
    const root = listRef.current;
    if (!root) return;
    const el = root.querySelector<HTMLElement>(`[data-idx="${activeIdx}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [
    activeIdx,
    open,
    resolvedTab,
    visibleFiles,
    visiblePeerBots.length,
    visibleBotProjects.length,
    visiblePluginTriggers.length,
    pluginCandidates.length,
    webhookCandidates.length,
  ]);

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
  // Note: `webhookOffset` from earlier is superseded by `visibleWebhookOffset`.
  void webhookOffset;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if ((scopedPlugin || scopedWebhookNotify) && onExitScopedMention) {
          onExitScopedMention();
        } else {
          onClose();
        }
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
      // Tab / Shift+Tab cycles category tabs in mention mode (decoupled from Enter).
      if (e.key === "Tab" && mode === "mention") {
        e.preventDefault();
        e.stopPropagation();
        if (showTabs) {
          const curIdx = mentionTabs.findIndex((tab) => tab.key === resolvedTab);
          const dir = e.shiftKey ? -1 : 1;
          const next = mentionTabs[(curIdx + dir + mentionTabs.length) % mentionTabs.length];
          if (next) setActiveTab(next.key);
        }
        return;
      }
      // ← / → switches tabs ONLY when there is no query text to move the caret through.
      if (
        (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
        mode === "mention" &&
        showTabs &&
        effectiveQuery.length === 0 &&
        !e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey
      ) {
        e.preventDefault();
        e.stopPropagation();
        const curIdx = mentionTabs.findIndex((tab) => tab.key === resolvedTab);
        const dir = e.key === "ArrowLeft" ? -1 : 1;
        const next = mentionTabs[(curIdx + dir + mentionTabs.length) % mentionTabs.length];
        if (next) setActiveTab(next.key);
        return;
      }
      if (e.key === "Enter") {
        if (totalItems === 0) return;
        e.preventDefault();
        e.stopPropagation();
        if (scopedWebhookNotify) {
          const cand = webhookCandidates[activeIdx];
          if (cand && onPickWebhookNotify) {
            onPickWebhookNotify(cand.kind === "all" ? null : cand.channel);
          }
          return;
        }
        if (scopedPlugin) {
          const cand = pluginCandidates[activeIdx];
          if (cand && onPickPluginMention) {
            onPickPluginMention(scopedPlugin.descriptor, cand);
          }
          return;
        }
        if (mode === "mention") {
          if (activeIdx < peerBotsOffset) {
            const peer = visiblePeerBots[activeIdx];
            if (peer) onPickPeerBot?.(peer);
            return;
          }
          if (activeIdx < peerBotsOffset + botProjectsOffset) {
            const proj = visibleBotProjects[activeIdx - peerBotsOffset];
            if (proj) onPickBotProject?.(proj);
            return;
          }
          if (showVisibleWebhook && activeIdx === peerBotsOffset + botProjectsOffset) {
            if (onSelectWebhookNotifyPrefix) onSelectWebhookNotifyPrefix();
            else onPickWebhookNotify?.(null);
            return;
          }
          if (
            activeIdx <
            peerBotsOffset + botProjectsOffset + visibleWebhookOffset + visiblePluginTriggers.length
          ) {
            const desc =
              visiblePluginTriggers[
                activeIdx - peerBotsOffset - botProjectsOffset - visibleWebhookOffset
              ];
            if (desc) {
              if (onSelectWholePlugin) onSelectWholePlugin(desc);
              else if (desc.hasItems && onSelectPluginPrefix) onSelectPluginPrefix(desc);
            }
            return;
          }
          if (!isBotMention) {
            const f =
              visibleFiles[
                activeIdx -
                  peerBotsOffset -
                  botProjectsOffset -
                  visibleWebhookOffset -
                  visiblePluginTriggers.length
              ];
            if (f) confirmMention(f);
          }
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
    visibleFiles,
    totalItems,
    activeIdx,
    mode,
    isBotMention,
    showTabs,
    mentionTabs,
    resolvedTab,
    effectiveQuery,
    peerBotsOffset,
    visiblePeerBots,
    onPickPeerBot,
    botProjectsOffset,
    visibleBotProjects,
    onPickBotProject,
    scopedPlugin,
    scopedWebhookNotify,
    webhookCandidates,
    showVisibleWebhook,
    visibleWebhookOffset,
    pluginCandidates,
    visiblePluginTriggers,
    confirmMention,
    confirmAttach,
    onSelectPluginPrefix,
    onSelectWholePlugin,
    onPickPluginMention,
    onSelectWebhookNotifyPrefix,
    onPickWebhookNotify,
    onExitScopedMention,
    onClose,
  ]);

  // Hardware/swipe Back dismisses the picker on mobile.
  useMobileBackHandler(open, onClose);

  // Click/tap outside the picker to close.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      const t = e.target as Node;
      if (rootRef.current && !rootRef.current.contains(t)) onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("pointerdown", onDown);
    };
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
  const maxHeight = Math.max(
    96,
    Math.min(showTabs ? 304 : 256, placeAbove ? availAbove : availBelow),
  );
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
          {scopedWebhookNotify ? (
            <>
              {onExitScopedMention && (
                <button
                  type="button"
                  onClick={onExitScopedMention}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded border border-edge bg-surface px-1.5 py-0.5 text-[10px] font-medium text-content-muted transition-colors hover:border-accent/55 hover:text-content"
                >
                  <IconChevronLeft size={11} />
                  <span>{t("chat.mention.back")}</span>
                </button>
              )}
              <IconBell size={12} className="shrink-0 text-amber-500 opacity-90" />
              <span className="truncate font-medium text-content">@notify:</span>
              <span className="truncate text-content-subtle">
                {t("chatStream.webhook.mentionTitle")}
                {scopedWebhookNotify.subQuery ? ` · ${scopedWebhookNotify.subQuery}` : ""}
              </span>
            </>
          ) : scopedPlugin ? (
            <>
              {onExitScopedMention && (
                <button
                  type="button"
                  onClick={onExitScopedMention}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded border border-edge bg-surface px-1.5 py-0.5 text-[10px] font-medium text-content-muted transition-colors hover:border-accent/55 hover:text-content"
                >
                  <IconChevronLeft size={11} />
                  <span>{t("chat.mention.back")}</span>
                </button>
              )}
              <IconDatabase size={12} className="shrink-0 text-accent opacity-80" />
              <span className="truncate font-medium text-content">
                @{scopedPlugin.descriptor.effectivePrefix}:
              </span>
              <span className="truncate text-content-subtle">
                {resolveLoc(scopedPlugin.descriptor.title, locale)}
                {scopedPlugin.subQuery ? ` · ${scopedPlugin.subQuery}` : ""}
              </span>
            </>
          ) : botMode ? (
            <>
              <IconFolder size={12} className="shrink-0 text-accent" />
              <span className="truncate">
                {hasAnyNotify
                  ? t("bots.projectMention.headerWithNotify")
                  : t("bots.projectMention.header")}
                {effectiveQuery ? ` · ${effectiveQuery}` : ""}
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
          {!isElectron && (
            <button
              type="button"
              onClick={onClose}
              aria-label={t("layout.mobile.close")}
              className="ml-auto flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-content-subtle active:bg-surface-hover"
            >
              <IconX size={13} />
            </button>
          )}
        </div>
      )}

      {showTabs && (
        <div
          role="tablist"
          className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-edge bg-surface-muted/45 px-2"
        >
          {mentionTabs.map((tab) => {
            const isTabActive = resolvedTab === tab.key;
            const isEmpty = tab.key !== "all" && tab.count === 0;
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={isTabActive}
                onClick={() => {
                  setActiveTab(tab.key);
                  setActiveIdx(0);
                }}
                className={cn(
                  "relative inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-t-md text-[11px] font-medium transition-colors",
                  isElectron ? "px-2 py-1.5" : "min-h-[34px] px-2.5 py-1.5",
                  isTabActive
                    ? "text-accent-strong"
                    : "text-content-subtle hover:text-content",
                  isEmpty && !isTabActive && "opacity-50",
                )}
              >
                {tab.key === "bot" && <IconRobot size={11.5} className="shrink-0 opacity-85" />}
                {tab.key === "project" && <IconFolder size={11.5} className="shrink-0 opacity-85" />}
                {tab.key === "file" && <IconPaperclip size={11.5} className="shrink-0 opacity-85" />}
                {tab.key === "plugin" && <IconPuzzle size={11.5} className="shrink-0 opacity-85" />}
                {tab.key === "notify" && <IconBell size={11.5} className="shrink-0 opacity-85" />}
                <span>{tab.label}</span>
                <span
                  className={cn(
                    "rounded-full px-1 py-0.5 font-mono text-[9.5px] leading-none tabular-nums",
                    isTabActive
                      ? "bg-accent/15 text-accent-strong"
                      : "bg-content/[0.08] text-content-subtle",
                  )}
                >
                  {tab.count}
                </span>
                {isTabActive && (
                  <span
                    aria-hidden
                    className="absolute inset-x-1.5 bottom-0 h-[2px] rounded-t-sm bg-accent"
                  />
                )}
              </button>
            );
          })}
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
        {scopedWebhookNotify ? (
          webhookCandidates.length === 0 ? (
            <div className="px-3 py-6 text-center text-[12px] text-content-subtle">
              {t("chat.mention.noMatch")}
            </div>
          ) : (
            webhookCandidates.map((cand, idx) => {
              const isActive = idx === activeIdx;
              const isAll = cand.kind === "all";
              const kindLabel = isAll
                ? null
                : cand.channel.kind === "dingtalk"
                  ? t("settings.notifications.webhookKindDingtalk")
                  : cand.channel.kind === "feishu"
                    ? t("settings.notifications.webhookKindFeishu")
                    : cand.channel.kind === "wecom"
                      ? t("settings.notifications.webhookKindWecom")
                      : t("settings.notifications.webhookKindGeneric");
              return (
                <button
                  key={isAll ? "__all__" : cand.channel.id}
                  type="button"
                  data-idx={idx}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => onPickWebhookNotify?.(isAll ? null : cand.channel)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors",
                    isActive
                      ? "bg-accent/15 text-content ring-1 ring-inset ring-accent/40"
                      : "text-content hover:bg-surface-hover",
                  )}
                >
                  <IconBell size={14} className="shrink-0 text-amber-500/90" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">
                      {isAll ? t("chatStream.webhook.mentionAllChannels") : cand.channel.name}
                    </span>
                    <span className="block truncate text-[10px] text-content-subtle">
                      {isAll
                        ? t("chatStream.webhook.mentionAllDesc", { n: webhookChannels.length })
                        : `@notify:${cand.channel.name}`}
                    </span>
                  </span>
                  {kindLabel && (
                    <span className="shrink-0 rounded border border-edge bg-surface-muted px-1.5 py-0.5 text-[10px] text-content-subtle">
                      {kindLabel}
                    </span>
                  )}
                </button>
              );
            })
          )
        ) : scopedPlugin ? (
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
            {isBotMention && visiblePeerBots.length > 0 && (
              <div
                className={cn(
                  resolvedTab === "all" &&
                    (visibleBotProjects.length > 0 ||
                      (authorizedBotProjects.length === 0 && !effectiveQuery.trim()) ||
                      showVisibleWebhook ||
                      visiblePluginTriggers.length > 0) &&
                    "mb-1 border-b border-edge/60 pb-1",
                )}
              >
                {resolvedTab === "all" && (
                  <div className="px-2 pb-0.5 pt-1 text-[10px] font-medium uppercase tracking-wide text-content-subtle">
                    {t("bots.peerMention.sectionPeers")}
                  </div>
                )}
                {visiblePeerBots.map((peer, bIdx) => {
                  const isActive = bIdx === activeIdx;
                  const isAlreadyPicked = selectedPeerBotSet.has(peer.id);
                  const peerDefaultProj = peer.defaultProjectId
                    ? allProjects.find((p) => p.id === peer.defaultProjectId)?.name
                    : null;
                  return (
                    <button
                      key={peer.id}
                      type="button"
                      data-idx={bIdx}
                      onMouseEnter={() => setActiveIdx(bIdx)}
                      onClick={() => onPickPeerBot?.(peer)}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-md px-2 text-left text-[12px] transition-colors",
                        isElectron ? "py-1.5" : "min-h-[42px] py-2 active:bg-surface-hover",
                        isActive
                          ? "bg-accent/15 text-content ring-1 ring-inset ring-accent/40"
                          : "text-content hover:bg-surface-hover",
                      )}
                    >
                      <BotAvatarView
                        avatar={{
                          icon: peer.avatar.icon,
                          color: peer.avatar.color || "#6366f1",
                          imageUrl: peer.avatar.imageUrl,
                        }}
                        name={peer.name}
                        size={20}
                        radius={6}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate font-medium">@{peer.name}</span>
                          {peerDefaultProj && (
                            <span className="shrink-0 rounded bg-surface-muted px-1.5 py-0.2 text-[9.5px] text-content-subtle">
                              {peerDefaultProj}
                            </span>
                          )}
                        </span>
                        <span className="block truncate text-[10px] text-content-subtle">
                          {peer.description.trim() || `@${peer.slug}`}
                        </span>
                      </span>
                      {isAlreadyPicked && (
                        <IconCheck size={12} className="shrink-0 text-accent" />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
            {isBotMention && (resolvedTab === "all" || resolvedTab === "project") && (
              <div
                className={cn(
                  resolvedTab === "all" &&
                    (showVisibleWebhook || visiblePluginTriggers.length > 0) &&
                    "mb-1 border-b border-edge/60 pb-1",
                )}
              >
                {resolvedTab === "all" &&
                  (visiblePeerBots.length > 0 || showVisibleWebhook || visiblePluginTriggers.length > 0) &&
                  (visibleBotProjects.length > 0 || (authorizedBotProjects.length === 0 && !effectiveQuery.trim())) && (
                    <div className="px-2 pb-0.5 pt-1 text-[10px] font-medium uppercase tracking-wide text-content-subtle">
                      {t("bots.projectMention.sectionProjects")}
                    </div>
                  )}
                {authorizedBotProjects.length === 0 && !effectiveQuery.trim() && bot ? (
                  <div className="flex items-center justify-between gap-2 rounded-md px-2 py-2 text-[11px] text-content-subtle">
                    <span className="truncate">{t("bots.projectMention.noAuthorized")}</span>
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        openBotDetail(bot.id, "settings");
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-edge bg-surface px-2 py-0.5 text-[10.5px] font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
                    >
                      <IconSettings size={11} />
                      <span>{t("bots.projectMention.configure")}</span>
                    </button>
                  </div>
                ) : (
                  visibleBotProjects.map((proj, pIdx) => {
                    const idx = peerBotsOffset + pIdx;
                    const isActive = idx === activeIdx;
                    const isDefault = proj.id === bot?.defaultProjectId;
                    const isAlreadyPicked = selectedBotProjectSet.has(proj.id);
                    return (
                      <button
                        key={proj.id}
                        type="button"
                        data-idx={idx}
                        onMouseEnter={() => setActiveIdx(idx)}
                        onClick={() => onPickBotProject?.(proj)}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-md px-2 text-left text-[12px] transition-colors",
                          isElectron ? "py-1.5" : "min-h-[42px] py-2 active:bg-surface-hover",
                          isActive
                            ? "bg-accent/15 text-content ring-1 ring-inset ring-accent/40"
                            : "text-content hover:bg-surface-hover",
                        )}
                      >
                        <IconFolder
                          size={14}
                          className={cn("shrink-0", isActive ? "text-accent" : "text-content-subtle")}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate font-medium">{proj.name}</span>
                            {isDefault && (
                              <span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.2 text-[9.5px] font-medium text-accent">
                                {t("bots.projectMention.defaultTag")}
                              </span>
                            )}
                          </span>
                          <span className="block truncate font-mono text-[10px] text-content-subtle">
                            {proj.path}
                          </span>
                        </span>
                        {isAlreadyPicked && (
                          <IconCheck size={12} className="shrink-0 text-accent" />
                        )}
                      </button>
                    );
                  })
                )}
              </div>
            )}
            {showVisibleWebhook && (
              <div
                className={cn(
                  resolvedTab === "all" &&
                    (visiblePluginTriggers.length > 0 || visibleFiles.length > 0) &&
                    "mb-1 border-b border-edge/60 pb-1",
                )}
              >
                {resolvedTab === "all" && isBotMention && (
                  <div className="px-2 pb-0.5 pt-1 text-[10px] font-medium uppercase tracking-wide text-content-subtle">
                    {t("bots.projectMention.sectionNotify")}
                  </div>
                )}
                <div
                  key="__webhook_notify__"
                  data-idx={peerBotsOffset + botProjectsOffset}
                  onMouseEnter={() => setActiveIdx(peerBotsOffset + botProjectsOffset)}
                  onClick={() => {
                    if (onSelectWebhookNotifyPrefix) onSelectWebhookNotifyPrefix();
                    else onPickWebhookNotify?.(null);
                  }}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors",
                    activeIdx === peerBotsOffset + botProjectsOffset
                      ? "bg-accent/15 text-content ring-1 ring-inset ring-accent/40"
                      : "text-content hover:bg-surface-hover",
                  )}
                >
                  <IconBell size={15} className="shrink-0 text-amber-500" />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 truncate font-medium">
                      <span className="font-mono text-amber-500">
                        @notify{onSelectWebhookNotifyPrefix ? ":" : ""}
                      </span>
                      <span>{t("chatStream.webhook.mentionTitle")}</span>
                    </span>
                    <span className="block truncate text-[10px] text-content-subtle">
                      {t("chatStream.webhook.mentionDesc")}
                    </span>
                  </span>
                  {onSelectWebhookNotifyPrefix && (
                    <span className="shrink-0 text-[11px] text-content-subtle">
                      {t("chatStream.webhook.mentionPickChannel")} ›
                    </span>
                  )}
                </div>
              </div>
            )}
            {visiblePluginTriggers.length > 0 && (
              <div
                className={cn(
                  resolvedTab === "all" &&
                    !isBotMention &&
                    visibleFiles.length > 0 &&
                    "mb-1 border-b border-edge/60 pb-1",
                )}
              >
                {resolvedTab === "all" && isBotMention && (
                  <div className="px-2 pb-0.5 pt-1 text-[10px] font-medium uppercase tracking-wide text-content-subtle">
                    {t("bots.projectMention.sectionPluginsOnly")}
                  </div>
                )}
                {visiblePluginTriggers.map((desc, pIdx) => {
                  const idx = peerBotsOffset + botProjectsOffset + visibleWebhookOffset + pIdx;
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
            {isBotMention ? (
              visiblePeerBots.length === 0 &&
              visibleBotProjects.length === 0 &&
              !showVisibleWebhook &&
              visiblePluginTriggers.length === 0 &&
              !(
                (resolvedTab === "all" || resolvedTab === "project") &&
                authorizedBotProjects.length === 0 &&
                !effectiveQuery.trim() &&
                bot
              ) && (
                <div className="px-3 py-6 text-center text-[12px] text-content-subtle">
                  {resolvedTab === "all"
                    ? t("chat.mention.noMatch")
                    : t("chat.mention.noMatchCategory")}
                </div>
              )
            ) : resolvedTab === "plugin" || resolvedTab === "notify" ? (
              visiblePluginTriggers.length === 0 && !showVisibleWebhook && (
                <div className="px-3 py-6 text-center text-[12px] text-content-subtle">
                  {t("chat.mention.noMatchCategory")}
                </div>
              )
            ) : !projectPath ? (
              !showVisibleWebhook && visiblePluginTriggers.length === 0 && (
                <div className="px-3 py-6 text-center text-[12px] text-content-subtle">
                  {t("chat.mention.openProjectFirst")}
                </div>
              )
            ) : loading && visibleFiles.length === 0 ? (
              <div className="flex items-center justify-center gap-1.5 px-3 py-6 text-[12px] text-content-subtle">
                <IconLoader2 size={14} className="animate-spin" />
                {t("chat.mention.searching")}
              </div>
            ) : visibleFiles.length === 0 ? (
              !showVisibleWebhook && visiblePluginTriggers.length === 0 && (
                <div className="px-3 py-6 text-center text-[12px] text-content-subtle">
                  {resolvedTab === "all"
                    ? t("chat.mention.noMatch")
                    : t("chat.mention.noMatchCategory")}
                </div>
              )
            ) : (
              visibleFiles.map((f, fIdx) => {
                const idx =
                  peerBotsOffset +
                  botProjectsOffset +
                  visibleWebhookOffset +
                  visiblePluginTriggers.length +
                  fIdx;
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
                      "flex w-full items-center gap-2 rounded-md px-2 text-left text-[12px] transition-colors",
                      isElectron ? "py-1.5" : "min-h-[42px] py-2 active:bg-surface-hover",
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
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span>
              <kbd className="rounded border border-edge px-1">↑</kbd>
              <kbd className="ml-0.5 rounded border border-edge px-1">↓</kbd>
              {" "}{t("chat.kbd.navigate")}
            </span>
            {showTabs && (
              <span>
                <kbd className="rounded border border-edge px-1">Tab</kbd>
                {" "}{t("chat.mention.switchTab")}
              </span>
            )}
            <span>
              <kbd className="rounded border border-edge px-1">↵</kbd>
              {" "}{mode === "attach" ? t("chat.mention.confirm") : t("chat.mention.select")}
            </span>
          </span>
          <span className="shrink-0">{t("chat.mention.count", { n: totalItems })}</span>
        </div>
      )}
    </div>
  );
}
