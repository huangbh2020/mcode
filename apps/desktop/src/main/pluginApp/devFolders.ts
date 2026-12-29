/**
 * Plugin Platform v2 — Dev folder mounting & hot-reload watcher (§8.1).
 *
 * Mounts any local folder as `local.<id>` (overriding an installed plugin of
 * the same key), enforces approval on mount (dev NEVER bypasses approval), and
 * watches files with 300ms debounce while skipping `.git/`, `node_modules/`,
 * and `.mcode/`.
 *
 * On change:
 *  - Re-validates manifest & computes fingerprint
 *  - If fingerprint changed → auto-disables so the user must re-approve
 *  - Otherwise → pushes `reloadFrame` + `changed` so themes/syntaxes and
 *    mounted `<webview>` panels hot-reload live, and stops a running
 *    trusted-worker (it respawns lazily with the new code on next use).
 */
import { existsSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import type {
  PluginAppInfo,
  PluginAppProjectCandidate,
  PluginAppPushEvent,
} from "@contracts/pluginApp";
import { hasPluginAppManifest, makePluginAppKey, validatePluginAppDirectory } from "./manifest.js";
import {
  getResolvedPluginApp,
  invalidatePluginAppCache,
  readDevFolderRecords,
  readEnabledKeys,
  writeDevFolderRecords,
  writeEnabledKeys,
  type DevFolderRecord,
} from "./store.js";

const DEBOUNCE_MS = 300;
const SKIP_SEGMENT_RE = /(^|[\\/])(\.git|node_modules|\.mcode)([\\/]|$)/;

type EventSink = (event: PluginAppPushEvent) => void;
let eventSink: EventSink | null = null;

export function setDevFolderEventSink(sink: EventSink | null): void {
  eventSink = sink;
}

/**
 * Injected by the IPC layer (workerManager imports store; importing it from
 * here would close a cycle). Called with the plugin key when a dev-folder edit
 * touches a `trusted-worker` plugin so the running worker is torn down and
 * the next call respawns it from the new sources.
 */
type WorkerStopper = (pluginKey: string) => Promise<void> | void;
let workerStopper: WorkerStopper | null = null;

export function setDevFolderWorkerStopper(stopper: WorkerStopper | null): void {
  workerStopper = stopper;
}

interface ActiveWatcher {
  folderPath: string;
  watcher: FSWatcher;
  timer: ReturnType<typeof setTimeout> | null;
}

const activeWatchers = new Map<string, ActiveWatcher>();

function emitEvent(evt: PluginAppPushEvent): void {
  try {
    eventSink?.(evt);
  } catch {
    // ignore listener errors
  }
}

function handleDevFolderChange(folderPath: string): void {
  invalidatePluginAppCache();
  const devs = readDevFolderRecords();
  const rec = devs.find((d) => d.path === folderPath);
  if (!rec) return;

  const validation = validatePluginAppDirectory(folderPath, { scanHostCalls: false });
  const key =
    validation.ok && validation.manifest
      ? makePluginAppKey("local", validation.manifest.id)
      : rec.key;

  if (key && rec.key !== key) {
    rec.key = key;
    writeDevFolderRecords(devs);
  }

  if (!key) {
    emitEvent({ kind: "changed" });
    return;
  }

  const resolved = getResolvedPluginApp(key);
  if (!resolved) {
    emitEvent({ kind: "changed" });
    return;
  }

  // If fingerprint changed (e.g. new capability or tier escalation), disable
  // immediately so the approval dialog gates reactivation.
  if (resolved.info.needsReapproval || resolved.info.error) {
    const enabled = readEnabledKeys();
    if (enabled.includes(key)) {
      writeEnabledKeys(enabled.filter((k) => k !== key));
    }
    // A worker started from the pre-change code must not keep serving it either.
    if (resolved.manifest?.execution === "trusted-worker") {
      void workerStopper?.(key);
    }
    emitEvent({ kind: "changed" });
    return;
  }

  // `<webview>` frames reload via reloadFrame; a trusted-worker holds its
  // module graph in a separate process, so stop it and let the next RPC/tool
  // call respawn it from the edited sources.
  if (resolved.manifest?.execution === "trusted-worker") {
    void workerStopper?.(key);
  }

  emitEvent({ kind: "changed" });
  emitEvent({ kind: "reloadFrame", pluginKey: key });
}

function startWatchingOne(folderPath: string): void {
  if (activeWatchers.has(folderPath) || !existsSync(folderPath)) return;
  try {
    const watcher = watch(
      folderPath,
      { recursive: process.platform === "win32" || process.platform === "darwin" },
      (_eventType, filename) => {
        if (typeof filename === "string" && SKIP_SEGMENT_RE.test(filename)) return;
        const entry = activeWatchers.get(folderPath);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          entry.timer = null;
          handleDevFolderChange(folderPath);
        }, DEBOUNCE_MS);
      },
    );
    watcher.on("error", () => {
      // Ignore transient watcher errors (e.g. folder deleted externally).
    });
    activeWatchers.set(folderPath, { folderPath, watcher, timer: null });
  } catch {
    // Watching may fail on unsupported filesystems; manual reload still works.
  }
}

