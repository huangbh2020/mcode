/**
 * Main-process speech-to-text engine backed by sherpa-onnx (k2-fsa).
 *
 * WHY SHERPA-ONNX (not Web Speech API): the user wants strong Chinese
 * recognition. The Chromium `webkitSpeechRecognition` path routes to the OS's
 * built-in recognizer, whose Chinese accuracy is weak and which we can't
 * control. sherpa-onnx runs modern open ASR models fully on-device (offline,
 * free):
 *
 *   - Alibaba SenseVoice Small (`sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17`).
 *     Offline high-accuracy recognizer with native punctuation and inverse text
 *     normalization (ITN). Produces clean, well-formatted Chinese text in milliseconds.
 *   - Streaming Zipformer transducer fallback when configured.
 *
 * MODEL MEMORY POLICY (the recognizer is ~300 MB of resident NATIVE memory —
 * measured: SenseVoice int8 lifts the main process by +300 MB, invisible to
 * V8 because the addon never reports its allocations):
 *
 *   - NOT preloaded for everyone at boot. A boot-time warm-up runs only for
 *     users who dictated recently (`dictatedRecently`, {@link RECENT_USE_MS});
 *     everyone else loads on the first `voice.start` (or on opening the voice
 *     settings panel, which calls `warmupRecognizer` explicitly).
 *   - The load is non-blocking where the addon allows it
 *     (`OfflineRecognizer.createAsync` builds the ONNX session on a libuv
 *     worker thread; the renderer buffers PCM until the session is up, so no
 *     speech is lost during the ~1.7 s cold start).
 *   - Released after {@link IDLE_UNLOAD_MS} without a session, and on every
 *     `resetRecognizerCache` (model switch / delete / dir change — dropping
 *     the JS reference alone frees NOTHING until some later major GC; see
 *     `requestGc`). Reloads on demand.
 *
 * MODEL MANAGEMENT: models are downloaded from the catalog in Settings →
 * 语音输入 (see models.ts). The engine validates that the required files are
 * present in the model directory at `voice.start` time and reports a clear
 * error (with which file is missing) if they aren't. All recognition happens
 * locally; nothing is sent to the network at inference time.
 *
 * The heavy native addon is lazily required on the first build so app startup
 * is not slowed and so a missing/broken native dependency cannot take down
 * the whole main process — the IPC layer catches and reports the error to the
 * renderer instead.
 */
import { join } from "node:path";
import { UI_VOICE_LAST_USED_SETTING_KEY, type VoiceResultPayload } from "@contracts/ipc";
import { log } from "@main/lib/logger.js";
import { requestGc } from "@main/lib/gcHint.js";
import { SettingRepo } from "@main/store/repositories.js";
import {
  modelArchitecture,
  requireModelDir,
  selectedModelId,
  senseVoiceFilesFor,
  transducerFilesFor,
} from "@main/voice/models.js";

/** Idle grace after the last dictation ends (or after an explicit warm-up)
 *  before the native recognizer is released. Short dictation bursts keep the
 *  model hot; a model nobody is using stops costing ~300 MB. */
const IDLE_UNLOAD_MS = 5 * 60_000;
/** A user who dictated within this window gets the boot-time warm-up (first
 *  mic click of the day stays instant); anyone else loads on demand. */
export const RECENT_USE_MS = 7 * 24 * 60 * 60_000;

/** Emitted per live result (partial/final). Hooked by the IPC layer to push
 *  to the renderer. */
export interface VoiceResultListener {
  (payload: VoiceResultPayload): void;
}

/** Online streaming session for Zipformer / Transducer models. */
interface OnlineSession {
  arch: "transducer";
  /** Online streaming stream for the zipformer decoder. */
  stream: OnlineStream | null;
  /** The live online recognizer this session belongs to. */
  online: OnlineRecognizer | null;
  /** Total samples received — logs the first chunk so main.log proves the
   *  renderer uplink is alive (a dead uplink otherwise fails silently). */
  fedSamples: number;
  /** Segments already committed at endpoint (trailing-silence) boundaries. */
  committedText: string;
  /** Latest text of the CURRENT (not yet endpoint-reset) segment. */
  currentSegment: string;
  /** Last text pushed as a partial — dedupes the push channel. */
  lastEmitted: string;
  /** The segment committed last. A decoder that was NOT reset keeps its
   *  result, so the next endpoint re-commits exactly this text. */
  lastCommittedSegment: string;
  /** Whether non-silent audio arrived since that commit. */
  spokeSinceCommit: boolean;
  /** Consecutive silence samples, from our own energy gate. */
  silentSamples: number;
  /** Decaying peak envelope of the recent audio. */
  peakEnvelope: number;
  /** The stale-segment drop is logged once per listen. */
  staleDropLogged: boolean;
}

