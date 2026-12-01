/**
 * esbuild-alias stub for `@main/voice/models.js` — the real module resolves
 * the model root through electron's `app.getPath("userData")` and scans the
 * disk for downloaded models. The smoke drives the recognizer's LIFECYCLE
 * (lazy build / shared in-flight build / release / re-build), so it needs
 * only the pure lookups the recognizer calls.
 */
export type Arch = "sense-voice" | "transducer";

/** Model id the stub pretends is selected. */
export let selected = "";
/** How many times the (fake) engine was actually built. */
export const buildCounter = { offline: 0, online: 0 };

export function setSelectedModelForTest(id: string): void {
  selected = id;
}

export function selectedModelId(): string {
  return selected;
}

export function modelArchitecture(modelId: string): Arch {
  return modelId.startsWith("sense") ? "sense-voice" : "transducer";
}

export function requireModelDir(modelId: string): string {
  if (!modelId) throw new Error("未知模型: ");
  return `/fake/models/${modelId}`;
}

export function senseVoiceFilesFor(_modelId: string): { tokens: string; model: string } {
  return { tokens: "tokens.txt", model: "model.int8.onnx" };
}

export function transducerFilesFor(_modelId: string): {
  tokens: string;
  encoder: string;
  decoder: string;
  joiner: string;
} {
  return {
    tokens: "tokens.txt",
    encoder: "encoder.onnx",
    decoder: "decoder.onnx",
    joiner: "joiner.onnx",
  };
}
