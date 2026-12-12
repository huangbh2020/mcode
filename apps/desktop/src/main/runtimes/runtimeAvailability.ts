/**
 * Display-oriented runtime availability probes for the settings panel.
 *
 * The resolvers answer "where do we spawn/load from" (managed first, then
 * fallbacks). The panel needs the SAME truth phrased for humans: which source
 * is active, and (for fallbacks) what version it is — otherwise a dev
 * checkout shows "not installed" while every agent works fine via
 * node_modules. `probeRuntimeAvailability` returns the effective source:
 *
 *   managed  — the on-demand install under userData/runtimes (this panel's
 *              install/remove operate on it)
 *   dev      — node_modules of a development checkout (pi/codex devDeps);
 *              absent in packaged builds
 *   bundled  — a legacy build that still ships the payload in
 *              app.asar.unpacked
 *
 * Claude is not part of this: its sessions run the user's own CLI
 * (lib/claudeExecutable.ts).
 *
 * Pure node — no electron import (shares modules with the headless codex
 * smoke chain).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RuntimeAgentId } from "@contracts/ipc";
import {
  getManagedRuntimeRoot,
  listManagedVersions,
} from "./managedRuntimeRoots.js";
import { findCodexBinaryInPackage } from "@main/providers/codex-sdk/codexBinaryResolve.js";

export type RuntimeSource = "managed" | "dev" | "bundled";

export interface RuntimeAvailability {
  source: RuntimeSource;
  /** Version of the ACTIVE copy when cheaply readable (managed dir name /
   *  package.json); null when unknown (codex fallback binaries don't carry a
   *  cheaply-readable version). */
  version: string | null;
  /** Absolute path of the payload entry (binary / package.json). */
  path: string;
}

/** Payload entry of an extracted/copied package dir — what a good runtime
 *  must contain. claude/codex = the spawned binary; pi = the library's
 *  package.json (the ESM entry resolves from its exports). */
export function payloadEntryPath(agent: RuntimeAgentId, packageDir: string): string | null {
  switch (agent) {
    case "claude":
      return join(packageDir, process.platform === "win32" ? "claude.exe" : "claude");
    case "codex":
      return findCodexBinaryInPackage(packageDir);
    case "pi":
      return join(packageDir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
  }
}

/** The newest managed version dir whose payload exists. */
export function installedManagedPayload(
  agent: RuntimeAgentId,
): { version: string; dir: string; entry: string } | null {
  const root = getManagedRuntimeRoot();
  if (!root) return null;
  for (const version of listManagedVersions(agent)) {
    const dir = join(root, agent, version);
    const entry = payloadEntryPath(agent, dir);
    if (entry && existsSync(entry)) return { version, dir, entry };
  }
  return null;
}

/** Effective source for one agent: managed install first, then the fallback
 *  the resolvers would use. null = not available anywhere. */
export function probeRuntimeAvailability(agent: RuntimeAgentId): RuntimeAvailability | null {
  const managed = installedManagedPayload(agent);
  if (managed) return { source: "managed", version: managed.version, path: managed.entry };
  switch (agent) {
    // Not managed runtimes: Claude, Pi, and Codex sessions run the user's own CLIs.
    // The managed-dir probe above still reports a copy an older Mcode left
    // behind until the startup cleanup removes it.
    case "claude":
    case "pi":
    case "codex":
      return null;
  }
}
