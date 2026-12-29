/**
 * Plugin Platform v2 — Persistent store & runtime inventory (§4.3).
 *
 * Owns `~/.mcode/plugin-apps/<publisher>.<id>/` and persists state via
 * `SettingRepo`:
 *  - `pluginApps.installed`       installed metadata + approved fingerprint/snapshot
 *  - `pluginApps.enabled`         enabled plugin keys
 *  - `pluginApps.devFolders`      mounted dev directories (override installed same key)
 *  - `pluginApps.storage.<key>`   per-plugin private KV (`storage:own`)
 *  - `pluginApps.settings.<key>`  per-plugin declarative settings (`settings:own`)
 *
 * Electron-free except optional lazy safeStorage for `sensitive: true` settings
 * so headless smoke tests can import this directly.
 */
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import {
  PLUGIN_APP_LIMITS,
  PLUGIN_APPS_DEV_FOLDERS_SETTING_KEY,
  PLUGIN_APPS_ENABLED_SETTING_KEY,
  PLUGIN_APPS_INSTALLED_SETTING_KEY,
  PLUGIN_APPS_SETTINGS_KEY_PREFIX,
  PLUGIN_APPS_STORAGE_KEY_PREFIX,
  type PluginAppApprovalSnapshot,
  type PluginAppDataContributions,
  type PluginAppInfo,
  type PluginAppManifest,
  type PluginAppSettingField,
  type PluginAppSourceKind,
  type PluginAppWorkerStatus,
  type ResolvedPluginIcon,
} from "@contracts/pluginApp";
import { SettingRepo } from "@main/store/repositories.js";
import { MCODE_CONFIG_DIR } from "@main/providers/claude-sdk/customEnv.js";
import {
  loadPluginEditorThemes,
  loadPluginSyntaxes,
  loadPluginTerminalThemes,
  makePluginAppKey,
  resolvePluginIconSpec,
  summarizeManifestContributes,
  validatePluginAppDirectory,
} from "./manifest.js";
import {
  buildApprovalSnapshot,
  computeApprovalFingerprint,
  diffApprovalSnapshots,
} from "./approval.js";

let customPluginAppsRoot: string | null = null;
let appVersionHint = "0.1.54";

interface ResolvedPluginAppsCache {
  list: ResolvedPluginApp[];
  byKey: Map<string, ResolvedPluginApp>;
}

let resolvedPluginAppsCache: ResolvedPluginAppsCache | null = null;

/** Drop the in-memory resolved plugin inventory cache. Must be called whenever
 *  installed/enabled/dev-folder records or on-disk plugin files change. */
export function invalidatePluginAppCache(): void {
  resolvedPluginAppsCache = null;
}

export function setPluginAppsRootForTest(root: string | null): void {
  customPluginAppsRoot = root;
  invalidatePluginAppCache();
}

export function setPluginAppHostVersion(version: string): void {
  appVersionHint = version;
  invalidatePluginAppCache();
}

export function getPluginAppsRoot(): string {
  return customPluginAppsRoot ?? path.join(MCODE_CONFIG_DIR, "plugin-apps");
}

/* ── Persisted record shapes ── */

export interface InstalledPluginAppRecord {
  key: string;
  id: string;
  publisher: string;
  sourceKind: PluginAppSourceKind;
  sourceIdentity: string;
  installedAt: number;
  approvedFingerprint: string | null;
  approvedSnapshot: PluginAppApprovalSnapshot | null;
  /**
   * Update-check metadata (absent on records written before this field existed):
   *  - `installedCommit`  git commit the install was cut from (null for local/zip)
   *  - `installedTreeSha` git tree SHA of the installed plugin directory (scopes
   *                      change detection in monorepos so sibling commits do not
   *                      trigger false updates)
   *  - `ref`              branch/tag pinned at install time (null = remote default)
   *  - `sourceUrl`        git URL update checks can hit (null when unknown, e.g.
   *                      marketplace relative-path entries whose repo URL isn't recorded)
   *  - `sourceSubpath`    plugin root inside the source repo (catalog installs:
   *                      `<repo>#<subpath>`); null = repo root / auto-detected
   */
  installedCommit?: string | null;
  installedTreeSha?: string | null;
  ref?: string | null;
  sourceUrl?: string | null;
  sourceSubpath?: string | null;
}

