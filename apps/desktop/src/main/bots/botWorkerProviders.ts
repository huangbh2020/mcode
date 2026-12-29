/**
 * Cross-engine Worker provider discovery & selection for Bot coordinators.
 *
 * Mirrors Orca's coordinator worker-selection model:
 *  - Exposes local usable providers (and their builtin models / effort levels)
 *    to Bot coordinators so they can inherit their own engine by default or
 *    dispatch a different engine when the owner requests one (e.g. Claude Bot
 *    dispatching a Codex Worker for code review).
 *  - Validates requested `providerId` (supporting friendly aliases like
 *    "codex" / "claude" / "agy") and fails fast with a helpful list of usable
 *    engines instead of silently falling back to an unrelated backend.
 *  - Strictly isolates cross-provider launch fields (`customModelId`,
 *    `antigravityAccountId`, foreign `model`/`effort`) so a Claude custom
 *    endpoint never leaks into a Codex/Pi/OpenCode/Antigravity worker.
 *
 * Pure resolution helpers have zero Electron/DB dependencies so they can be
 * tested headlessly in `scripts/bots-smoke`.
 */
import type { Bot } from "@contracts/bot";

export interface BotWorkerModelOption {
  id: string;
  label: string;
  hint?: string;
}

export interface BotWorkerProviderInfo {
  id: string;
  displayName: string;
  usable: boolean;
  reason?: "not-installed" | "too-old";
  builtinModels: BotWorkerModelOption[];
  thinkingLevels: string[];
}

export interface WorkerProviderSelectionInput {
  requestedProvider?: string | null;
  requestedModel?: string | null;
  requestedEffort?: string | null;
  bot: Pick<
    Bot,
    "providerId" | "model" | "effort" | "customModelId" | "antigravityAccountId" | "permissionMode"
  >;
  availableProviders: readonly BotWorkerProviderInfo[];
}

export interface ResolvedWorkerLaunch {
  providerId: string;
  providerName: string;
  model: string;
  effort: string;
  customModelId: string | null;
  antigravityAccountId: string | null;
  permissionMode: string;
}

const PROVIDER_ALIASES: Record<string, string> = {
  claude: "claude-sdk",
  "claude-code": "claude-sdk",
  "claude-cli": "claude-sdk",
  "claude-sdk": "claude-sdk",
  codex: "codex-sdk",
  "codex-cli": "codex-sdk",
  "codex-sdk": "codex-sdk",
  pi: "pi-sdk",
  "pi-cli": "pi-sdk",
  "pi-sdk": "pi-sdk",
  opencode: "opencode-sdk",
  "open-code": "opencode-sdk",
  "opencode-sdk": "opencode-sdk",
  antigravity: "antigravity-acp",
  agy: "antigravity-acp",
  "antigravity-acp": "antigravity-acp",
};

export function normalizeProviderAlias(raw: string): string {
  const key = raw.trim().toLowerCase();
  return PROVIDER_ALIASES[key] ?? key;
}

function formatUsableList(providers: readonly BotWorkerProviderInfo[]): string {
  const usable = providers.filter((p) => p.usable);
  if (usable.length === 0) return "none";
  return usable.map((p) => `${p.id} (${p.displayName})`).join(", ");
}

/** Resolve and validate the target provider + launch fields for a Bot worker.
 *  Throws a descriptive error (listing usable engines) when an explicitly
 *  requested engine is unknown or not installed/usable locally. */
