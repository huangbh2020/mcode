/**
 * Voice-input hook: capture the microphone in the renderer and stream 16 kHz
 * mono PCM to the main-process ASR (sherpa-onnx) engine, then surface live
 * partial + final transcripts.
 *
 * The hook is MODE-AGNOSTIC: it owns a single active "listen". Callers decide
 * whether that's "continuous" (start → user speaks → stop) or push-to-talk
 * (start on pointer-down, stop on pointer-up).
 *
 * Audio path:
 *   getUserMedia({ audio }) → AudioContext at the DEVICE-NATIVE rate →
 *   ScriptProcessorNode → in-JS linear resample to 16 kHz → a running
 *   Float32 accumulator. Every callback's samples go to main via
 *   `api.voice.feed` (converted to number[] for the IPC contract). Live
 *   results arrive back on the `voice:result` push channel.
 *
 * COLD START: the main-process ASR model (~300 MB) is loaded on demand, not
 * at boot (see speechRecognizer.ts), so the engine leg of a listen can take
 * ~1.7 s the first time. The mic leg is awaited FIRST and capture begins at
 * once; PCM is parked in `preBufferRef` until the engine session is
 * registered, then replayed — nothing said during the load is lost. A stop
 * during the load waits for the engine and transcribes what was parked.
 *
 * WHY native-rate context (not `new AudioContext({ sampleRate: 16000 })`):
 * Chromium's audio-processing chain (AEC/NS/AGC) runs the mic track at the
 * device rate (usually 48 kHz). Feeding a getUserMedia stream into a
 * context whose rate differs from that is a known-flaky combination on
 * Windows — the ScriptProcessor can deliver all-zero buffers, which silently
 * produces no transcription. Running the context at its native rate and
 * resampling to 16 kHz in JS is deterministic everywhere.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@renderer/lib/api.js";
import type { VoiceEngine } from "@contracts/ipc";

/** Target ASR sample rate (Hz) — matches the engine's featConfig. */
const TARGET_RATE = 16000;
/** Minimum clip length (samples) forced out on stop — a tap on the mic button
 *  shouldn't inject a frame of near-silence. */
const MIN_CHUNK_SAMPLES = 320; // 20ms @ 16kHz
/** Batch samples up to ~250ms before feeding IPC. Each invoke costs a
 *  structured clone + zod validation round-trip; at the ScriptProcessor's
 *  ~85ms cadence that's a needless ~12 invokes/sec. Partial-text latency is
 *  unaffected in practice (humans read slower than 250ms). */
const FLUSH_SAMPLES = TARGET_RATE / 4;
/** Ceiling on audio parked while the engine loads (~30 s). The cold load takes
 *  ~1.7 s; the cap only matters if the model somehow takes far longer — the
 *  OLDEST parked batches are dropped so a pathological load can't grow the
 *  buffer without bound. */
const PREBUFFER_MAX_SAMPLES = TARGET_RATE * 30;

/** Options for the hook. `onFinal` fires with the committed transcript; the
 *  mic state settles regardless of whether text was produced. */
interface UseVoiceInputOptions {
  /** Default recognition language tag (e.g. "zh-CN" | "en-US"). */
  lang?: string;
  /** Desired ASR engine; falls back to streaming zipformer when unavailable. */
  engine?: VoiceEngine;
  /** Live interim text as it streams. */
  onPartial?: (text: string) => void;
  /** Committed final text. */
  onFinal?: (text: string) => void;
  /** Live audio energy/volume [0, 1] emitted for UI visualizers. */
  onVolume?: (volume: number) => void;
}

interface UseVoiceInputResult {
  /** True while a listen is active (mic engaged + streaming to ASR). */
  busy: boolean;
  /** Start a listen. Resolves once the mic is live and ASR is primed. */
  start: () => Promise<void>;
  /** Stop the active listen, flush the decoder, and return the final text. */
  stop: () => Promise<string>;
  /** Discard the active listen without returning text. */
  cancel: () => Promise<void>;
  /** A friendly mic error message (permission denied / no device), or null. */
  micError: string | null;
  /** Clear the mic-error state. */
  clearMicError: () => void;
}

