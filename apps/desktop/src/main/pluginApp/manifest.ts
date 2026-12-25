/**
 * Plugin Platform v2 — Manifest parser, publisher derivation, containment guard,
 * data-tier payload loaders (Monaco themes / xterm themes / Monarch syntaxes),
 * and static `mcode.host.call` analyzer.
 *
 * Pure Node.js + `@contracts/pluginApp` (no Electron imports) so both the main
 * process, the CLI validator (`scripts/plugin-app-validate.mjs`), and headless
 * smoke tests import this module directly.
 */
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import {
  PLUGIN_NAME_RE,
  PLUGIN_APP_LIMITS,
  PLUGIN_APP_MANIFEST_FILE,
  PluginAppManifestSchema,
  RESERVED_PLUGIN_PUBLISHERS,
  type LoadedPluginEditorTheme,
  type LoadedPluginSyntax,
  type LoadedPluginTerminalTheme,
  type LocalizedText,
  type PluginAppContributesSummary,
  type PluginAppManifest,
  type PluginAppSourceKind,
  type ResolvedPluginIcon,
} from "@contracts/pluginApp";

const SKIP_DIRS = new Set([".git", "node_modules", ".mcode"]);

/** Known pluginApi 1 host API method names (used by static scanner). */
export const KNOWN_HOST_API_METHODS = new Set<string>([
  "app.readContext",
  "project.list",
  "session.list",
  "terminal.sendText",
  "storage.get",
  "storage.set",
  "storage.delete",
  "settings.get",
  "settings.set",
  "shell.openExternal",
  "editor.getDocument",
  "editor.applyEdit",
  "editor.flushAck",
  "plugin.request",
  "plugin.post",
  "ai.complete",
  "notifications.listWebhooks",
  "notifications.sendWebhook",
]);

/* ── Publisher derivation (anti-spoofing, §3.4) ── */

function normalizePublisherSegment(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[._]/g, "-")
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function isReservedPublisher(publisher: string): boolean {
  const lower = publisher.toLowerCase();
  if ((RESERVED_PLUGIN_PUBLISHERS as readonly string[]).includes(lower)) return true;
  if (lower.startsWith("mcode-")) return true;
  return false;
}

/** Derive an unforgeable publisher identifier from install source (§3.4). */
export function derivePublisher(
  sourceKind: PluginAppSourceKind,
  sourceIdentity: string,
): { ok: true; publisher: string } | { ok: false; error: string } {
  if (sourceKind === "local" || sourceKind === "dev" || sourceKind === "zip") {
    return { ok: true, publisher: "local" };
  }

  let candidate = "";
  if (sourceKind === "marketplace") {
    // Marketplaces declare owner in sourceIdentity as "<owner>/<name>" or "<owner>"
    const first = sourceIdentity.split("/")[0] ?? "";
    candidate = normalizePublisherSegment(first);
  } else if (sourceKind === "git") {
    // Support https://github.com/owner/repo(.git), git@github.com:owner/repo.git, etc.
    const trimmed = sourceIdentity.trim();
    const sshMatch = /^[^@]+@[^:]+:([^/]+)\//.exec(trimmed);
    if (sshMatch) {
      candidate = normalizePublisherSegment(sshMatch[1]);
    } else {
      try {
        const u = new URL(trimmed);
        const segs = u.pathname.split("/").filter(Boolean);
        if (segs.length >= 1) {
          candidate = normalizePublisherSegment(segs[0]);
        }
      } catch {
        const parts = trimmed.split("/").filter(Boolean);
        if (parts.length >= 2) {
          candidate = normalizePublisherSegment(parts[parts.length - 2]);
        }
      }
    }
  }

  if (!candidate || !PLUGIN_NAME_RE.test(candidate)) {
    return { ok: false, error: `Cannot derive a valid publisher from ${sourceKind}:${sourceIdentity}` };
  }
  if (isReservedPublisher(candidate)) {
    return { ok: false, error: `Publisher "${candidate}" is reserved` };
  }
  return { ok: true, publisher: candidate };
}