export interface DevFolderRecord {
  path: string;
  key: string | null;
  approvedFingerprint: string | null;
  approvedSnapshot: PluginAppApprovalSnapshot | null;
  addedAt: number;
}

/* ── Runtime worker status hook (injected by workerManager) ── */

let workerStatusLookup: ((key: string) => PluginAppWorkerStatus | undefined) | null = null;
export function setWorkerStatusLookup(
  fn: ((key: string) => PluginAppWorkerStatus | undefined) | null,
): void {
  workerStatusLookup = fn;
}

/* ── SettingRepo JSON helpers ── */

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = SettingRepo.get(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  SettingRepo.set(key, JSON.stringify(value));
}

export function readInstalledRecords(): InstalledPluginAppRecord[] {
  const list = readJson<InstalledPluginAppRecord[]>(PLUGIN_APPS_INSTALLED_SETTING_KEY, []);
  return Array.isArray(list) ? list : [];
}

export function writeInstalledRecords(list: InstalledPluginAppRecord[]): void {
  writeJson(PLUGIN_APPS_INSTALLED_SETTING_KEY, list);
  invalidatePluginAppCache();
}

export function findInstalledRecord(key: string): InstalledPluginAppRecord | null {
  return readInstalledRecords().find((r) => r.key === key) ?? null;
}

export function readEnabledKeys(): string[] {
  const list = readJson<string[]>(PLUGIN_APPS_ENABLED_SETTING_KEY, []);
  return Array.isArray(list) ? list.filter((x) => typeof x === "string") : [];
}

export function writeEnabledKeys(keys: string[]): void {
  writeJson(PLUGIN_APPS_ENABLED_SETTING_KEY, Array.from(new Set(keys)));
  invalidatePluginAppCache();
}

export function readDevFolderRecords(): DevFolderRecord[] {
  const list = readJson<DevFolderRecord[]>(PLUGIN_APPS_DEV_FOLDERS_SETTING_KEY, []);
  return Array.isArray(list) ? list : [];
}

export function writeDevFolderRecords(list: DevFolderRecord[]): void {
  writeJson(PLUGIN_APPS_DEV_FOLDERS_SETTING_KEY, list);
  invalidatePluginAppCache();
}

/* ── Inventory resolution ── */

export interface ResolvedPluginApp {
  info: PluginAppInfo;
  manifest: PluginAppManifest | null;
}

function resolveOne(
  installPath: string,
  key: string,
  id: string,
  publisher: string,
  sourceKind: PluginAppSourceKind,
  sourceIdentity: string,
  installedAt: number,
  approvedFingerprint: string | null,
  approvedSnapshot: PluginAppApprovalSnapshot | null,
  installedCommit: string | null,
  enabledSet: Set<string>,
  isDev: boolean,
): ResolvedPluginApp {
  const validation = validatePluginAppDirectory(installPath, {
    appVersion: appVersionHint,
    scanHostCalls: false,
  });

  if (!validation.ok || !validation.manifest) {
    return {
      manifest: null,
      info: {
        key,
        id,
        publisher,
        version: "0.0.0",
        displayName: key,
        execution: "data",
        capabilities: [],
        sourceKind,
        sourceIdentity,
        installPath,
        isDev,
        enabled: false,
        approved: false,
        needsReapproval: false,
        fingerprint: "",
        installedAt,
        panels: [],
        customEditors: [],
        mentions: [],
        settingsSchema: [],
        contributesSummary: {
          editorThemes: [],
          terminalThemes: [],
          syntaxes: [],
          panels: [],
          customEditors: [],
          mentions: [],
          hasMainWorker: false,
        },
        error: validation.errors.join("; "),
      },
    };
  }

  const m = validation.manifest;
  const actualKey = makePluginAppKey(publisher, m.id);
  const snapshot = buildApprovalSnapshot(m, sourceKind, sourceIdentity);
  const fingerprint = computeApprovalFingerprint(snapshot);
  const approved = approvedFingerprint !== null && approvedFingerprint === fingerprint;
  const needsReapproval = !approved;
  const diff = needsReapproval ? diffApprovalSnapshots(approvedSnapshot, snapshot) : undefined;
  const enabled = approved && enabledSet.has(actualKey);
  const workerStatus =
    m.execution === "trusted-worker"
      ? (workerStatusLookup?.(actualKey) ?? "stopped")
      : undefined;

  const resolvedIcon = resolvePluginIconSpec(installPath, m.icon);
  const resolvedPanelIcons: Record<string, ResolvedPluginIcon> = {};
  for (const panel of m.panels ?? []) {
    const pi = resolvePluginIconSpec(installPath, panel.icon) ?? resolvedIcon;
    if (pi) resolvedPanelIcons[panel.id] = pi;
  }

  return {
    manifest: m,
    info: {
      key: actualKey,
      id: m.id,
      publisher,
      version: m.version,
      displayName: m.displayName,
      description: m.description,
      resolvedIcon,
      resolvedPanelIcons:
        Object.keys(resolvedPanelIcons).length > 0 ? resolvedPanelIcons : undefined,
      execution: m.execution,
      capabilities: m.capabilities,
      sourceKind,
      sourceIdentity,
      installPath,
      isDev,
      enabled,
      approved,
      needsReapproval,
      fingerprint,
      approvalDiff: diff,
      installedAt,
      ...(installedCommit ? { installedCommit } : {}),
      panels: m.panels ?? [],
      customEditors: m.customEditors ?? [],
      mentions: m.contributes?.mentions ?? [],
      settingsSchema: m.settings ?? [],
      contributesSummary: summarizeManifestContributes(m),
      workerStatus,
    },
  };
}

