/**
 * Plugin Platform v2 — Source re-sync, update check & update (§4.1 follow-ups).
 *
 *  - `resyncPluginAppFromSource`: re-copy a `local` / `zip` install from its
 *    recorded source path (`sourceIdentity`). A local-folder install is a
 *    snapshot copy, so edits made in the source folder only reach the installed
 *    copy through this path. Approval is preserved when the manifest
 *    fingerprint is unchanged (`commitStagedPluginApp` rules apply as-is).
 *  - `checkPluginAppUpdates`: for every git-sourced install, compare the remote
 *    HEAD (`git ls-remote`, no clone) with the commit recorded at install time.
 *    Same SHA → up to date, no clone. Different SHA (or no commit recorded on
 *    legacy records) → shallow-clone to read the new manifest version. SHA is
 *    the detection signal because it also catches commits that ship without a
 *    version bump; the version is what the UI shows. Results cached 60s.
 *  - `updateInstalledPluginApp`: replay the install from the recorded source
 *    (git URL / catalog subpath). Fingerprint unchanged → silent upgrade;
 *    changed → the plugin is disabled until the diff is re-approved, exactly
 *    like a fresh install.
 *
 * Electron-free so headless smokes can drive it against real local git repos.
 */
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_PLUGIN_APPS_REPO_URL,
  type PluginAppUpdateCheckResult,
  type PluginAppUpdateInfo,
} from "@contracts/pluginApp";
import {
  installPluginAppFromCatalog,
  resolveContainedSubdir,
  syncDefaultPluginCatalog,
} from "./catalog.js";
import {
  findPluginAppRootDeep,
  validatePluginAppDirectory,
} from "./manifest.js";
import {
  gitCloneShallow,
  gitTreeSha,
  installPluginAppFromGit,
  installPluginAppFromLocal,
  makeStagingDir,
  runGitWithProxyFallback,
  type CommitSourceMeta,
  type PluginAppInstallResult,
} from "./install.js";
import {
  findInstalledRecord,
  getPluginAppsRoot,
  readInstalledRecords,
  type InstalledPluginAppRecord,
} from "./store.js";

const UPDATE_CHECK_TTL_MS = 60_000;
const LS_REMOTE_TIMEOUT_MS = 20_000;
const CHECK_CONCURRENCY = 4;

/* ── Resync (local / zip installs) ── */

export async function resyncPluginAppFromSource(
  key: string,
  opts: CommitSourceMeta = {},
): Promise<PluginAppInstallResult> {
  const rec = findInstalledRecord(key);
  if (!rec) return { ok: false, error: `Installed plugin "${key}" not found` };
  if (rec.sourceKind !== "local" && rec.sourceKind !== "zip") {
    return {
      ok: false,
      error: "Only extensions installed from a local folder or .zip can be re-synced from source",
    };
  }
  const src = rec.sourceIdentity;
  if (!existsSync(src)) {
    return { ok: false, error: `Source path no longer exists: ${src}` };
  }
  // Re-runs the full staging + commit flow: same sourceIdentity → same
  // fingerprint when the manifest is unchanged → approval silently preserved.
  // (If the manifest `id` changed in the source, the copy lands under the new
  // key and the old record is left untouched for the user to remove.)
  return await installPluginAppFromLocal(src, opts);
}

/* ── Update check ── */

interface ResolvedSource {
  url: string;
  subpath: string | null;
  ref: string | null;
}

/**
 * Where to fetch updates from. New records carry `sourceUrl`/`sourceSubpath`
 * explicitly; legacy records (written before those fields existed) are derived
 * from `sourceIdentity` — git installs store the bare URL, catalog installs
 * store `<DEFAULT_REPO_URL>#<subpath>`.
 */
function resolveRecordSource(rec: InstalledPluginAppRecord): ResolvedSource | null {
  const ref = rec.ref?.trim() || null;
  const explicit = rec.sourceUrl?.trim();
  if (explicit) return { url: explicit, subpath: rec.sourceSubpath?.trim() || null, ref };
  if (rec.sourceKind !== "git") return null;
  const hashIdx = rec.sourceIdentity.indexOf("#");
  const url = (hashIdx >= 0 ? rec.sourceIdentity.slice(0, hashIdx) : rec.sourceIdentity).trim();
  if (!/^(https?:\/\/|git@|ssh:\/\/|file:\/\/)/i.test(url)) return null;
  const subpath = hashIdx >= 0 ? rec.sourceIdentity.slice(hashIdx + 1).trim() : "";
  return { url, subpath: subpath || null, ref };
}

