/**
 * Binary discovery, download-on-demand installation, update checking, and
 * 2-version rollback for `cua-driver` (`trycua/cua`).
 *
 * Discovery order:
 *   1. Mcode managed dir: `<userData>/tools/cua-driver/<version>/cua-driver[.exe]`
 *   2. Official install locations (`%LOCALAPPDATA%\Programs\trycua\cua-driver-rs\bin`,
 *      `~/.local/bin`, `/usr/local/bin`)
 *   3. System `PATH`
 *
 * Update & safety posture:
 *   - Latest version discovery prefers npm registry (`@trycua/cua-driver`,
 *     fast via mirrors, no GitHub API rate limits) and falls back to GitHub
 *     Releases matching `/^cua-driver-rs-v\d+\.\d+\.\d+$/` (upstream marks
 *     driver tags as GitHub pre-releases to avoid clobbering the monorepo's
 *     Latest pointer).
 *   - Downloads pull the `-binary` release archive from GitHub Releases and
 *     verify its SHA-256 against `release-manifest.json` (or `SHA256SUMS`).
 *   - Every install/update runs the MCP Smoke Gate (`probeCuaDriverExecutable`)
 *     in a staging directory before atomically renaming into place; keeps the
 *     2 newest versions (`KEEP_VERSIONS = 2`) for instant rollback.
 */
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { app } from "electron";
import type { DesktopDriverSource, DesktopEvent } from "@contracts/ipc";
import { compareVersions } from "@main/lib/claudeExecutable.js";
import { log } from "@main/lib/logger.js";
import { probeCuaDriverExecutable, probeDriverVersion } from "./cuaDriverClient.js";

/** Default tested release installed when the user clicks "Install" without a version. */
export const PINNED_CUA_DRIVER_VERSION = "0.73.1";

const KEEP_VERSIONS = 2;
const CACHE_TTL_MS = 10 * 60 * 1000;
const GITHUB_REPO = "trycua/cua";
const NPM_PACKAGE = "@trycua/cua-driver";
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const DRIVER_TAG_RE = /^cua-driver-rs-v(\d+\.\d+\.\d+)$/;

export interface ResolvedCuaDriver {
  installed: boolean;
  source: DesktopDriverSource;
  path?: string;
  version?: string;
  canRollback: boolean;
  previousVersion?: string;
}

interface PlatformAssetSpec {
  assetName: (version: string) => string;
  archiveKind: "zip" | "tgz";
  exeName: string;
}

export function getPlatformAssetSpec(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PlatformAssetSpec | null {
  if (platform === "win32") {
    if (arch === "x64") {
      return {
        assetName: (v) => `cua-driver-rs-${v}-windows-x86_64-binary.zip`,
        archiveKind: "zip",
        exeName: "cua-driver.exe",
      };
    }
    if (arch === "arm64") {
      return {
        assetName: (v) => `cua-driver-rs-${v}-windows-arm64-binary.zip`,
        archiveKind: "zip",
        exeName: "cua-driver.exe",
      };
    }
    return null;
  }
  if (platform === "darwin") {
    if (arch === "arm64" || arch === "x64") {
      return {
        assetName: (v) => `cua-driver-rs-${v}-darwin-universal-binary.tar.gz`,
        archiveKind: "tgz",
        exeName: "cua-driver",
      };
    }
    return null;
  }
  if (platform === "linux") {
    if (arch === "x64") {
      return {
        assetName: (v) => `cua-driver-rs-${v}-linux-x86_64-binary.tar.gz`,
        archiveKind: "tgz",
        exeName: "cua-driver",
      };
    }
    if (arch === "arm64") {
      return {
        assetName: (v) => `cua-driver-rs-${v}-linux-arm64-binary.tar.gz`,
        archiveKind: "tgz",
        exeName: "cua-driver",
      };
    }
    return null;
  }
  return null;
}

export function isDesktopPlatformSupported(): boolean {
  return getPlatformAssetSpec() !== null;
}

function getManagedRoot(): string {
  return join(app.getPath("userData"), "tools", "cua-driver");
}

function exeFileName(): string {
  return process.platform === "win32" ? "cua-driver.exe" : "cua-driver";
}

/** Recursively locate `cua-driver[.exe]` inside an extracted archive dir (depth <= 4). */
function findExecutableInDir(dir: string, depth = 0): string | null {
  if (depth > 4 || !existsSync(dir)) return null;
  const target = exeFileName().toLowerCase();
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const e of entries) {
    if (e.isFile() && e.name.toLowerCase() === target) {
      return join(dir, e.name);
    }
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      const hit = findExecutableInDir(join(dir, e.name), depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

/** List managed versions sorted descending (newest first). */
export function listManagedDriverVersions(): Array<{ version: string; dir: string; exePath: string }> {
  const root = getManagedRoot();
  if (!existsSync(root)) return [];
  const items: Array<{ version: string; dir: string; exePath: string }> = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    if (!SEMVER_RE.test(e.name)) continue;
    const dir = join(root, e.name);
    const exePath = findExecutableInDir(dir);
    if (exePath) {
      items.push({ version: e.name, dir, exePath });
    }
  }
  items.sort((a, b) => compareVersions(b.version, a.version));
  return items;
}

function execLookup(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { encoding: "utf-8", windowsHide: true, timeout: 3000 },
      (err, stdout) => {
        resolve(!err && stdout ? stdout : "");
      },
    );
  });
}

