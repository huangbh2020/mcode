/**
 * Shared provider icon tile with optional status corner dot for Bot Worker
 * surfaces (`BotWorkerCard` and `TurnReplyQuoteBar`).
 *
 * Implements Scheme B (refined single-line fusion): uses Mcode's authentic
 * brand marks from `lib/providerIcon.tsx` inside a subtle tinted rounded square
 * so users can recognize Claude / Codex / Pi / Antigravity / OpenCode at a
 * glance without bulky text pills.
 */
import { memo } from "react";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertTriangle,
  IconCheck,
  IconLoader2,
  IconPlayerStop,
  IconShieldLock,
} from "@renderer/lib/icons.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";

export type WorkerBadgeStatus =
  | "running"
  | "awaiting"
  | "completed"
  | "failed"
  | "interrupted";

const PROVIDER_TILE_BG: Record<string, string> = {
  "claude-sdk": "bg-[#D97757]/[0.13] border-[#D97757]/[0.28]",
  "codex-sdk": "bg-[#10A37F]/[0.12] border-[#10A37F]/[0.26]",
  "pi-sdk": "bg-[#A78BFA]/[0.14] border-[#A78BFA]/[0.28]",
  antigravity: "bg-[#3186FF]/[0.12] border-[#3186FF]/[0.26]",
  "antigravity-acp": "bg-[#3186FF]/[0.12] border-[#3186FF]/[0.26]",
  opencode: "bg-[#9CA3AF]/[0.12] border-[#9CA3AF]/[0.28]",
  "opencode-sdk": "bg-[#9CA3AF]/[0.12] border-[#9CA3AF]/[0.28]",
};

const KNOWN_PROVIDER_LABEL_TO_ID: Record<string, string> = {
  claude: "claude-sdk",
  "claude code": "claude-sdk",
  codex: "codex-sdk",
  openai: "codex-sdk",
  pi: "pi-sdk",
  antigravity: "antigravity-acp",
  opencode: "opencode-sdk",
};

/**
 * Resolve a provider id even for historical persisted quotes that only stored
 * `providerName` (before `providerId` was added to `TurnReplyQuote`).
 */
export function resolveWorkerProviderId(
  providerId: string | null | undefined,
  providerName: string | null | undefined,
  providers?: ReadonlyArray<{ id: string; displayName: string }>,
): string | null {
  if (providerId && providerId.trim()) return providerId.trim();
  const name = providerName?.trim();
  if (!name) return null;
  const lower = name.toLowerCase();
  const byList = providers?.find(
    (p) => p.id.toLowerCase() === lower || p.displayName.toLowerCase() === lower,
  );
  if (byList) return byList.id;
  if (KNOWN_PROVIDER_LABEL_TO_ID[lower]) return KNOWN_PROVIDER_LABEL_TO_ID[lower];
  for (const [key, id] of Object.entries(KNOWN_PROVIDER_LABEL_TO_ID)) {
    if (lower.includes(key)) return id;
  }
  return null;
}

const STATUS_CORNER_BG: Record<WorkerBadgeStatus, string> = {
  completed: "bg-emerald-500 text-white",
  running: "bg-accent text-white",
  awaiting: "bg-amber-500 text-stone-950",
  failed: "bg-rose-500 text-white",
  interrupted: "bg-content-subtle text-surface",
};

export const WorkerProviderBadge = memo(function WorkerProviderBadge({
  providerId,
  providerName,
  providers,
  status,
  size = 24,
  iconSize = 13,
  title,
  ringClassName = "border-surface-card",
  className,
}: {
  providerId?: string | null;
  providerName?: string | null;
  providers?: ReadonlyArray<{ id: string; displayName: string }>;
  status?: WorkerBadgeStatus | null;
  size?: number;
  iconSize?: number;
  title?: string;
  /** Border class used as the cutout ring around the bottom-right status dot. */
  ringClassName?: string;
  className?: string;
}) {
  const resolvedId = resolveWorkerProviderId(providerId, providerName, providers);
  const meta = getProviderIcon(resolvedId);
  const ProviderIcon = meta.Icon;
  const tileBg = (resolvedId && PROVIDER_TILE_BG[resolvedId]) || "bg-surface-card-well border-edge/55";
  const radius = Math.max(5, Math.round(size * 0.28));
  const cornerSize = Math.max(10, Math.round(size * 0.46));
  const cornerIconSize = Math.max(6, Math.round(cornerSize * 0.62));

  return (
    <span
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center border",
        tileBg,
        className,
      )}
      style={{ width: size, height: size, borderRadius: radius }}
      title={title ?? (meta.label || providerName || undefined)}
    >
      <ProviderIcon size={iconSize} className={cn("shrink-0", meta.color)} />
      {status && (
        <span
          aria-hidden
          className={cn(
            "absolute -bottom-[3px] -right-[3px] inline-flex items-center justify-center rounded-full border-[1.5px] shadow-sm",
            ringClassName,
            STATUS_CORNER_BG[status],
            status === "awaiting" && "animate-pulse",
          )}
          style={{ width: cornerSize, height: cornerSize }}
        >
          {status === "completed" ? (
            <IconCheck size={cornerIconSize} stroke={3} />
          ) : status === "running" ? (
            <IconLoader2 size={cornerIconSize} stroke={2.6} className="animate-spin" />
          ) : status === "awaiting" ? (
            <IconShieldLock size={cornerIconSize} stroke={2.4} />
          ) : status === "failed" ? (
            <IconAlertTriangle size={cornerIconSize} stroke={2.6} />
          ) : (
            <IconPlayerStop size={Math.max(5, cornerIconSize - 1)} />
          )}
        </span>
      )}
    </span>
  );
});