function parseLsRemoteSha(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const sha = line.trim().split(/\s+/)[0];
    if (sha && /^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase();
  }
  return null;
}

function currentInstalledVersion(rec: InstalledPluginAppRecord): string | undefined {
  const dir = path.join(getPluginAppsRoot(), rec.key);
  if (!existsSync(dir)) return undefined;
  const val = validatePluginAppDirectory(dir, { scanHostCalls: false });
  return val.ok && val.manifest ? val.manifest.version : undefined;
}

type SharedCloneResult = { ok: true; dir: string } | { ok: false; message: string };

interface SharedClonePool {
  get(url: string, ref: string | null): Promise<SharedCloneResult>;
  dispose(): void;
}

/** Share one shallow clone per (url, ref) across a single update-check pass. */
function createSharedClonePool(): SharedClonePool {
  const inflight = new Map<string, Promise<SharedCloneResult>>();
  const dirs: string[] = [];
  return {
    get(url, ref) {
      const key = `${url}\0${ref ?? ""}`;
      const existing = inflight.get(key);
      if (existing) return existing;
      const p = (async (): Promise<SharedCloneResult> => {
        const staging = makeStagingDir();
        dirs.push(staging);
        const cloned = await gitCloneShallow(url, staging, ref ?? undefined);
        if (!cloned.ok) return { ok: false, message: cloned.message };
        return { ok: true, dir: staging };
      })();
      inflight.set(key, p);
      return p;
    },
    dispose() {
      for (const dir of dirs) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
      dirs.length = 0;
    },
  };
}