export function useVoiceInput(options: UseVoiceInputOptions = {}): UseVoiceInputResult {
  const { lang, engine = "zipformer", onPartial, onFinal, onVolume } = options;
  const langRef = useRef(lang);
  const engineRef = useRef(engine);
  const onPartialRef = useRef(onPartial);
  const onFinalRef = useRef(onFinal);
  const onVolumeRef = useRef(onVolume);
  langRef.current = lang;
  engineRef.current = engine;
  onPartialRef.current = onPartial;
  onFinalRef.current = onFinal;
  onVolumeRef.current = onVolume;

  const [busy, setBusy] = useState(false);
  const [micError, setMicError] = useState<string | null>(null);

  // Refs to live audio + session resources so the async capture callbacks
  // (onaudioprocess / push results) never operate on stale closures.
  const streamRef = useRef<MediaStream | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  // Device-native capture rate (set once the context opens) + the fractional
  // resampler position carried across chunks so seams between callbacks
  // introduce no drift.
  const srcRateRef = useRef(48000);
  const resamplePosRef = useRef(0);
  // Guards the async start() path so a rapid double-click can't open two
  // AudioContexts before `busy` state propagates.
  const startingRef = useRef(false);
  // Accumulated 16 kHz samples not yet flushed to main.
  const pendingRef = useRef<Float32Array | null>(null);
  // Uplink observability: total 16 kHz samples sent + last log watermark, so
  // the renderer console (forwarded to stderr) shows audio actually flowing.
  const sentSamplesRef = useRef(0);
  const lastStatRef = useRef(0);
  const sessionIdRef = useRef<string | null>(null);
  // The recognizer may finish a segment (endpoint) mid-listen; we keep the
  // consolidated final text so stop() can return everything spoken.
  const committedRef = useRef("");
  // Listen generation — bumped by start/stop/cancel so a superseded async
  // start() aborts at its next checkpoint (see `stale()` in start).
  const genRef = useRef(0);
  // True once main has registered the engine session for this listen. Until
  // then flushed batches are PARKED (preBufferRef) rather than sent — see
  // "COLD START" in the header.
  const engineReadyRef = useRef(false);
  const preBufferRef = useRef<Float32Array[]>([]);
  const preBufferedRef = useRef(0);
  // The in-flight engine leg (`api.voice.start`) of the current listen, so
  // `stop()` can wait for a cold load instead of dropping parked audio.
  const engineLegRef = useRef<{ sessionId: string; promise: Promise<boolean> } | null>(
    null,
  );

  const clearMicError = useCallback(() => setMicError(null), []);

  /** Hand one 16 kHz batch to the engine. Feed failures are logged rather than
   *  swallowed — a silently-dropping uplink otherwise looks exactly like "the
   *  recognizer heard nothing". */
  const sendChunk = useCallback((sessionId: string, pcm: Float32Array) => {
    sentSamplesRef.current += pcm.length;
    if (sentSamplesRef.current - lastStatRef.current >= TARGET_RATE * 2) {
      lastStatRef.current = sentSamplesRef.current;
      console.debug(
        `[voice] streamed ${(sentSamplesRef.current / TARGET_RATE).toFixed(1)}s of audio`,
      );
    }
    // Send the Float32Array as-is: structured clone carries typed arrays at
    // 4 bytes/sample and the schema validates them with one instanceof check
    // (the old Array.from(pending) path cost a number[] allocation + a
    // per-element zod parse on every chunk, ~12×/s).
    void api.voice.feed({ sessionId, pcm: pcm as unknown as Float32Array<ArrayBuffer> }).catch((err) => {
      console.warn("[voice] feed failed:", err);
    });
  }, []);

  /** Drain accumulated samples to main. Pass `force` on stop to push a
   *  sub-250ms remainder (above MIN_CHUNK_SAMPLES) instead of dropping it.
   *  While the engine session is still loading, batches are parked instead. */
  const flush = useCallback((force = false) => {
    const pending = pendingRef.current;
    const sessionId = sessionIdRef.current;
    const min = force ? MIN_CHUNK_SAMPLES : FLUSH_SAMPLES;
    if (!pending || pending.length < min || !sessionId) return;
    pendingRef.current = null;
    if (!engineReadyRef.current) {
      const buf = preBufferRef.current;
      buf.push(pending);
      preBufferedRef.current += pending.length;
      while (preBufferedRef.current > PREBUFFER_MAX_SAMPLES && buf.length > 1) {
        preBufferedRef.current -= buf.shift()!.length;
      }
      return;
    }
    sendChunk(sessionId, pending);
  }, [sendChunk]);

  /** Replay everything parked during the engine load, in order. */
  const replayParked = useCallback((sessionId: string): void => {
    const parked = preBufferRef.current;
    preBufferRef.current = [];
    preBufferedRef.current = 0;
    for (const chunk of parked) sendChunk(sessionId, chunk);
  }, [sendChunk]);

  const dropParked = useCallback((): void => {
    preBufferRef.current = [];
    preBufferedRef.current = 0;
  }, []);

  /** Linear-resample one native-rate chunk to 16 kHz, carrying the fractional
   *  source position across calls (same approach validated against the engine
   *  offline). Good enough for ASR — this is not a quality-critical path.
   *  The phase carry is CLAMPED ≥ 0: the loop can exit one sample before the
   *  buffer end, and a negative phase would read `input[-1]` → a NaN at the
   *  head of every chunk, which the feed schema rejects (and the engine
   *  would choke on) — this exact bug punched 85ms holes into the audio. */
  const resampleChunk = useCallback((input: Float32Array): Float32Array => {
    const ratio = srcRateRef.current / TARGET_RATE;
    if (ratio === 1) return input;
    const out: number[] = [];
    let pos = resamplePosRef.current;
    while (pos + 1 < input.length) {
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      const a = input[i0] ?? 0;
      const b = input[i0 + 1] ?? a;
      out.push(a + (b - a) * frac);
      pos += ratio;
    }
    resamplePosRef.current = Math.max(0, pos - input.length);
    return Float32Array.from(out);
  }, []);

  /** Subscribe to push results; forwards partials live and commits finals.
   *  No React state here — partials already stream into the composer via
   *  onPartial, and a per-partial setState would re-render the mic button
   *  several times a second for nothing. */
  useEffect(() => {
    return api.on.voiceResult((msg) => {
      if (msg.sessionId !== sessionIdRef.current) return; // stale listen
      if (msg.kind === "partial") {
        onPartialRef.current?.(msg.text);
      } else {
        // final — accumulate into committedText
        committedRef.current = msg.text;
      }
    });
  }, []);

  const teardownAudio = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void ctxRef.current?.close().catch(() => {});
    ctxRef.current = null;
    pendingRef.current = null;
    onVolumeRef.current?.(0);
  }, []);

  const start = useCallback(async (): Promise<void> => {
    if (busy || startingRef.current) return;
    startingRef.current = true;
    // Generation token: stop()/cancel() bump it, so a start() still in its
    // async window (e.g. a quick keyboard tap: keyup lands while getUserMedia
    // is pending) aborts instead of opening a mic nobody owns anymore.
    const gen = ++genRef.current;
    /** True when a newer start/stop has superseded this invocation. */
    const stale = () => gen !== genRef.current;
    try {
      setMicError(null);
      committedRef.current = "";
      sentSamplesRef.current = 0;
      lastStatRef.current = 0;
      engineReadyRef.current = false;
      dropParked();

      // Fresh per-listen token so push results from a previous listen can't
      // leak into the next one.
      const sessionId = `voice_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      sessionIdRef.current = sessionId;

      // Secure-context pre-check: browsers withhold `navigator.mediaDevices`
      // entirely on plain-HTTP origins (the mobile shell's LAN/relay server),
      // which would surface as an opaque TypeError below. Bail into the same
      // micError path the permission denial uses. (English on purpose — the
      // string only feeds MicButton's error classification, never the UI.)
      if (!navigator.mediaDevices?.getUserMedia) {
        setMicError("microphone unavailable (insecure context or no device)");
        sessionIdRef.current = null;
        return;
      }

      // Kick off the engine session and the mic acquisition CONCURRENTLY —
      // they're independent. The engine leg resolves immediately on a warm
      // engine but takes ~1.7 s when the ASR model has to be loaded first
      // (see "COLD START"), so the MIC leg is awaited first and capture
      // starts without waiting for it.
      // Results come back as discriminated objects: closure-assigned `let`s
      // defeat TS's control-flow narrowing.
      const startWithErr = api.voice
        .start({ sessionId, lang: langRef.current ?? "zh-CN", engine: engineRef.current })
        .then(
          () => ({ ok: true as const, err: null as unknown }),
          (err: unknown) => ({ ok: false as const, err }),
        );
      // Published for `stop()`: it awaits this leg when the listen is stopped
      // while the engine is still loading, so the parked audio gets decoded.
      engineLegRef.current = { sessionId, promise: startWithErr.then((r) => r.ok) };
      const micPromise = navigator.mediaDevices
        .getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            autoGainControl: true,
            noiseSuppression: true,
          },
        })
        .then(
          (s) => ({ ok: s as MediaStream | null, err: null as unknown }),
          (err: unknown) => ({ ok: null as MediaStream | null, err }),
        );
      const micRes = await micPromise;

      if (!micRes.ok) {
        // Keep the ENGINE error's priority when both legs fail (e.g. no model
        // selected AND mic denied) — it is the one with a settings deep-link.
        const startRes = await startWithErr;
        engineLegRef.current = null;
        if (!startRes.ok) {
          if (!stale()) setMicError(String((startRes.err as Error).message ?? startRes.err));
          sessionIdRef.current = null;
          return;
        }
        if (!stale()) setMicError(String((micRes.err as Error)?.message ?? micRes.err));
        void api.voice.cancel({ sessionId }).catch(() => {});
        sessionIdRef.current = null;
        return;
      }
      if (stale()) {
        // stop()/cancel() landed mid-acquire. They already sent their own
        // engine IPC (stop waits for the leg, cancel abandons the session), so
        // this side only closes what it just opened.
        micRes.ok.getTracks().forEach((t) => t.stop());
        sessionIdRef.current = null;
        return;
      }

      // Mic is live → capture starts NOW, independent of the engine leg.
      streamRef.current = micRes.ok;

      // Native-rate context — see header note for why NOT 16000.
      const stream = micRes.ok;
      const ctx = new AudioContext();
      ctxRef.current = ctx;
      srcRateRef.current = ctx.sampleRate;
      resamplePosRef.current = 0;
      await ctx.resume();
      if (stale()) {
        // Superseded while the AudioContext was resuming (see the stale note
        // above — the engine session belongs to stop()/cancel() now).
        stream.getTracks().forEach((t) => t.stop());
        void ctx.close().catch(() => {});
        streamRef.current = null;
        ctxRef.current = null;
        sessionIdRef.current = null;
        return;
      }
      const source = ctx.createMediaStreamSource(stream);
      // bufferSize 4096 at 48 kHz ≈ 85ms per callback; resampled to ~1365
      // samples @16 kHz. Three callbacks amortize into one 4000-sample
      // (250ms) batch — see FLUSH_SAMPLES.
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = (e) => {
        // A callback can still land after stop()/cancel() tore the context
        // down; a superseded listen must not park or send anything.
        if (stale()) return;
        const data = e.inputBuffer.getChannelData(0);
        if (onVolumeRef.current) {
          let sum = 0;
          for (let i = 0; i < data.length; i += 8) {
            const s = data[i] ?? 0;
            sum += s * s;
          }
          const rms = Math.sqrt(sum / (data.length / 8));
          const vol = Math.min(1, Math.max(0, rms * 7));
          onVolumeRef.current(vol);
        }
        const resampled = resampleChunk(data);
        const pending = pendingRef.current;
        // Append this callback's samples onto the accumulator.
        const merged = new Float32Array((pending?.length ?? 0) + resampled.length);
        if (pending) merged.set(pending, 0);
        merged.set(resampled, pending?.length ?? 0);
        pendingRef.current = merged;
        flush();
      };
      source.connect(processor);
      processor.connect(ctx.destination); // must be connected to fire onaudioprocess

      if (stale()) {
        // stop()/cancel() already ran during the resume: they own the engine
        // session from here (stop waits for the leg, cancel abandons it).
        stream.getTracks().forEach((t) => t.stop());
        void ctx.close().catch(() => {});
        streamRef.current = null;
        ctxRef.current = null;
        sessionIdRef.current = null;
        return;
      }

      // Now wait for the engine session (immediate on a warm engine).
      const startRes = await startWithErr;
      engineLegRef.current = null;
      if (stale()) {
        // stop()/cancel() landed while the engine was still loading. They
        // already tore the audio side down; the engine session is theirs —
        // stop() replays the parked audio and transcribes it, cancel()
        // already told main to abandon the session.
        return;
      }
      if (!startRes.ok) {
        stream.getTracks().forEach((t) => t.stop());
        void ctx.close().catch(() => {});
        streamRef.current = null;
        ctxRef.current = null;
        pendingRef.current = null;
        dropParked();
        if (!stale()) setMicError(String((startRes.err as Error).message ?? startRes.err));
        sessionIdRef.current = null;
        return;
      }
      engineReadyRef.current = true;
      // Replay everything captured while the engine loaded, in order.
      replayParked(sessionId);
      setBusy(true);
    } catch (err) {
      // Unexpected SYNCHRONOUS throws (api-layer stubs in non-Electron
      // bundles, a rejecting `ctx.resume()`, …) would otherwise escape the
      // try — rejecting start() past MicButton's arm() and leaving the button
      // stuck "listening" with no capture behind it. Funnel them into the
      // micError path and tear down whatever this attempt opened.
      if (!stale()) setMicError(String((err as Error)?.message ?? err));
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      void ctxRef.current?.close().catch(() => {});
      ctxRef.current = null;
      pendingRef.current = null;
      dropParked();
      // Only cancel the engine session when this attempt still owns the
      // token — a stale start must not kill a newer listen's session.
      if (!stale() && sessionIdRef.current) {
        void api.voice.cancel({ sessionId: sessionIdRef.current }).catch(() => {});
        sessionIdRef.current = null;
      }
    } finally {
      startingRef.current = false;
    }
  }, [busy, flush, replayParked, dropParked]);

  const stop = useCallback(async (): Promise<string> => {
    // Invalidate any start() still in its async window so it aborts (and
    // closes whatever it acquired) instead of resurrecting the mic.
    genRef.current++;
    const sessionId = sessionIdRef.current;
    if (!sessionId) return "";
    // Flush any residual samples before closing (force: sub-250ms tail). While
    // the engine is still loading this PARKS the tail together with the rest.
    flush(true);
    teardownAudio();
    sessionIdRef.current = null;
    setBusy(false);
    // Cold start: the engine session may still be loading. Wait for it (main
    // registers the session once the model is up), then hand over everything
    // parked meanwhile — a stop during the load transcribes what was said
    // instead of dropping it. ≤ ~2 s; a no-op on a warm engine (already done).
    const leg = engineLegRef.current;
    if (leg && leg.sessionId === sessionId) {
      if (await leg.promise) replayParked(sessionId);
      else dropParked();
    }
    let text = "";
    try {
      const res = await api.voice.stop({ sessionId });
      text = res.text || committedRef.current;
    } catch {
      text = committedRef.current;
    }
    if (text) onFinalRef.current?.(text);
    return text;
  }, [flush, teardownAudio, replayParked, dropParked]);

  const cancel = useCallback(async (): Promise<void> => {
    genRef.current++;
    const sessionId = sessionIdRef.current;
    // Drop the un-sent batch AND anything parked for a loading engine —
    // cancel discards everything.
    pendingRef.current = null;
    dropParked();
    engineLegRef.current = null;
    teardownAudio();
    sessionIdRef.current = null;
    setBusy(false);
    if (sessionId) {
      await api.voice.cancel({ sessionId }).catch(() => {});
    }
  }, [teardownAudio, dropParked]);

  // Safety: never leave the mic engaged if the consumer unmounts mid-listen.
  useEffect(() => {
    return () => {
      genRef.current++; // abort any start() still in its async window
      dropParked();
      engineLegRef.current = null;
      const sessionId = sessionIdRef.current;
      sessionIdRef.current = null;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      void ctxRef.current?.close().catch(() => {});
      if (sessionId) void api.voice.cancel({ sessionId }).catch(() => {});
    };
  }, []);

  return { busy, start, stop, cancel, micError, clearMicError };
}