export function makePluginAppKey(publisher: string, id: string): string {
  return `${publisher}.${id}`;
}

/* ── Path containment & symlink guard (§3.5) ── */

/**
 * Resolve `relPath` inside `pluginRoot`, rejecting absolute paths, `..`
 * traversal, NUL bytes, and ANY symlink segment (both intermediate directories
 * and leaf file). Returns null if unsafe or non-existent.
 */
export function resolveContainedFile(pluginRoot: string, relPath: string): string | null {
  if (!relPath || relPath.includes("\0")) return null;
  // Reject URL schemes or drive/absolute paths
  if (path.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath)) return null;
  const cleaned = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  if (segments.some((s) => s === "." || s === "..")) return null;

  let rootReal: string;
  try {
    rootReal = realpathSync(pluginRoot);
  } catch {
    return null;
  }

  let current = rootReal;
  for (const seg of segments) {
    current = path.join(current, seg);
    let lst;
    try {
      lst = lstatSync(current);
    } catch {
      return null;
    }
    if (lst.isSymbolicLink()) return null;
  }

  let finalReal: string;
  try {
    finalReal = realpathSync(current);
  } catch {
    return null;
  }

  const rootNorm = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
  const finalNorm = process.platform === "win32" ? finalReal.toLowerCase() : finalReal;
  const sep = path.sep;
  const prefix = rootNorm.endsWith(sep) ? rootNorm : rootNorm + sep;
  if (!finalNorm.startsWith(prefix)) return null;

  try {
    if (!statSync(finalReal).isFile()) return null;
  } catch {
    return null;
  }
  return finalReal;
}

/* ── Semver engine compatibility ── */

function parseSemverTuple(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

/** Evaluate simple semver ranges (`>=x.y.z`, `>x.y.z`, `^x.y.z`, `=x.y.z`, `x.y.z`). */
export function satisfiesEngineRange(currentVersion: string, range: string): boolean {
  const cur = parseSemverTuple(currentVersion);
  if (!cur) return true;
  const trimmed = range.trim();
  if (!trimmed || trimmed === "*") return true;

  const parts = trimmed.split(/\s+/).filter(Boolean);
  for (const part of parts) {
    if (part.startsWith(">=")) {
      const target = parseSemverTuple(part.slice(2));
      if (!target || compareSemver(cur, target) < 0) return false;
    } else if (part.startsWith("<=")) {
      const target = parseSemverTuple(part.slice(2));
      if (!target || compareSemver(cur, target) > 0) return false;
    } else if (part.startsWith(">")) {
      const target = parseSemverTuple(part.slice(1));
      if (!target || compareSemver(cur, target) <= 0) return false;
    } else if (part.startsWith("<")) {
      const target = parseSemverTuple(part.slice(1));
      if (!target || compareSemver(cur, target) >= 0) return false;
    } else if (part.startsWith("^")) {
      const target = parseSemverTuple(part.slice(1));
      if (!target) return false;
      if (compareSemver(cur, target) < 0) return false;
      if (target[0] > 0 && cur[0] !== target[0]) return false;
      if (target[0] === 0 && cur[0] !== 0) return false;
    } else {
      const target = parseSemverTuple(part.startsWith("=") ? part.slice(1) : part);
      if (!target || compareSemver(cur, target) !== 0) return false;
    }
  }
  return true;
}

/* ── Directory inventory & size caps (§3.1) ── */

export interface DirectoryScanStats {
  fileCount: number;
  totalBytes: number;
  files: string[];
}

export function scanPluginDirectory(
  rootDir: string,
  limits = PLUGIN_APP_LIMITS,
): { ok: true; stats: DirectoryScanStats } | { ok: false; error: string } {
  let fileCount = 0;
  let totalBytes = 0;
  const files: string[] = [];

  const walk = (dir: string, relPrefix: string): string | null => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      return `Cannot read directory ${dir}: ${(err as Error).message}`;
    }

    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;

      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      // Skip symlinks during inventory; resolveContainedFile explicitly rejects them if referenced.
      if (lst.isSymbolicLink()) continue;

      if (lst.isDirectory()) {
        const subErr = walk(full, rel);
        if (subErr) return subErr;
      } else if (lst.isFile()) {
        fileCount += 1;
        totalBytes += lst.size;
        if (fileCount > limits.maxFiles) {
          return `Plugin exceeds file count limit (${limits.maxFiles} files)`;
        }
        if (totalBytes > limits.maxTotalBytes) {
          return `Plugin exceeds size limit (${Math.round(limits.maxTotalBytes / (1024 * 1024))}MB)`;
        }
        files.push(rel);
      }
    }
    return null;
  };

  const err = walk(rootDir, "");
  if (err) return { ok: false, error: err };
  return { ok: true, stats: { fileCount, totalBytes, files } };
}