async function checkOne(
  rec: InstalledPluginAppRecord,
  clones: SharedClonePool,
  appVersion?: string,
): Promise<PluginAppUpdateInfo> {
  const base: PluginAppUpdateInfo = {
    key: rec.key,
    hasUpdate: false,
    currentVersion: currentInstalledVersion(rec),
    ...(rec.installedCommit ? { currentCommit: rec.installedCommit } : {}),
  };
  const source = resolveRecordSource(rec);
  if (!source) return { ...base, skipped: true };

  // `--branch <ref>` at install time prefers branches over tags; mirror that by
  // listing both and taking the first line (ls-remote sorts refs/heads before refs/tags).
  const refArgs = source.ref
    ? [`refs/heads/${source.ref}`, `refs/tags/${source.ref}`]
    : ["HEAD"];
  const ls = await runGitWithProxyFallback(["ls-remote", source.url, ...refArgs], {
    timeoutMs: LS_REMOTE_TIMEOUT_MS,
  });
  if (!ls.ok) return { ...base, error: ls.message };
  const latestCommit = parseLsRemoteSha(ls.stdout);
  if (!latestCommit) return { ...base, error: "Remote returned no HEAD commit" };

  // Same commit as installed → definitively up to date; skip the clone.
  if (rec.installedCommit && latestCommit === rec.installedCommit.toLowerCase()) {
    return { ...base, latestCommit, hasUpdate: false };
  }

  // Different (or unrecorded) commit: shallow-clone once per repo to inspect
  // the plugin's own tree SHA and manifest version.
  const cloned = await clones.get(source.url, source.ref);
  if (!cloned.ok) {
    return { ...base, latestCommit, error: `git clone failed: ${cloned.message}` };
  }
  const sub = source.subpath ? resolveContainedSubdir(cloned.dir, source.subpath) : cloned.dir;
  const root = sub ? findPluginAppRootDeep(sub) : null;
  const val = root ? validatePluginAppDirectory(root, { appVersion, scanHostCalls: false }) : null;
  const latestVersion = val?.ok && val.manifest ? val.manifest.version : undefined;
  const latestTreeSha = await gitTreeSha(cloned.dir, source.subpath);

  let hasUpdate: boolean;
  if (rec.installedTreeSha && latestTreeSha) {
    // Exact content comparison scoped to this plugin's directory: catches fixes
    // without a version bump while ignoring sibling-plugin commits in monorepos.
    hasUpdate = latestTreeSha !== rec.installedTreeSha.toLowerCase();
  } else if (source.subpath != null) {
    // Legacy monorepo record without installedTreeSha: we cannot tell if a
    // repo HEAD change touched this subpath, so fall back to manifest version.
    hasUpdate = latestVersion !== undefined && latestVersion !== base.currentVersion;
  } else if (rec.installedCommit) {
    hasUpdate = true;
  } else {
    // Without a recorded commit (legacy record) only the manifest version can decide.
    hasUpdate = latestVersion !== undefined && latestVersion !== base.currentVersion;
  }

  return {
    ...base,
    latestCommit,
    ...(latestVersion ? { latestVersion } : {}),
    hasUpdate,
  };
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

let cachedCheck: { res: PluginAppUpdateCheckResult; signature: string; runId: number } | null = null;
let inFlightCheck: {
  signature: string;
  runId: number;
  promise: Promise<PluginAppUpdateCheckResult>;
} | null = null;
let checkRunSeq = 0;
let checkCacheGen = 0;

/** Changes whenever any install record is (re)written — install, update, resync, remove. */
function recordsSignature(): string {
  return readInstalledRecords()
    .map((r) => `${r.key}@${r.installedAt}@${r.installedCommit ?? ""}@${r.installedTreeSha ?? ""}`)
    .join("|");
}

async function performUpdateCheck(appVersion?: string): Promise<PluginAppUpdateCheckResult> {
  // Only git-sourced installs can be checked; local / zip / dev have no remote.
  const checkable = readInstalledRecords().filter(
    (r) => r.sourceKind === "git" || r.sourceKind === "marketplace",
  );
  const clones = createSharedClonePool();
  try {
    const results = await mapLimit(checkable, CHECK_CONCURRENCY, (r) =>
      checkOne(r, clones, appVersion),
    );
    return { ok: results.every((r) => !r.error), results, checkedAt: Date.now() };
  } finally {
    clones.dispose();
  }
}

export function clearUpdateCheckCache(): void {
  cachedCheck = null;
  checkCacheGen++;
}

export async function checkPluginAppUpdates(
  opts: { force?: boolean; appVersion?: string } = {},
): Promise<PluginAppUpdateCheckResult> {
  const signature = recordsSignature();
  const cached = cachedCheck;
  const fresh =
    cached !== null &&
    cached.signature === signature &&
    Date.now() - cached.res.checkedAt < UPDATE_CHECK_TTL_MS;
  if (!opts.force && cached && fresh) return cached.res;
  // Only coalesce with an in-flight check that targets the exact same record
  // snapshot; a force check or post-update re-check must not receive stale results.
  if (!opts.force && inFlightCheck && inFlightCheck.signature === signature) {
    return inFlightCheck.promise;
  }
  const runId = ++checkRunSeq;
  const gen = checkCacheGen;
  const promise = performUpdateCheck(opts.appVersion).then((res) => {
    if (checkCacheGen === gen && (cachedCheck === null || runId >= cachedCheck.runId)) {
      cachedCheck = { res, signature, runId };
    }
    return res;
  });
  const entry = { signature, runId, promise };
  inFlightCheck = entry;
  void promise.finally(() => {
    if (inFlightCheck === entry) inFlightCheck = null;
  });
  return promise;
}

/* ── Update ── */

export async function updateInstalledPluginApp(
  key: string,
  opts: CommitSourceMeta = {},
): Promise<PluginAppInstallResult> {
  const rec = findInstalledRecord(key);
  if (!rec) return { ok: false, error: `Installed plugin "${key}" not found` };
  const source = resolveRecordSource(rec);
  if (!source) {
    return { ok: false, error: "This extension has no git source to update from" };
  }

  // Catalog installs refresh the shared clone first — otherwise the "update"
  // would re-copy whatever commit the last panel open happened to sync.
  if (source.subpath != null && source.url === DEFAULT_PLUGIN_APPS_REPO_URL) {
    const syncRes = await syncDefaultPluginCatalog(true);
    if (!syncRes.ok) {
      return { ok: false, error: syncRes.error ?? "Failed to sync plugin catalog" };
    }
    const res = await installPluginAppFromCatalog(source.subpath, opts);
    if (res.ok) clearUpdateCheckCache();
    return res;
  }
  const res = await installPluginAppFromGit(source.url, source.ref ?? undefined, opts);
  if (res.ok) clearUpdateCheckCache();
  return res;
}
