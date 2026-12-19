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

async function checkOne(
  rec: InstalledPluginAppRecord,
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

  // Different (or unrecorded) commit: shallow-clone to read the new manifest.
  const staging = makeStagingDir();
  try {
    const cloned = await gitCloneShallow(source.url, staging, source.ref ?? undefined);
    if (!cloned.ok) {
      return { ...base, latestCommit, error: `git clone failed: ${cloned.message}` };
    }
    const sub = source.subpath ? resolveContainedSubdir(staging, source.subpath) : staging;
    const root = sub ? findPluginAppRootDeep(sub) : null;
    const val = root ? validatePluginAppDirectory(root, { appVersion, scanHostCalls: false }) : null;
    const latestVersion = val?.ok && val.manifest ? val.manifest.version : undefined;
    // Without a recorded commit (legacy record) only the manifest version can decide.
    const hasUpdate = rec.installedCommit
      ? true
      : latestVersion !== undefined && latestVersion !== base.currentVersion;
    return {
      ...base,
      latestCommit,
      ...(latestVersion ? { latestVersion } : {}),
      hasUpdate,
    };
  } finally {
    try {
      rmSync(staging, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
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

let cachedCheck: { res: PluginAppUpdateCheckResult; signature: string } | null = null;
let inFlightCheck: Promise<PluginAppUpdateCheckResult> | null = null;

/** Changes whenever any install record is (re)written — install, update, resync, remove. */
function recordsSignature(): string {
  return readInstalledRecords()
    .map((r) => `${r.key}@${r.installedAt}`)
    .join("|");
}

async function performUpdateCheck(appVersion?: string): Promise<PluginAppUpdateCheckResult> {
  // Only git-sourced installs can be checked; local / zip / dev have no remote.
  const checkable = readInstalledRecords().filter(
    (r) => r.sourceKind === "git" || r.sourceKind === "marketplace",
  );
  const results = await mapLimit(checkable, CHECK_CONCURRENCY, (r) => checkOne(r, appVersion));
  return { ok: results.every((r) => !r.error), results, checkedAt: Date.now() };
}

export function clearUpdateCheckCache(): void {
  cachedCheck = null;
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
  if (inFlightCheck) return inFlightCheck;
  inFlightCheck = performUpdateCheck(opts.appVersion)
    .then((res) => {
      cachedCheck = { res, signature };
      return res;
    })
    .finally(() => {
      inFlightCheck = null;
    });
  return inFlightCheck;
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
    await syncDefaultPluginCatalog(true);
    return await installPluginAppFromCatalog(source.subpath, opts);
  }
  return await installPluginAppFromGit(source.url, source.ref ?? undefined, opts);
}
