/**
 * esbuild-alias stub for `sherpa-onnx-node` — the native addon cannot load
 * under plain Node (Electron ABI) and needs a 228 MB model anyway. The stub
 * mimics the surface the recognizer uses:
 *
 *   - `OfflineRecognizer` (sync ctor) and `OfflineRecognizer.createAsync`
 *     (the non-blocking path the recognizer prefers);
 *   - `OnlineRecognizer` (sync only).
 *
 * It counts builds so the smoke can prove that a warm engine is reused and a
 * cold one is built exactly ONCE even when several callers race.
 */
export const stats = { offlineSync: 0, offlineAsync: 0, online: 0 };
/** Set while the async factory builds, so the constructor knows not to count
 *  itself as a blocking build. */
let buildingAsync = false;

class FakeOfflineStream {
  handle = {};
  acceptWaveform(_obj: { samples: Float32Array; sampleRate: number }): void {}
}

class FakeOfflineRecognizer {
  handle = {};
  constructor(_cfg: unknown) {
    // The async factory builds through the same class — only count it as a
    // SYNC build when it was constructed directly (the blocking path).
    if (!buildingAsync) stats.offlineSync += 1;
  }
  static async createAsync(_cfg: unknown): Promise<FakeOfflineRecognizer> {
    stats.offlineAsync += 1;
    await new Promise((r) => setTimeout(r, 5));
    buildingAsync = true;
    try {
      return new FakeOfflineRecognizer(_cfg);
    } finally {
      buildingAsync = false;
    }
  }
  createStream(): FakeOfflineStream {
    return new FakeOfflineStream();
  }
  decode(_s: { handle: unknown }): void {}
  getResult(_s: { handle: unknown }): { text: string } {
    return { text: "fake transcript" };
  }
}

class FakeOnlineStream {
  handle = {};
  acceptWaveform(_obj: { samples: Float32Array; sampleRate: number }): void {}
  inputFinished(): void {}
}

class FakeOnlineRecognizer {
  handle = {};
  constructor(_cfg: unknown) {
    stats.online += 1;
  }
  createStream(): FakeOnlineStream {
    return new FakeOnlineStream();
  }
  isReady(_s: { handle: unknown }): boolean {
    return false;
  }
  decode(_s: { handle: unknown }): void {}
  isEndpoint(_s: { handle: unknown }): boolean {
    return false;
  }
  reset(_s: { handle: unknown }): void {}
  getResult(_s: { handle: unknown }): { text: string } {
    return { text: "" };
  }
}

export { FakeOfflineRecognizer as OfflineRecognizer, FakeOnlineRecognizer as OnlineRecognizer };
export default {
  OfflineRecognizer: FakeOfflineRecognizer,
  OnlineRecognizer: FakeOnlineRecognizer,
};