/* ── Manifest lookup (with single-wrapper unwrap) ── */

/** Check if `dir` directly contains `mcode-plugin.json`. */
export function hasPluginAppManifest(dir: string): boolean {
  return existsSync(path.join(dir, PLUGIN_APP_MANIFEST_FILE));
}

/** Unwrap at most 2 single-child wrapper directories (e.g. GitHub zipballs). */
export function findPluginAppRootDeep(dir: string, maxDepth = 2): string | null {
  let cur = dir;
  for (let depth = 0; depth <= maxDepth; depth++) {
    if (hasPluginAppManifest(cur)) return cur;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true }).filter(
        (e) => !SKIP_DIRS.has(e.name) && e.name !== "__MACOSX" && e.name !== ".DS_Store",
      );
    } catch {
      return null;
    }
    const dirs = entries.filter((e) => e.isDirectory());
    const files = entries.filter((e) => e.isFile());
    if (files.length === 0 && dirs.length === 1) {
      cur = path.join(cur, dirs[0].name);
      continue;
    }
    break;
  }
  return null;
}

/* ── Full directory validation ── */

export interface HostCallWarning {
  file: string;
  method: string;
  guarded: boolean;
}

export interface PluginAppValidationResult {
  ok: boolean;
  manifest?: PluginAppManifest;
  summary?: PluginAppContributesSummary;
  errors: string[];
  warnings: string[];
  stats?: DirectoryScanStats;
}

export function summarizeManifestContributes(m: PluginAppManifest): PluginAppContributesSummary {
  return {
    editorThemes: (m.contributes?.themes?.editor ?? []).map((t) => t.id).sort(),
    terminalThemes: (m.contributes?.themes?.terminal ?? []).map((t) => t.id).sort(),
    syntaxes: (m.contributes?.syntaxes ?? []).map((s) => s.id).sort(),
    panels: (m.panels ?? []).map((p) => p.id).sort(),
    customEditors: (m.customEditors ?? []).map((e) => e.id).sort(),
    mentions: (m.contributes?.mentions ?? []).map((mt) => `${mt.id}:${mt.prefix}`).sort(),
    hasMainWorker: Boolean(m.main),
  };
}

/** Static scan for `mcode.host.call('method')` literals (§6.4). */
export function staticScanHostCalls(
  pluginRoot: string,
  files: string[],
): { unknownUnguarded: HostCallWarning[]; unknownGuarded: HostCallWarning[] } {
  const unknownUnguarded: HostCallWarning[] = [];
  const unknownGuarded: HostCallWarning[] = [];
  const callRe = /\b(?:window\.)?mcode\.host\.call\(\s*["']([^"']+)["']/g;
  const hasRe = /\b(?:window\.)?mcode\.host\.has\(\s*["']([^"']+)["']\s*\)/g;

  for (const rel of files) {
    if (!/\.(ts|tsx|js|jsx|mjs)$/.test(rel)) continue;
    const full = resolveContainedFile(pluginRoot, rel);
    if (!full) continue;
    let src: string;
    try {
      if (statSync(full).size > PLUGIN_APP_LIMITS.maxTranspileBytes) continue;
      src = readFileSync(full, "utf8");
    } catch {
      continue;
    }

    const guardedMethods = new Set<string>();
    let hm: RegExpExecArray | null;
    while ((hm = hasRe.exec(src)) !== null) {
      guardedMethods.add(hm[1]);
    }
    let cm: RegExpExecArray | null;
    while ((cm = callRe.exec(src)) !== null) {
      const method = cm[1];
      if (!KNOWN_HOST_API_METHODS.has(method)) {
        const entry: HostCallWarning = {
          file: rel,
          method,
          guarded: guardedMethods.has(method),
        };
        if (entry.guarded) unknownGuarded.push(entry);
        else unknownUnguarded.push(entry);
      }
    }
  }
  return { unknownUnguarded, unknownGuarded };
}

const ICON_MAX_BYTES = 64 * 1024;
const ICON_MIME_BY_EXT: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
};

