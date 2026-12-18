/**
 * Plugin Platform v2 — On-the-fly TS/TSX/JSX transpiler (§5.5).
 *
 * Uses `sucrase` inside a 2-worker `worker_threads` pool so transpilation never
 * blocks the Electron main-process event loop. Enforces the 1MB per-file cap
 * (returning 413 semantics), preserves line numbers + inline source maps for
 * error attribution, caches production builds in an LRU (≤256 entries) keyed by
 * path + mtime, and resolves relative TS/TSX/JS module imports (`./util` →
 * `./util.ts`, `./util.js` → `./util.ts`, etc.) strictly inside the plugin root.
 */
import { statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { PLUGIN_APP_LIMITS } from "@contracts/pluginApp";
import { resolveContainedFile } from "./manifest.js";

const require = createRequire(import.meta.url);

const POOL_SIZE = 2;
const LRU_MAX = 256;
const TRANSPILE_TIMEOUT_MS = 15_000;

export interface TranspileSuccess {
  ok: true;
  code: string;
  sourceMap?: string;
}

export interface TranspileFailure {
  ok: false;
  status: 413 | 500;
  error: string;
}

export type TranspileResult = TranspileSuccess | TranspileFailure;

interface WorkerJob {
  id: number;
  code: string;
  filePath: string;
  production: boolean;
  resolve: (res: TranspileResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

const WORKER_SCRIPT = `
const { parentPort, workerData } = require("node:worker_threads");
const sucrase = require(workerData.sucrasePath);

parentPort.on("message", (msg) => {
  const { id, code, filePath, production } = msg;
  try {
    const ext = filePath.toLowerCase();
    const transforms = [];
    if (ext.endsWith(".ts") || ext.endsWith(".tsx") || ext.endsWith(".mts")) {
      transforms.push("typescript");
    }
    if (ext.endsWith(".tsx") || ext.endsWith(".jsx")) {
      transforms.push("jsx");
    }
    const result = sucrase.transform(code, {
      transforms,
      filePath,
      production: Boolean(production),
      jsxRuntime: "automatic",
      sourceMapOptions: { compiledFilename: filePath },
    });
    const mapStr = result.sourceMap ? JSON.stringify(result.sourceMap) : undefined;
    parentPort.postMessage({ id, ok: true, code: result.code, sourceMap: mapStr });
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      status: 500,
      error: err && err.message ? String(err.message) : String(err),
    });
  }
});
`;

interface PoolSlot {
  worker: Worker;
  busy: boolean;
  activeJobId: number | null;
}

const pool: PoolSlot[] = [];
const queue: WorkerJob[] = [];
const inflight = new Map<number, WorkerJob>();
let nextJobId = 1;
let sucraseResolvedPath: string | null = null;
let poolBroken = false;

function getSucrasePath(): string {
  if (!sucraseResolvedPath) {
    sucraseResolvedPath = require.resolve("sucrase");
  }
  return sucraseResolvedPath;
}

function spawnSlot(): PoolSlot | null {
  try {
    const worker = new Worker(WORKER_SCRIPT, {
      eval: true,
      workerData: { sucrasePath: getSucrasePath() },
    });
    const slot: PoolSlot = { worker, busy: false, activeJobId: null };

    worker.on("message", (msg: { id: number; ok: boolean; code?: string; sourceMap?: string; status?: 500; error?: string }) => {
      const job = inflight.get(msg.id);
      if (job) {
        clearTimeout(job.timer);
        inflight.delete(msg.id);
        if (msg.ok && typeof msg.code === "string") {
          job.resolve({ ok: true, code: msg.code, sourceMap: msg.sourceMap });
        } else {
          job.resolve({ ok: false, status: 500, error: msg.error ?? "Transpile failed" });
        }
      }
      slot.busy = false;
      slot.activeJobId = null;
      drainQueue();
    });

    worker.on("error", (err) => {
      if (slot.activeJobId !== null) {
        const job = inflight.get(slot.activeJobId);
        if (job) {
          clearTimeout(job.timer);
          inflight.delete(slot.activeJobId);
          job.resolve({ ok: false, status: 500, error: `Transpiler worker error: ${err.message}` });
        }
      }
      const idx = pool.indexOf(slot);
      if (idx >= 0) pool.splice(idx, 1);
      drainQueue();
    });

    pool.push(slot);
    return slot;
  } catch {
    poolBroken = true;
    return null;
  }
}

function drainQueue(): void {
  if (queue.length === 0) return;
  let slot = pool.find((s) => !s.busy) ?? null;
  if (!slot && pool.length < POOL_SIZE && !poolBroken) {
    slot = spawnSlot();
  }
  if (!slot) return;

  const job = queue.shift();
  if (!job) return;

  slot.busy = true;
  slot.activeJobId = job.id;
  inflight.set(job.id, job);
  slot.worker.postMessage({
    id: job.id,
    code: job.code,
    filePath: job.filePath,
    production: job.production,
  });
}

function transpileInProcessFallback(
  code: string,
  filePath: string,
  production: boolean,
): TranspileResult {
  try {
    const sucrase = require(getSucrasePath()) as {
      transform: (
        src: string,
        opts: Record<string, unknown>,
      ) => { code: string; sourceMap?: unknown };
    };
    const ext = filePath.toLowerCase();
    const transforms: string[] = [];
    if (ext.endsWith(".ts") || ext.endsWith(".tsx") || ext.endsWith(".mts")) {
      transforms.push("typescript");
    }
    if (ext.endsWith(".tsx") || ext.endsWith(".jsx")) {
      transforms.push("jsx");
    }
    const result = sucrase.transform(code, {
      transforms,
      filePath,
      production,
      jsxRuntime: "automatic",
      sourceMapOptions: { compiledFilename: filePath },
    });
    return {
      ok: true,
      code: result.code,
      sourceMap: result.sourceMap ? JSON.stringify(result.sourceMap) : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/* ── Production LRU cache (≤256 entries) ── */

const lruCache = new Map<string, TranspileSuccess>();

function lruGet(key: string): TranspileSuccess | undefined {
  const hit = lruCache.get(key);
  if (!hit) return undefined;
  // Refresh recency
  lruCache.delete(key);
  lruCache.set(key, hit);
  return hit;
}

function lruSet(key: string, value: TranspileSuccess): void {
  if (lruCache.has(key)) lruCache.delete(key);
  lruCache.set(key, value);
  if (lruCache.size > LRU_MAX) {
    const oldest = lruCache.keys().next().value;
    if (oldest !== undefined) lruCache.delete(oldest);
  }
}

export function clearTranspileCache(): void {
  lruCache.clear();
}

export function shutdownTranspilerPool(): void {
  for (const slot of pool) {
    try {
      void slot.worker.terminate();
    } catch {
      // ignore
    }
  }
  pool.length = 0;
  for (const job of queue.splice(0)) {
    clearTimeout(job.timer);
    job.resolve({ ok: false, status: 500, error: "Transpiler pool shut down" });
  }
  for (const job of inflight.values()) {
    clearTimeout(job.timer);
    job.resolve({ ok: false, status: 500, error: "Transpiler pool shut down" });
  }
  inflight.clear();
}

/** Transpile a TS/TSX/JSX source string with 1MB cap + worker_threads pool. */
export async function transpileSource(
  source: string,
  filePath: string,
  opts: { production?: boolean; cacheKey?: string } = {},
): Promise<TranspileResult> {
  if (Buffer.byteLength(source, "utf8") > PLUGIN_APP_LIMITS.maxTranspileBytes) {
    return {
      ok: false,
      status: 413,
      error: `Source file exceeds 1MB transpile cap: ${path.basename(filePath)}`,
    };
  }

  const production = Boolean(opts.production);
  if (production && opts.cacheKey) {
    const cached = lruGet(opts.cacheKey);
    if (cached) return cached;
  }

  let res: TranspileResult;
  if (poolBroken) {
    res = transpileInProcessFallback(source, filePath, production);
  } else {
    res = await new Promise<TranspileResult>((resolve) => {
      const id = nextJobId++;
      const timer = setTimeout(() => {
        inflight.delete(id);
        const qIdx = queue.findIndex((j) => j.id === id);
        if (qIdx >= 0) queue.splice(qIdx, 1);
        resolve({ ok: false, status: 500, error: `Transpile timed out for ${path.basename(filePath)}` });
      }, TRANSPILE_TIMEOUT_MS);

      queue.push({ id, code: source, filePath, production, resolve, timer });
      drainQueue();
    });
  }

  if (res.ok && production && opts.cacheKey) {
    lruSet(opts.cacheKey, res);
  }
  return res;
}

/**
 * Resolve a requested plugin module path (`./util`, `./util.js`, `./util.ts`,
 * `./util.tsx`) to an on-disk contained file inside `pluginRoot` (§5.3).
 */
export function resolvePluginAssetPath(pluginRoot: string, relPath: string): string | null {
  const direct = resolveContainedFile(pluginRoot, relPath);
  if (direct) return direct;

  const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const candidates: string[] = [];

  if (clean.endsWith(".js")) {
    const stem = clean.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.jsx`, `${stem}.mjs`);
  } else if (clean.endsWith(".mjs")) {
    const stem = clean.slice(0, -4);
    candidates.push(`${stem}.mts`, `${stem}.ts`);
  } else if (!path.extname(clean)) {
    candidates.push(
      `${clean}.ts`,
      `${clean}.tsx`,
      `${clean}.js`,
      `${clean}.jsx`,
      `${clean}.mjs`,
      `${clean}/index.ts`,
      `${clean}/index.tsx`,
      `${clean}/index.js`,
      `${clean}/index.html`,
    );
  }

  for (const cand of candidates) {
    const hit = resolveContainedFile(pluginRoot, cand);
    if (hit) return hit;
  }
  return null;
}

export function fileCacheKey(filePath: string): string | undefined {
  try {
    const st = statSync(filePath);
    return `${filePath}:${st.mtimeMs}:${st.size}`;
  } catch {
    return undefined;
  }
}