/** Offline high-accuracy session for SenseVoice models. */
interface OfflineSenseVoiceSession {
  arch: "sense-voice";
  offline: OfflineRecognizer | null;
  fedSamples: number;
  pcmChunks: Float32Array[];
  lastEmitted: string;
  lastPartialSampleCount: number;
  silentSamples: number;
  peakEnvelope: number;
}

type Session = OnlineSession | OfflineSenseVoiceSession;

/** Minimal structural types for the `sherpa-onnx-node` addon. We duck-type it
 *  (loaded lazily) rather than importing, so a missing addon doesn't break
 *  module load. */
interface OnlineStream {
  handle: unknown;
  acceptWaveform(o: { samples: Float32Array; sampleRate: number }): void;
  inputFinished(): void;
}
interface OnlineRecognizer {
  createStream(): OnlineStream;
  isReady(s: { handle: unknown }): boolean;
  decode(s: { handle: unknown }): void;
  isEndpoint(s: { handle: unknown }): boolean;
  reset(s: { handle: unknown }): void;
  getResult(s: { handle: unknown }): { text: string; tokens?: string[] };
}
interface OfflineStream {
  handle: unknown;
  acceptWaveform(o: { samples: Float32Array; sampleRate: number }): void;
}
interface OfflineRecognizer {
  createStream(): OfflineStream;
  decode(s: { handle: unknown }): void;
  getResult(s: { handle: unknown }): { text: string };
}
/** The addon's exported `OfflineRecognizer` class: the sync constructor plus
 *  the optional non-blocking factory (present in sherpa-onnx-node ≥ 1.13). */
interface OfflineRecognizerCtor {
  new (cfg: unknown): OfflineRecognizer;
  createAsync?(cfg: unknown): Promise<OfflineRecognizer>;
}

const SAMPLE_RATE = 16000;
const FEATURE_DIM = 80;

/** CJK detection for endpoint punctuation — the streaming zipformer emits no
 *  punctuation at all, so segments run together into unreadable sludge
 *  ("今天天气很好我们出去玩吧"). At each endpoint (trailing-silence boundary)
 *  we append a sentence mark matched to the segment's dominant script:
 *  。 for CJK, ". " for Latin. */
const HAS_CJK = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff]/;

/* ── our own silence gate ──
 * The decoder MUST be reset when the speaker pauses: an un-reset streaming
 * transducer keeps its last result, so every further endpoint re-commits the
 * same sentence — measured with sherpa-onnx 1.13.6, one sentence re-committed
 * 11 times during 3 s of silence ("转换后的文字重重复复出现"). Upstream's
 * endpoint rules are what normally triggers that reset, but depending on them
 * alone means a single engine/build quirk on a user's machine turns into an
 * endless repeat, so the audio itself is measured here as a backstop. */
/** Peak amplitude that always counts as silence, whatever the recent level
 *  (−40 dBFS peak): below every plausible speech level, so a quiet talker is
 *  never cut mid-sentence, yet above a quiet room's noise floor. */
const SILENCE_PEAK_FLOOR = 0.01;
/** A batch also reads as silence when its peak falls this far below the recent
 *  peak envelope — keeps a quiet talker (or a low-gain mic) from being cut. */
const SILENCE_PEAK_RATIO = 0.1;
/** Peak-envelope decay per batch (one batch ≈ 250 ms of audio). */
const PEAK_ENVELOPE_DECAY = 0.9;
/** Continuous silence that forces a commit + reset on its own. Matches the
 *  engine's rule2 trailing-silence threshold, so when the engine behaves the
 *  two agree instead of double-segmenting. */
const SILENCE_RESET_SAMPLES = (SAMPLE_RATE * 12) / 10;