function isIconFilePathSpec(spec: string): boolean {
  const s = spec.trim();
  if (!s) return false;
  if (s.includes("/") || s.includes("\\") || s.includes("..")) return true;
  const ext = path.extname(s).toLowerCase();
  return Object.prototype.hasOwnProperty.call(ICON_MIME_BY_EXT, ext);
}

/** Resolve a plugin or panel `icon` spec into a renderer-safe descriptor. */
export function resolvePluginIconSpec(
  pluginRoot: string,
  spec: string | undefined,
): ResolvedPluginIcon | undefined {
  if (!spec) return undefined;
  const trimmed = spec.trim();
  if (!trimmed) return undefined;

  if (isIconFilePathSpec(trimmed)) {
    const file = resolveContainedFile(pluginRoot, trimmed);
    if (!file) return undefined;
    const ext = path.extname(file).toLowerCase();
    const mime = ICON_MIME_BY_EXT[ext];
    if (!mime) return undefined;
    try {
      const st = statSync(file);
      if (st.size === 0 || st.size > ICON_MAX_BYTES) return undefined;
      const buf = readFileSync(file);
      const dataUrl = `data:${mime};base64,${buf.toString("base64")}`;
      if (ext === ".svg") {
        const text = buf.toString("utf8");
        if (/\bcurrentColor\b/i.test(text)) {
          return { kind: "mask", value: dataUrl };
        }
      }
      return { kind: "image", value: dataUrl };
    } catch {
      return undefined;
    }
  }

  if (/^[a-z][a-z0-9-]*$/.test(trimmed)) {
    return { kind: "builtin", value: trimmed };
  }
  return { kind: "text", value: trimmed.slice(0, 8) };
}