export function resolveWorkerProviderSelection(
  input: WorkerProviderSelectionInput,
): ResolvedWorkerLaunch {
  const { bot, availableProviders } = input;
  const reqProviderRaw = input.requestedProvider?.trim() || "";
  const reqModelRaw = input.requestedModel?.trim() || "";
  const reqEffortRaw = input.requestedEffort?.trim() || "";

  let chosen: BotWorkerProviderInfo | undefined;
  if (reqProviderRaw) {
    const normalized = normalizeProviderAlias(reqProviderRaw);
    chosen =
      availableProviders.find((p) => p.id.toLowerCase() === normalized) ??
      availableProviders.find((p) => p.displayName.toLowerCase() === reqProviderRaw.toLowerCase());

    if (!chosen) {
      throw new Error(
        `Unknown worker provider "${reqProviderRaw}". Usable providers on this machine: ${formatUsableList(availableProviders)}.`,
      );
    }
    if (!chosen.usable) {
      const why =
        chosen.reason === "too-old"
          ? "CLI version is too old"
          : "CLI is not installed on this machine";
      throw new Error(
        `Worker provider "${chosen.id}" (${chosen.displayName}) is unavailable (${why}). Usable providers: ${formatUsableList(availableProviders)}.`,
      );
    }
  } else {
    chosen = availableProviders.find((p) => p.id === bot.providerId);
    if (chosen && !chosen.usable) {
      const why =
        chosen.reason === "too-old"
          ? "CLI version is too old"
          : "CLI is not installed on this machine";
      throw new Error(
        `Bot's default provider "${chosen.id}" (${chosen.displayName}) is unavailable (${why}). Pass an explicit providerId from usable providers: ${formatUsableList(availableProviders)}.`,
      );
    }
  }

  const providerId = chosen?.id ?? bot.providerId;
  const providerName = chosen?.displayName ?? providerId;
  const sameProvider = providerId === bot.providerId;

  if (sameProvider) {
    return {
      providerId,
      providerName,
      model: reqModelRaw || bot.model || "default",
      effort: reqEffortRaw || bot.effort || "default",
      customModelId: bot.customModelId,
      antigravityAccountId: bot.antigravityAccountId,
      permissionMode: bot.permissionMode,
    };
  }

  // Cross-provider dispatch: never leak the Bot's own customModelId,
  // antigravityAccountId, or provider-specific model/effort onto a different backend.
  let effort = "default";
  if (reqEffortRaw) {
    if (
      !chosen ||
      chosen.thinkingLevels.length === 0 ||
      chosen.thinkingLevels.includes(reqEffortRaw) ||
      reqEffortRaw === "default"
    ) {
      effort = reqEffortRaw;
    }
  }

  return {
    providerId,
    providerName,
    model: reqModelRaw || "default",
    effort,
    customModelId: null,
    antigravityAccountId: null,
    permissionMode: bot.permissionMode,
  };
}

/** Strip `<supplier>/` prefix and `[1m]`-style suffix to get a compact readable model name. */
export function formatCompactModelName(model: string | null | undefined): string | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  if (!trimmed || trimmed === "default" || trimmed === "__claude_cli_default__") return undefined;
  const cleaned = (trimmed.split("/").pop() ?? trimmed).replace(/\[[^\]]*\]/g, "").trim();
  return cleaned || undefined;
}

/** Resolve a concrete model ID and human-readable label for a Worker session
 *  using non-invasive local caches (never spawns external CLIs). */
