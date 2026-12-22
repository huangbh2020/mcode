/**
 * macOS self-updater for ad-hoc signed builds (no Apple Developer ID).
 *
 * Why this exists:
 *  - Squirrel.Mac (used internally by electron-updater on macOS) rejects
 *    ad-hoc signed bundles during replacement, forcing users to download a
 *    DMG manually in their browser.
 *  - Browser downloads attach `com.apple.quarantine`, so macOS Gatekeeper
 *    blocks launch until the user visits System Settings > Privacy & Security
 *    > Open Anyway (or runs `xattr -dr com.apple.quarantine`).
 *
 * Files downloaded directly by the app process over HTTPS do NOT receive
 * `com.apple.quarantine`. This module reuses the existing GitHub Releases
 * `latest-mac.yml` + `.zip` assets:
 *  1. Fetches & parses `latest-mac.yml` and picks the matching arch `.zip`.
 *  2. Downloads the zip, verifies `sha512` (and byte size if present).
 *  3. Extracts with `ditto -x -k` (preserves symlinks & executable bits),
 *     strips any quarantine xattr defensively, and verifies bundle integrity
 *     with `codesign --verify --deep --strict`.
 *  4. On "Restart & install", spawns a detached POSIX shell script that waits
 *     for this PID to exit, swaps the `.app` bundle in place (with rollback
 *     on failure), cleans up staging files, and relaunches the new version.
 *
 * Pure Node (no Electron imports) so it can be exercised directly by a smoke
 * test. Callers can inject Electron's `net.fetch` to honor system proxies.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, basename, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Default GitHub Releases coordinates (kept in sync with electron-builder.yml). */
export const DEFAULT_GITHUB_OWNER = "huangbh2020";
export const DEFAULT_GITHUB_REPO = "mcode";

/** Allowed download hosts for update assets. */
const ALLOWED_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

/** Safe pattern for version folder names inside userData/mac-updates. */
const SAFE_VERSION_RE = /^[0-9A-Za-z._+-]+$/;

/** Maximum allowed size for a `latest-mac.yml` manifest (bytes). */
const MAX_MANIFEST_BYTES = 1024 * 1024;

/** Minimum interval between download-progress callbacks (ms). */
const PROGRESS_THROTTLE_MS = 150;

/** Subdirectory under userData used for staged macOS updates. */
export const MAC_UPDATES_DIR_NAME = "mac-updates";
/** Metadata file describing the currently staged `.app` bundle. */
export const STAGED_META_FILE = "staged.json";

export interface MacUpdateFileEntry {
  url: string;
  sha512?: string;
  size?: number;
}

export interface MacUpdateManifest {
  version: string;
  files: MacUpdateFileEntry[];
  path?: string;
  sha512?: string;
  releaseDate?: string;
}

export interface MacAvailableUpdate {
  version: string;
  releaseDate?: string;
  entry: MacUpdateFileEntry;
  downloadUrl: string;
}

export interface MacDownloadProgress {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
}

export interface StagedMacUpdate {
  version: string;
  stagedAppPath: string;
  targetAppPath: string;
  workDir: string;
  stagedAt: string;
}

export interface SelfReplaceCapability {
  supported: boolean;
  reason?: string;
  targetAppPath?: string;
}

export type FetchLike = (
  input: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string>; redirect?: RequestRedirect },
) => Promise<Response>;

/* ── Version & manifest helpers ── */

function stripQuotes(v: string): string {
  const trimmed = v.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"')))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Parse a `latest-mac.yml` manifest (single- or merged multi-arch schema). */
export function parseLatestMacYml(text: string): MacUpdateManifest {
  const manifest: MacUpdateManifest = { version: "", files: [] };
  let cur: MacUpdateFileEntry | null = null;

  for (const raw of text.split(/\r?\n/)) {
    const lineTrimmed = raw.trim();
    if (!lineTrimmed || lineTrimmed.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;

    if (lineTrimmed.startsWith("- ")) {
      cur = { url: "" };
      manifest.files.push(cur);
      const rest = lineTrimmed.slice(2);
      const m = rest.match(/^(\w+):\s*(.*)$/);
      if (m) assignFileField(cur, m[1], stripQuotes(m[2]));
      continue;
    }

    if (indent > 0 && cur) {
      const m = lineTrimmed.match(/^(\w+):\s*(.*)$/);
      if (m) assignFileField(cur, m[1], stripQuotes(m[2]));
      continue;
    }

    cur = null;
    const m = lineTrimmed.match(/^(\w+):\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    const value = stripQuotes(m[2]);
    if (key === "version") manifest.version = value;
    else if (key === "path") manifest.path = value;
    else if (key === "sha512") manifest.sha512 = value;
    else if (key === "releaseDate") manifest.releaseDate = value;
  }

  manifest.files = manifest.files.filter((f) => Boolean(f.url));
  return manifest;
}

function assignFileField(entry: MacUpdateFileEntry, key: string, value: string): void {
  if (key === "url") {
    entry.url = value;
  } else if (key === "sha512") {
    entry.sha512 = value;
  } else if (key === "size") {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed) && parsed > 0) entry.size = parsed;
  }
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, "").split("+")[0];
  const m = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return {
    major: Number.parseInt(m[1], 10),
    minor: Number.parseInt(m[2], 10),
    patch: Number.parseInt(m[3], 10),
    prerelease: m[4] ? m[4].split(".") : [],
  };
}