/** Registry of in-flight sessions keyed by the renderer's opaque token. */
const sessions = new Map<string, Session>();
let onlineRecognizer: OnlineRecognizer | null = null;
let offlineRecognizer: OfflineRecognizer | null = null;
/** In-flight offline build. Concurrent callers (a rapid double-click, a warm-up
 *  racing the first `voice.start`) share it — two parallel builds would each
 *  map a ~300 MB model and one would be garbage until the next GC. */
let offlineLoading: Promise<OfflineRecognizer> | null = null;
/** Which model the cached recognizer was built for — a selection change in
 *  Settings must rebuild instead of reusing the stale engine. */
let recognizerModelId: string | null = null;
/** Bumped by every cache reset/unload. A build that completes after a bump was
 *  started against a model the user has since switched away from (or deleted):
 *  its result is dropped instead of being cached. */
let cacheGeneration = 0;
let listener: VoiceResultListener | null = null;
let idleUnloadTimer: NodeJS.Timeout | null = null;
/** Sessions whose `startSession` is still awaiting the (cold) model build. */
const starting = new Set<string>();
/** Sessions the renderer stopped/cancelled while still in `starting`. The
 *  renderer tears its side down immediately on stop, but the engine session is
 *  only registered once the build resolves — without this the late build would
 *  register a zombie session that nothing ever ends (holding the recognizer
 *  and its PCM). Only ever holds ids that are in `starting`. */
const abandonedWhileStarting = new Set<string>();

/** Stop/cancel for a session whose engine side is still being built. Returns
 *  true when the id was parked as abandoned (the pending start drops it). */
function abandonIfStarting(sessionId: string): boolean {
  if (sessions.has(sessionId) || !starting.has(sessionId)) return false;
  abandonedWhileStarting.add(sessionId);
  return true;
}

/** Set the callback invoked for every live results. */
export function setVoiceResultListener(fn: VoiceResultListener): void {
  listener = fn;
}

function emit(sessionId: string, kind: "partial" | "final", text: string): void {
  if (listener) listener({ sessionId, kind, text });
}

/** Drop the cached recognizers AND make the native memory actually go away.
 *  Nulling the module references only makes the wrapper objects collectable —
 *  the ~300 MB behind them is freed by the finalizer whenever V8 next runs a
 *  major GC, which an idle main process may postpone indefinitely (the addon
 *  never reports its allocations, so the heap looks tiny). Hence the GC hint.
 *
 *  In-flight sessions keep their own reference and finish normally; they are
 *  simply no longer the cached engine. */
function releaseRecognizers(reason: "idle" | "reset"): void {
  const hadRecognizer = onlineRecognizer !== null || offlineRecognizer !== null;
  cacheGeneration++;
  onlineRecognizer = null;
  offlineRecognizer = null;
  recognizerModelId = null;
  // An in-flight async build is left to complete; its generation check below
  // discards the result.
  offlineLoading = null;
  if (!hadRecognizer) return;
  log.info(`[voice] recognizer released (${reason})`);
  // The first pass marks the wrappers dead and queues their finalizers; the
  // hint's follow-up pass on the next tick collects what they released.
  requestGc();
}

/** Drop the cached recognizer so the next session rebuilds against the
 *  currently-selected model. Called when a model is deleted from disk or the
 *  model root changes (the cache would otherwise point at unlinked/foreign
 *  ONNX files) — and the previous model is released right away rather than
 *  lingering until some unrelated major GC. */
export function resetRecognizerCache(): void {
  releaseRecognizers("reset");
}

/** True when the user dictated within {@link RECENT_USE_MS}. Drives the
 *  boot-time warm-up: recent dictation users keep an instant first click,
 *  everyone else stops paying ~300 MB of resident memory for a feature they
 *  don't use. */
export function dictatedRecently(now = Date.now()): boolean {
  const raw = SettingRepo.get(UI_VOICE_LAST_USED_SETTING_KEY);
  const ts = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(ts) && ts > 0 && now - ts < RECENT_USE_MS;
}

function noteDictated(): void {
  try {
    SettingRepo.set(UI_VOICE_LAST_USED_SETTING_KEY, String(Date.now()));
  } catch {
    // Bookkeeping only — a failed write must not fail the dictation.
  }
}

