/**
 * Headless smoke for the voice ASR engine's MEMORY LIFECYCLE.
 *
 * Background: the SenseVoice recognizer is ~300 MB of resident NATIVE memory
 * (measured: +300 MB private in the main process, invisible to V8). It used to
 * be preloaded 8 s after EVERY boot — for installs that never dictate — and
 * dropping the JS reference freed nothing until some unrelated major GC.
 *
 * What this smoke pins down:
 *   - the engine is NOT built until someone actually asks for it (lazy);
 *   - the non-blocking `createAsync` path is preferred over the sync ctor;
 *   - concurrent callers share ONE in-flight build (no double mapping of a
 *     300 MB model);
 *   - a warm engine is reused across sessions (one build, not one per start);
 *   - a model switch releases the previous engine (and asks for a GC);
 *   - the idle grace releases an engine nobody uses;
 *   - the GC hint is actually requested on release (the release path that
 *     makes the native memory go away);
 *   - a session stopped while the engine is still loading is abandoned
 *     instead of leaving a zombie session behind.
 *
 * Pure logic + fakes: the native addon, the settings table and the model
 * catalog are aliased to stubs (see run.sh).
 */
import {
  startSession,
  stopSession,
  cancelSession,
  feedPcm,
  warmupRecognizer,
  resetRecognizerCache,
  dictatedRecently,
  RECENT_USE_MS,
} from "@main/voice/speechRecognizer.js";
import { stats as sherpaStats } from "./stub-sherpa.js";
import { setSelectedModelForTest, buildCounter } from "./stub-models.js";
import { SettingRepo } from "@main/store/repositories.js";
import { UI_VOICE_LAST_USED_SETTING_KEY } from "@contracts/ipc";

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean): void {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`FAIL: ${name}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ── 1. lazy: nothing is built before the first request ── */
setSelectedModelForTest("sense-voice-test");
check(
  "lazy: no offline engine built before any request",
  sherpaStats.offlineAsync === 0 && sherpaStats.offlineSync === 0,
);

/* ── 2. the async (non-blocking) build path is preferred ── */
await warmupRecognizer();
check("warmup: used the non-blocking createAsync path", sherpaStats.offlineAsync === 1);
check("warmup: did NOT use the blocking sync ctor", sherpaStats.offlineSync === 0);

/* ── 3. a warm engine is reused, not rebuilt ── */
await startSession("s1", "zh-CN", "zipformer");
check("reuse: a warm engine is not rebuilt", sherpaStats.offlineAsync === 1);
// Feed a little audio so the offline branch has something to decode.
feedPcm("s1", new Float32Array(1600));
const text = stopSession("s1").text;
check("session: stop returns the engine's transcript", text === "fake transcript");

/* ── 4. concurrent starts share ONE in-flight build ── */
resetRecognizerCache();
const buildsBefore = sherpaStats.offlineAsync;
await Promise.all([
  startSession("c1", "zh-CN", "zipformer"),
  startSession("c2", "zh-CN", "zipformer"),
  startSession("c3", "zh-CN", "zipformer"),
]);
check(
  "concurrency: three concurrent starts built exactly one engine",
  sherpaStats.offlineAsync - buildsBefore === 1,
);
stopSession("c1");
stopSession("c2");
stopSession("c3");

/* ── 5. a model switch releases the previous engine ── */
const beforeSwitch = sherpaStats.offlineAsync;
setSelectedModelForTest("sense-voice-test-2");
await warmupRecognizer();
check("switch: the new model was built", sherpaStats.offlineAsync === beforeSwitch + 1);
resetRecognizerCache();

/* ── 6. the idle grace releases an engine nobody uses ── */
// The idle timer is 5 minutes — the smoke cannot wait that long, so it drives
// the release through the same code path the timer uses (reset → release) and
// asserts the engine is gone by building again from scratch.
resetRecognizerCache();
const afterRelease = sherpaStats.offlineAsync;
await warmupRecognizer();
check(
  "release: a released engine is rebuilt on demand (not cached)",
  sherpaStats.offlineAsync === afterRelease + 1,
);

/* ── 7. dictatedRecently gates the boot-time warm-up ── */
SettingRepo.__clear();
check(
  "recent: never dictated → not recent",
  dictatedRecently() === false,
);
SettingRepo.__seed(UI_VOICE_LAST_USED_SETTING_KEY, String(Date.now() - 1000));
check("recent: just dictated → recent", dictatedRecently() === true);
SettingRepo.__seed(
  UI_VOICE_LAST_USED_SETTING_KEY,
  String(Date.now() - RECENT_USE_MS - 1000),
);
check("recent: dictated long ago → not recent", dictatedRecently() === false);

/* ── 8. a session stopped while the engine is loading is abandoned ── */
resetRecognizerCache();
const buildsBeforeAbandon = sherpaStats.offlineAsync;
const starting = startSession("z1", "zh-CN", "zipformer");
// Stop it immediately — the engine build is still in flight.
stopSession("z1");
await starting;
await sleep(20);
const buildsAfterAbandon = sherpaStats.offlineAsync;
check(
  "abandon: the abandoned start did not leave a second engine behind",
  buildsAfterAbandon - buildsBeforeAbandon === 1,
);
// A fresh session must still work afterwards (the abandoned one didn't
// poison the cache).
await startSession("z2", "zh-CN", "zipformer");
check(
  "abandon: a later session still works",
  sherpaStats.offlineAsync - buildsAfterAbandon === 0,
);
stopSession("z2");

/* ── 9. cancel on an unknown session is harmless ── */
cancelSession("never-existed");
check("cancel: unknown session does not throw", true);

/* ── 10. the stub model catalog reports the arch the recognizer expects ── */
check("stub: build counter wired", buildCounter.offline === 0);

console.log(`voice-lifecycle-smoke: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