export async function resolveWorkerModelDisplay(args: {
  providerId: string;
  model?: string | null;
  customModelId?: string | null;
  antigravityAccountId?: string | null;
}): Promise<{ model: string; modelLabel?: string }> {
  let effectiveModel = args.model?.trim() || "default";

  try {
    if (args.providerId === "antigravity-acp") {
      const { getCachedAntigravityModels } = await import(
        "@main/providers/antigravity-acp/antigravityModels.js"
      );
      const cached = getCachedAntigravityModels(args.antigravityAccountId ?? undefined);
      if (effectiveModel && effectiveModel !== "default") {
        const lower = effectiveModel.toLowerCase();
        const exact = cached.find((m) => m.id.toLowerCase() === lower);
        if (exact) return { model: effectiveModel, modelLabel: exact.label };
        // Folded wire IDs look like `<family>-<effort>` (e.g. `gemini-3-pro-high`).
        const byPrefix = cached.find((m) => lower.startsWith(`${m.id.toLowerCase()}-`));
        if (byPrefix) return { model: effectiveModel, modelLabel: byPrefix.label };
        return { model: effectiveModel, modelLabel: formatCompactModelName(effectiveModel) };
      }
      return { model: "default" };
    }

    if (args.providerId === "claude-sdk") {
      const { CLAUDE_CLI_CONFIG_ID, CLAUDE_CLI_DEFAULT_MODEL } = await import(
        "@contracts/customModel"
      );
      if (
        (effectiveModel === "default" || effectiveModel === CLAUDE_CLI_DEFAULT_MODEL) &&
        args.customModelId
      ) {
        if (args.customModelId === CLAUDE_CLI_CONFIG_ID) {
          const { detectClaudeCliModelConfig } = await import("@main/lib/claudeCliModels.js");
          const cliCfg = detectClaudeCliModelConfig();
          const activeCliModel = cliCfg?.models.find(
            (m) => m.id.trim() && m.id !== CLAUDE_CLI_DEFAULT_MODEL,
          );
          if (activeCliModel) {
            effectiveModel = activeCliModel.id;
            return {
              model: effectiveModel,
              modelLabel: activeCliModel.displayName || formatCompactModelName(effectiveModel),
            };
          }
        } else {
          const { CustomModelStore } = await import("@main/lib/secretStore.js");
          const resolved = CustomModelStore.resolveApiConfig(args.customModelId, undefined);
          if (resolved?.selectedModel) {
            effectiveModel = resolved.selectedModel;
            const entry = resolved.models.find((m) => m.id === effectiveModel);
            return {
              model: effectiveModel,
              modelLabel: entry?.displayName || formatCompactModelName(effectiveModel),
            };
          }
        }
      }
    }

    const { providerRegistry } = await import("@main/providers/registry.js");
    const provider = providerRegistry.get(args.providerId);
    if (effectiveModel && effectiveModel !== "default") {
      const builtin = provider?.capabilities.builtinModels?.find(
        (m) => m.id.toLowerCase() === effectiveModel.toLowerCase(),
      );
      return {
        model: effectiveModel,
        modelLabel: builtin?.label ?? formatCompactModelName(effectiveModel),
      };
    }
  } catch {
    // Non-fatal: fall back to compact raw model name.
  }

  return {
    model: effectiveModel,
    ...(formatCompactModelName(effectiveModel)
      ? { modelLabel: formatCompactModelName(effectiveModel) }
      : {}),
  };
}

const WORKER_PROVIDERS_CACHE_TTL_MS = 10 * 60_000;
let cachedProviders: { at: number; value: BotWorkerProviderInfo[] } | null = null;
let pendingProbe: Promise<BotWorkerProviderInfo[]> | null = null;

/** Clear the cached provider probe snapshot (e.g. after CLI install/uninstall). */
export function invalidateWorkerProvidersCache(): void {
  cachedProviders = null;
}

/** Probe all registered Mcode providers using their existing cached async CLI
 *  probes (10-minute TTL) with in-flight deduplication and stale-while-revalidate
 *  semantics:
 *  - Fresh cache hit → returns immediately (0 I/O).
 *  - Stale cache hit → returns the last known snapshot immediately and kicks off
 *    a deduplicated background refresh so Bot wakeups never block on 5 concurrent
 *    CLI `--version` spawns and never suffer transient `fingerprint` jitter.
 *  - Cold start (or `force: true`) → awaits the live probe. */
