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

export function useWorkerEngineLabel(args: {
  workerSessionId?: string;
  providerId?: string | null;
  providerName?: string | null;
  model?: string | null;
  modelLabel?: string | null;
  customModelId?: string | null;
  antigravityAccountId?: string | null;
}): { providerLabel: string | null; modelLabel: string | null; combined: string | null } {
  const providers = useSessionStore((s) => s.providers);
  const antigravityModelsByAccount = useSessionStore((s) => s.antigravityModelsByAccount);
  const codexAvailableModels = useSessionStore((s) => s.codexAvailableModels);
  const piAvailableModels = useSessionStore((s) => s.piAvailableModels);
  const opencodeAvailableModels = useSessionStore((s) => s.opencodeAvailableModels);
  const customModels = useSessionStore((s) => s.customModels);
  const liveSnapshotModel = useSessionStore((s) =>
    args.workerSessionId ? s.contextSnapshotBySession[args.workerSessionId]?.model : undefined,
  );

  return useMemo(() => {
    const provider = args.providerId
      ? providers.find((p) => p.id === args.providerId)
      : undefined;
    const providerLabel = args.providerName || provider?.displayName || args.providerId || null;

    if (args.modelLabel && args.modelLabel.trim() && args.modelLabel !== "default") {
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
    providers,
    antigravityModelsByAccount,
    codexAvailableModels,
    piAvailableModels,
    opencodeAvailableModels,
    customModels,
    liveSnapshotModel,
  ]);
}
