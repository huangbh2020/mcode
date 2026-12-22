/**
 * Lightweight, dependency-free registry of live agent host/CLI child PIDs
 * spawned directly by Mcode (Claude CLI, Antigravity `agy acp`, Codex
 * `app-server`, OpenCode `serve`, Pi `--mode rpc`).
 *
 * Pure Node (no Electron, no `@main/*` imports) so standalone transports and
 * smoke scripts can import it via relative path without aliases.
 *
 * Consumers (e.g. `serviceScanner.ts`) use this set for two purposes:
 *  1. Never attribute or kill an agent host process itself as a user service.
 *  2. Recognize descendants of any registered host process as agent-spawned
 *     (distinguishing them from unrelated desktop apps or Mcode's own servers).
 */

const hostPids = new Set<number>();

function isValidPid(pid: number | undefined): pid is number {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0;
}

export function registerAgentHostPid(pid: number | undefined): void {
  if (isValidPid(pid)) hostPids.add(pid);
}

export function unregisterAgentHostPid(pid: number | undefined): void {
  if (isValidPid(pid)) hostPids.delete(pid);
}

export function trackAgentHostChild(child: {
  pid?: number;
  once(event: "exit" | "error", listener: () => void): unknown;
}): void {
  const pid = child.pid;
  if (!isValidPid(pid)) return;
  hostPids.add(pid);
  const cleanup = () => {
    hostPids.delete(pid);
  };
  child.once("exit", cleanup);
  child.once("error", cleanup);
}

export function isAgentHostPid(pid: number): boolean {
  return hostPids.has(pid);
}

export function getAgentHostPids(): number[] {
  return [...hostPids];
}