function withLiveWorkerStatus(entry: ResolvedPluginApp): ResolvedPluginApp {
  if (!entry.manifest || entry.manifest.execution !== "trusted-worker" || !workerStatusLookup) {
    return entry;
  }
  const live = workerStatusLookup(entry.info.key) ?? "stopped";
  if (entry.info.workerStatus === live) return entry;
  return { manifest: entry.manifest, info: { ...entry.info, workerStatus: live } };
}

function getOrBuildResolvedCache(): ResolvedPluginAppsCache {
  if (resolvedPluginAppsCache) return resolvedPluginAppsCache;

  const enabledSet = new Set(readEnabledKeys());
  const byKey = new Map<string, ResolvedPluginApp>();
  const root = getPluginAppsRoot();

  for (const rec of readInstalledRecords()) {
    const dir = path.join(root, rec.key);
    if (!existsSync(dir)) continue;
    const resolved = resolveOne(
      dir,
      rec.key,
      rec.id,
      rec.publisher,
      rec.sourceKind,
      rec.sourceIdentity,
      rec.installedAt,
      rec.approvedFingerprint,
      rec.approvedSnapshot,
      rec.installedCommit ?? null,
      enabledSet,
      false,
    );
    byKey.set(resolved.info.key, resolved);
  }

  // Dev folders override installed plugins with the same key (§8.1).
  for (const dev of readDevFolderRecords()) {
    const dirName = path.basename(dev.path);
    const fallbackKey = dev.key ?? makePluginAppKey("local", dirName);
    const fallbackId = fallbackKey.startsWith("local.") ? fallbackKey.slice(6) : dirName;
    const resolved = resolveOne(
      dev.path,
      fallbackKey,
      fallbackId,
      "local",
      "dev",
      dev.path,
      dev.addedAt,
      dev.approvedFingerprint,
      dev.approvedSnapshot,
      null,
      enabledSet,
      true,
    );
    byKey.set(resolved.info.key, resolved);
  }

  const list = Array.from(byKey.values()).sort((a, b) => a.info.key.localeCompare(b.info.key));
  resolvedPluginAppsCache = { list, byKey };
  return resolvedPluginAppsCache;
}

/** Resolve all installed + dev-mounted plugin apps (dev folders override same-key installs).
 *  Backed by an in-memory cache invalidated on store mutations and dev-folder edits so hot
 *  paths (streaming events, host API calls, frame requests) never re-scan disk. */
export function resolveAllPluginApps(): ResolvedPluginApp[] {
  return getOrBuildResolvedCache().list.map(withLiveWorkerStatus);
}

export function listPluginApps(): PluginAppInfo[] {
  return resolveAllPluginApps().map((r) => r.info);
}

export function getResolvedPluginApp(key: string): ResolvedPluginApp | null {
  const hit = getOrBuildResolvedCache().byKey.get(key);
  return hit ? withLiveWorkerStatus(hit) : null;
}

