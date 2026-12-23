/**
 * Plugin Platform v2 — Default remote plugin repository catalog.
 *
 * Clones & caches `DEFAULT_PLUGIN_APPS_REPO_URL` under
 * `~/.mcode/plugin-apps/.catalog/mcode-plugins/` so the App Extensions page
 * displays official repository plugins immediately and users can install +
 * enable them in a single flow.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  DEFAULT_PLUGIN_APPS_REPO_URL,
  type PluginAppCatalogEntry,
} from "@contracts/pluginApp";
import {
  commitStagedPluginApp,
  copyTreeSkippingMeta,
  gitCloneShallow,
  gitHeadSha,
  gitTreeSha,
  makeStagingDir,
  runGitWithProxyFallback,
  type CommitSourceMeta,
  type PluginAppInstallResult,
} from "./install.js";
import {
  derivePublisher,
  hasPluginAppManifest,
  makePluginAppKey,
  resolvePluginIconSpec,
  validatePluginAppDirectory,
} from "./manifest.js";
import { getPluginAppsRoot, listPluginApps } from "./store.js";

interface CatalogMeta {
  syncedAt: number;
  repoUrl: string;
}

export interface PluginAppCatalogListResult {
  ok: boolean;
  repoUrl: string;
  entries: PluginAppCatalogEntry[];
  syncedAt: number | null;
  error?: string;
}

let inFlightSync: Promise<{ ok: boolean; error?: string }> | null = null;

function getCatalogRoot(): string {
  return path.join(getPluginAppsRoot(), ".catalog");
}

function getCatalogRepoDir(): string {
  return path.join(getCatalogRoot(), "mcode-plugins");
}

function getCatalogMetaPath(): string {
  return path.join(getCatalogRoot(), "mcode-plugins.meta.json");
}

function readCatalogMeta(): CatalogMeta | null {
  try {
    const raw = readFileSync(getCatalogMetaPath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<CatalogMeta>;
    if (typeof parsed.syncedAt === "number") {
      return {
        syncedAt: parsed.syncedAt,
        repoUrl: typeof parsed.repoUrl === "string" ? parsed.repoUrl : DEFAULT_PLUGIN_APPS_REPO_URL,
      };
    }
  } catch {
    // ignore missing or malformed cache metadata
  }
  return null;
}

function writeCatalogMeta(syncedAt: number): void {
  mkdirSync(getCatalogRoot(), { recursive: true });
  const meta: CatalogMeta = { syncedAt, repoUrl: DEFAULT_PLUGIN_APPS_REPO_URL };
  writeFileSync(getCatalogMetaPath(), JSON.stringify(meta, null, 2), "utf8");
}

async function performSync(refresh: boolean): Promise<{ ok: boolean; error?: string }> {
  const repoDir = getCatalogRepoDir();
  const hasGitRepo = existsSync(path.join(repoDir, ".git"));

  if (!hasGitRepo) {
    mkdirSync(getCatalogRoot(), { recursive: true });
    rmSync(repoDir, { recursive: true, force: true });
    const cloned = await gitCloneShallow(DEFAULT_PLUGIN_APPS_REPO_URL, repoDir);
    if (!cloned.ok) {
      rmSync(repoDir, { recursive: true, force: true });
      return { ok: false, error: `git clone failed: ${cloned.message}` };
    }
    writeCatalogMeta(Date.now());
    return { ok: true };
  }

  if (!refresh) {
    return { ok: true };
  }

  const fetched = await runGitWithProxyFallback(["fetch", "--depth", "1", "origin"], {
    cwd: repoDir,
  });
  if (!fetched.ok) {
    return { ok: false, error: `git fetch failed: ${fetched.message}` };
  }

  const reset = await runGitWithProxyFallback(["reset", "--hard", "FETCH_HEAD"], {
    cwd: repoDir,
  });
  if (!reset.ok) {
    return { ok: false, error: `git reset failed: ${reset.message}` };
  }

  writeCatalogMeta(Date.now());
  return { ok: true };
}

export async function syncDefaultPluginCatalog(
  refresh = false,
): Promise<{ ok: boolean; error?: string }> {
  if (inFlightSync) {
    const res = await inFlightSync;
    if (!refresh) return res;
  }

  inFlightSync = performSync(refresh).finally(() => {
    inFlightSync = null;
  });
  return inFlightSync;
}

function scanCatalogDirectory(repoDir: string, appVersion?: string): PluginAppCatalogEntry[] {
  if (!existsSync(repoDir)) return [];

  const pubRes = derivePublisher("git", DEFAULT_PLUGIN_APPS_REPO_URL);
  const publisher = pubRes.ok ? pubRes.publisher : "huangbh2020";

  const installedPlugins = listPluginApps();
  const installedByKey = new Map(installedPlugins.map((p) => [p.key, p]));
  const devById = new Map(
    installedPlugins.filter((p) => p.isDev).map((p) => [p.id, p]),
  );

  const candidates: Array<{ subpath: string; dir: string }> = [];
  if (hasPluginAppManifest(repoDir)) {
    candidates.push({ subpath: ".", dir: repoDir });
  } else {
    try {
      const entries = readdirSync(repoDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith(".") || ent.name === "node_modules") {
          continue;
        }
        const childDir = path.join(repoDir, ent.name);
        if (hasPluginAppManifest(childDir)) {
          candidates.push({ subpath: ent.name, dir: childDir });
        }
      }
    } catch {
      return [];
    }
  }

  const entries: PluginAppCatalogEntry[] = [];
  for (const cand of candidates) {
    const val = validatePluginAppDirectory(cand.dir, {
      appVersion,
      scanHostCalls: false,
    });
    if (val.ok && val.manifest) {
      const m = val.manifest;
      const key = makePluginAppKey(publisher, m.id);
      const installed = installedByKey.get(key);
      const devMount = devById.get(m.id);
      entries.push({
        key,
        id: m.id,
        publisher,
        version: m.version,
        displayName: m.displayName,
        description: m.description,
        resolvedIcon: resolvePluginIconSpec(cand.dir, m.icon),
        execution: m.execution,
        capabilities: m.capabilities,
        subpath: cand.subpath,
        repoUrl: DEFAULT_PLUGIN_APPS_REPO_URL,
        installedKey: installed?.key,
        installedVersion: installed?.version,
        installedEnabled: installed?.enabled,
        needsReapproval: installed?.needsReapproval,
        devMountedKey: devMount?.key,
      });
    } else {
      const fallbackId = cand.subpath === "." ? "plugin" : path.basename(cand.subpath);
      const key = makePluginAppKey(publisher, fallbackId);
      entries.push({
        key,
        id: fallbackId,
        publisher,
        version: "0.0.0",
        displayName: fallbackId,
        execution: "sandboxed-ui",
        capabilities: [],
        subpath: cand.subpath,
        repoUrl: DEFAULT_PLUGIN_APPS_REPO_URL,
        error: val.errors.join("; "),
      });
    }
  }

  return entries.sort((a, b) => a.id.localeCompare(b.id));
}

export async function listDefaultPluginCatalog(
  opts: { refresh?: boolean; appVersion?: string } = {},
): Promise<PluginAppCatalogListResult> {
  const syncRes = await syncDefaultPluginCatalog(Boolean(opts.refresh));
  const repoDir = getCatalogRepoDir();
  const entries = scanCatalogDirectory(repoDir, opts.appVersion);
  const meta = readCatalogMeta();

  return {
    ok: syncRes.ok || entries.length > 0,
    repoUrl: DEFAULT_PLUGIN_APPS_REPO_URL,
    entries,
    syncedAt: meta?.syncedAt ?? null,
    error: syncRes.ok ? undefined : syncRes.error,
  };
}

export function resolveContainedSubdir(repoDir: string, subpath: string): string | null {
  if (!subpath || subpath.includes("\0")) return null;
  if (subpath === ".") return repoDir;
  if (path.isAbsolute(subpath) || /^[A-Za-z]:/.test(subpath)) return null;
  const repoReal = realpathSync(repoDir);
  const candidate = path.resolve(repoReal, subpath);
  if (!existsSync(candidate)) return null;
  const resolved = realpathSync(candidate);
  const repoNorm = process.platform === "win32" ? repoReal.toLowerCase() : repoReal;
  const resNorm = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const prefix = repoNorm.endsWith(path.sep) ? repoNorm : repoNorm + path.sep;
  if (!resNorm.startsWith(prefix)) return null;
  return resolved;
}

export async function installPluginAppFromCatalog(
  subpath: string,
  opts: CommitSourceMeta = {},
): Promise<PluginAppInstallResult> {
  const repoDir = getCatalogRepoDir();
  if (!existsSync(path.join(repoDir, ".git"))) {
    const syncRes = await syncDefaultPluginCatalog(false);
    if (!syncRes.ok) {
      return { ok: false, error: syncRes.error ?? "Failed to clone default plugin repository" };
    }
  }

  const trimmed = subpath.trim();
  const targetDir = resolveContainedSubdir(repoDir, trimmed);
  if (!targetDir || !hasPluginAppManifest(targetDir)) {
    return { ok: false, error: `Plugin entry "${subpath}" not found in default repository` };
  }

  const staging = makeStagingDir();
  try {
    copyTreeSkippingMeta(targetDir, staging);
    const sourceIdentity =
      trimmed === "." ? DEFAULT_PLUGIN_APPS_REPO_URL : `${DEFAULT_PLUGIN_APPS_REPO_URL}#${trimmed}`;
    // Catalog installs are cut from the synced clone's HEAD; record it so
    // `checkUpdates` can compare against the remote without re-cloning.
    const sourceSubpath = trimmed === "." ? null : trimmed;
    const installedCommit = await gitHeadSha(repoDir);
    const installedTreeSha = await gitTreeSha(repoDir, sourceSubpath);
    return commitStagedPluginApp(staging, "git", sourceIdentity, {
      ...opts,
      installedCommit,
      installedTreeSha,
      ref: null,
      sourceUrl: DEFAULT_PLUGIN_APPS_REPO_URL,
      sourceSubpath,
    });
  } finally {
    try {
      rmSync(staging, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
