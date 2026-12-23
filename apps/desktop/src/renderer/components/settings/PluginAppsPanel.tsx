/**
 * Plugin Platform v2 — Settings panel for App Extensions (`PluginAppsPane`).
 *
 * Mounted as the third tab ("应用扩展" / "App Extensions") inside PluginsPanel.
 * Supports:
 *  - Install from local folder, .zip archive, or Git URL
 *  - Mount / unmount Dev folders (with live fs.watch hot-reload & mandatory approval)
 *  - Execution tier badges (data / declarative / sandboxed-ui / trusted-worker)
 *  - Approval & permission-diff review dialog (FNV-1a fingerprint diff)
 *  - Enable / disable switch, uninstall / unmount
 *  - Dynamic declarative `settings[]` form per plugin (`settings:own`)
 *  - Inline throttled runtime console / worker log viewer
 *  - Phase 3 trusted-worker status & Start/Restart/Stop controls
 *  - Git-sourced installs: update check on open (ls-remote SHA vs. recorded
 *    commit, cached 60s in main) + "update to vX" button; local/zip installs:
 *    "sync from source" (the install is a snapshot copy)
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { cn } from "@renderer/lib/cn.js";
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { Button, Input, ConfirmDialog, Switch } from "@renderer/components/ui/index.js";
import {
  PluginAppApprovalDialog,
  resolveLocalized,
  tierBadgeClass,
  tierLabelKey,
} from "@renderer/components/plugins/PluginAppApprovalDialog.js";
import { PluginIcon } from "@renderer/components/plugins/PluginIcon.js";
import { isResyncablePlugin } from "@renderer/components/plugins/pluginSource.js";
import {
  DEFAULT_PLUGIN_APPS_REPO_URL,
  type PluginAppCatalogEntry,
  type PluginAppInfo,
  type PluginAppLogEntry,
  type PluginAppProjectCandidate,
  type PluginAppSettingField,
  type PluginAppUpdateInfo,
} from "@contracts/ipc";
import {
  IconChevronDown,
  IconChevronRight,
  IconDownload,
  IconFileZip,
  IconFolderOpen,
  IconGitBranch,
  IconLoader2,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconTrash,
  IconX,
} from "@renderer/lib/icons.js";

const EMPTY_LOGS: PluginAppLogEntry[] = [];

export function PluginAppsPane({ className }: { className?: string }) {
  const { t, locale } = useI18n();
  const plugins = useSessionStore((s) => s.pluginApps);
  const reloadPluginApps = useSessionStore((s) => s.reloadPluginApps);
  const logsByKey = useSessionStore((s) => s.pluginAppLogsByKey);
  const clearPluginAppLogs = useSessionStore((s) => s.clearPluginAppLogs);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const projects = useSessionStore((s) => s.projects);

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "enabled" | "pending">("all");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [discovered, setDiscovered] = useState<PluginAppProjectCandidate[]>([]);

  const [showGitForm, setShowGitForm] = useState(false);
  const [gitUrl, setGitUrl] = useState("");
  const [gitRef, setGitRef] = useState("");

  const [reviewPlugin, setReviewPlugin] = useState<PluginAppInfo | null>(null);
  const [pendingRemove, setPendingRemove] = useState<PluginAppInfo | null>(null);

  const [catalogEntries, setCatalogEntries] = useState<PluginAppCatalogEntry[]>([]);
  const [catalogRepoUrl, setCatalogRepoUrl] = useState(DEFAULT_PLUGIN_APPS_REPO_URL);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogRefreshing, setCatalogRefreshing] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const bgSyncTriedRef = useRef(false);

  // Git update check (main caches results 60s and invalidates on any install
  // record change, so re-opening the panel soon after is free).
  const [updatesByKey, setUpdatesByKey] = useState<Record<string, PluginAppUpdateInfo>>({});
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updatesError, setUpdatesError] = useState<string | null>(null);
  const updateCheckSeqRef = useRef(0);

  const activeProjectPath = useMemo(
    () => projects.find((p) => p.id === activeProjectId)?.path ?? null,
    [projects, activeProjectId],
  );

  const loadCatalog = useCallback(async (refresh = false, silentError = false) => {
    if (refresh) setCatalogRefreshing(true);
    else setCatalogLoading(true);
    try {
      const res = await api.pluginApps.catalogList({ refresh });
      setCatalogRepoUrl(res.repoUrl);
      setCatalogEntries(res.entries);
      if (res.error && !silentError) {
        setCatalogError(res.error);
      } else if (!res.error) {
        setCatalogError(null);
      }
      return res;
    } catch (err) {
      if (!silentError) {
        setCatalogError((err as Error).message);
      }
      return null;
    } finally {
      setCatalogLoading(false);
      setCatalogRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void reloadPluginApps();
  }, [reloadPluginApps]);

  const loadUpdates = useCallback(
    async (
      force: boolean,
      silent: boolean,
    ): Promise<{
      res: Awaited<ReturnType<typeof api.pluginApps.checkUpdates>> | null;
      error: string | null;
      superseded?: boolean;
    }> => {
      const seq = ++updateCheckSeqRef.current;
      setCheckingUpdates(true);
      try {
        const res = await api.pluginApps.checkUpdates({ force });
        if (seq !== updateCheckSeqRef.current) return { res: null, error: null, superseded: true };
        const map: Record<string, PluginAppUpdateInfo> = {};
        for (const r of res.results) map[r.key] = r;
        setUpdatesByKey(map);
        const errMsg = res.ok ? null : (res.results.find((r) => r.error)?.error ?? null);
        setUpdatesError(errMsg);
        return { res, error: errMsg };
      } catch (err) {
        if (seq !== updateCheckSeqRef.current) return { res: null, error: null, superseded: true };
        const errMsg = (err as Error).message;
        if (!silent) setUpdatesError(errMsg);
        return { res: null, error: errMsg };
      } finally {
        if (seq === updateCheckSeqRef.current) setCheckingUpdates(false);
      }
    },
    [],
  );

  // Auto-check once per panel open. Only a fresh (non-cached) result with
  // updates announces itself — a cached re-open just shows the inline buttons.
  useEffect(() => {
    let cancelled = false;
    const startedAt = Date.now();
    void loadUpdates(false, true).then(({ res }) => {
      if (cancelled || !res || res.checkedAt < startedAt) return;
      const n = res.results.filter((r) => r.hasUpdate).length;
      if (n > 0) {
        useToastStore.getState().push({
          kind: "info",
          title: t("settings.pluginApps.updatesAvailableToast", { n }),
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadUpdates, t]);

  const handleCheckUpdates = async () => {
    const { res, error: errMsg, superseded } = await loadUpdates(true, false);
    if (superseded) return;
    if (!res) {
      useToastStore.getState().push({
        kind: "error",
        title: t("settings.pluginApps.updateCheckFailedToast"),
        body: errMsg ?? undefined,
      });
      return;
    }
    const n = res.results.filter((r) => r.hasUpdate).length;
    useToastStore.getState().push({
      kind: "info",
      title:
        n > 0
          ? t("settings.pluginApps.updatesAvailableToast", { n })
          : t("settings.pluginApps.upToDateToast"),
    });
  };

  useEffect(() => {
    let cancelled = false;
    void loadCatalog(false).then((res) => {
      if (cancelled || !res || bgSyncTriedRef.current) return;
      const stale = res.syncedAt == null || Date.now() - res.syncedAt > 60_000;
      if (stale) {
        bgSyncTriedRef.current = true;
        void loadCatalog(true, true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadCatalog]);

  useEffect(() => {
    if (!activeProjectPath) {
      setDiscovered([]);
      return;
    }
    let cancelled = false;
    void api.pluginApps
      .discoverInProject({ projectPath: activeProjectPath })
      .then((res) => {
        if (!cancelled) setDiscovered(res.candidates);
      })
      .catch(() => {
        if (!cancelled) setDiscovered([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeProjectPath, plugins]);

  const unmountedCandidates = useMemo(
    () => discovered.filter((c) => !c.alreadyMounted),
    [discovered],
  );

  const catalogByKey = useMemo(() => {
    const m = new Map<string, PluginAppCatalogEntry>();
    for (const c of catalogEntries) {
      m.set(c.key, c);
    }
    return m;
  }, [catalogEntries]);

  const installedKeySet = useMemo(() => new Set(plugins.map((p) => p.key)), [plugins]);
  const devIdMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of plugins) {
      if (p.isDev) m.set(p.id, p.key);
    }
    return m;
  }, [plugins]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return plugins.filter((p) => {
      if (filter === "enabled" && !p.enabled) return false;
      if (filter === "pending" && !p.needsReapproval) return false;
      if (!q) return true;
      const name = resolveLocalized(p.displayName, locale).toLowerCase();
      const desc = resolveLocalized(p.description, locale).toLowerCase();
      return (
        p.key.toLowerCase().includes(q) ||
        name.includes(q) ||
        desc.includes(q) ||
        p.capabilities.some((c) => c.toLowerCase().includes(q))
      );
    });
  }, [plugins, filter, query, locale]);

  const filteredCatalog = useMemo(() => {
    if (filter !== "all") return [];
    const q = query.trim().toLowerCase();
    return catalogEntries.filter((entry) => {
      if (installedKeySet.has(entry.key)) return false;
      if (!q) return true;
      const name = resolveLocalized(entry.displayName, locale).toLowerCase();
      const desc = resolveLocalized(entry.description, locale).toLowerCase();
      return (
        entry.key.toLowerCase().includes(q) ||
        entry.id.toLowerCase().includes(q) ||
        name.includes(q) ||
        desc.includes(q) ||
        entry.capabilities.some((c) => c.toLowerCase().includes(q))
      );
    });
  }, [catalogEntries, installedKeySet, filter, query, locale]);

  const afterInstall = useCallback(
    async (
      res: { ok: boolean; error?: string; plugin?: PluginAppInfo },
      opts?: { isUpdate?: boolean; updatedKey?: string },
    ) => {
      if (!res.ok) {
        setError(res.error ?? "Install failed");
        return;
      }
      setError(null);
      if (opts?.isUpdate && res.plugin) {
        const updated = res.plugin;
        const targetKey = opts.updatedKey ?? updated.key;
        const cleared: PluginAppUpdateInfo = {
          key: updated.key,
          hasUpdate: false,
          currentVersion: updated.version,
          ...(updated.installedCommit ? { currentCommit: updated.installedCommit } : {}),
          ...(updated.installedCommit ? { latestCommit: updated.installedCommit } : {}),
        };
        setUpdatesByKey((prev) => ({
          ...prev,
          [targetKey]: { ...cleared, key: targetKey },
          [updated.key]: cleared,
        }));
        if (!updated.needsReapproval) {
          useToastStore.getState().push({
            kind: "info",
            title: t("settings.pluginApps.updatedToast", {
              name: resolveLocalized(updated.displayName, locale) || updated.key,
              version: updated.version,
            }),
          });
        }
      }
      await reloadPluginApps();
      // Install records changed → main's update-check cache is stale; re-evaluate.
      void loadUpdates(false, true);
      if (res.plugin && res.plugin.needsReapproval) {
        setReviewPlugin(res.plugin);
      }
    },
    [reloadPluginApps, loadUpdates, locale, t],
  );

  const handleCatalogInstall = async (
    subpath: string,
    isUpdate = false,
    updatedKey?: string,
  ) => {
    setBusyKey(`catalog:${subpath}`);
    try {
      const res = await api.pluginApps.catalogInstall({ subpath });
      await afterInstall(res, isUpdate ? { isUpdate: true, updatedKey } : undefined);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  /** Pull the newest commit of a git-sourced install (main routes git vs. catalog). */
  const handleUpdate = async (plugin: PluginAppInfo) => {
    setBusyKey(`update:${plugin.key}`);
    try {
      const res = await api.pluginApps.update({ key: plugin.key });
      if (!res.ok && res.error?.includes("no git source")) {
        // Legacy record without a resolvable source: the catalog's own install
        // path still works when it knows this plugin.
        const fallback = catalogByKey.get(plugin.key);
        if (fallback && !fallback.error) {
          await handleCatalogInstall(fallback.subpath, true, plugin.key);
          return;
        }
      }
      await afterInstall(res, { isUpdate: true, updatedKey: plugin.key });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  /** Re-copy a local/zip install from its recorded source folder. */
  const handleResync = async (plugin: PluginAppInfo) => {
    setBusyKey(`resync:${plugin.key}`);
    try {
      const res = await api.pluginApps.resync({ key: plugin.key });
      await afterInstall(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  const handleInstallLocalFolder = async () => {
    const { path: picked } = await api.pickFolder();
    if (!picked) return;
    setBusyKey("install:dir");
    try {
      const res = await api.pluginApps.installLocal({ localPath: picked });
      await afterInstall(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  const handleInstallLocalZip = async () => {
    const { paths } = await api.pickFiles({ title: t("settings.pluginApps.installLocalZip") });
    const picked = paths?.[0];
    if (!picked) return;
    setBusyKey("install:zip");
    try {
      const res = await api.pluginApps.installLocal({ localPath: picked });
      await afterInstall(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  const handleInstallGit = async () => {
    if (!gitUrl.trim()) return;
    setBusyKey("install:git");
    try {
      const res = await api.pluginApps.installGit({
        url: gitUrl.trim(),
        ref: gitRef.trim() || undefined,
      });
      await afterInstall(res);
      if (res.ok) {
        setGitUrl("");
        setGitRef("");
        setShowGitForm(false);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  const handleAddDevFolder = async () => {
    const { path: picked } = await api.pickFolder();
    if (!picked) return;
    setBusyKey("dev:add");
    try {
      const res = await api.pluginApps.devAdd({ folderPath: picked });
      await afterInstall(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  const handleMountDiscovered = async (folderPath: string) => {
    setBusyKey(`discover:${folderPath}`);
    try {
      const res = await api.pluginApps.devAdd({ folderPath });
      await afterInstall(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleEnabled = async (plugin: PluginAppInfo, next: boolean) => {
    if (next && plugin.needsReapproval) {
      setReviewPlugin(plugin);
      return;
    }
    setBusyKey(`toggle:${plugin.key}`);
    try {
      const res = await api.pluginApps.setEnabled({ key: plugin.key, enabled: next });
      if (!res.ok) setError(res.error ?? "Failed to update state");
      else setError(null);
      await reloadPluginApps();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  const handleApprove = async (plugin: PluginAppInfo) => {
    setBusyKey(`approve:${plugin.key}`);
    try {
      const res = await api.pluginApps.approve({
        key: plugin.key,
        fingerprint: plugin.fingerprint,
        enable: true,
      });
      if (!res.ok) setError(res.error ?? "Approval failed");
      else {
        setError(null);
        setReviewPlugin(null);
      }
      await reloadPluginApps();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  const handleConfirmRemove = async () => {
    const target = pendingRemove;
    setPendingRemove(null);
    if (!target) return;
    setBusyKey(`remove:${target.key}`);
    try {
      const res = target.isDev
        ? await api.pluginApps.devRemove({ folderPath: target.installPath })
        : await api.pluginApps.remove({ key: target.key });
      if (!res.ok) setError(res.error ?? "Remove failed");
      else setError(null);
      await reloadPluginApps();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  const handleWorkerAction = async (key: string, action: "start" | "stop" | "restart") => {
    setBusyKey(`worker:${key}`);
    try {
      const res = await api.pluginApps.workerAction({ key, action });
      if (!res.ok) setError(res.error ?? "Worker action failed");
      else setError(null);
      await reloadPluginApps();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  const enabledCount = plugins.filter((p) => p.enabled).length;
  const pendingCount = plugins.filter((p) => p.needsReapproval).length;

  return (
    <div className={cn("mt-3 flex-col gap-3", className)}>
      <p className="text-[0.82em] text-content-subtle">{t("settings.pluginApps.desc")}</p>

      {error && (
        <div className="flex items-start justify-between gap-2 rounded border border-danger/40 bg-danger/5 px-3 py-2 text-[0.7857em] text-danger">
          <span className="break-all">{error}</span>
          <button
            type="button"
            className="shrink-0 text-content-subtle hover:text-content"
            onClick={() => setError(null)}
          >
            <IconX size={13} />
          </button>
        </div>
      )}

      {/* Toolbar: search + filter + install menu + dev folder */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[180px] flex-1">
          <IconSearch
            size={13}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-content-subtle"
          />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("settings.pluginApps.searchPlaceholder")}
            className="h-8 pl-7 text-xs"
          />
        </div>

        <div className="flex items-center gap-1">
          {(
            [
              ["all", t("settings.pluginApps.filterAll"), plugins.length],
              ["enabled", t("settings.pluginApps.filterEnabled"), enabledCount],
              ["pending", t("settings.pluginApps.filterPending"), pendingCount],
            ] as const
          ).map(([id, label, count]) => (
            <Button
              key={id}
              size="sm"
              variant={filter === id ? "primary" : "secondary"}
              className="h-7 gap-1 px-2 text-[0.7857em]"
              onClick={() => setFilter(id)}
            >
              <span>{label}</span>
              <span className="opacity-70">{count}</span>
            </Button>
          ))}
        </div>

        <Button
          size="sm"
          variant="outline"
          className="h-8 gap-1.5 text-xs"
          disabled={busyKey != null}
          onClick={() => void handleAddDevFolder()}
        >
          <IconFolderOpen size={13} />
          {t("settings.pluginApps.addDevFolder")}
        </Button>

        <Menu.Root>
          <Menu.Trigger
            render={
              <Button size="sm" variant="primary" className="h-8 gap-1 text-xs" disabled={busyKey != null}>
                <IconPlus size={13} />
                {t("settings.pluginApps.installMenu")}
              </Button>
            }
          />
          <Menu.Portal>
            <Menu.Positioner align="end" sideOffset={4}>
              <Menu.Popup className="z-50 min-w-[180px] rounded-md border border-edge bg-surface py-1 shadow-xl">
                <Menu.Item
                  className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-xs text-content-muted outline-none data-[highlighted]:bg-surface-muted"
                  onClick={() => void handleInstallLocalFolder()}
                >
                  <IconFolderOpen size={13} />
                  {t("settings.pluginApps.installLocalDir")}
                </Menu.Item>
                <Menu.Item
                  className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-xs text-content-muted outline-none data-[highlighted]:bg-surface-muted"
                  onClick={() => void handleInstallLocalZip()}
                >
                  <IconFileZip size={13} />
                  {t("settings.pluginApps.installLocalZip")}
                </Menu.Item>
                <Menu.Item
                  className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-xs text-content-muted outline-none data-[highlighted]:bg-surface-muted"
                  onClick={() => setShowGitForm(true)}
                >
                  <IconGitBranch size={13} />
                  {t("settings.pluginApps.installGit")}
                </Menu.Item>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      </div>

      {/* Inline Git install form */}
      {showGitForm && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-edge bg-surface-muted/40 p-2.5">
          <Input
            value={gitUrl}
            onChange={(e) => setGitUrl(e.target.value)}
            placeholder={t("settings.pluginApps.gitUrlPlaceholder")}
            className="h-8 min-w-[220px] flex-1 font-mono text-xs"
          />
          <Input
            value={gitRef}
            onChange={(e) => setGitRef(e.target.value)}
            placeholder={t("settings.pluginApps.gitRefPlaceholder")}
            className="h-8 w-36 font-mono text-xs"
          />
          <Button
            size="sm"
            variant="primary"
            className="h-8"
            disabled={!gitUrl.trim() || busyKey != null}
            onClick={() => void handleInstallGit()}
          >
            {busyKey === "install:git" ? (
              <IconLoader2 size={13} className="animate-spin" />
            ) : (
              t("settings.pluginApps.gitInstallBtn")
            )}
          </Button>
          <Button size="sm" variant="ghost" className="h-8" onClick={() => setShowGitForm(false)}>
            {t("settings.pluginApps.cancel")}
          </Button>
        </div>
      )}

      {/* Auto-discovered unmounted plugins in <activeProject>/mcode-plugins/ */}
      {unmountedCandidates.length > 0 && (
        <div className="rounded-xl border border-accent/35 bg-accent/5 p-3">
          <div className="mb-2 flex items-center gap-1.5 text-[0.7857em] font-medium text-accent">
            <IconSparkles size={13} />
            <span>{t("settings.pluginApps.discoveredTitle")}</span>
          </div>
          <div className="flex flex-col gap-1.5">
            {unmountedCandidates.map((c) => {
              const title = resolveLocalized(c.displayName, locale) || c.id;
              const desc = resolveLocalized(c.description, locale);
              const isBusy = busyKey === `discover:${c.folderPath}`;
              return (
                <div
                  key={c.folderPath}
                  className="flex items-center justify-between gap-2.5 rounded-lg border border-edge bg-surface px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[0.8571em] font-medium text-content">
                        {title}
                      </span>
                      <span className="font-mono text-[0.72em] text-content-subtle">{c.id}</span>
                      <span
                        className={cn(
                          "rounded px-1.5 py-0.5 text-[0.7em] font-medium",
                          tierBadgeClass(c.execution),
                        )}
                      >
                        {t(tierLabelKey(c.execution))}
                      </span>
                    </div>
                    {c.error ? (
                      <p className="mt-0.5 truncate text-[0.75em] text-danger">{c.error}</p>
                    ) : desc ? (
                      <p className="mt-0.5 truncate text-[0.75em] text-content-subtle">{desc}</p>
                    ) : null}
                  </div>
                  <Button
                    size="sm"
                    variant="primary"
                    className="h-7 shrink-0 gap-1 px-2.5 text-xs"
                    disabled={busyKey != null || Boolean(c.error)}
                    onClick={() => void handleMountDiscovered(c.folderPath)}
                  >
                    {isBusy && <IconLoader2 size={12} className="animate-spin" />}
                    {t("settings.pluginApps.mountAndReview")}
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Installed / mounted extensions */}
      {filtered.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 px-0.5 text-[11px] font-medium text-content-subtle">
            <span>{t("settings.pluginApps.installedSectionTitle")}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={checkingUpdates || busyKey != null}
                onClick={() => void handleCheckUpdates()}
                className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-content-subtle hover:bg-surface-muted hover:text-content disabled:opacity-60"
              >
                <IconRefresh
                  size={12}
                  className={cn("text-accent", checkingUpdates && "animate-spin")}
                />
                {checkingUpdates
                  ? t("settings.pluginApps.checkingUpdates")
                  : t("settings.pluginApps.checkUpdates")}
              </button>
              <span>{filtered.length}</span>
            </div>
          </div>
          {updatesError && (
            <div className="flex items-start gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/[0.06] px-3 py-1.5 text-[11.5px] text-content-muted">
              <span className="shrink-0 font-medium text-amber-600 dark:text-amber-400">
                {t("settings.pluginApps.updateErrorTitle")}:
              </span>
              <span className="break-all">{updatesError}</span>
            </div>
          )}
          <div className="overflow-hidden rounded-xl border border-edge bg-surface">
            {filtered.map((p) => {
              const expanded = expandedKey === p.key;
              const title = resolveLocalized(p.displayName, locale) || p.key;
              const desc = resolveLocalized(p.description, locale);
              const logs = logsByKey[p.key] ?? EMPTY_LOGS;
              const catalogMatch = !p.isDev ? catalogByKey.get(p.key) : undefined;
              const hasCatalogUpdate =
                catalogMatch != null && !catalogMatch.error && catalogMatch.version !== p.version;
              const upd = updatesByKey[p.key];
              const resyncable = isResyncablePlugin(p);
              // The SHA-based check is authoritative once it ran for this key;
              // before it lands (or when it failed) the catalog's version
              // compare is the only signal for default-repo plugins.
              const gitUpdate = !p.isDev && upd?.hasUpdate ? upd : null;
              const catalogUpdate =
                !p.isDev && !gitUpdate && upd == null && hasCatalogUpdate ? catalogMatch : null;
              const showUpdate = gitUpdate != null || catalogUpdate != null;
              const isFromDefaultRepo =
                !p.isDev &&
                p.sourceKind === "git" &&
                p.sourceIdentity.startsWith(DEFAULT_PLUGIN_APPS_REPO_URL);

              return (
                <div key={p.key} className="border-t border-edge first:border-t-0">
                  <div className="flex items-center gap-2.5 px-3 py-2.5">
                    <button
                      type="button"
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-content-subtle hover:bg-surface-muted hover:text-content"
                      onClick={() => setExpandedKey(expanded ? null : p.key)}
                    >
                      {expanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                    </button>

                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-edge bg-surface-muted/60 text-accent">
                      <PluginIcon icon={p.resolvedIcon} size={16} />
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[0.8571em] font-medium text-content">
                          {title}
                        </span>
                        <span className="font-mono text-[0.72em] text-content-subtle">
                          v{p.version}
                        </span>
                        <span
                          className={cn(
                            "rounded px-1.5 py-0.5 text-[0.7em] font-medium",
                            tierBadgeClass(p.execution),
                          )}
                        >
                          {t(tierLabelKey(p.execution))}
                        </span>
                        {p.isDev && (
                          <span className="rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[0.68em] font-semibold text-accent-strong">
                            {t("settings.pluginApps.devBadge")}
                          </span>
                        )}
                        {isFromDefaultRepo && (
                          <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[0.68em] font-medium text-content-muted">
                            {t("settings.pluginApps.catalogSourceBadge")}
                          </span>
                        )}
                        {p.needsReapproval && !p.error && (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[0.7em] font-medium text-amber-600 dark:text-amber-400">
                            {t("settings.pluginApps.needsApproval")}
                          </span>
                        )}
                      </div>
                      {p.error ? (
                        <p className="mt-0.5 truncate text-[0.75em] text-danger">{p.error}</p>
                      ) : desc ? (
                        <p className="mt-0.5 truncate text-[0.7857em] text-content-subtle">{desc}</p>
                      ) : (
                        <p className="mt-0.5 truncate font-mono text-[0.72em] text-content-subtle/70">
                          {p.key}
                        </p>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {showUpdate && (() => {
                        const isUpdating =
                          busyKey === `update:${p.key}` ||
                          (catalogUpdate != null && busyKey === `catalog:${catalogUpdate.subpath}`);
                        const hasVersionBump =
                          gitUpdate?.latestVersion != null &&
                          gitUpdate.latestVersion !== p.version;
                        return (
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 gap-1 px-2 text-xs"
                            disabled={busyKey != null}
                            onClick={() => {
                              if (gitUpdate || p.sourceKind === "git") void handleUpdate(p);
                              else if (catalogUpdate)
                                void handleCatalogInstall(catalogUpdate.subpath, true, p.key);
                            }}
                          >
                            {isUpdating ? (
                              <IconLoader2 size={12} className="animate-spin" />
                            ) : (
                              <IconDownload size={12} />
                            )}
                            {gitUpdate
                              ? hasVersionBump
                                ? t("settings.pluginApps.catalogUpdate", {
                                    version: gitUpdate.latestVersion!,
                                  })
                                : t("settings.pluginApps.updateToLatest")
                              : t("settings.pluginApps.catalogUpdate", {
                                  version: catalogUpdate?.version ?? "",
                                })}
                          </Button>
                        );
                      })()}
                      {resyncable && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 gap-1 px-2 text-xs text-content-muted"
                          disabled={busyKey != null}
                          title={p.sourceIdentity}
                          onClick={() => void handleResync(p)}
                        >
                          {busyKey === `resync:${p.key}` ? (
                            <IconLoader2 size={12} className="animate-spin" />
                          ) : (
                            <IconRefresh size={12} />
                          )}
                          {t("settings.pluginApps.resyncFromSource")}
                        </Button>
                      )}
                      {p.needsReapproval && !p.error && (
                        <Button
                          size="sm"
                          variant="secondary"
                          className="h-7 text-xs"
                          disabled={busyKey != null}
                          onClick={() => setReviewPlugin(p)}
                        >
                          {t("settings.pluginApps.reviewApprove")}
                        </Button>
                      )}
                      <Switch
                        label={title}
                        checked={p.enabled}
                        disabled={busyKey != null || Boolean(p.error)}
                        onCheckedChange={(checked) => void handleToggleEnabled(p, checked)}
                      />
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-content-subtle hover:text-danger"
                        title={
                          p.isDev
                            ? t("settings.pluginApps.unmountDev")
                            : t("settings.pluginApps.remove")
                        }
                        disabled={busyKey != null}
                        onClick={() => setPendingRemove(p)}
                      >
                        <IconTrash size={13} />
                      </Button>
                  </div>
                </div>

                {expanded && (
                  <div className="space-y-3 border-t border-edge bg-surface-muted/25 px-4 py-3 text-xs">
                    {/* Metadata & contributions */}
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-[0.85em] text-content-subtle">
                      <span>
                        ID: <code className="text-content">{p.key}</code>
                      </span>
                      <span>
                        {t("settings.pluginApps.approvalSource")}:{" "}
                        <code className="text-content">{p.sourceKind}</code>
                      </span>
                      <span className="truncate max-w-md" title={p.installPath}>
                        {p.installPath}
                      </span>
                      {resyncable && (
                        <span className="max-w-md truncate" title={p.sourceIdentity}>
                          {t("settings.pluginApps.sourcePath")}:{" "}
                          <code className="text-content">{p.sourceIdentity}</code>
                        </span>
                      )}
                      {p.installedCommit && (
                        <span title={p.installedCommit}>
                          {t("settings.pluginApps.installedCommit")}:{" "}
                          <code className="text-content">{p.installedCommit.slice(0, 10)}</code>
                          {upd?.hasUpdate && upd.latestCommit && (
                            <span className="text-amber-600 dark:text-amber-400">
                              {" → "}
                              <code>{upd.latestCommit.slice(0, 10)}</code>
                            </span>
                          )}
                        </span>
                      )}
                      {upd?.error && (
                        <span className="break-all text-amber-600 dark:text-amber-400">
                          {t("settings.pluginApps.updateErrorTitle")}: {upd.error}
                        </span>
                      )}
                    </div>

                    {/* Capabilities */}
                    {p.capabilities.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-content-subtle">
                          {t("settings.pluginApps.approvalCaps")}:
                        </span>
                        {p.capabilities.map((cap) => (
                          <span
                            key={cap}
                            className="rounded border border-edge bg-surface px-1.5 py-0.5 font-mono text-[0.85em] text-content-muted"
                          >
                            {cap}
                          </span>
                        ))}
                      </div>
                    )}

                    {/* Contributes summary */}
                    <div className="flex flex-wrap gap-2 text-[0.85em]">
                      {(p.contributesSummary.editorThemes.length > 0 ||
                        p.contributesSummary.terminalThemes.length > 0) && (
                        <span className="rounded bg-surface px-2 py-0.5 text-content-muted">
                          {t("settings.pluginApps.contributesThemes")}:{" "}
                          {p.contributesSummary.editorThemes.length +
                            p.contributesSummary.terminalThemes.length}
                        </span>
                      )}
                      {p.contributesSummary.syntaxes.length > 0 && (
                        <span className="rounded bg-surface px-2 py-0.5 text-content-muted">
                          {t("settings.pluginApps.contributesSyntaxes")}:{" "}
                          {p.contributesSummary.syntaxes.join(", ")}
                        </span>
                      )}
                      {p.panels.length > 0 && (
                        <span className="rounded bg-surface px-2 py-0.5 text-content-muted">
                          {t("settings.pluginApps.contributesPanels")}:{" "}
                          {p.panels
                            .map(
                              (panel) =>
                                `${resolveLocalized(panel.title, locale)}${panel.allowMainTab ? ` (${t("settings.pluginApps.contributesMainTab")})` : ""}`,
                            )
                            .join(", ")}
                        </span>
                      )}
                      {p.customEditors.length > 0 && (
                        <span className="rounded bg-surface px-2 py-0.5 text-content-muted">
                          {t("settings.pluginApps.contributesEditors")}:{" "}
                          {p.customEditors.map((e) => e.extensions.join("/")).join(", ")}
                        </span>
                      )}
                    </div>

                    {/* Phase 3 trusted-worker status & controls */}
                    {p.execution === "trusted-worker" && p.enabled && (
                      <div className="flex items-center gap-2 rounded-md border border-edge bg-surface px-2.5 py-2">
                        <span className="text-content-subtle">
                          {t("settings.pluginApps.workerLabel")}:
                        </span>
                        <span className="font-medium text-content">
                          {p.workerStatus === "running"
                            ? t("settings.pluginApps.workerRunning")
                            : p.workerStatus === "starting"
                              ? t("settings.pluginApps.workerStarting")
                              : p.workerStatus === "crashed"
                                ? t("settings.pluginApps.workerCrashed")
                                : t("settings.pluginApps.workerStopped")}
                        </span>
                        <div className="ml-auto flex items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-6 px-2 text-[0.85em]"
                            disabled={busyKey != null}
                            onClick={() => void handleWorkerAction(p.key, "restart")}
                          >
                            <IconRefresh size={11} className="mr-1" />
                            {p.workerStatus === "running"
                              ? t("settings.pluginApps.workerRestart")
                              : t("settings.pluginApps.workerStart")}
                          </Button>
                          {p.workerStatus === "running" && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-6 px-2 text-[0.85em] text-danger"
                              disabled={busyKey != null}
                              onClick={() => void handleWorkerAction(p.key, "stop")}
                            >
                              {t("settings.pluginApps.workerStop")}
                            </Button>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Declarative settings form */}
                    {p.settingsSchema.length > 0 && (
                      <PluginSettingsEditor
                        pluginKey={p.key}
                        schema={p.settingsSchema}
                        locale={locale}
                      />
                    )}

                    {/* Inline runtime logs */}
                    {p.execution !== "data" && (
                      <div className="rounded-md border border-edge bg-surface p-2">
                        <div className="mb-1.5 flex items-center justify-between">
                          <span className="font-medium text-content-muted">
                            {t("settings.pluginApps.logsTitle")} ({logs.length})
                          </span>
                          {logs.length > 0 && (
                            <button
                              type="button"
                              className="text-[0.85em] text-content-subtle hover:text-content"
                              onClick={() => clearPluginAppLogs(p.key)}
                            >
                              {t("settings.pluginApps.logsClear")}
                            </button>
                          )}
                        </div>
                        {logs.length === 0 ? (
                          <div className="text-[0.85em] text-content-subtle">
                            {t("settings.pluginApps.logsEmpty")}
                          </div>
                        ) : (
                          <div className="max-h-36 space-y-1 overflow-y-auto font-mono text-[0.82em]">
                            {logs.map((entry, idx) => (
                              <div
                                key={`${entry.timestamp}-${idx}`}
                                className={cn(
                                  "break-all",
                                  entry.level === "error"
                                    ? "text-danger"
                                    : entry.level === "warn"
                                      ? "text-amber-600 dark:text-amber-400"
                                      : "text-content-muted",
                                )}
                              >
                                [{entry.level.toUpperCase()}] {entry.message}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Default remote repository catalog (https://github.com/huangbh2020/mcode-plugins.git) */}
      {filter === "all" && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className="text-[11px] font-medium text-content-subtle">
                {t("settings.pluginApps.catalogTitle")}
              </span>
              <code
                className="hidden max-w-[260px] truncate rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[10.5px] text-content-subtle sm:inline-block"
                title={catalogRepoUrl}
              >
                {catalogRepoUrl}
              </code>
            </div>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 gap-1 px-2 text-[11px] text-content-subtle hover:text-content"
              disabled={catalogLoading || catalogRefreshing}
              onClick={() => void loadCatalog(true)}
            >
              <IconRefresh size={12} className={cn((catalogLoading || catalogRefreshing) && "animate-spin")} />
              {t("settings.pluginApps.catalogRefresh")}
            </Button>
          </div>

          {catalogError && (
            <div className="rounded-lg border border-amber-500/35 bg-amber-500/[0.06] px-3 py-2 text-[11.5px] text-content-muted">
              {catalogError}
            </div>
          )}

          {catalogLoading && catalogEntries.length === 0 ? (
            <div className="flex items-center justify-center gap-2 rounded-xl border border-edge bg-surface px-4 py-6 text-xs text-content-subtle">
              <IconLoader2 size={14} className="animate-spin text-accent" />
              <span>{t("settings.pluginApps.catalogLoading")}</span>
            </div>
          ) : filteredCatalog.length > 0 ? (
            <div className="overflow-hidden rounded-xl border border-edge bg-surface">
              {filteredCatalog.map((entry) => {
                const title = resolveLocalized(entry.displayName, locale) || entry.id;
                const desc = resolveLocalized(entry.description, locale);
                const isInstalling = busyKey === `catalog:${entry.subpath}`;
                const hasDevMounted = devIdMap.has(entry.id);
                return (
                  <div
                    key={entry.key}
                    className="flex items-center gap-3 border-t border-edge px-3.5 py-2.5 first:border-t-0"
                  >
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-edge bg-surface-muted/60 text-accent">
                      <PluginIcon icon={entry.resolvedIcon} size={16} />
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[0.8571em] font-medium text-content">
                          {title}
                        </span>
                        <span className="font-mono text-[0.72em] text-content-subtle">
                          v{entry.version}
                        </span>
                        <span
                          className={cn(
                            "rounded px-1.5 py-0.5 text-[0.7em] font-medium",
                            tierBadgeClass(entry.execution),
                          )}
                        >
                          {t(tierLabelKey(entry.execution))}
                        </span>
                        {hasDevMounted && (
                          <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[0.68em] font-medium text-accent-strong">
                            {t("settings.pluginApps.catalogDevMounted")}
                          </span>
                        )}
                      </div>
                      {entry.error ? (
                        <p className="mt-0.5 truncate text-[0.75em] text-danger">{entry.error}</p>
                      ) : desc ? (
                        <p className="mt-0.5 truncate text-[0.7857em] text-content-subtle">{desc}</p>
                      ) : (
                        <p className="mt-0.5 truncate font-mono text-[0.72em] text-content-subtle/70">
                          {entry.key}
                        </p>
                      )}
                    </div>

                    <Button
                      size="sm"
                      variant="primary"
                      className="h-7 shrink-0 gap-1.5 px-3 text-xs"
                      disabled={busyKey != null || Boolean(entry.error)}
                      onClick={() => void handleCatalogInstall(entry.subpath)}
                    >
                      {isInstalling && <IconLoader2 size={12} className="animate-spin" />}
                      {t("settings.pluginApps.catalogEnable")}
                    </Button>
                  </div>
                );
              })}
            </div>
          ) : filtered.length === 0 ? (
            <div className="rounded-xl border border-dashed border-edge px-4 py-8 text-center text-xs text-content-subtle">
              {catalogEntries.length === 0
                ? t("settings.pluginApps.empty")
                : t("settings.pluginApps.catalogEmpty")}
            </div>
          ) : null}
        </div>
      )}

      {filter !== "all" && filtered.length === 0 && (
        <div className="rounded-xl border border-dashed border-edge px-4 py-8 text-center text-xs text-content-subtle">
          {t("settings.pluginApps.empty")}
        </div>
      )}

      {/* Approval / Permission Diff Dialog */}
      <PluginAppApprovalDialog
        plugin={reviewPlugin}
        busy={busyKey != null}
        onClose={() => setReviewPlugin(null)}
        onApprove={handleApprove}
      />

      {/* Remove / Unmount Confirm Dialog */}
      <ConfirmDialog
        open={pendingRemove != null}
        title={t("settings.pluginApps.removeConfirmTitle")}
        danger
        description={
          pendingRemove
            ? t("settings.pluginApps.removeConfirmDesc", {
                name: resolveLocalized(pendingRemove.displayName, locale) || pendingRemove.key,
              })
            : ""
        }
        confirmText={
          pendingRemove?.isDev
            ? t("settings.pluginApps.unmountDev")
            : t("settings.pluginApps.remove")
        }
        onOpenChange={(open) => {
          if (!open) setPendingRemove(null);
        }}
        onConfirm={() => void handleConfirmRemove()}
      />
    </div>
  );
}

/** Dynamic form for a plugin's manifest `settings[]` declarations. */
function PluginSettingsEditor({
  pluginKey,
  schema,
  locale,
}: {
  pluginKey: string;
  schema: PluginAppSettingField[];
  locale: "zh" | "en";
}) {
  const { t } = useI18n();
  const [values, setValues] = useState<Record<string, string | number | boolean>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    void api.pluginApps.getSettings({ key: pluginKey }).then((res) => {
      if (active && res.ok) setValues(res.values);
    });
    return () => {
      active = false;
    };
  }, [pluginKey]);

  const savePatch = async (key: string, val: string | number | boolean) => {
    const next = { ...values, [key]: val };
    setValues(next);
    setSaving(true);
    try {
      const res = await api.pluginApps.setSettings({ key: pluginKey, values: { [key]: val } });
      if (res.ok) {
        useToastStore.getState().push({
          kind: "info",
          title: t("settings.pluginApps.settingsSaved"),
        });
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-2 rounded-md border border-edge bg-surface p-2.5">
      <div className="font-medium text-content-muted">{t("settings.pluginApps.settingsTitle")}</div>
      {schema.map((field) => {
        const cur = values[field.key] ?? field.default;
        const label = resolveLocalized(field.title, locale);
        return (
          <div key={field.key} className="flex items-center justify-between gap-3">
            <span className="truncate text-content-muted">{label}</span>
            {field.type === "boolean" ? (
              <Switch
                label={label}
                checked={Boolean(cur)}
                disabled={saving}
                onCheckedChange={(v) => void savePatch(field.key, v)}
              />
            ) : field.type === "select" ? (
              <select
                value={String(cur)}
                disabled={saving}
                onChange={(e) => void savePatch(field.key, e.target.value)}
                className="h-7 rounded border border-edge bg-surface px-2 text-xs text-content"
              >
                {(field.options ?? []).map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {resolveLocalized(opt.label, locale)}
                  </option>
                ))}
              </select>
            ) : field.type === "number" ? (
              <Input
                type="number"
                value={String(cur)}
                disabled={saving}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n)) void savePatch(field.key, n);
                }}
                className="h-7 w-40 text-xs"
              />
            ) : (
              <Input
                type={field.sensitive ? "password" : "text"}
                value={String(cur)}
                disabled={saving}
                onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                onBlur={(e) => void savePatch(field.key, e.target.value)}
                className="h-7 w-56 text-xs"
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