export function validatePluginAppDirectory(
  pluginRoot: string,
  opts: { appVersion?: string; scanHostCalls?: boolean } = {},
): PluginAppValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!existsSync(pluginRoot)) {
    return { ok: false, errors: [`Directory does not exist: ${pluginRoot}`], warnings };
  }

  const manifestFile = resolveContainedFile(pluginRoot, PLUGIN_APP_MANIFEST_FILE);
  if (!manifestFile) {
    return { ok: false, errors: [`Missing ${PLUGIN_APP_MANIFEST_FILE}`], warnings };
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(readFileSync(manifestFile, "utf8"));
  } catch (err) {
    return {
      ok: false,
      errors: [`Invalid JSON in ${PLUGIN_APP_MANIFEST_FILE}: ${(err as Error).message}`],
      warnings,
    };
  }

  const parsed = PluginAppManifestSchema.safeParse(rawJson);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const loc = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      errors.push(`${loc}: ${issue.message}`);
    }
    return { ok: false, errors, warnings };
  }
  const manifest = parsed.data;

  // Engines compatibility check
  if (manifest.engines?.mcode && opts.appVersion) {
    if (!satisfiesEngineRange(opts.appVersion, manifest.engines.mcode)) {
      errors.push(
        `Requires Mcode ${manifest.engines.mcode}, current version is ${opts.appVersion}`,
      );
    }
  }

  // Size & file count scan
  const scan = scanPluginDirectory(pluginRoot);
  if (!scan.ok) {
    errors.push(scan.error);
    return { ok: false, manifest, errors, warnings };
  }

  // Verify every referenced asset exists and stays strictly inside pluginRoot
  const checkAsset = (relPath: string, label: string, maxBytes?: number) => {
    const resolved = resolveContainedFile(pluginRoot, relPath);
    if (!resolved) {
      errors.push(`${label} "${relPath}" is missing or escapes plugin root`);
      return;
    }
    if (maxBytes !== undefined) {
      try {
        const size = statSync(resolved).size;
        if (size > maxBytes) {
          errors.push(`${label} "${relPath}" exceeds size cap (${Math.round(maxBytes / (1024 * 1024))}MB)`);
        }
      } catch {
        errors.push(`Cannot stat ${label} "${relPath}"`);
      }
    }
  };

  for (const t of manifest.contributes?.themes?.editor ?? []) {
    checkAsset(t.path, `editor theme "${t.id}"`);
  }
  for (const t of manifest.contributes?.themes?.terminal ?? []) {
    checkAsset(t.path, `terminal theme "${t.id}"`);
  }
  for (const s of manifest.contributes?.syntaxes ?? []) {
    checkAsset(s.path, `syntax "${s.id}"`);
  }
  if (manifest.icon && isIconFilePathSpec(manifest.icon)) {
    checkAsset(manifest.icon, "plugin icon", ICON_MAX_BYTES);
  }
  for (const p of manifest.panels ?? []) {
    checkAsset(p.entry, `panel "${p.id}" entry`, PLUGIN_APP_LIMITS.maxEntryBytes);
    if (p.icon && isIconFilePathSpec(p.icon)) {
      checkAsset(p.icon, `panel "${p.id}" icon`, ICON_MAX_BYTES);
    }
  }
  for (const e of manifest.customEditors ?? []) {
    checkAsset(e.entry, `customEditor "${e.id}" entry`, PLUGIN_APP_LIMITS.maxEntryBytes);
  }
  if (manifest.main) {
    checkAsset(manifest.main, `main worker entry`, PLUGIN_APP_LIMITS.maxEntryBytes);
  }

  if (opts.scanHostCalls !== false && manifest.execution !== "data") {
    const hostScan = staticScanHostCalls(pluginRoot, scan.stats.files);
    for (const u of hostScan.unknownUnguarded) {
      errors.push(
        `Unknown host API call "${u.method}" in ${u.file} (guard with mcode.host.has("${u.method}") if optional)`,
      );
    }
    for (const g of hostScan.unknownGuarded) {
      warnings.push(`Guarded call to unknown host API "${g.method}" in ${g.file}`);
    }
  }

  return {
    ok: errors.length === 0,
    manifest,
    summary: summarizeManifestContributes(manifest),
    errors,
    warnings,
    stats: scan.stats,
  };
}

/* ── Phase 1 Data Payload Loaders ── */

function normalizeSwatchColor(val: unknown, fallback: string): string {
  if (typeof val !== "string" || !val.trim()) return fallback;
  const s = val.trim();
  return s.startsWith("#") ? s : `#${s}`;
}

function findRuleColor(
  rules: Array<{ token: string; foreground?: string }>,
  tokens: string[],
  fallback: string,
): string {
  for (const tok of tokens) {
    const hit = rules.find((r) => r.token === tok || r.token.startsWith(`${tok}.`));
    if (hit?.foreground) return normalizeSwatchColor(hit.foreground, fallback);
  }
  return fallback;
}