function cancelIdleUnload(): void {
  if (idleUnloadTimer) {
    clearTimeout(idleUnloadTimer);
    idleUnloadTimer = null;
  }
}

/** (Re)arm the idle release. Called whenever the recognizer has no session —
 *  after the last session ends, and after an explicit warm-up that nobody
 *  used yet. Any new session or warm-up cancels it. */
function scheduleIdleUnload(): void {
  cancelIdleUnload();
  idleUnloadTimer = setTimeout(() => {
    idleUnloadTimer = null;
    if (sessions.size > 0) return; // a session started meanwhile; it re-arms
    releaseRecognizers("idle");
  }, IDLE_UNLOAD_MS);
  // Never hold the event loop (or quit) open for this.
  idleUnloadTimer.unref();
}


/** Lazily load + build the shared streaming (zipformer) recognizer for the
 *  currently-selected voice model. Resolves the model's directory (throwing a
 *  clear error when nothing is selected or files are missing) via models.ts,
 *  then constructs the sherpa online recognizer.
 *
 *  NOTE the config shape: the native addon reads `modelConfig.transducer` for
 *  streaming zipformer models (encoder/decoder/joiner live there — streaming
 *  zipformer IS a transducer in sherpa's model taxonomy). An unknown key like
 *  `zipformer` is silently dropped, leaving transducer paths empty, and the
 *  C++ side then fails with `transducer encoder: '' does not exist`.
 */
async function getOnlineRecognizer(): Promise<OnlineRecognizer> {
  const modelId = selectedModelId();
  if (!modelId) {
    throw new Error("尚未选择语音模型。请在 设置 → 语音输入 中先下载并选择一个模型。");
  }
  if (onlineRecognizer && recognizerModelId === modelId) return onlineRecognizer;
  const modelDir = requireModelDir(modelId);
  const files = transducerFilesFor(modelId);

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { OnlineRecognizer } = require("sherpa-onnx-node") as {
    OnlineRecognizer: new (cfg: unknown) => OnlineRecognizer;
  };
  const enc = (rel: string) => join(modelDir, rel);
  onlineRecognizer = new OnlineRecognizer({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: FEATURE_DIM },
    modelConfig: {
      tokens: enc(files.tokens),
      transducer: {
        encoder: enc(files.encoder),
        decoder: enc(files.decoder),
        joiner: enc(files.joiner),
      },
      numThreads: 2,
      provider: "cpu",
      debug: 0,
    },
    enableEndpoint: true,
    rule1MinTrailingSilence: 2.4,
    rule2MinTrailingSilence: 1.2,
    rule3MinUtteranceLength: 20,
  });
  recognizerModelId = modelId;
  log.info(`[voice] online(zipformer) recognizer ready (modelDir=${modelDir})`);
  return onlineRecognizer;
}

/** Lazily load + build the shared offline (SenseVoice) recognizer for the
 *  currently-selected voice model.
 *
 *  The build is a ~300 MB native allocation that takes ~1.7 s. When the addon
 *  offers `createAsync` the ONNX session is built on a libuv worker thread, so
 *  a cold `voice.start` never freezes the main process (the sync constructor
 *  blocks every IPC round-trip for the whole load — measured 1.5 s). The
 *  renderer buffers its PCM until this resolves, so nothing is lost. */