function stopWatchingOne(folderPath: string): void {
  const entry = activeWatchers.get(folderPath);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  try {
    entry.watcher.close();
  } catch {
    // ignore
  }
  activeWatchers.delete(folderPath);
}

export function startAllDevWatchers(): void {
  for (const rec of readDevFolderRecords()) {
    startWatchingOne(rec.path);
  }
}

export function stopAllDevWatchers(): void {
  for (const key of Array.from(activeWatchers.keys())) {
    stopWatchingOne(key);
  }
}

export function addDevFolder(folderPath: string): {
  ok: boolean;
  error?: string;
  plugin?: PluginAppInfo;
} {
  const resolvedPath = path.resolve(folderPath);
  if (!existsSync(resolvedPath) || !statSync(resolvedPath).isDirectory()) {
    return { ok: false, error: `Not a valid directory: ${resolvedPath}` };
  }

  const validation = validatePluginAppDirectory(resolvedPath, { scanHostCalls: false });
  if (!validation.ok || !validation.manifest) {
    return { ok: false, error: validation.errors.join("; ") };
  }

  const key = makePluginAppKey("local", validation.manifest.id);
  const devs = readDevFolderRecords();
  const existingIdx = devs.findIndex((d) => d.path === resolvedPath || d.key === key);

  // Dev folders ALWAYS require user approval on mount (§8.1: dev does not bypass approval).
  const record: DevFolderRecord = {
    path: resolvedPath,
    key,
    approvedFingerprint: null,
    approvedSnapshot: null,
    addedAt: Date.now(),
  };

  if (existingIdx >= 0) {
    stopWatchingOne(devs[existingIdx].path);
    devs[existingIdx] = record;
  } else {
    devs.push(record);
  }
  writeDevFolderRecords(devs);
  // Ensure it starts disabled until approved
  writeEnabledKeys(readEnabledKeys().filter((k) => k !== key));

  startWatchingOne(resolvedPath);
  emitEvent({ kind: "changed" });

  const resolved = getResolvedPluginApp(key);
  return { ok: true, plugin: resolved?.info };
}

export function removeDevFolder(folderPath: string): { ok: boolean; error?: string } {
  const resolvedPath = path.resolve(folderPath);
  const devs = readDevFolderRecords();
  const target = devs.find((d) => d.path === resolvedPath);
  if (!target) return { ok: false, error: `Dev folder not mounted: ${resolvedPath}` };

  stopWatchingOne(resolvedPath);
  writeDevFolderRecords(devs.filter((d) => d.path !== resolvedPath));
  if (target.key) {
    writeEnabledKeys(readEnabledKeys().filter((k) => k !== target.key));
  }
  emitEvent({ kind: "changed" });
  return { ok: true };
}

/**
 * Scan `<projectPath>/mcode-plugins/*` for directories containing
 * `mcode-plugin.json` so the UI can offer a one-click "Mount & Review" button
 * right after the user creates a plugin with `/plugin` (§8.4).
 */
export function discoverPluginAppsInProject(projectPath: string): PluginAppProjectCandidate[] {
  const pluginsRoot = path.join(path.resolve(projectPath), "mcode-plugins");
  if (!existsSync(pluginsRoot)) return [];
  let entries;
  try {
    entries = readdirSync(pluginsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const mountedSet = new Set(
    readDevFolderRecords().map((d) =>
      process.platform === "win32" ? path.resolve(d.path).toLowerCase() : path.resolve(d.path),
    ),
  );

  const out: PluginAppProjectCandidate[] = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
    const folderPath = path.join(pluginsRoot, ent.name);
    if (!hasPluginAppManifest(folderPath)) continue;
    const norm =
      process.platform === "win32" ? folderPath.toLowerCase() : folderPath;
    const alreadyMounted = mountedSet.has(norm);
    const val = validatePluginAppDirectory(folderPath, { scanHostCalls: false });
    if (val.ok && val.manifest) {
      out.push({
        folderPath,
        id: val.manifest.id,
        displayName: val.manifest.displayName,
        description: val.manifest.description,
        execution: val.manifest.execution,
        alreadyMounted,
      });
    } else {
      out.push({
        folderPath,
        id: ent.name,
        displayName: ent.name,
        execution: "sandboxed-ui",
        alreadyMounted,
        error: val.errors.join("; "),
      });
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}