export function getEnabledPluginApps(): ResolvedPluginApp[] {
  return resolveAllPluginApps().filter((r) => r.info.enabled && r.manifest !== null);
}

/* ── Approval / Enable / Remove mutations ── */

export function approvePluginApp(
  key: string,
  expectedFingerprint: string,
  enable = true,
): { ok: boolean; error?: string; plugin?: PluginAppInfo } {
  // Always re-read fresh from disk before approving so a manifest edited after
  // the dialog opened cannot bypass the fingerprint check.
  invalidatePluginAppCache();
  const resolved = getResolvedPluginApp(key);
  if (!resolved || !resolved.manifest) {
    return { ok: false, error: resolved?.info.error ?? `Plugin "${key}" not found` };
  }
  if (resolved.info.fingerprint !== expectedFingerprint) {
    return {
      ok: false,
      error: "Manifest changed since approval dialog opened; please review again",
    };
  }

  const snapshot = buildApprovalSnapshot(
    resolved.manifest,
    resolved.info.sourceKind,
    resolved.info.sourceIdentity,
  );

  if (resolved.info.isDev) {
    const devs = readDevFolderRecords();
    const idx = devs.findIndex((d) => d.path === resolved.info.installPath);
    if (idx === -1) return { ok: false, error: "Dev folder record missing" };
    devs[idx] = {
      ...devs[idx],
      key: resolved.info.key,
      approvedFingerprint: expectedFingerprint,
      approvedSnapshot: snapshot,
    };
    writeDevFolderRecords(devs);
  } else {
    const installed = readInstalledRecords();
    const idx = installed.findIndex((r) => r.key === key);
    if (idx === -1) return { ok: false, error: "Installed record missing" };
    installed[idx] = {
      ...installed[idx],
      approvedFingerprint: expectedFingerprint,
      approvedSnapshot: snapshot,
    };
    writeInstalledRecords(installed);
  }

  if (enable) {
    const enabled = readEnabledKeys();
    if (!enabled.includes(key)) {
      enabled.push(key);
      writeEnabledKeys(enabled);
    }
  }

  const updated = getResolvedPluginApp(key);
  return { ok: true, plugin: updated?.info };
}

export function setPluginAppEnabled(
  key: string,
  enabled: boolean,
): { ok: boolean; error?: string; plugin?: PluginAppInfo } {
  const resolved = getResolvedPluginApp(key);
  if (!resolved) return { ok: false, error: `Plugin "${key}" not found` };
  if (enabled && (!resolved.info.approved || resolved.info.error)) {
    return {
      ok: false,
      error: resolved.info.error ?? "Plugin requires permission approval before enabling",
    };
  }

  const current = readEnabledKeys();
  const next = enabled
    ? Array.from(new Set([...current, key]))
    : current.filter((k) => k !== key);
  writeEnabledKeys(next);

  const updated = getResolvedPluginApp(key);
  return { ok: true, plugin: updated?.info };
}

export function removeInstalledPluginApp(key: string): { ok: boolean; error?: string } {
  const installed = readInstalledRecords();
  const target = installed.find((r) => r.key === key);
  if (!target) return { ok: false, error: `Installed plugin "${key}" not found` };

  const dir = path.join(getPluginAppsRoot(), key);
  try {
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  } catch (err) {
    return { ok: false, error: `Failed to delete plugin files: ${(err as Error).message}` };
  }

  writeInstalledRecords(installed.filter((r) => r.key !== key));
  writeEnabledKeys(readEnabledKeys().filter((k) => k !== key));
  return { ok: true };
}

/* ── Aggregated Phase 1 Data Contributions ── */

export function getAllDataContributions(): PluginAppDataContributions {
  const editorThemes: PluginAppDataContributions["editorThemes"] = [];
  const terminalThemes: PluginAppDataContributions["terminalThemes"] = [];
  const syntaxes: PluginAppDataContributions["syntaxes"] = [];

  for (const r of getEnabledPluginApps()) {
    if (!r.manifest) continue;
    const caps = new Set(r.manifest.capabilities);
    if (caps.has("themes:apply")) {
      editorThemes.push(...loadPluginEditorThemes(r.info.key, r.info.installPath, r.manifest));
      terminalThemes.push(...loadPluginTerminalThemes(r.info.key, r.info.installPath, r.manifest));
    }
    if (caps.has("syntaxes:apply")) {
      syntaxes.push(...loadPluginSyntaxes(r.info.key, r.info.installPath, r.manifest));
    }
  }

  return { editorThemes, terminalThemes, syntaxes };
}