export function probeWorkerProviders(opts?: { force?: boolean }): Promise<BotWorkerProviderInfo[]> {
  const force = opts?.force === true;
  if (!force && cachedProviders) {
    if (Date.now() - cachedProviders.at < WORKER_PROVIDERS_CACHE_TTL_MS) {
      return Promise.resolve(cachedProviders.value);
    }
    // Stale: refresh in background without blocking the active Bot turn/wakeup.
    if (!pendingProbe) {
      const bg = probeWorkerProvidersUncached()
        .then((res) => {
          cachedProviders = { at: Date.now(), value: res };
          return res;
        })
        .catch(() => cachedProviders?.value ?? [])
        .finally(() => {
          if (pendingProbe === bg) pendingProbe = null;
        });
      pendingProbe = bg;
    }
    return Promise.resolve(cachedProviders.value);
  }
  if (pendingProbe) return pendingProbe;
  const task = probeWorkerProvidersUncached()
    .then((res) => {
      cachedProviders = { at: Date.now(), value: res };
      return res;
    })
    .finally(() => {
      if (pendingProbe === task) pendingProbe = null;
    });
  pendingProbe = task;
  return task;
}

async function probeWorkerProvidersUncached(): Promise<BotWorkerProviderInfo[]> {
  const [
    { providerRegistry },
    { awaitShellPathReady },
    claudeExec,
    { getPiCliStatus },
    { getCodexCliStatus },
    { resolveOpenCodeCliPathAsync },
    agyExec,
  ] = await Promise.all([
    import("@main/providers/registry.js"),
    import("@main/lib/shellPath.js"),
    import("@main/lib/claudeExecutable.js"),
    import("@main/lib/piExecutable.js"),
    import("@main/lib/codexExecutable.js"),
    import("@main/providers/opencode-sdk/opencodeBinaryResolve.js"),
    import("@main/lib/antigravityExecutable.js"),
  ]);

  await awaitShellPathReady();

  const providers = providerRegistry.list();
  return Promise.all(
    providers.map(async (p): Promise<BotWorkerProviderInfo> => {
      const builtinModels = (p.capabilities.builtinModels ?? []).map((m) => ({
        id: m.id,
        label: m.label,
        ...(m.hint ? { hint: m.hint } : {}),
      }));
      const thinkingLevels = (p.capabilities.thinkingLevels ?? []).map((t) => t.value);

      let usable = true;
      let reason: "not-installed" | "too-old" | undefined;

      try {
        if (p.id === "claude-sdk") {
          const exe = await claudeExec.resolveClaudeExecutableAsync();
          if (!exe) {
            usable = false;
            reason = "not-installed";
          } else {
            const ver = await claudeExec.probeClaudeCliVersion(exe, 5_000, false).catch(() => null);
            if (ver !== null && claudeExec.compareVersions(ver, claudeExec.MIN_CLAUDE_CLI_VERSION) < 0) {
              usable = false;
              reason = "too-old";
            }
          }
        } else if (p.id === "pi-sdk") {
          const st = await getPiCliStatus(false);
          usable = st.usable;
          reason = st.reason;
        } else if (p.id === "codex-sdk") {
          const st = await getCodexCliStatus(false);
          usable = st.usable;
          reason = st.reason;
        } else if (p.id === "opencode-sdk") {
          const path = await resolveOpenCodeCliPathAsync(false);
          if (!path) {
            usable = false;
            reason = "not-installed";
          }
        } else if (p.id === "antigravity-acp") {
          const exe = await agyExec.resolveAntigravityExecutableAsync();
          if (!exe) {
            usable = false;
            reason = "not-installed";
          } else {
            const ver = await agyExec.probeAntigravityCliVersion(exe, 5_000, false).catch(() => null);
            if (ver !== null && claudeExec.compareVersions(ver, agyExec.MIN_ANTIGRAVITY_CLI_VERSION) < 0) {
              usable = false;
              reason = "too-old";
            }
          }
        }
      } catch {
        // Keep conservative fallback if a probe fails unexpectedly.
        usable = false;
        reason = "not-installed";
      }

      return {
        id: p.id,
        displayName: p.displayName,
        usable,
        ...(reason ? { reason } : {}),
        builtinModels,
        thinkingLevels,
      };
    }),
  );
}
