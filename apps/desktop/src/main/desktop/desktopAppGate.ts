/**
 * App-level approval gate for agent-initiated desktop control (`mcode-desktop`).
 *
 * Mirrors `main/browser/domainGate.ts` 1:1:
 * - Read-only desktop tools never hit this gate (auto-allowed outside plan mode).
 * - High-risk actions (`kill_app`, destructive hotkeys) or actions with no
 *   identifiable target app always prompt once (never granted into the App
 *   allowlist, and `desktopApp` is omitted from the card so the user cannot
 *   accidentally blanket-approve them).
 * - Mutating actions targeting an identified app check
 *   `sessionTrustedApps ∪ globalTrustedApps`; on a miss they raise an approval
 *   card with `desktopApp: appName`, letting the user grant once, for this
 *   session, or globally.
 * - `bypassPermissions` / `dontAsk` skip the prompt (same semantics as
 *   domainGate); `plan` mode always prompts.
 */
import { randomUUID } from "node:crypto";
import type { ApprovalRequest, ProviderApprovalDecision } from "@contracts/provider";
import type { PermissionMode } from "@contracts/runtime";
import { DESKTOP_TRUSTED_APPS_SETTING_KEY } from "@contracts/ipc";
import { log } from "@main/lib/logger.js";
import { SettingRepo } from "@main/store/repositories.js";
import {
  isForegroundTakeoverAction,
  normalizeDesktopAppName,
  type DesktopToolRisk,
  type ResolvedDesktopTarget,
} from "./desktopToolPolicy.js";

const sessionTrustedApps = new Map<string, Set<string>>();
let globalTrustedApps = new Set<string>();
let globalTrustedAppsLoaded = false;

function ensureGlobalLoaded(): void {
  if (globalTrustedAppsLoaded) return;
  try {
    const raw = SettingRepo.get(DESKTOP_TRUSTED_APPS_SETTING_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        globalTrustedApps = new Set(
          parsed
            .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
            .map((x) => normalizeDesktopAppName(x))
            .filter((x) => x.length > 0),
        );
      }
    }
    globalTrustedAppsLoaded = true;
  } catch {
    /* DB not ready yet — retry on next call */
  }
}

function persistGlobalTrustedApps(): void {
  try {
    SettingRepo.set(
      DESKTOP_TRUSTED_APPS_SETTING_KEY,
      JSON.stringify([...globalTrustedApps].sort()),
    );
  } catch (err) {
    log.warn(`desktopAppGate: failed to persist trusted apps: ${(err as Error).message}`);
  }
}

export function isDesktopAppTrusted(sessionId: string, appName: string): boolean {
  const norm = normalizeDesktopAppName(appName);
  if (!norm) return false;
  if (sessionTrustedApps.get(sessionId)?.has(norm)) return true;
  ensureGlobalLoaded();
  return globalTrustedApps.has(norm);
}

export function grantDesktopApp(
  sessionId: string,
  appName: string,
  scope: "session" | "global",
): void {
  const norm = normalizeDesktopAppName(appName);
  if (!norm) return;
  let set = sessionTrustedApps.get(sessionId);
  if (!set) {
    set = new Set();
    sessionTrustedApps.set(sessionId, set);
  }
  set.add(norm);
  if (scope === "global") {
    ensureGlobalLoaded();
    globalTrustedApps.add(norm);
    persistGlobalTrustedApps();
  }
}

export function clearSessionDesktopApps(sessionId: string): void {
  sessionTrustedApps.delete(sessionId);
}

export function listGlobalTrustedDesktopApps(): string[] {
  ensureGlobalLoaded();
  return [...globalTrustedApps].sort();
}

export function saveGlobalTrustedDesktopApps(apps: string[]): string[] {
  ensureGlobalLoaded();
  const next = new Set<string>();
  for (const a of apps) {
    const norm = normalizeDesktopAppName(a);
    if (norm) next.add(norm);
  }
  globalTrustedApps = next;
  persistGlobalTrustedApps();
  return [...globalTrustedApps].sort();
}

export interface GateDesktopActionParams {
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  risk: DesktopToolRisk;
  target: ResolvedDesktopTarget;
  mode: PermissionMode | undefined;
  requestApproval?: (req: ApprovalRequest) => Promise<ProviderApprovalDecision>;
}

/**
 * Evaluate whether a desktop tool invocation is permitted, prompting the user
 * via `requestApproval` when needed.
 */
export async function gateDesktopAction(
  params: GateDesktopActionParams,
): Promise<{ allow: boolean; reason?: string }> {
  const { sessionId, toolName, args, risk, target, mode, requestApproval } = params;

  // Read-only actions pass outside plan mode.
  if (risk === "read" && mode !== "plan") {
    return { allow: true };
  }

  // Bypass modes match domainGate / project-boundary exemption semantics.
  if (mode === "bypassPermissions" || mode === "dontAsk") {
    return { allow: true };
  }

  const displayApp = target.appName?.trim() || undefined;
  const allowAppGrant = risk === "write" && Boolean(displayApp) && mode !== "plan";

  // Check App allowlist for standard mutating actions targeting a known app.
  if (allowAppGrant && displayApp && isDesktopAppTrusted(sessionId, displayApp)) {
    return { allow: true };
  }

  if (!requestApproval) {
    return {
      allow: false,
      reason: `Desktop action "${toolName}" requires user approval, but no approval channel is available.`,
    };
  }

  const summaryTarget = displayApp
    ? `${displayApp}${target.windowTitle ? ` (${target.windowTitle})` : ""}`
    : target.windowTitle || "desktop";
  const foregroundTakeover = isForegroundTakeoverAction(toolName, args);
  const description = foregroundTakeover
    ? `前台桌面操作(将抢占鼠标/焦点) ${toolName} → ${summaryTarget}`
    : risk === "high_risk"
      ? `高危桌面操作 ${toolName} → ${summaryTarget}`
      : `桌面操作 ${toolName} → ${summaryTarget}`;

  const decision = await requestApproval({
    requestId: randomUUID(),
    toolName: `mcode-desktop:${toolName}`,
    input: {
      tool: toolName,
      ...(displayApp ? { app: displayApp } : {}),
      ...(target.windowTitle ? { windowTitle: target.windowTitle } : {}),
      ...args,
    },
    description,
    ...(allowAppGrant && displayApp ? { desktopApp: displayApp } : {}),
  });

  if (decision.allow) {
    return { allow: true };
  }
  return {
    allow: false,
    reason: decision.reason || `User denied desktop action "${toolName}"`,
  };
}