/** Compare two semver strings: >0 if a > b, <0 if a < b, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;

  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;

  // Release > prerelease when core versions match.
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia) ? Number.parseInt(ia, 10) : null;
    const nb = /^\d+$/.test(ib) ? Number.parseInt(ib, 10) : null;
    if (na !== null && nb !== null) return na - nb;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

/** True when `remoteVersion` is strictly newer than `currentVersion`. */
export function isNewerVersion(remoteVersion: string, currentVersion: string): boolean {
  return compareSemver(remoteVersion, currentVersion) > 0;
}

/** Pick the `.zip` asset matching the target macOS architecture.
 *  Follows this repo's release convention: arm64 artifacts carry `-arm64`,
 *  x64 artifacts omit the arch suffix (or carry `-x64`). */
export function pickMacZipEntry(
  manifest: MacUpdateManifest,
  arch: NodeJS.Architecture = process.arch,
): MacUpdateFileEntry | null {
  const zips = manifest.files.filter((f) => /\.zip$/i.test(f.url));
  if (zips.length === 0) {
    if (manifest.path && /\.zip$/i.test(manifest.path)) {
      return { url: manifest.path, sha512: manifest.sha512 };
    }
    return null;
  }

  if (arch === "arm64") {
    return zips.find((f) => /-arm64/i.test(f.url)) ?? null;
  }
  if (arch === "x64") {
    const explicitX64 = zips.find((f) => /-(x64|x86_64)/i.test(f.url));
    if (explicitX64) return explicitX64;
    return zips.find((f) => !/-arm64/i.test(f.url)) ?? null;
  }
  return zips.find((f) => f.url.toLowerCase().includes(arch.toLowerCase())) ?? null;
}

function isSafeAssetFileName(name: string): boolean {
  if (!name || name.length > 255) return false;
  if (name.includes("/") || name.includes("\\") || name.includes("..") || name.includes("\0")) {
    return false;
  }
  return /^[0-9A-Za-z._+-]+$/.test(name);
}

