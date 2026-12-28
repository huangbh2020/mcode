/**
 * Shared renderer hook for resolving a Bot Worker's human-readable engine + model label.
 *
 * Looks up (in order):
 *  1. Server-resolved `modelLabel` (if already computed in main)
 *  2. Raw `model` id (from card, session row, or live `contextSnapshot.model`)
 *     mapped through Antigravity / Codex / Pi / OpenCode / Provider builtin /
 *     Custom model catalogs, falling back to `modelDisplayName()`.
 */
import { useMemo } from "react";
import { modelDisplayName } from "@renderer/lib/modelAvatar.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";

const EMPTY_AGY_MODELS: ReturnType<typeof useSessionStore.getState>["antigravityModelsByAccount"] = {};
const EMPTY_CODEX_MODELS: ReturnType<typeof useSessionStore.getState>["codexAvailableModels"] = [];
const EMPTY_PI_MODELS: ReturnType<typeof useSessionStore.getState>["piAvailableModels"] = [];
const EMPTY_OPENCODE_MODELS: ReturnType<typeof useSessionStore.getState>["opencodeAvailableModels"] = [];
const EMPTY_CUSTOM_MODELS: ReturnType<typeof useSessionStore.getState>["customModels"] = [];

export function useWorkerEngineLabel(args: {
  workerSessionId?: string;
  providerId?: string | null;
  providerName?: string | null;
  model?: string | null;
  modelLabel?: string | null;
  customModelId?: string | null;
  antigravityAccountId?: string | null;
}): { providerLabel: string | null; modelLabel: string | null; combined: string | null } {
  const hasExplicitModelLabel = Boolean(
    args.modelLabel && args.modelLabel.trim() && args.modelLabel !== "default",
  );
  const needProviderLookup = !args.providerName || !hasExplicitModelLabel;
  const provider = useSessionStore((s) =>
    needProviderLookup && args.providerId
      ? s.providers.find((p) => p.id === args.providerId)
      : undefined,
  );
  // Only subscribe to the single catalog that matches `args.providerId`, and
  // skip all catalog subscriptions when `modelLabel` is already resolved.
  const antigravityModelsByAccount = useSessionStore((s) =>
    !hasExplicitModelLabel && args.providerId === "antigravity-acp"
      ? s.antigravityModelsByAccount
      : EMPTY_AGY_MODELS,
  );
  const codexAvailableModels = useSessionStore((s) =>
    !hasExplicitModelLabel && args.providerId === "codex-sdk"
      ? s.codexAvailableModels
      : EMPTY_CODEX_MODELS,
  );
  const piAvailableModels = useSessionStore((s) =>
    !hasExplicitModelLabel && args.providerId === "pi-sdk"
      ? s.piAvailableModels
      : EMPTY_PI_MODELS,
  );
  const opencodeAvailableModels = useSessionStore((s) =>
    !hasExplicitModelLabel && args.providerId === "opencode-sdk"
      ? s.opencodeAvailableModels
      : EMPTY_OPENCODE_MODELS,
  );
  const customModels = useSessionStore((s) =>
    !hasExplicitModelLabel && args.customModelId ? s.customModels : EMPTY_CUSTOM_MODELS,
  );
  const liveSnapshotModel = useSessionStore((s) =>
    !hasExplicitModelLabel && args.workerSessionId
      ? s.contextSnapshotBySession[args.workerSessionId]?.model
      : undefined,
  );

  return useMemo(() => {
    const providerLabel = args.providerName || provider?.displayName || args.providerId || null;

    if (hasExplicitModelLabel && args.modelLabel) {
      const m = args.modelLabel.trim();
      return {
        providerLabel,
        modelLabel: m,
        combined: providerLabel ? `${providerLabel} · ${m}` : m,
      };
    }

    const rawModel =
      (args.model && args.model !== "default" && args.model !== "__claude_cli_default__"
        ? args.model
        : null) ??
      (liveSnapshotModel && liveSnapshotModel !== "default" ? liveSnapshotModel : null) ??
      (args.customModelId
        ? customModels
            .find((c) => c.id === args.customModelId)
            ?.models.find((m) => m.id.trim())?.id ?? null
        : null);

    let resolvedModel: string | null = null;
    if (rawModel) {
      const lower = rawModel.toLowerCase();

      if (args.providerId === "antigravity-acp") {
        const accountModels = args.antigravityAccountId
          ? (antigravityModelsByAccount[args.antigravityAccountId]?.models ?? [])
          : Object.values(antigravityModelsByAccount).flatMap((entry) => entry.models);
        const exact = accountModels.find((m) => m.id.toLowerCase() === lower);
        const byPrefix =
          exact ?? accountModels.find((m) => lower.startsWith(`${m.id.toLowerCase()}-`));
        resolvedModel = byPrefix?.label ?? modelDisplayName(rawModel);
      } else if (args.providerId === "codex-sdk") {
        const hit =
          codexAvailableModels.find((m) => m.id.toLowerCase() === lower) ??
          provider?.capabilities.builtinModels?.find((m) => m.id.toLowerCase() === lower);
        resolvedModel = hit?.label ?? modelDisplayName(rawModel);
      } else if (args.providerId === "pi-sdk") {
        const hit =
          piAvailableModels.find((m) => m.id.toLowerCase() === lower) ??
          provider?.capabilities.builtinModels?.find((m) => m.id.toLowerCase() === lower);
        resolvedModel = hit?.label ?? modelDisplayName(rawModel);
      } else if (args.providerId === "opencode-sdk") {
        const hit =
          opencodeAvailableModels.find((m) => m.id.toLowerCase() === lower) ??
          provider?.capabilities.builtinModels?.find((m) => m.id.toLowerCase() === lower);
        resolvedModel = hit?.label ?? modelDisplayName(rawModel);
      } else {
        const hit = provider?.capabilities.builtinModels?.find(
          (m) => m.id.toLowerCase() === lower,
        );
        resolvedModel = hit?.label ?? modelDisplayName(rawModel);
      }
    }

    const combined =
      providerLabel && resolvedModel
        ? `${providerLabel} · ${resolvedModel}`
        : providerLabel ?? resolvedModel;

    return {
      providerLabel,
      modelLabel: resolvedModel,
      combined,
    };
  }, [
    args.providerId,
    args.providerName,
    args.model,
    args.modelLabel,
    args.customModelId,
    args.antigravityAccountId,
    hasExplicitModelLabel,
    provider,
    antigravityModelsByAccount,
    codexAvailableModels,
    piAvailableModels,
    opencodeAvailableModels,
    customModels,
    liveSnapshotModel,
  ]);
}
