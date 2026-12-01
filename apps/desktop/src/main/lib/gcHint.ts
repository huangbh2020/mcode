/**
 * Best-effort full GC for the MAIN process — the release path for native
 * memory that V8 cannot see.
 *
 * WHY: some native addons wrap C++ objects in `napi_create_external` handles
 * without reporting the allocation back to V8 (`napi_adjust_external_memory`
 * is absent), so the JS heap stays tiny while hundreds of MB of native memory
 * sit behind a few dozen bytes of wrapper object. V8 has no reason to collect
 * such a wrapper promptly — the next major GC in an idle main process may be
 * minutes away — so dropping the last JS reference frees nothing until then.
 * Measured with sherpa-onnx's SenseVoice recognizer (228 MB ONNX): dropping the
 * reference left the process at 348 MB; a forced GC brought it back to 69 MB.
 *
 * HOW: the app is not launched with `--expose-gc` (that would hand `gc()` to
 * every renderer and embedded-browser page too). Setting the flag at runtime
 * only affects contexts created AFTER the call, so we build one throwaway vm
 * context and take its `gc` — the main context's global object stays clean
 * (verified on Electron 37 / V8 13.8: `globalThis.gc` is still `undefined`).
 *
 * COST: a full mark-compact on the main thread (single-digit ms on the small
 * main-process heap). Call it only at idle moments (see speechRecognizer's
 * idle unload) — never on a hot path.
 */
import vm from "node:vm";
import v8 from "node:v8";

/** `null` = resolved but unavailable; `undefined` = not attempted yet. */
let gcFn: (() => void) | null | undefined;

function resolveGc(): (() => void) | null {
  if (gcFn !== undefined) return gcFn;
  let resolved: (() => void) | null = null;
  try {
    v8.setFlagsFromString("--expose-gc");
    const fn = vm.runInNewContext("gc");
    if (typeof fn === "function") resolved = fn;
  } catch {
    resolved = null;
  }
  gcFn = resolved;
  return resolved;
}

function runGc(gc: () => void): void {
  try {
    gc();
  } catch {
    // A failed GC hint must never take the main process down — it is only a hint.
  }
}

/** Request a full GC now, then a second one on the next tick. The first pass
 *  marks the native wrappers dead and queues their finalizers; the second
 *  collects whatever the finalizers themselves released. No-op (and cheap)
 *  when the flag cannot be applied. */
export function requestGc(): void {
  const gc = resolveGc();
  if (!gc) return;
  runGc(gc);
  setImmediate(() => runGc(gc));
}