async function getOfflineSenseVoiceRecognizer(): Promise<OfflineRecognizer> {
  const modelId = selectedModelId();
  if (!modelId) {
    throw new Error("尚未选择语音模型。请在 设置 → 语音输入 中先下载并选择一个模型。");
  }
  if (offlineRecognizer && recognizerModelId === modelId) return offlineRecognizer;
  if (offlineLoading) return offlineLoading;

  const modelDir = requireModelDir(modelId);
  const files = senseVoiceFilesFor(modelId);

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { OfflineRecognizer } = require("sherpa-onnx-node") as {
    OfflineRecognizer: OfflineRecognizerCtor;
  };
  const enc = (rel: string) => join(modelDir, rel);
  const cfg = {
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: FEATURE_DIM },
    modelConfig: {
      senseVoice: {
        model: enc(files.model),
        language: "auto",
        useInverseTextNormalization: 1,
      },
      tokens: enc(files.tokens),
      numThreads: 2,
      provider: "cpu",
      debug: 0,
    },
  };
  const generation = cacheGeneration;
  const built =
    typeof OfflineRecognizer.createAsync === "function"
      ? OfflineRecognizer.createAsync(cfg)
      : Promise.resolve().then(() => new OfflineRecognizer(cfg));
  const promise = built
    .then((rec) => {
      if (offlineLoading === promise) offlineLoading = null;
      // The cache was reset while we were loading (model switched / deleted /
      // dir changed): hand this engine back to the caller that asked for it,
      // but don't cache it as the current model's engine.
      if (generation !== cacheGeneration) return rec;
      const replaced = offlineRecognizer !== null && recognizerModelId !== modelId;
      offlineRecognizer = rec;
      recognizerModelId = modelId;
      log.info(`[voice] offline(sense-voice) recognizer ready (modelDir=${modelDir})`);
      // A model switch orphaned the previous engine (~300 MB); make sure it
      // is actually collected rather than waiting for an unrelated major GC.
      if (replaced) requestGc();
      return rec;
    })
    .catch((err: unknown) => {
      if (offlineLoading === promise) offlineLoading = null;
      throw err;
    });
  offlineLoading = promise;
  return promise;
}

/** Pre-build the cached recognizer in the background so the next
 *  `voice.start` doesn't pay the model-load latency. Explicit warm signal
 *  only — the voice settings panel calls it on open, and the boot path calls
 *  it for recent dictation users (see `dictatedRecently`); the model is far
 *  too large to preload for everyone. Safe to call repeatedly — once built
 *  the cached instance returns immediately. Errors are swallowed (e.g. no
 *  model selected yet) — `voice.start` surfaces them properly when it
 *  matters. A warm-up nobody uses is released again after the idle grace. */
export function warmupRecognizer(): Promise<void> {
  const modelId = selectedModelId();
  if (!modelId) return Promise.resolve();
  cancelIdleUnload();
  const arch = modelArchitecture(modelId);
  const promise =
    arch === "sense-voice"
      ? getOfflineSenseVoiceRecognizer()
      : getOnlineRecognizer();
  return promise
    .then(() => {
      if (sessions.size === 0) scheduleIdleUnload();
    })
    .catch((err) => {
      log.info(`[voice] warmup skipped: ${(err as Error).message}`);
    });
}

/** Clean rich-transcription tokens (emotion/language/event tags) from SenseVoice output. */
function cleanSenseVoiceText(raw: string): string {
  if (!raw) return "";
  return raw.replace(/<\|.*?\|>/g, "").trim();
}