export function loadPluginEditorThemes(
  pluginKey: string,
  pluginRoot: string,
  manifest: PluginAppManifest,
): LoadedPluginEditorTheme[] {
  const out: LoadedPluginEditorTheme[] = [];
  for (const item of manifest.contributes?.themes?.editor ?? []) {
    const file = resolveContainedFile(pluginRoot, item.path);
    if (!file) continue;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      const baseRaw = raw.base;
      const base: "vs" | "vs-dark" | "hc-black" | "hc-light" =
        baseRaw === "vs" || baseRaw === "vs-dark" || baseRaw === "hc-black" || baseRaw === "hc-light"
          ? baseRaw
          : item.dark
            ? "vs-dark"
            : "vs";
      const inherit = typeof raw.inherit === "boolean" ? raw.inherit : true;
      const rulesRaw = Array.isArray(raw.rules) ? raw.rules : [];
      const rules: Array<{ token: string; foreground?: string; background?: string; fontStyle?: string }> = [];
      for (const r of rulesRaw) {
        if (typeof r !== "object" || r === null) continue;
        const ro = r as Record<string, unknown>;
        if (typeof ro.token !== "string") continue;
        rules.push({
          token: ro.token,
          ...(typeof ro.foreground === "string" ? { foreground: ro.foreground } : {}),
          ...(typeof ro.background === "string" ? { background: ro.background } : {}),
          ...(typeof ro.fontStyle === "string" ? { fontStyle: ro.fontStyle } : {}),
        });
      }
      const colorsRaw = typeof raw.colors === "object" && raw.colors !== null ? (raw.colors as Record<string, unknown>) : {};
      const colors: Record<string, string> = {};
      for (const [k, v] of Object.entries(colorsRaw)) {
        if (typeof v === "string") colors[k] = v;
      }

      const bgFallback = item.dark ? "#1e1e1e" : "#ffffff";
      const swatch = {
        background: normalizeSwatchColor(colors["editor.background"], bgFallback),
        keyword: findRuleColor(rules, ["keyword", "storage"], item.dark ? "#569cd6" : "#0000ff"),
        string: findRuleColor(rules, ["string"], item.dark ? "#ce9178" : "#a31515"),
        number: findRuleColor(rules, ["number", "constant"], item.dark ? "#b5cea8" : "#098658"),
        comment: findRuleColor(rules, ["comment"], item.dark ? "#6a9955" : "#008000"),
      };
      const name: LocalizedText = item.name ?? item.id;
      out.push({
        pluginKey,
        id: `${pluginKey}:${item.id}`,
        name,
        dark: item.dark,
        swatch,
        data: { base, inherit, rules, colors },
      });
    } catch {
      // Malformed theme JSON is skipped cleanly without failing other themes.
    }
  }
  return out;
}

const ALLOWED_XTERM_KEYS = new Set<string>([
  "background",
  "foreground",
  "cursor",
  "cursorAccent",
  "selectionBackground",
  "selectionForeground",
  "selectionInactiveBackground",
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
]);

export function loadPluginTerminalThemes(
  pluginKey: string,
  pluginRoot: string,
  manifest: PluginAppManifest,
): LoadedPluginTerminalTheme[] {
  const out: LoadedPluginTerminalTheme[] = [];
  for (const item of manifest.contributes?.themes?.terminal ?? []) {
    const file = resolveContainedFile(pluginRoot, item.path);
    if (!file) continue;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      const theme: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (ALLOWED_XTERM_KEYS.has(k) && typeof v === "string") {
          theme[k] = v;
        }
      }
      if (Object.keys(theme).length === 0) continue;
      out.push({
        pluginKey,
        id: `${pluginKey}:${item.id}`,
        name: item.name ?? item.id,
        dark: item.dark ?? true,
        theme,
      });
    } catch {
      // Skip invalid terminal theme JSON.
    }
  }
  return out;
}

export function loadPluginSyntaxes(
  pluginKey: string,
  pluginRoot: string,
  manifest: PluginAppManifest,
): LoadedPluginSyntax[] {
  const out: LoadedPluginSyntax[] = [];
  for (const item of manifest.contributes?.syntaxes ?? []) {
    const file = resolveContainedFile(pluginRoot, item.path);
    if (!file) continue;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      if (typeof raw !== "object" || raw === null || typeof raw.tokenizer !== "object" || raw.tokenizer === null) {
        continue;
      }
      out.push({
        pluginKey,
        id: item.id,
        extensions: item.extensions,
        aliases: item.aliases ?? [item.id],
        monarch: raw,
      });
    } catch {
      // Skip invalid Monarch grammar JSON.
    }
  }
  return out;
}
