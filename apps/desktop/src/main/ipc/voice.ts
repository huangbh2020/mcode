/**
 * IPC handlers for speech-to-text (voice input) + model management.
 *
 * Recognition path: the renderer streams 16 kHz mono PCM via `voice.feed`;
 * the main-process sherpa-onnx engine decodes the selected voice model and
 * pushes live `partial`/`final` results back on `voice:result`. Errors (wrong
 * model state / missing native addon) reject the relevant invoke so the
 * composer mic button can surface a friendly message.
 *
 * Model path (Settings → 语音输入 → 下载语言模型):
 *   - voice.modelList        : catalog + which are downloaded + the selection
 *   - voice.downloadModel    : stream a catalog model's files from HF
 *   - voice.cancelModelDownload : stop an in-flight download
 *   - voice.selectModel      : persist the active selection
 * Progress arrives on `voice:downloadProgress` (percentage across the model).
 */
import type { IpcMain } from "electron";
import {
  IPC,
  VoiceStartSchema,
  VoiceFeedSchema,
  VoiceStopSchema,
  VoiceCancelSchema,
  VoiceDownloadModelSchema,
  GetVoiceModelDirSchema,
  SetVoiceModelDirSchema,
  type VoiceDownloadProgressPayload,
} from "@contracts/ipc";
import { log } from "@main/lib/logger.js";
import { sendToRenderer } from "@main/window.js";
import {
  listModels,
  downloadModel,
  cancelDownload,
  setSelectedModel,
  setDownloadProgressListener,
  getModelDirInfo,
  setCustomModelRoot,
  removeLocalModel,
} from "@main/voice/models.js";
import {
  setVoiceResultListener,
  startSession,
  feedPcm,
  stopSession,
  cancelSession,
  warmupRecognizer,
  resetRecognizerCache,
  dictatedRecently,
} from "@main/voice/speechRecognizer.js";

/** Wire the ASR engine's live results + model download progress into renderer
 *  pushes. Called once at registration. */
function wirePushes(): void {
  setVoiceResultListener(({ sessionId, kind, text }) => {
    sendToRenderer(IPC.VOICE_RESULT, { channel: IPC.VOICE_RESULT, sessionId, kind, text });
  });
  setDownloadProgressListener((p: VoiceDownloadProgressPayload) => {
    sendToRenderer(IPC.VOICE_DOWNLOAD_PROGRESS, { channel: IPC.VOICE_DOWNLOAD_PROGRESS, ...p });
  });
}

export function registerVoiceHandlers(ipcMain: IpcMain): void {
  wirePushes();

  // Boot-time warm-up — RECENT DICTATION USERS ONLY. The recognizer is ~300 MB
  // of resident native memory; preloading it for everyone cost every install
  // that amount for a feature most never touch (one such install logged 85
  // warm-ups and zero dictations). Everyone else loads on the first mic click
  // (non-blocking; the renderer buffers PCM meanwhile). Delayed past the boot
  // window: the ONNX load otherwise competes with first paint — observed
  // delaying ready-to-show past its 3s timeout.
  setTimeout(() => {
    let recent = false;
    try {
      recent = dictatedRecently();
    } catch {
      // DB not ready — treat as "not recent"; the first click still works.
    }
    if (recent) void warmupRecognizer();
  }, 8000);

  ipcMain.handle(IPC.VOICE_START, async (_evt, raw) => {
    const input = VoiceStartSchema.parse(raw);
    await startSession(input.sessionId, input.lang, input.engine);
  });

  ipcMain.handle(IPC.VOICE_FEED, (_evt, raw) => {
    const input = VoiceFeedSchema.parse(raw);
    // The schema accepts both wire forms; normalize once here so feedPcm (the
    // hot path, ~4×/s while listening) never re-copies an already-typed array.
    feedPcm(
      input.sessionId,
      input.pcm instanceof Float32Array ? input.pcm : Float32Array.from(input.pcm),
    );
  });

  ipcMain.handle(IPC.VOICE_STOP, (_evt, raw) => {
    const input = VoiceStopSchema.parse(raw);
    return stopSession(input.sessionId);
  });

  ipcMain.handle(IPC.VOICE_CANCEL, (_evt, raw) => {
    const input = VoiceCancelSchema.parse(raw);
    cancelSession(input.sessionId);
  });

  ipcMain.handle(IPC.VOICE_WARMUP, () => warmupRecognizer());

  // ── Model management (Settings → 语音输入) ──
  // A pure query. It runs at every boot (the composer asks it whether to show
  // the mic button), so it must NOT warm the engine — that was how the ~300 MB
  // model got preloaded for everyone. The panel warms explicitly via
  // `voice.warmup` when the user opens it.
  ipcMain.handle(IPC.VOICE_MODEL_LIST, () => listModels());

  ipcMain.handle(IPC.VOICE_DOWNLOAD_MODEL, (_evt, raw) => {
    const input = VoiceDownloadModelSchema.parse(raw);
    // Fire-and-forget: progress + final status flow through the push channel.
    // A completed download (auto-selected on first success) warms the engine.
    void downloadModel(input.modelId)
      .then(() => warmupRecognizer())
      .catch(() => {});
  });

  ipcMain.handle(IPC.VOICE_CANCEL_MODEL_DOWNLOAD, (_evt, raw) => {
    const input = VoiceDownloadModelSchema.parse(raw);
    cancelDownload(input.modelId);
  });

  ipcMain.handle(IPC.VOICE_SELECT_MODEL, (_evt, raw) => {
    const input = VoiceDownloadModelSchema.parse(raw);
    setSelectedModel(input.modelId);
    void warmupRecognizer(); // selection may have switched the engine's model
  });

  ipcMain.handle(IPC.VOICE_REMOVE_MODEL, (_evt, raw) => {
    const input = VoiceDownloadModelSchema.parse(raw);
    removeLocalModel(input.modelId);
    // The cached recognizer may have been built on the deleted files — release
    // it (native memory included) before rebuilding on what's still selected.
    resetRecognizerCache();
    void warmupRecognizer();
  });

  ipcMain.handle(IPC.VOICE_GET_MODEL_DIR, (_evt, raw) => {
    GetVoiceModelDirSchema.parse(raw);
    return getModelDirInfo();
  });

  ipcMain.handle(IPC.VOICE_SET_MODEL_DIR, (_evt, raw) => {
    const input = SetVoiceModelDirSchema.parse(raw);
    const result = setCustomModelRoot(input.modelDir);
    // The recognizer may have been built on the old root; drop it so the
    // next start rebuilds against whatever's at the new location.
    resetRecognizerCache();
    void warmupRecognizer();
    return result;
  });

  log.info("[voice] handlers registered");
}
