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
import { clearTranspileCache } from "./transpiler.js";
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
  /** Trailing stdout (last 2000 chars) — callers parse structured output (e.g. SHAs) from here. */
  stdout: string;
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
    let stdoutTail = "";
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
      finish({ ok: false, message: `Command timed out: ${cmd}`, stdout: "" });
    }, opts.timeoutMs ?? GIT_TIMEOUT_MS);

    const onOut = (buf: Buffer) => {
      const s = buf.toString("utf8");
      tail = (tail + s).slice(-2000);
      stdoutTail = (stdoutTail + s).slice(-2000);
    };
    const onErr = (buf: Buffer) => {
      tail = (tail + buf.toString("utf8")).slice(-2000);
    };
    child.stdout?.on("data", onOut);
    child.stderr?.on("data", onErr);
    child.on("error", (err) => finish({ ok: false, message: err.message, stdout: "" }));
    child.on("close", (code) => {
      if (code === 0) finish({ ok: true, message: "", stdout: stdoutTail });
      else
        finish({
          ok: false,
          message: tail.trim() || `${cmd} exited with code ${code}`,
          stdout: stdoutTail,
        });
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
  opts: { cwd?: string; timeoutMs?: number } = {},
): Promise<SpawnRes> {
  const first = await runProc("git", args, { cwd: opts.cwd, timeoutMs: opts.timeoutMs });
  if (first.ok || !looksLikeDeadProxy(first.message)) return first;

  return await runProc(
    "git",
    ["-c", "http.proxy=", "-c", "https.proxy=", ...args],
    { cwd: opts.cwd, noProxyEnv: true, timeoutMs: opts.timeoutMs },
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

/** `git rev-parse HEAD` in a checkout; null when git fails or prints nothing usable. */
export async function gitHeadSha(cwd: string): Promise<string | null> {
  const res = await runProc("git", ["rev-parse", "HEAD"], { cwd, timeoutMs: 15_000 });
  const sha = res.ok ? res.stdout.trim().split(/\s+/)[0] ?? "" : "";
  return /^[0-9a-f]{7,40}$/i.test(sha) ? sha.toLowerCase() : null;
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

/** Source metadata persisted alongside the install so update checks can replay it. */
export interface CommitSourceMeta {
  appVersion?: string;
  installedCommit?: string | null;
  ref?: string | null;
  sourceUrl?: string | null;
  sourceSubpath?: string | null;
}

/** Commit a staged directory (already unpacked) into `~/.mcode/plugin-apps/<key>/`. */
export function commitStagedPluginApp(
  stagedRoot: string,
  sourceKind: PluginAppSourceKind,
  sourceIdentity: string,
  opts: CommitSourceMeta = {},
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
  // Installed files were swapped: drop cached production transpiles so the next
  // frame load reads the new sources (the LRU key is path+mtime+size, which a
  // same-size rewrite within mtime granularity could otherwise collide with).
  clearTranspileCache();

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
    installedCommit: opts.installedCommit ?? null,
    ref: opts.ref?.trim() || null,
    sourceUrl: opts.sourceUrl?.trim() || null,
    sourceSubpath: opts.sourceSubpath?.trim() || null,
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
  opts: CommitSourceMeta = {},
): Promise<PluginAppInstallResult> {
  const trimmed = url.trim();
  if (!trimmed) return { ok: false, error: "Git URL is required" };

  const staging = makeStagingDir();
  try {
    const cloned = await gitCloneShallow(trimmed, staging, ref);
    if (!cloned.ok) return { ok: false, error: `git clone failed: ${cloned.message}` };
    // Capture the commit before staging is cleaned up so later update checks
    // can short-circuit on `ls-remote` SHA equality without cloning.
    const installedCommit = await gitHeadSha(staging);
    return commitStagedPluginApp(staging, "git", trimmed, {
      ...opts,
      installedCommit,
      ref: ref ?? null,
      sourceUrl: trimmed,
      sourceSubpath: null,
    });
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
  opts: CommitSourceMeta = {},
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
      const installedCommit = await gitHeadSha(staging);
      return commitStagedPluginApp(
        staging,
        "marketplace",
        `${src.repo.split("/")[0] ?? ownerSegment}/${entry.name}`,
        { ...opts, installedCommit, ref: null, sourceUrl: cloneUrl, sourceSubpath: null },
      );
    }
    if (src.source === "git") {
      const res = await gitCloneShallow(src.url, staging, src.ref);
      if (!res.ok) return { ok: false, error: `git clone failed: ${res.message}` };
      const installedCommit = await gitHeadSha(staging);
      return commitStagedPluginApp(staging, "marketplace", sourceIdentity, {
        ...opts,
        installedCommit,
        ref: src.ref ?? null,
        sourceUrl: src.url,
        sourceSubpath: null,
      });
    }
    if (src.source === "git-subdir") {
      const res = await gitCloneShallow(src.url, staging, src.ref);
      if (!res.ok) return { ok: false, error: `git clone failed: ${res.message}` };
      const sub = path.resolve(staging, src.path);
      if (!existsSync(sub)) return { ok: false, error: `Subdir not found: ${src.path}` };
      const installedCommit = await gitHeadSha(staging);
      return commitStagedPluginApp(sub, "marketplace", sourceIdentity, {
        ...opts,
        installedCommit,
        ref: src.ref ?? null,
        sourceUrl: src.url,
        sourceSubpath: src.path,
      });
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