/** Build and validate the HTTPS download URL for a manifest file entry. */
export function resolveAssetDownloadUrl(
  version: string,
  entryUrl: string,
  owner = DEFAULT_GITHUB_OWNER,
  repo = DEFAULT_GITHUB_REPO,
): string {
  if (/^https:\/\//i.test(entryUrl)) {
    const parsed = new URL(entryUrl);
    if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname)) {
      throw new Error(`Refusing untrusted update asset URL host: ${parsed.hostname}`);
    }
    return parsed.toString();
  }

  const trimmedVersion = version.trim().replace(/^v/i, "");
  if (!SAFE_VERSION_RE.test(trimmedVersion)) {
    throw new Error(`Invalid update version string: ${version}`);
  }
  if (!isSafeAssetFileName(entryUrl)) {
    throw new Error(`Invalid update asset filename: ${entryUrl}`);
  }

  const encodedTag = encodeURIComponent(`v${trimmedVersion}`);
  const encodedFile = encodeURIComponent(entryUrl);
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/download/${encodedTag}/${encodedFile}`;
}

/* ── App bundle & writability checks ── */

/** Extract the outer `.app` bundle directory from `process.execPath` or
 *  `app.getAppPath()` (the latter points at `.../Contents/Resources/app.asar`). */
export function resolveRunningAppBundle(execPath: string, appPath: string): string | null {
  for (const candidate of [execPath, appPath]) {
    if (!candidate) continue;
    const m = candidate.match(/^(.*?\.app)(?:\/|$)/);
    if (m && m[1]) {
      return resolve(m[1]);
    }
  }
  return null;
}

/** Detect whether a macOS `.app` bundle is ad-hoc signed (or unsigned).
 *
 *  `codesign -dv` prints its metadata to STDERR (not stdout). Using
 *  `spawnSync` and inspecting both streams avoids the classic `execFileSync`
 *  pitfall where ignored stdout returns `null` and silently hides stderr.
 *
 *  Conservatively returns `true` unless `codesign -dv` succeeds AND reports a
 *  real non-"not set" `TeamIdentifier` without `Signature=adhoc`. */
export function isAdhocSignedBundle(bundlePath: string): boolean {
  const result = spawnSync("/usr/bin/codesign", ["-dv", bundlePath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0) {
    return true;
  }
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (/Signature\s*=\s*adhoc/i.test(output) || /flags=0x[0-9a-f]+\(adhoc\)/i.test(output)) {
    return true;
  }
  const teamMatch = output.match(/TeamIdentifier\s*=\s*(.+)/);
  if (!teamMatch) return true;
  const teamId = teamMatch[1].trim();
  return !teamId || /^not set$/i.test(teamId);
}

/** Decide whether the running `.app` bundle can be replaced in place without
 *  requiring the user to drag it out of a DMG or run a manual install. */
export function canSelfReplaceApp(appBundlePath: string | null): SelfReplaceCapability {
  if (!appBundlePath) {
    return { supported: false, reason: "Unable to locate running .app bundle" };
  }
  if (!appBundlePath.endsWith(".app")) {
    return { supported: false, reason: "Running path is not a .app bundle" };
  }
  // macOS Gatekeeper translocates quarantined apps launched from ~/Downloads
  // into a randomized read-only volume.
  if (appBundlePath.includes("/AppTranslocation/")) {
    return { supported: false, reason: "App is running from AppTranslocation (read-only)" };
  }
  if (appBundlePath.startsWith("/Volumes/")) {
    return { supported: false, reason: "App is running from a mounted volume (e.g. DMG)" };
  }
  if (!existsSync(appBundlePath)) {
    return { supported: false, reason: "Running .app bundle does not exist on disk" };
  }

  const parentDir = dirname(appBundlePath);
  try {
    accessSync(parentDir, fsConstants.W_OK | fsConstants.X_OK);
  } catch {
    return { supported: false, reason: `Parent directory is not writable: ${parentDir}` };
  }

  return { supported: true, targetAppPath: appBundlePath };
}

/* ── Remote manifest check ── */

export async function checkMacUpdate(opts: {
  currentVersion: string;
  arch?: NodeJS.Architecture;
  owner?: string;
  repo?: string;
  fetchImpl?: FetchLike;
}): Promise<MacAvailableUpdate | null> {
  const owner = opts.owner ?? DEFAULT_GITHUB_OWNER;
  const repo = opts.repo ?? DEFAULT_GITHUB_REPO;
  const arch = opts.arch ?? process.arch;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;

  const manifestUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest/download/latest-mac.yml`;
  const response = await fetchFn(manifestUrl, {
    signal: AbortSignal.timeout(15_000),
    redirect: "follow",
    headers: {
      "User-Agent": `Mcode/${opts.currentVersion} (darwin; ${arch})`,
      Accept: "text/yaml, text/plain, */*",
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch latest-mac.yml (HTTP ${response.status})`);
  }

  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_MANIFEST_BYTES) {
    throw new Error("latest-mac.yml exceeds maximum allowed size");
  }

  const manifest = parseLatestMacYml(text);
  if (!manifest.version) {
    throw new Error("latest-mac.yml is missing version");
  }
  if (!isNewerVersion(manifest.version, opts.currentVersion)) {
    return null;
  }

  const entry = pickMacZipEntry(manifest, arch);
  if (!entry) {
    throw new Error(`No macOS ${arch} zip asset found in latest-mac.yml for v${manifest.version}`);
  }

  const downloadUrl = resolveAssetDownloadUrl(manifest.version, entry.url, owner, repo);
  return {
    version: manifest.version.replace(/^v/i, ""),
    releaseDate: manifest.releaseDate,
    entry,
    downloadUrl,
  };
}

/* ── Download, verify, extract & stage ── */

export function getMacUpdatesRoot(userDataDir: string): string {
  return join(userDataDir, MAC_UPDATES_DIR_NAME);
}

export function getStagedMetaPath(userDataDir: string): string {
  return join(getMacUpdatesRoot(userDataDir), STAGED_META_FILE);
}

export function readStagedMacUpdate(userDataDir: string): StagedMacUpdate | null {
  try {
    const metaPath = getStagedMetaPath(userDataDir);
    if (!existsSync(metaPath)) return null;
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<StagedMacUpdate>;
    if (
      typeof parsed.version !== "string" ||
      typeof parsed.stagedAppPath !== "string" ||
      typeof parsed.targetAppPath !== "string" ||
      typeof parsed.workDir !== "string" ||
      typeof parsed.stagedAt !== "string"
    ) {
      return null;
    }
    if (!existsSync(parsed.stagedAppPath) || !existsSync(join(parsed.stagedAppPath, "Contents", "Info.plist"))) {
      return null;
    }
    return parsed as StagedMacUpdate;
  } catch {
    return null;
  }
}

export function clearMacUpdatesDir(userDataDir: string): void {
  try {
    rmSync(getMacUpdatesRoot(userDataDir), { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
}

function findExtractedAppBundle(extractDir: string, preferredName: string): string | null {
  const entries = readdirSync(extractDir, { withFileTypes: true });
  const appDirs = entries
    .filter((e) => e.isDirectory() && e.name.endsWith(".app") && e.name !== "__MACOSX")
    .map((e) => e.name);

  if (appDirs.length > 0) {
    const preferred = appDirs.find((name) => name === preferredName) ?? appDirs[0];
    return join(extractDir, preferred);
  }

  // Fallback: check one nesting level deep.
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "__MACOSX") continue;
    const subDir = join(extractDir, entry.name);
    const subEntries = readdirSync(subDir, { withFileTypes: true });
    const nestedApp = subEntries.find((e) => e.isDirectory() && e.name.endsWith(".app"));
    if (nestedApp) return join(subDir, nestedApp.name);
  }

  return null;
}

/** Strip quarantine attributes if any exist (defensive; app-downloaded files
 *  normally never get `com.apple.quarantine`). */
async function stripQuarantineBestEffort(targetPath: string): Promise<void> {
  try {
    await execFileAsync("/usr/bin/xattr", ["-dr", "com.apple.quarantine", targetPath]);
  } catch {
    // Non-fatal: attribute usually isn't present.
  }
}

/** Verify the extracted bundle's signature seal (works for both Developer ID
 *  and ad-hoc signatures — confirms binaries/resources were not corrupted). */
export async function verifyBundleIntegrity(appBundlePath: string): Promise<void> {
  await execFileAsync("/usr/bin/codesign", ["--verify", "--deep", "--strict", appBundlePath]);
}

async function downloadFileWithSha512(opts: {
  url: string;
  destPath: string;
  expectedSize?: number;
  expectedSha512?: string;
  userAgent: string;
  fetchImpl: FetchLike;
  onProgress?: (progress: MacDownloadProgress) => void;
}): Promise<{ sha512: string; bytes: number }> {
  const response = await opts.fetchImpl(opts.url, {
    redirect: "follow",
    headers: { "User-Agent": opts.userAgent },
  });
  if (!response.ok) {
    throw new Error(`Update download failed (HTTP ${response.status})`);
  }
  if (!response.body) {
    throw new Error("Update download response has no body");
  }

  const contentLengthHeader = response.headers.get("content-length");
  const headerLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : 0;
  const total = opts.expectedSize && opts.expectedSize > 0
    ? opts.expectedSize
    : Number.isFinite(headerLength) && headerLength > 0
      ? headerLength
      : 0;

  const partPath = `${opts.destPath}.part`;
  rmSync(partPath, { force: true });

  const hash = createHash("sha512");
  const out = createWriteStream(partPath);
  const startMs = Date.now();
  let lastProgressMs = 0;
  let transferred = 0;

  const emitProgress = (force: boolean) => {
    if (!opts.onProgress) return;
    const now = Date.now();
    if (!force && now - lastProgressMs < PROGRESS_THROTTLE_MS) return;
    lastProgressMs = now;
    const elapsedSec = Math.max(0.05, (now - startMs) / 1000);
    const bytesPerSecond = transferred / elapsedSec;
    const percent = total > 0 ? Math.min(100, (transferred / total) * 100) : 0;
    opts.onProgress({ percent, transferred, total, bytesPerSecond });
  };

  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      hash.update(buf);
      transferred += buf.length;
      if (!out.write(buf)) {
        await new Promise<void>((res, rej) => {
          out.once("drain", res);
          out.once("error", rej);
        });
      }
      emitProgress(false);
    }

    await new Promise<void>((res, rej) => {
      out.end((err?: Error | null) => (err ? rej(err) : res()));
    });

    const actualSha512 = hash.digest("base64");
    if (opts.expectedSize && opts.expectedSize > 0 && transferred !== opts.expectedSize) {
      throw new Error(
        `Update size mismatch (expected ${opts.expectedSize} bytes, got ${transferred})`,
      );
    }
    if (opts.expectedSha512 && actualSha512 !== opts.expectedSha512) {
      throw new Error("Update SHA-512 checksum mismatch");
    }

    renameSync(partPath, opts.destPath);
    emitProgress(true);
    return { sha512: actualSha512, bytes: transferred };
  } catch (err) {
    void reader.cancel().catch(() => {});
    out.destroy();
    rmSync(partPath, { force: true });
    throw err;
  }
}

export async function downloadAndStageMacUpdate(opts: {
  update: MacAvailableUpdate;
  targetAppPath: string;
  userDataDir: string;
  currentVersion: string;
  fetchImpl?: FetchLike;
  onProgress?: (progress: MacDownloadProgress) => void;
  verifySignature?: boolean;
}): Promise<StagedMacUpdate> {
  const safeVersion = opts.update.version.trim().replace(/^v/i, "");
  if (!SAFE_VERSION_RE.test(safeVersion)) {
    throw new Error(`Invalid update version: ${opts.update.version}`);
  }
  if (!opts.update.entry.sha512) {
    throw new Error(`Update manifest for v${safeVersion} is missing sha512 checksum`);
  }

  const root = getMacUpdatesRoot(opts.userDataDir);
  // Start fresh so stale downloads never accumulate.
  rmSync(root, { recursive: true, force: true });

  const workDir = join(root, safeVersion);
  const zipPath = join(workDir, "update.zip");
  const extractDir = join(workDir, "extracted");
  mkdirSync(extractDir, { recursive: true });

  try {
    await downloadFileWithSha512({
      url: opts.update.downloadUrl,
      destPath: zipPath,
      expectedSize: opts.update.entry.size,
      expectedSha512: opts.update.entry.sha512,
      userAgent: `Mcode/${opts.currentVersion} (darwin; ${process.arch})`,
      fetchImpl: opts.fetchImpl ?? globalThis.fetch,
      onProgress: opts.onProgress,
    });

    // `ditto -x -k` preserves macOS bundle symlinks, framework structure, and
    // executable bits — JS unzippers and BSD tar can break Electron.framework.
    await execFileAsync("/usr/bin/ditto", ["-x", "-k", zipPath, extractDir]);

    // Zip is no longer needed once extracted; free disk space immediately.
    rmSync(zipPath, { force: true });

    const preferredName = basename(opts.targetAppPath);
    const stagedAppPath = findExtractedAppBundle(extractDir, preferredName);
    if (!stagedAppPath) {
      throw new Error("Extracted update archive does not contain a .app bundle");
    }
    if (!existsSync(join(stagedAppPath, "Contents", "Info.plist"))) {
      throw new Error("Extracted .app bundle is missing Contents/Info.plist");
    }

    await stripQuarantineBestEffort(stagedAppPath);

    if (opts.verifySignature !== false) {
      await verifyBundleIntegrity(stagedAppPath);
    }

    const staged: StagedMacUpdate = {
      version: safeVersion,
      stagedAppPath,
      targetAppPath: opts.targetAppPath,
      workDir,
      stagedAt: new Date().toISOString(),
    };
    writeFileSync(getStagedMetaPath(opts.userDataDir), JSON.stringify(staged, null, 2), "utf8");
    return staged;
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

/* ── Detached in-place swap & relaunch ── */

const REPLACE_SCRIPT = `#!/bin/sh
set -eu

exec >> "$MCODE_LOG_FILE" 2>&1
echo "[mac-updater] start $(date -u +%Y-%m-%dT%H:%M:%SZ) pid=$MCODE_PID"
echo "[mac-updater] target=$MCODE_TARGET_APP"
echo "[mac-updater] staged=$MCODE_STAGED_APP"

# Wait for the running app process to exit cleanly (up to 30s).
i=0
while kill -0 "$MCODE_PID" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -ge 150 ]; then
    echo "[mac-updater] timed out waiting for pid $MCODE_PID"
    exit 1
  fi
  sleep 0.2
done

# Give macOS a brief moment so helper processes release handles on the old bundle.
sleep 1

if [ ! -d "$MCODE_STAGED_APP" ]; then
  echo "[mac-updater] ERROR: staged app missing"
  exit 1
fi

/usr/bin/xattr -dr com.apple.quarantine "$MCODE_STAGED_APP" 2>/dev/null || true

TARGET_DIR=$(dirname "$MCODE_TARGET_APP")
STAGING_IN_TARGET="$TARGET_DIR/.Mcode-update-new-$$.app"
BACKUP_IN_TARGET="$TARGET_DIR/.Mcode-update-old-$$.app"

rm -rf "$STAGING_IN_TARGET" "$BACKUP_IN_TARGET"

# Stage next to the target bundle so the final swap is an atomic same-dir rename.
if ! mv "$MCODE_STAGED_APP" "$STAGING_IN_TARGET" 2>/dev/null; then
  rm -rf "$STAGING_IN_TARGET"
  /usr/bin/ditto "$MCODE_STAGED_APP" "$STAGING_IN_TARGET"
fi
/usr/bin/xattr -dr com.apple.quarantine "$STAGING_IN_TARGET" 2>/dev/null || true

# Atomic swap with rollback on failure.
if [ -e "$MCODE_TARGET_APP" ]; then
  mv "$MCODE_TARGET_APP" "$BACKUP_IN_TARGET"
fi
if mv "$STAGING_IN_TARGET" "$MCODE_TARGET_APP"; then
  rm -rf "$BACKUP_IN_TARGET"
  echo "[mac-updater] swap succeeded"
else
  echo "[mac-updater] ERROR: swap failed, rolling back"
  if [ -e "$BACKUP_IN_TARGET" ] && [ ! -e "$MCODE_TARGET_APP" ]; then
    mv "$BACKUP_IN_TARGET" "$MCODE_TARGET_APP" || true
  fi
  rm -rf "$STAGING_IN_TARGET"
  if [ -z "\${MCODE_SKIP_RELAUNCH:-}" ]; then
    /usr/bin/open -n "$MCODE_TARGET_APP" || /usr/bin/open "$MCODE_TARGET_APP" || true
  fi
  exit 1
fi

# Clean up the staging workspace before relaunching (unlink while running is safe).
rm -rf "$MCODE_WORK_DIR"
rm -f "$MCODE_META_FILE"

if [ -z "\${MCODE_SKIP_RELAUNCH:-}" ]; then
  /usr/bin/open -n "$MCODE_TARGET_APP" || /usr/bin/open "$MCODE_TARGET_APP"
fi

echo "[mac-updater] done $(date -u +%Y-%m-%dT%H:%M:%SZ)"
`;

/** Spawn the detached swap script that replaces `staged.targetAppPath` once
 *  `pidToWait` exits and relaunches the updated app. */
export function spawnMacReplaceScript(opts: {
  staged: StagedMacUpdate;
  userDataDir: string;
  logFile: string;
  pidToWait?: number;
  skipRelaunch?: boolean;
}): { scriptPath: string; childPid: number | undefined } {
  const { staged } = opts;
  if (!existsSync(staged.stagedAppPath) || !statSync(staged.stagedAppPath).isDirectory()) {
    throw new Error(`Staged update bundle not found: ${staged.stagedAppPath}`);
  }
  const capability = canSelfReplaceApp(staged.targetAppPath);
  if (!capability.supported) {
    throw new Error(capability.reason ?? "Target app bundle cannot be replaced in place");
  }

  mkdirSync(dirname(opts.logFile), { recursive: true });
  const scriptPath = join(staged.workDir, "install-update.sh");
  writeFileSync(scriptPath, REPLACE_SCRIPT, { encoding: "utf8", mode: 0o700 });
  chmodSync(scriptPath, 0o700);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MCODE_PID: String(opts.pidToWait ?? process.pid),
    MCODE_TARGET_APP: staged.targetAppPath,
    MCODE_STAGED_APP: staged.stagedAppPath,
    MCODE_WORK_DIR: staged.workDir,
    MCODE_META_FILE: getStagedMetaPath(opts.userDataDir),
    MCODE_LOG_FILE: opts.logFile,
  };
  if (opts.skipRelaunch) {
    env.MCODE_SKIP_RELAUNCH = "1";
  } else {
    delete env.MCODE_SKIP_RELAUNCH;
  }

  const child = spawn("/bin/sh", [scriptPath], {
    detached: true,
    stdio: "ignore",
    env,
  });
  child.unref();
  return { scriptPath, childPid: child.pid };
}
