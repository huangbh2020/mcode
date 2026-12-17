/**
 * Pure slot-sanitization helper for same-provider & cross-provider session
 * forking. Zero Electron/SQLite dependencies so headless smoke tests can
 * verify every provider combination directly.
 */
import type { ForkSessionInput } from "@contracts/ipc";
import type { ProviderCapabilities } from "@contracts/provider";
import type { EffortLevel, PermissionMode } from "@contracts/runtime";
import type { Session } from "@contracts/session";

export interface TargetProviderSpec {
  id: string;
  capabilities: ProviderCapabilities;
}

export interface SanitizedForkSettings {
  providerId: string;
  isCrossProvider: boolean;
  model: string;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  customModelId: string | null;
  antigravityAccountId: string | null;
  envMode: "local" | "worktree";
  wtStyle: "detached" | "branch" | null;
  worktreePath: string | null;
}

function coerceEffort(
  candidate: string | undefined,
  capabilities: ProviderCapabilities,
): EffortLevel {
  const levels = capabilities.thinkingLevels;
  if (!levels || levels.length === 0) {
    return "default";
  }
  const values = new Set(levels.map((l) => l.value));
  if (candidate && values.has(candidate)) {
    return candidate as EffortLevel;
  }
  if (values.has("default")) return "default";
  if (values.has("medium")) return "medium";
  return (levels[0]?.value ?? "default") as EffortLevel;
}

function coercePermissionMode(
  candidate: string | undefined,
  capabilities: ProviderCapabilities,
): PermissionMode {
  const modes = capabilities.permissionModes;
  if (!modes || modes.length === 0) {
    return "default";
  }
  const values = new Set(modes.map((m) => m.value));
  if (candidate && values.has(candidate)) {
    return candidate as PermissionMode;
  }
  if (values.has("default")) return "default";
  return (modes[0]?.value ?? "default") as PermissionMode;
}

/**
 * Compute valid initial settings for a forked session, preventing cross-provider
 * slot leakage (e.g. a Claude custom-endpoint id or `plan` permission mode
 * leaking into Codex / Antigravity / Pi).
 */
export function sanitizeForkedSessionSettings(params: {
  source: Pick<
    Session,
    | "providerId"
    | "model"
    | "effort"
    | "permissionMode"
    | "customModelId"
    | "antigravityAccountId"
    | "envMode"
    | "wtStyle"
    | "worktreePath"
  >;
  targetProvider: TargetProviderSpec;
  input: Pick<
    ForkSessionInput,
    | "kind"
    | "useWorktree"
    | "inheritWorktree"
    | "model"
    | "effort"
    | "permissionMode"
    | "customModelId"
    | "antigravityAccountId"
  >;
}): SanitizedForkSettings {
  const { source, targetProvider, input } = params;
  const isSide = input.kind === "side";
  const isCrossProvider = targetProvider.id !== source.providerId;

  const model = isCrossProvider
    ? input.model?.trim() || "default"
    : input.model?.trim() || source.model;

  const supportsCustom = Boolean(targetProvider.capabilities.supportsCustomEndpoint);
  const customModelId = supportsCustom
    ? isCrossProvider
      ? (input.customModelId ?? null)
      : input.customModelId !== undefined
        ? input.customModelId
        : (source.customModelId ?? null)
    : null;

  const antigravityAccountId =
    targetProvider.id === "antigravity-acp"
      ? isCrossProvider
        ? (input.antigravityAccountId ?? null)
        : input.antigravityAccountId !== undefined
          ? input.antigravityAccountId
          : (source.antigravityAccountId ?? null)
      : null;

  const effort = coerceEffort(
    isCrossProvider ? (input.effort ?? source.effort) : (input.effort ?? source.effort),
    targetProvider.capabilities,
  );
  const permissionMode = coercePermissionMode(
    isCrossProvider
      ? (input.permissionMode ?? source.permissionMode)
      : (input.permissionMode ?? source.permissionMode),
    targetProvider.capabilities,
  );

  let envMode: "local" | "worktree";
  let wtStyle: "detached" | "branch" | null;
  let worktreePath: string | null;

  if (isSide) {
    envMode = source.envMode ?? "local";
    wtStyle = source.wtStyle ?? null;
    worktreePath = source.worktreePath ?? null;
  } else if (input.useWorktree) {
    envMode = "worktree";
    wtStyle = source.wtStyle ?? "detached";
    worktreePath = null;
  } else if (input.inheritWorktree && source.worktreePath) {
    envMode = "worktree";
    wtStyle = source.wtStyle ?? null;
    worktreePath = source.worktreePath;
  } else {
    envMode = "local";
    wtStyle = null;
    worktreePath = null;
  }

  return {
    providerId: targetProvider.id,
    isCrossProvider,
    model,
    effort,
    permissionMode,
    customModelId,
    antigravityAccountId,
    envMode,
    wtStyle,
    worktreePath,
  };
}