async function findSystemCuaDriver(): Promise<string | null> {
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      candidates.push(join(localAppData, "Programs", "trycua", "cua-driver-rs", "bin", "cua-driver.exe"));
      candidates.push(join(localAppData, "Programs", "cua-driver", "cua-driver.exe"));
    }
    const stdout = await execLookup("where", ["cua-driver.exe"]);
    if (stdout) {
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) candidates.push(trimmed);
      }
    }
  } else {
    candidates.push(join(homedir(), ".local", "bin", "cua-driver"));
    candidates.push("/usr/local/bin/cua-driver");
    candidates.push("/opt/homebrew/bin/cua-driver");
    const stdout = await execLookup("which", ["cua-driver"]);
    if (stdout) {
      const trimmed = stdout.trim();
      if (trimmed) candidates.push(trimmed);
    }
  }
  for (const p of candidates) {
    try {
      if (existsSync(p) && statSync(p).isFile()) return p;
    } catch {
      /* continue */
    }
  }
  return null;
}

let cachedResolution: { at: number; value: ResolvedCuaDriver } | null = null;

export function invalidateCuaDriverCache(): void {
  cachedResolution = null;
}

export async function resolveCuaDriver(force = false): Promise<ResolvedCuaDriver> {
  if (!force && cachedResolution && Date.now() - cachedResolution.at < CACHE_TTL_MS) {
    return cachedResolution.value;
  }

  const managed = listManagedDriverVersions();
  if (managed.length > 0) {
    const newest = managed[0];
    const value: ResolvedCuaDriver = {
      installed: true,
      source: "managed",
      path: newest.exePath,
      version: newest.version,
      canRollback: managed.length >= 2,
      previousVersion: managed[1]?.version,
    };
    cachedResolution = { at: Date.now(), value };
    return value;
  }

  const sysPath = await findSystemCuaDriver();
  if (sysPath) {
    const version = (await probeDriverVersion(sysPath)) ?? undefined;
    const value: ResolvedCuaDriver = {
      installed: true,
      source: "system",
      path: sysPath,
      version,
      canRollback: false,
    };
    cachedResolution = { at: Date.now(), value };
    return value;
  }

  const value: ResolvedCuaDriver = {
    installed: false,
    source: "none",
    canRollback: false,
  };
  cachedResolution = { at: Date.now(), value };
  return value;
}