/* ── Plugin private KV (`storage:own`, 64KiB/value, 4MiB/plugin total) ── */

export function readPluginStorageMap(pluginKey: string): Record<string, unknown> {
  const map = readJson<Record<string, unknown>>(`${PLUGIN_APPS_STORAGE_KEY_PREFIX}${pluginKey}`, {});
  return typeof map === "object" && map !== null && !Array.isArray(map) ? map : {};
}

export function pluginStorageGet(pluginKey: string, key: string): unknown {
  const map = readPluginStorageMap(pluginKey);
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
}

export function pluginStorageSet(
  pluginKey: string,
  key: string,
  value: unknown,
): { ok: true } | { ok: false; code: "too_large" | "invalid_params"; message: string } {
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    return { ok: false, code: "invalid_params", message: "Value is not JSON-serializable" };
  }
  if (encoded === undefined) {
    return { ok: false, code: "invalid_params", message: "Value cannot be undefined" };
  }
  if (Buffer.byteLength(encoded, "utf8") > PLUGIN_APP_LIMITS.maxStorageValueBytes) {
    return {
      ok: false,
      code: "too_large",
      message: `Storage value exceeds ${PLUGIN_APP_LIMITS.maxStorageValueBytes} bytes`,
    };
  }
  const map = readPluginStorageMap(pluginKey);
  map[key] = value;
  const totalJson = JSON.stringify(map);
  if (Buffer.byteLength(totalJson, "utf8") > PLUGIN_APP_LIMITS.maxStorageTotalBytes) {
    return {
      ok: false,
      code: "too_large",
      message: `Total plugin storage exceeds ${PLUGIN_APP_LIMITS.maxStorageTotalBytes} bytes`,
    };
  }
  SettingRepo.set(`${PLUGIN_APPS_STORAGE_KEY_PREFIX}${pluginKey}`, totalJson);
  return { ok: true };
}

export function pluginStorageDelete(pluginKey: string, key: string): void {
  const map = readPluginStorageMap(pluginKey);
  if (Object.prototype.hasOwnProperty.call(map, key)) {
    delete map[key];
    writeJson(`${PLUGIN_APPS_STORAGE_KEY_PREFIX}${pluginKey}`, map);
  }
}

/* ── Plugin declarative settings (`settings:own`) ── */

function validateSettingValue(
  field: PluginAppSettingField,
  value: unknown,
): value is string | number | boolean {
  if (field.type === "string") return typeof value === "string";
  if (field.type === "number") return typeof value === "number" && Number.isFinite(value);
  if (field.type === "boolean") return typeof value === "boolean";
  if (field.type === "select") {
    return (
      typeof value === "string" &&
      Boolean(field.options?.some((o) => o.value === value))
    );
  }
  return false;
}

export function readPluginSettingsValues(
  pluginKey: string,
  schema: PluginAppSettingField[],
): Record<string, string | number | boolean> {
  const stored = readJson<Record<string, unknown>>(`${PLUGIN_APPS_SETTINGS_KEY_PREFIX}${pluginKey}`, {});
  const out: Record<string, string | number | boolean> = {};
  for (const field of schema) {
    const raw = stored[field.key];
    out[field.key] = validateSettingValue(field, raw) ? raw : field.default;
  }
  return out;
}

export function writePluginSettingsValues(
  pluginKey: string,
  schema: PluginAppSettingField[],
  patch: Record<string, unknown>,
): { ok: true; values: Record<string, string | number | boolean> } | { ok: false; error: string } {
  const fieldByKey = new Map(schema.map((f) => [f.key, f]));
  const current = readPluginSettingsValues(pluginKey, schema);
  for (const [k, v] of Object.entries(patch)) {
    const field = fieldByKey.get(k);
    if (!field) {
      return { ok: false, error: `Unknown setting key "${k}"` };
    }
    if (!validateSettingValue(field, v)) {
      return { ok: false, error: `Invalid value for setting "${k}" (expected ${field.type})` };
    }
    current[k] = v;
  }
  writeJson(`${PLUGIN_APPS_SETTINGS_KEY_PREFIX}${pluginKey}`, current);
  return { ok: true, values: current };
}