/** Merge an array of Float32Array audio chunks into a single Float32Array. */
function mergePcmChunks(chunks: Float32Array[], totalLength: number): Float32Array {
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/** Start a voice session for the given token. `lang` is accepted but the model
 *  is language-fixed; sherpa-onnx decodes whatever language is spoken. Loads
 *  the native addon + validates the selected model on first use; throws a
 *  clear error when no model is selected/downloaded yet. */
export async function startSession(
  sessionId: string,
  lang: string,
  engine: "zipformer" | "parakeet",
): Promise<void> {
  if (sessions.has(sessionId)) return;
  // The idle release must not fire under a session that is starting up.
  cancelIdleUnload();
  const modelId = selectedModelId();
  const arch = modelArchitecture(modelId);
  log.info(`[voice] start session=${sessionId} lang=${lang} arch=${arch} engine=${engine}`);
  starting.add(sessionId);
  try {
    if (arch === "sense-voice") {
      const rec = await getOfflineSenseVoiceRecognizer();
      if (abandonedWhileStarting.delete(sessionId)) return;
      sessions.set(sessionId, {
        arch: "sense-voice",
        offline: rec,
        fedSamples: 0,
        pcmChunks: [],
        lastEmitted: "",
        lastPartialSampleCount: 0,
        silentSamples: 0,
        peakEnvelope: 0,
      });
    } else {
      const rec = await getOnlineRecognizer();
      if (abandonedWhileStarting.delete(sessionId)) return;
      const stream = rec.createStream();
      sessions.set(sessionId, {
        arch: "transducer",
        stream,
        online: rec,
        fedSamples: 0,
        committedText: "",
        currentSegment: "",
        lastEmitted: "",
        lastCommittedSegment: "",
        spokeSinceCommit: false,
        silentSamples: 0,
        peakEnvelope: 0,
        staleDropLogged: false,
      });
    }
    noteDictated();
    log.info(`[voice] session started ${sessionId}`);
  } finally {
    starting.delete(sessionId);
    abandonedWhileStarting.delete(sessionId);
    // An abandoned or failed start cancelled the idle timer on entry — re-arm
    // it so an engine it may have loaded is still released when nobody uses it.
    if (sessions.size === 0 && !idleUnloadTimer) scheduleIdleUnload();
  }
}

/** True when the decoder is still holding the segment we just committed:
 *  the text is identical to the last commit and no speech arrived in between.
 *  Re-committing it would append the same sentence again (the repeat bug);
 *  the `spokeSinceCommit` half keeps a user who genuinely says the same thing
 *  twice — "谢谢" … "谢谢" — from being dropped. */
function isStaleSegment(s: OnlineSession, segment: string): boolean {
  return (
    segment !== "" && segment === s.lastCommittedSegment && !s.spokeSinceCommit
  );
}

/** Close the current segment: append it to the transcript (unless it is the
 *  decoder's stale leftover) and reset the decoder for the next one.
 *
 *  The reset is verified: upstream drops the carried decoder context from the
 *  public result (both catalog models report an empty result right after a
 *  reset), and if some build ever keeps text in it, replaying that text is
 *  what we would do forever — so such a stream is replaced outright. */
function commitSegment(s: OnlineSession, rec: OnlineRecognizer): void {
  const segment = s.currentSegment;
  // Decided before the counters are cleared — it reads `spokeSinceCommit`.
  const stale = isStaleSegment(s, segment);
  s.currentSegment = "";
  s.silentSamples = 0;
  s.spokeSinceCommit = false;

  if (segment) {
    if (stale) {
      if (!s.staleDropLogged) {
        s.staleDropLogged = true;
        log.warn(
          `[voice] decoder re-emitted the committed segment without new speech; dropped it`,
        );
      }
    } else {
      s.committedText += segment + (HAS_CJK.test(segment) ? "。" : ". ");
      s.lastCommittedSegment = segment;
    }
  }

  if (!s.stream) return;
  rec.reset(s.stream);
  // A result that survived the reset would be re-committed at the next
  // endpoint. Start over instead: a fresh stream has no carried context.
  const after = rec.getResult(s.stream);
  if (after.text) {
    log.warn(
      `[voice] decoder kept ${after.text.length} chars after reset — rebuilding the stream`,
    );
    s.stream = rec.createStream();
    s.lastCommittedSegment = "";
  }
}

/** Feed a 16 kHz mono Float32 chunk into the active session. */
export function feedPcm(sessionId: string, pcm: Float32Array): void {
  const s = sessions.get(sessionId);
  if (!s) return;
  if (s.fedSamples === 0) {
    log.info(`[voice] first pcm chunk ${sessionId} (${pcm.length} samples)`);
  }
  s.fedSamples += pcm.length;

  // Measure the batch ourselves (silence-gate)
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] ?? 0;
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  s.peakEnvelope = Math.max(peak, s.peakEnvelope * PEAK_ENVELOPE_DECAY);
  const silent =
    peak < Math.max(SILENCE_PEAK_FLOOR, s.peakEnvelope * SILENCE_PEAK_RATIO);
  if (silent) {
    s.silentSamples += pcm.length;
  } else {
    s.silentSamples = 0;
  }

  // SenseVoice offline batching path
  if (s.arch === "sense-voice") {
    s.pcmChunks.push(new Float32Array(pcm));

    // Optional background partial decode when pausing after sufficient speech
    if (
      s.offline &&
      s.fedSamples >= SAMPLE_RATE &&
      s.fedSamples - s.lastPartialSampleCount >= (SAMPLE_RATE * 15) / 10 &&
      s.silentSamples >= (SAMPLE_RATE * 6) / 10
    ) {
      s.lastPartialSampleCount = s.fedSamples;
      try {
        const all = mergePcmChunks(s.pcmChunks, s.fedSamples);
        const stream = s.offline.createStream();
        stream.acceptWaveform({ samples: all, sampleRate: SAMPLE_RATE });
        s.offline.decode(stream);
        const r = s.offline.getResult(stream);
        const partial = cleanSenseVoiceText(r.text ?? "");
        if (partial && partial !== s.lastEmitted) {
          s.lastEmitted = partial;
          emit(sessionId, "partial", partial);
        }
      } catch (err) {
        log.warn(`[voice] sense-voice partial decode failed: ${(err as Error).message}`);
      }
    }
    return;
  }

  // Transducer streaming path
  if (!s.stream) return;
  if (!silent) {
    s.spokeSinceCommit = true;
  }

  try {
    s.stream.acceptWaveform({ samples: pcm, sampleRate: SAMPLE_RATE });
  } catch (err) {
    log.error(`[voice] feedPcm failed: ${(err as Error).message}`);
    return;
  }
  // Drain the decoder: emit live partials as the streaming grammar advances.
  const rec = s.online;
  if (!rec) return;
  try {
    while (rec.isReady(s.stream)) {
      rec.decode(s.stream);
      const r = rec.getResult(s.stream);
      if (r.text) s.currentSegment = r.text;
      // Endpoint (trailing silence): commit the segment and RESET the decoder.
      if (rec.isEndpoint(s.stream)) commitSegment(s, rec);
    }
    // Backstop for the same reset
    if (s.silentSamples >= SILENCE_RESET_SAMPLES) commitSegment(s, rec);
    const text = s.committedText + s.currentSegment;
    if (text && text !== s.lastEmitted) {
      s.lastEmitted = text;
      emit(sessionId, "partial", text);
    }
  } catch (err) {
    log.error(`[voice] decode failed: ${(err as Error).message}`);
  }
}