/** Query latest stable SemVer from npm mirrors first, falling back to GitHub Releases. */
export async function fetchLatestCuaDriverVersion(): Promise<string | null> {
  const npmRegistries = [
    "https://registry.npmmirror.com",
    "https://registry.npmjs.org",
  ];
  for (const reg of npmRegistries) {
    try {
      const res = await fetch(`${reg}/${encodeURIComponent(NPM_PACKAGE)}/latest`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) continue;
      const body = (await res.json()) as { version?: unknown };
      if (typeof body.version === "string" && SEMVER_RE.test(body.version)) {
        return body.version;
      }
    } catch {
      /* try next source */
    }
  }

  // Fallback: GitHub Releases (filter cua-driver-rs-vX.Y.Z tags, including GitHub pre-release flag).
  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=25`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "Mcode-Desktop",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const list = (await res.json()) as Array<{ tag_name?: unknown; draft?: unknown }>;
    const versions: string[] = [];
    for (const rel of list) {
      if (rel.draft) continue;
      if (typeof rel.tag_name !== "string") continue;
      const m = rel.tag_name.match(DRIVER_TAG_RE);
      if (m) versions.push(m[1]);
    }
    versions.sort((a, b) => compareVersions(b, a));
    return versions[0] ?? null;
  } catch {
    return null;
  }
}

async function fetchExpectedSha256(version: string, assetName: string): Promise<string | null> {
  const tag = `cua-driver-rs-v${version}`;
  const manifestUrl = `https://github.com/${GITHUB_REPO}/releases/download/${tag}/release-manifest.json`;
  try {
    const res = await fetch(manifestUrl, {
      headers: { "User-Agent": "Mcode-Desktop" },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const manifest = (await res.json()) as {
        assets?: Array<{ name?: string; sha256?: string }>;
      };
      const entry = manifest.assets?.find((a) => a.name === assetName);
      if (entry?.sha256 && /^[0-9a-f]{64}$/i.test(entry.sha256)) {
        return entry.sha256.toLowerCase();
      }
    }
  } catch {
    /* fallback to SHA256SUMS */
  }

  const sumsUrl = `https://github.com/${GITHUB_REPO}/releases/download/${tag}/SHA256SUMS`;
  try {
    const res = await fetch(sumsUrl, {
      headers: { "User-Agent": "Mcode-Desktop" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const text = await res.text();
    for (const line of text.split(/\r?\n/)) {
      const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
      if (m && basename(m[2].trim()) === assetName) {
        return m[1].toLowerCase();
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

async function downloadFileWithProgress(
  url: string,
  destPath: string,
  onProgress: (received: number, total?: number) => void,
): Promise<string> {
  const res = await fetch(url, {
    headers: { "User-Agent": "Mcode-Desktop" },
    redirect: "follow",
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  const totalHeader = res.headers.get("content-length");
  const total = totalHeader ? Number(totalHeader) : undefined;
  const hash = createHash("sha256");
  let received = 0;
  let lastEmit = 0;

  const nodeStream = Readable.fromWeb(res.body as unknown as NodeWebReadableStream);
  nodeStream.on("data", (chunk: Buffer) => {
    hash.update(chunk);
    received += chunk.length;
    const now = Date.now();
    if (now - lastEmit >= 120) {
      lastEmit = now;
      onProgress(received, total);
    }
  });

  await pipeline(nodeStream, createWriteStream(destPath));
  onProgress(received, total);
  return hash.digest("hex").toLowerCase();
}

async function extractArchive(archivePath: string, destDir: string): Promise<void> {
  mkdirSync(destDir, { recursive: true });
  const ext = extname(archivePath).toLowerCase();
  const isTarGz = archivePath.toLowerCase().endsWith(".tar.gz") || ext === ".tgz";

  if (isTarGz) {
    await runSpawn("tar", ["-xzf", archivePath, "-C", destDir]);
    return;
  }

  if (ext === ".zip") {
    // Win10/11 ships bsdtar (`tar.exe`) which handles .zip cleanly and fast;
    // fall back to PowerShell Expand-Archive if tar fails.
    try {
      await runSpawn("tar", ["-xf", archivePath, "-C", destDir]);
      return;
    } catch {
      if (process.platform === "win32") {
        await runSpawn("powershell.exe", [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
        ]);
        return;
      }
      await runSpawn("unzip", ["-o", archivePath, "-d", destDir]);
      return;
    }
  }

  throw new Error(`Unsupported archive format: ${basename(archivePath)}`);
}

function runSpawn(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    child.once("error", (err) => reject(err));
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited with code ${code}: ${stderr.trim().slice(0, 300)}`));
    });
  });
}

function pruneOldManagedVersions(): void {
  const versions = listManagedDriverVersions();
  for (const stale of versions.slice(KEEP_VERSIONS)) {
    try {
      rmSync(stale.dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

let activeInstallPromise: Promise<{ ok: boolean; version?: string; error?: string }> | null = null;

/**
 * Download, verify (SHA-256 + MCP handshake Smoke Gate), and atomically
 * activate a managed `cua-driver` release under `<userData>/tools/cua-driver/<version>`.
 */
export async function installCuaDriver(opts: {
  version?: string;
  onProgress?: (ev: Extract<DesktopEvent, { type: "progress" }>) => void;
}): Promise<{ ok: boolean; version?: string; error?: string }> {
  if (activeInstallPromise) {
    return { ok: false, error: "An installation is already in progress" };
  }
  const emit = opts.onProgress ?? (() => {});
  const spec = getPlatformAssetSpec();
  if (!spec) {
    return { ok: false, error: `Unsupported platform: ${process.platform}/${process.arch}` };
  }

  const run = (async (): Promise<{ ok: boolean; version?: string; error?: string }> => {
    const version = opts.version?.trim() || PINNED_CUA_DRIVER_VERSION;
    if (!SEMVER_RE.test(version)) {
      return { ok: false, error: `Invalid version: ${version}` };
    }
    const assetName = spec.assetName(version);
    const tag = `cua-driver-rs-v${version}`;
    const downloadUrl = `https://github.com/${GITHUB_REPO}/releases/download/${tag}/${assetName}`;
    const workDir = join(tmpdir(), `mcode-cua-install-${Date.now()}`);
    const archivePath = join(workDir, assetName);
    const stageDir = join(workDir, "extracted");

    try {
      mkdirSync(workDir, { recursive: true });
      emit({ type: "progress", stage: "checking", version });

      const expectedSha = await fetchExpectedSha256(version, assetName);
      if (!expectedSha) {
        throw new Error(`Failed to fetch SHA-256 checksum for ${assetName} (${tag})`);
      }

      emit({ type: "progress", stage: "downloading", version, received: 0 });
      const actualSha = await downloadFileWithProgress(downloadUrl, archivePath, (received, total) => {
        emit({ type: "progress", stage: "downloading", version, received, total });
      });

      emit({ type: "progress", stage: "verifying", version });
      if (actualSha !== expectedSha) {
        throw new Error(`SHA-256 mismatch for ${assetName}: expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)}`);
      }

      emit({ type: "progress", stage: "extracting", version });
      await extractArchive(archivePath, stageDir);

      const stagedExe = findExecutableInDir(stageDir);
      if (!stagedExe) {
        throw new Error(`Archive ${assetName} did not contain ${spec.exeName}`);
      }
      if (process.platform !== "win32") {
        chmodSync(stagedExe, 0o755);
      }

      emit({ type: "progress", stage: "probing", version });
      const probe = await probeCuaDriverExecutable(stagedExe);
      if (!probe.ok) {
        throw new Error(`MCP smoke gate failed: ${probe.error ?? "unknown error"}`);
      }

      const root = getManagedRoot();
      mkdirSync(root, { recursive: true });
      const finalDir = join(root, version);
      if (existsSync(finalDir)) {
        rmSync(finalDir, { recursive: true, force: true });
      }
      // Cross-device rename on Windows/Linux can fail with EXDEV; stage inside root then rename.
      const localStage = join(root, `.staging-${version}-${Date.now()}`);
      mkdirSync(localStage, { recursive: true });
      const targetExe = join(localStage, spec.exeName);
      copyFileSync(stagedExe, targetExe);
      if (process.platform !== "win32") {
        chmodSync(targetExe, 0o755);
      }
      renameSync(localStage, finalDir);

      pruneOldManagedVersions();
      invalidateCuaDriverCache();
      log.info(`cua-driver ${version} installed and verified (${probe.toolCount} MCP tools)`);
      emit({ type: "progress", stage: "done", version });
      return { ok: true, version };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`cua-driver install failed (${version}): ${msg}`);
      emit({ type: "progress", stage: "error", version, message: msg });
      return { ok: false, error: msg };
    } finally {
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  })();

  activeInstallPromise = run;
  try {
    return await run;
  } finally {
    activeInstallPromise = null;
  }
}

/** Install `cua-driver` from a user-supplied local binary or `.zip`/`.tar.gz` archive. */
export async function installCuaDriverFromLocal(
  filePath: string,
  onProgress?: (ev: Extract<DesktopEvent, { type: "progress" }>) => void,
): Promise<{ ok: boolean; version?: string; error?: string }> {
  const emit = onProgress ?? (() => {});
  if (!existsSync(filePath)) {
    return { ok: false, error: "File does not exist" };
  }
  const workDir = join(tmpdir(), `mcode-cua-local-${Date.now()}`);
  try {
    mkdirSync(workDir, { recursive: true });
    let candidateExe = filePath;
    const lower = filePath.toLowerCase();
    if (lower.endsWith(".zip") || lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
      emit({ type: "progress", stage: "extracting" });
      await extractArchive(filePath, workDir);
      const found = findExecutableInDir(workDir);
      if (!found) {
        return { ok: false, error: `Archive does not contain ${exeFileName()}` };
      }
      candidateExe = found;
    }

    if (process.platform !== "win32") {
      chmodSync(candidateExe, 0o755);
    }

    emit({ type: "progress", stage: "probing" });
    const probe = await probeCuaDriverExecutable(candidateExe);
    if (!probe.ok) {
      return { ok: false, error: `MCP smoke gate failed: ${probe.error ?? "unknown error"}` };
    }
    const version = probe.version && SEMVER_RE.test(probe.version)
      ? probe.version
      : PINNED_CUA_DRIVER_VERSION;

    const root = getManagedRoot();
    mkdirSync(root, { recursive: true });
    const finalDir = join(root, version);
    if (existsSync(finalDir)) {
      rmSync(finalDir, { recursive: true, force: true });
    }
    const localStage = join(root, `.staging-local-${Date.now()}`);
    mkdirSync(localStage, { recursive: true });
    const targetExe = join(localStage, exeFileName());
    copyFileSync(candidateExe, targetExe);
    if (process.platform !== "win32") {
      chmodSync(targetExe, 0o755);
    }
    renameSync(localStage, finalDir);

    pruneOldManagedVersions();
    invalidateCuaDriverCache();
    emit({ type: "progress", stage: "done", version });
    return { ok: true, version };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emit({ type: "progress", stage: "error", message: msg });
    return { ok: false, error: msg };
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/** Roll back to the previous managed version by removing the newest directory. */
export async function rollbackCuaDriver(): Promise<{ ok: boolean; version?: string; error?: string }> {
  const versions = listManagedDriverVersions();
  if (versions.length < 2) {
    return { ok: false, error: "No previous version available to roll back to" };
  }
  try {
    rmSync(versions[0].dir, { recursive: true, force: true });
    invalidateCuaDriverCache();
    log.info(`cua-driver rolled back from ${versions[0].version} to ${versions[1].version}`);
    return { ok: true, version: versions[1].version };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Remove all Mcode-managed `cua-driver` versions (system PATH install is untouched). */
export async function uninstallManagedCuaDriver(): Promise<{ ok: boolean; error?: string }> {
  try {
    const root = getManagedRoot();
    if (existsSync(root)) {
      rmSync(root, { recursive: true, force: true });
    }
    invalidateCuaDriverCache();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
