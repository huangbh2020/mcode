/**
 * Plugin Platform v2 — Installation pipeline (§4.1).
 *
 * Supports local directory, `.zip` archive, git URL (with dead-proxy self-heal),
 * and marketplace entry (sharing v1 marketplace catalogs while routing strictly
 * on `mcode-plugin.json` so v1 `.claude-plugin` packages are never mis-ingested).
 *
 * Single-version atomic commit to `~/.mcode/plugin-apps/<publisher>.<id>/`.
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { PluginAppInfo, PluginAppSourceKind } from "@contracts/pluginApp";
import { PluginMarketplaceManifestSchema } from "@contracts/plugin";
import { PLUGINS_ROOT } from "@main/plugins/pluginManager.js";
import { findMarketplaceManifestFile } from "@main/plugins/pluginManifest.js";
import {
  derivePublisher,
  findPluginAppRootDeep,
  makePluginAppKey,
  validatePluginAppDirectory,
} from "./manifest.js";
import {
  buildApprovalSnapshot,
  canAutoApproveOnInstall,
  computeApprovalFingerprint,
} from "./approval.js";
import {
  getPluginAppsRoot,
  getResolvedPluginApp,
  readEnabledKeys,
  readInstalledRecords,
  writeEnabledKeys,
  writeInstalledRecords,
  type InstalledPluginAppRecord,
} from "./store.js";

const GIT_TIMEOUT_MS = 120_000;
const UNZIP_TIMEOUT_MS = 120_000;
const PROXY_ENV_RE = /^(https?_proxy|all_proxy)$/i;

interface SpawnRes {
  ok: boolean;
  message: string;
}

function runProc(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; noProxyEnv?: boolean } = {},
): Promise<SpawnRes> {
  return new Promise((resolve) => {
    const env = opts.noProxyEnv
      ? Object.fromEntries(
          Object.entries(process.env).filter(([k]) => !PROXY_ENV_RE.test(k)),
        )
      : undefined;
    const child = spawn(cmd, args, { cwd: opts.cwd, windowsHide: true, env });
    let tail = "";
    let settled = false;
    const finish = (r: SpawnRes) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish({ ok: false, message: `Command timed out: ${cmd}` });
    }, opts.timeoutMs ?? GIT_TIMEOUT_MS);

    const onChunk = (buf: Buffer) => {
      tail = (tail + buf.toString("utf8")).slice(-2000);
    };
    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);
    child.on("error", (err) => finish({ ok: false, message: err.message }));
    child.on("close", (code) => {
      if (code === 0) finish({ ok: true, message: "" });
      else finish({ ok: false, message: tail.trim() || `${cmd} exited with code ${code}` });
    });
  });
}

function looksLikeDeadProxy(msg: string): boolean {
  return /failed to connect to.*proxy|could not resolve proxy|proxy connect aborted|127\.0\.0\.1:\d+/i.test(
    msg,
  );
}

export async function runGitWithProxyFallback(
  args: string[],
  opts: { cwd?: string } = {},
): Promise<SpawnRes> {
  const first = await runProc("git", args, { cwd: opts.cwd });
  if (first.ok || !looksLikeDeadProxy(first.message)) return first;

  return await runProc(
    "git",
    ["-c", "http.proxy=", "-c", "https.proxy=", ...args],
    { cwd: opts.cwd, noProxyEnv: true },
  );
}

export async function gitCloneShallow(
  url: string,
  dest: string,
  ref?: string,
): Promise<SpawnRes> {
  const args = ["clone", "--depth", "1"];
  if (ref && ref.trim()) args.push("--branch", ref.trim());
  args.push("--", url, dest);

  const first = await runProc("git", args);
  if (first.ok || !looksLikeDeadProxy(first.message)) return first;

  try {
    rmSync(dest, { recursive: true, force: true });
  } catch {
    // ignore
  }
  return await runProc(
    "git",
    ["-c", "http.proxy=", "-c", "https.proxy=", ...args],
    { noProxyEnv: true },
  );
}

async function extractZip(zipPath: string, dest: string): Promise<SpawnRes> {
  mkdirSync(dest, { recursive: true });
  if (process.platform === "win32") {
    const escapedZip = zipPath.replace(/'/g, "''");
    const escapedDest = dest.replace(/'/g, "''");
    return await runProc(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Expand-Archive -LiteralPath '${escapedZip}' -DestinationPath '${escapedDest}' -Force`,
      ],
      { timeoutMs: UNZIP_TIMEOUT_MS },
    );
  }
  return await runProc("unzip", ["-q", "-o", zipPath, "-d", dest], {
    timeoutMs: UNZIP_TIMEOUT_MS,
  });
}

export function makeStagingDir(): string {
  const root = getPluginAppsRoot();
  mkdirSync(root, { recursive: true });
  const name = `.staging-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function copyTreeSkippingMeta(src: string, dst: string): void {
  cpSync(src, dst, {
    recursive: true,
    dereference: false,
    filter: (source) => {
      const base = path.basename(source);
      return base !== ".git" && base !== "__MACOSX" && base !== ".DS_Store";
    },
  });
}

export interface PluginAppInstallResult {
  ok: boolean;
  error?: string;
  plugin?: PluginAppInfo;
}

/** Commit a staged directory (already unpacked) into `~/.mcode/plugin-apps/<key>/`. */
export function commitStagedPluginApp(
  stagedRoot: string,
  sourceKind: PluginAppSourceKind,
  sourceIdentity: string,
  opts: { appVersion?: string } = {},
): PluginAppInstallResult {
  const pluginRoot = findPluginAppRootDeep(stagedRoot);
  if (!pluginRoot) {
    return {
      ok: false,
      error: "No mcode-plugin.json found in package (v1 .claude-plugin packages belong in Agent Plugins)",
    };
  }

  const validation = validatePluginAppDirectory(pluginRoot, {
    appVersion: opts.appVersion,
    scanHostCalls: true,
  });
  if (!validation.ok || !validation.manifest) {
    return { ok: false, error: validation.errors.join("; ") };
  }

  const pubRes = derivePublisher(sourceKind, sourceIdentity);
  if (!pubRes.ok) {
    return { ok: false, error: pubRes.error };
  }

  const manifest = validation.manifest;
  const key = makePluginAppKey(pubRes.publisher, manifest.id);
  const destDir = path.join(getPluginAppsRoot(), key);
  const backupDir = `${destDir}.bak-${Date.now()}`;

  // Atomic swap (copy into temp target next to dest, then move)
  const tempCommitDir = `${destDir}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  try {
    mkdirSync(getPluginAppsRoot(), { recursive: true });
    copyTreeSkippingMeta(pluginRoot, tempCommitDir);

    if (existsSync(destDir)) {
      rmSync(backupDir, { recursive: true, force: true });
      cpSync(destDir, backupDir, { recursive: true, dereference: false });
      rmSync(destDir, { recursive: true, force: true });
    }
    cpSync(tempCommitDir, destDir, { recursive: true, dereference: false });
    rmSync(tempCommitDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
  } catch (err) {
    try {
      rmSync(tempCommitDir, { recursive: true, force: true });
      if (!existsSync(destDir) && existsSync(backupDir)) {
        cpSync(backupDir, destDir, { recursive: true, dereference: false });
      }
      rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // best effort rollback
    }
    return { ok: false, error: `Failed to commit plugin files: ${(err as Error).message}` };
  }

  const snapshot = buildApprovalSnapshot(manifest, sourceKind, sourceIdentity);
  const fingerprint = computeApprovalFingerprint(snapshot);

  const installed = readInstalledRecords();
  const existingIdx = installed.findIndex((r) => r.key === key);
  const existing = existingIdx >= 0 ? installed[existingIdx] : null;

  // Determine approval preservation:
  //  - Same fingerprint as previously approved → keep approved silently (§4.2)
  //  - Data tier first install → auto-approve & enable (§3.2 / §4.2)
  //  - Otherwise → preserve previous snapshot for diff card; await explicit approval
  const sameFingerprint = existing?.approvedFingerprint === fingerprint;
  const autoApprove = !existing && canAutoApproveOnInstall(manifest.execution, sourceKind);

  const record: InstalledPluginAppRecord = {
    key,
    id: manifest.id,
    publisher: pubRes.publisher,
    sourceKind,
    sourceIdentity,
    installedAt: Date.now(),
    approvedFingerprint:
      sameFingerprint || autoApprove ? fingerprint : (existing?.approvedFingerprint ?? null),
    approvedSnapshot:
      sameFingerprint || autoApprove ? snapshot : (existing?.approvedSnapshot ?? null),
  };

  if (existingIdx >= 0) installed[existingIdx] = record;
  else installed.push(record);
  writeInstalledRecords(installed);

  if (autoApprove) {
    const enabled = readEnabledKeys();
    if (!enabled.includes(key)) {
      enabled.push(key);
      writeEnabledKeys(enabled);
    }
  } else if (!sameFingerprint) {
    // Fingerprint changed on upgrade → disable until user approves the diff
    writeEnabledKeys(readEnabledKeys().filter((k) => k !== key));
  }

  const resolved = getResolvedPluginApp(key);
  return { ok: true, plugin: resolved?.info };
}

export async function installPluginAppFromLocal(
  localPath: string,
  opts: { appVersion?: string } = {},
): Promise<PluginAppInstallResult> {
  const resolved = path.resolve(localPath);
  if (!existsSync(resolved)) {
    return { ok: false, error: `Path does not exist: ${resolved}` };
  }

  const st = statSync(resolved);
  const staging = makeStagingDir();
  try {
    if (st.isFile() && resolved.toLowerCase().endsWith(".zip")) {
      const uz = await extractZip(resolved, staging);
      if (!uz.ok) return { ok: false, error: `Failed to unzip: ${uz.message}` };
      return commitStagedPluginApp(staging, "zip", resolved, opts);
    }
    if (!st.isDirectory()) {
      return { ok: false, error: "Expected a plugin directory or .zip archive" };
    }
    copyTreeSkippingMeta(resolved, staging);
    return commitStagedPluginApp(staging, "local", resolved, opts);
  } finally {
    try {
      rmSync(staging, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export async function installPluginAppFromGit(
  url: string,
  ref?: string,
  opts: { appVersion?: string } = {},
): Promise<PluginAppInstallResult> {
  const trimmed = url.trim();
  if (!trimmed) return { ok: false, error: "Git URL is required" };

  const staging = makeStagingDir();
  try {
    const cloned = await gitCloneShallow(trimmed, staging, ref);
    if (!cloned.ok) return { ok: false, error: `git clone failed: ${cloned.message}` };
    return commitStagedPluginApp(staging, "git", trimmed, opts);
  } finally {
    try {
      rmSync(staging, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * Install a v2 plugin app entry from a v1 marketplace catalog (§4.1: same
 * marketplace repo can host both v1 `.claude-plugin` and v2 `mcode-plugin.json`
 * entries; routed strictly by manifest kind).
 */
export async function installPluginAppFromMarketplace(
  marketplaceName: string,
  entryName: string,
  opts: { appVersion?: string } = {},
): Promise<PluginAppInstallResult> {
  const marketDir = path.join(PLUGINS_ROOT, "marketplaces", marketplaceName);
  if (!existsSync(marketDir)) {
    return { ok: false, error: `Marketplace "${marketplaceName}" is not cloned yet` };
  }
  const manifestFile = findMarketplaceManifestFile(marketDir);
  if (!manifestFile) {
    return { ok: false, error: `Marketplace "${marketplaceName}" has no marketplace.json` };
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  } catch (err) {
    return { ok: false, error: `Invalid marketplace.json: ${(err as Error).message}` };
  }

  const parsed = PluginMarketplaceManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    return { ok: false, error: `Malformed marketplace manifest in "${marketplaceName}"` };
  }

  const entry = parsed.data.plugins.find((e) => e.name === entryName);
  if (!entry) return { ok: false, error: `Entry "${entryName}" not found in "${marketplaceName}"` };

  const ownerSegment = parsed.data.owner || parsed.data.name || marketplaceName;
  const sourceIdentity = `${ownerSegment}/${entry.name}`;
  const src = entry.source;
  const staging = makeStagingDir();

  try {
    if (typeof src === "string") {
      // Relative path inside cloned marketplace directory
      const candidate = path.resolve(marketDir, src);
      if (!existsSync(candidate)) {
        return { ok: false, error: `Marketplace entry path missing: ${src}` };
      }
      copyTreeSkippingMeta(candidate, staging);
      return commitStagedPluginApp(staging, "marketplace", sourceIdentity, opts);
    }
    if (src.source === "github") {
      const cloneUrl = `https://github.com/${src.repo}.git`;
      const res = await gitCloneShallow(cloneUrl, staging);
      if (!res.ok) return { ok: false, error: `git clone failed: ${res.message}` };
      return commitStagedPluginApp(staging, "marketplace", `${src.repo.split("/")[0] ?? ownerSegment}/${entry.name}`, opts);
    }
    if (src.source === "git") {
      const res = await gitCloneShallow(src.url, staging, src.ref);
      if (!res.ok) return { ok: false, error: `git clone failed: ${res.message}` };
      return commitStagedPluginApp(staging, "marketplace", sourceIdentity, opts);
    }
    if (src.source === "git-subdir") {
      const res = await gitCloneShallow(src.url, staging, src.ref);
      if (!res.ok) return { ok: false, error: `git clone failed: ${res.message}` };
      const sub = path.resolve(staging, src.path);
      if (!existsSync(sub)) return { ok: false, error: `Subdir not found: ${src.path}` };
      return commitStagedPluginApp(sub, "marketplace", sourceIdentity, opts);
    }
    return { ok: false, error: "Unsupported marketplace source kind for plugin app" };
  } finally {
    try {
      rmSync(staging, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