/** Stop the session, returning the final transcript. */
export function stopSession(sessionId: string): { text: string } {
  const s = sessions.get(sessionId);
  if (!s) {
    abandonIfStarting(sessionId);
    return { text: "" };
  }

  if (s.arch === "sense-voice") {
    const rec = s.offline;
    let text = "";
    try {
      if (rec && s.pcmChunks.length > 0 && s.fedSamples > 0) {
        const all = mergePcmChunks(s.pcmChunks, s.fedSamples);
        const stream = rec.createStream();
        stream.acceptWaveform({ samples: all, sampleRate: SAMPLE_RATE });
        rec.decode(stream);
        const r = rec.getResult(stream);
        text = cleanSenseVoiceText(r.text ?? "");
      }
    } catch (err) {
      log.error(`[voice] sense-voice stop decode failed: ${(err as Error).message}`);
    }
    sessions.delete(sessionId);
    if (sessions.size === 0) scheduleIdleUnload();
    if (text) emit(sessionId, "final", text);
    log.info(
      `[voice] sense-voice session stopped ${sessionId} => ${text ? `${text.length} chars` : "(empty)"} (${(s.fedSamples / 16000).toFixed(1)}s audio received)`,
    );
    return { text };
  }

  const rec = s.online;
  let text = "";
  try {
    if (s.stream && rec) {
      s.stream.inputFinished();
      while (rec.isReady(s.stream)) {
        rec.decode(s.stream);
        const r = rec.getResult(s.stream);
        if (r.text) s.currentSegment = r.text;
      }
      // Same guard as a commit: a segment the decoder never let go of (no
      // speech since the last commit) must not be appended twice.
      if (isStaleSegment(s, s.currentSegment)) {
        log.info(`[voice] stop: dropped stale tail segment`);
        s.currentSegment = "";
      }
      text = s.committedText + s.currentSegment;
    }
  } catch (err) {
    log.error(`[voice] stop decode failed: ${(err as Error).message}`);
  }
  sessions.delete(sessionId);
  if (sessions.size === 0) scheduleIdleUnload();
  if (text) emit(sessionId, "final", text);
  log.info(
    `[voice] session stopped ${sessionId} => ${text ? `${text.length} chars` : "(empty)"} (${(s.fedSamples / 16000).toFixed(1)}s audio received)`,
  );
  return { text };
}

/** Cancel/discard a session without committing text. */
export function cancelSession(sessionId: string): void {
  sessions.delete(sessionId);
  abandonIfStarting(sessionId);
  if (sessions.size === 0 && !starting.has(sessionId)) scheduleIdleUnload();
  log.info(`[voice] session cancelled ${sessionId}`);
}
