/**
 * Main-process singleton coordinator for `mcode-desktop` (cua-driver).
 *
 * Bridges the pure-Node `DesktopMcpHost` + `CuaDriverClient` with Electron
 * runtime facilities (screenshot saving, renderer event push, SQLite settings
 * via `getMcpManagement`, and `cuaDriverManager`).
 */
import { IPC, type DesktopDriverStatus, type DesktopEvent } from "@contracts/ipc";
import { saveScreenshotToDisk } from "@main/browser/agentBrowserTools.js";
import { log } from "@main/lib/logger.js";
import { getMcpManagement } from "@main/lib/mcpConfig.js";
import { sendToRenderer } from "@main/window.js";
import { CuaDriverClient } from "./cuaDriverClient.js";
import {
  fetchLatestCuaDriverVersion,
  installCuaDriver,
  installCuaDriverFromLocal,
  isDesktopPlatformSupported,
  PINNED_CUA_DRIVER_VERSION,
  resolveCuaDriver,
  rollbackCuaDriver,
  uninstallManagedCuaDriver,
} from "./cuaDriverManager.js";
import { gateDesktopAction } from "./desktopAppGate.js";
import { DesktopMcpHost, type DesktopSessionBinding } from "./desktopMcpHost.js";
import { compareVersions } from "@main/runtimes/managedRuntimeRoots.js";

const driverClient = new CuaDriverClient({ log });
let cachedLatestVersion: string | null = null;

function pushDesktopEvent(ev: DesktopEvent): void {
  try {
    sendToRenderer(IPC.DESKTOP_EVENT, { channel: IPC.DESKTOP_EVENT, event: ev });
  } catch {
    /* window may be closed during shutdown */
  }
}

const mcpHost = new DesktopMcpHost({
  client: driverClient,
  gateAction: gateDesktopAction,
  onScreenshot: ({ sessionId, turnNumber, toolName, data }) => {
    saveScreenshotToDisk(data, {
      sessionId,
      turnNumber,
      toolCallId: `desktop-${toolName}-${Date.now()}`,
    });
  },
  onEvent: pushDesktopEvent,
  log,
});

export function getDesktopMcpHost(): DesktopMcpHost {
  return mcpHost;
}

/** True when the user enabled `mcode-desktop` AND a usable `cua-driver` binary exists. */
export async function resolveEnabledDesktopDriverPath(): Promise<string | null> {
  const mcpState = await getMcpManagement();
  if (!mcpState.desktopEnabled) return null;
  const resolved = await resolveCuaDriver(false);
  if (!resolved.installed || !resolved.path) return null;
  return resolved.path;
}

/**
 * Prepare a per-session loopback HTTP MCP URL for session-scoped providers
 * (Claude CLI / Pi / Antigravity ACP). Returns null when disabled or not installed.
 */
export async function prepareDesktopMcpForSession(
  binding: DesktopSessionBinding,
): Promise<{ url: string; dispose: () => void } | null> {
  const exePath = await resolveEnabledDesktopDriverPath();
  if (!exePath) return null;
  await driverClient.setExecutable(exePath, ["mcp"]);
  mcpHost.registerSession(binding);
  const url = await mcpHost.getSessionUrl(binding.sessionId);
  return {
    url,
    dispose: () => {
      mcpHost.unregisterSession(binding.sessionId);
    },
  };
}

/**
 * Prepare a provider-scoped loopback HTTP MCP URL for process-shared providers
 * (Codex / OpenCode). Returns null when disabled or not installed.
 */
export async function prepareDesktopMcpForProvider(
  providerId: string,
): Promise<{ url: string } | null> {
  const exePath = await resolveEnabledDesktopDriverPath();
  if (!exePath) return null;
  await driverClient.setExecutable(exePath, ["mcp"]);
  const url = await mcpHost.getProviderUrl(providerId);
  return { url };
}

export function registerDesktopSession(binding: DesktopSessionBinding): void {
  mcpHost.registerSession(binding);
}

export function unregisterDesktopSession(sessionId: string): void {
  mcpHost.unregisterSession(sessionId);
}

/** Assemble full status payload for the settings panel. */
export async function getDesktopDriverStatus(force = false): Promise<DesktopDriverStatus> {
  const resolved = await resolveCuaDriver(force);
  const updateAvailable = Boolean(
    resolved.installed &&
      resolved.version &&
      cachedLatestVersion &&
      compareVersions(cachedLatestVersion, resolved.version) > 0,
  );
  return {
    installed: resolved.installed,
    source: resolved.source,
    path: resolved.path,
    version: resolved.version,
    pinnedVersion: PINNED_CUA_DRIVER_VERSION,
    latestVersion: cachedLatestVersion,
    updateAvailable,
    canRollback: resolved.canRollback,
    previousVersion: resolved.previousVersion,
    platformSupported: isDesktopPlatformSupported(),
    emergencyStopped: mcpHost.isEmergencyStopped(),
    activeTask: mcpHost.getActiveTask(),
  };
}

export async function checkDesktopDriverUpdate(): Promise<{
  latestVersion: string | null;
  updateAvailable: boolean;
  error?: string;
}> {
  try {
    const latest = await fetchLatestCuaDriverVersion();
    cachedLatestVersion = latest;
    const resolved = await resolveCuaDriver(true);
    const updateAvailable = Boolean(
      latest && (!resolved.version || compareVersions(latest, resolved.version) > 0),
    );
    return { latestVersion: latest, updateAvailable };
  } catch (err) {
    return {
      latestVersion: cachedLatestVersion,
      updateAvailable: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function installDesktopDriver(version?: string): Promise<{
  ok: boolean;
  version?: string;
  error?: string;
}> {
  const res = await installCuaDriver({
    version,
    onProgress: (ev) => pushDesktopEvent(ev),
  });
  if (res.ok) {
    const resolved = await resolveCuaDriver(true);
    if (resolved.path) {
      await driverClient.setExecutable(resolved.path, ["mcp"]);
    }
  }
  return res;
}

export async function installDesktopDriverLocal(filePath: string): Promise<{
  ok: boolean;
  version?: string;
  error?: string;
}> {
  const res = await installCuaDriverFromLocal(filePath, (ev) => pushDesktopEvent(ev));
  if (res.ok) {
    const resolved = await resolveCuaDriver(true);
    if (resolved.path) {
      await driverClient.setExecutable(resolved.path, ["mcp"]);
    }
  }
  return res;
}

export async function rollbackDesktopDriver(): Promise<{
  ok: boolean;
  version?: string;
  error?: string;
}> {
  await driverClient.stop();
  const res = await rollbackCuaDriver();
  if (res.ok) {
    const resolved = await resolveCuaDriver(true);
    if (resolved.path) {
      await driverClient.setExecutable(resolved.path, ["mcp"]);
    }
  }
  return res;
}

export async function uninstallDesktopDriver(): Promise<{ ok: boolean; error?: string }> {
  await driverClient.stop();
  return uninstallManagedCuaDriver();
}

export async function triggerDesktopEmergencyStop(): Promise<void> {
  await mcpHost.triggerEmergencyStop();
}

export function resumeDesktopControl(): void {
  mcpHost.resumeFromEmergencyStop();
}

export async function stopDesktopDriverProcess(): Promise<void> {
  await driverClient.stop();
}

export async function shutdownDesktopService(): Promise<void> {
  await mcpHost.close();
}
