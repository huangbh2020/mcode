/**
 * Plugin Platform v2 — Approval fingerprint & permission-diff engine (§4.2).
 *
 * Fingerprint = deterministic FNV-1a 64-bit hex over canonical JSON of:
 *   { execution, capabilities[], contributes summary, sourceKind, sourceIdentity }
 *
 * Rules:
 *  - Same fingerprint on update → silent upgrade (no re-approval prompt)
 *  - New capability / tier escalation / new panel or editor / source change →
 *    fingerprint changes, diff highlights exactly what was added, user must
 *    explicitly approve before the updated plugin activates.
 *  - `data` tier computes a fingerprint too, but first install auto-approves
 *    (one-click install). Dev folders ALWAYS require user approval on mount.
 */
import type {
  PluginAppApprovalDiff,
  PluginAppApprovalSnapshot,
  PluginAppCapability,
  PluginAppExecution,
  PluginAppManifest,
  PluginAppSourceKind,
} from "@contracts/pluginApp";
import { summarizeManifestContributes } from "./manifest.js";

/** Stable canonical JSON stringifier (sorted object keys recursively). */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** Deterministic 64-bit FNV-1a hex digest (no external crypto dep required). */
export function fnv1a64Hex(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

export function buildApprovalSnapshot(
  manifest: PluginAppManifest,
  sourceKind: PluginAppSourceKind,
  sourceIdentity: string,
): PluginAppApprovalSnapshot {
  const uniqueCaps = Array.from(new Set(manifest.capabilities)).sort() as PluginAppCapability[];
  return {
    execution: manifest.execution,
    capabilities: uniqueCaps,
    contributes: summarizeManifestContributes(manifest),
    sourceKind,
    sourceIdentity: sourceIdentity.trim(),
  };
}

export function computeApprovalFingerprint(snapshot: PluginAppApprovalSnapshot): string {
  return fnv1a64Hex(canonicalJson(snapshot));
}

const TIER_RANK: Record<PluginAppExecution, number> = {
  data: 0,
  declarative: 1,
  "sandboxed-ui": 2,
  "trusted-worker": 3,
};

export function isTierEscalation(from: PluginAppExecution, to: PluginAppExecution): boolean {
  return TIER_RANK[to] > TIER_RANK[from];
}

export function diffApprovalSnapshots(
  prev: PluginAppApprovalSnapshot | null,
  next: PluginAppApprovalSnapshot,
): PluginAppApprovalDiff {
  const prevFp = prev ? computeApprovalFingerprint(prev) : null;
  const nextFp = computeApprovalFingerprint(next);

  if (!prev) {
    return {
      previousFingerprint: null,
      nextFingerprint: nextFp,
      executionChanged: null,
      addedCapabilities: [...next.capabilities],
      addedPanels: [...next.contributes.panels],
      addedCustomEditors: [...next.contributes.customEditors],
      addedMentions: [...(next.contributes.mentions ?? [])],
      addedMainEntry: next.contributes.hasMainWorker,
      sourceChanged: false,
    };
  }

  const prevCaps = new Set(prev.capabilities);
  const prevPanels = new Set(prev.contributes.panels);
  const prevEditors = new Set(prev.contributes.customEditors);
  const prevMentions = new Set(prev.contributes.mentions ?? []);

  return {
    previousFingerprint: prevFp,
    nextFingerprint: nextFp,
    executionChanged:
      prev.execution !== next.execution
        ? { from: prev.execution, to: next.execution }
        : null,
    addedCapabilities: next.capabilities.filter((c) => !prevCaps.has(c)),
    addedPanels: next.contributes.panels.filter((p) => !prevPanels.has(p)),
    addedCustomEditors: next.contributes.customEditors.filter((e) => !prevEditors.has(e)),
    addedMentions: (next.contributes.mentions ?? []).filter((m) => !prevMentions.has(m)),
    addedMainEntry: !prev.contributes.hasMainWorker && next.contributes.hasMainWorker,
    sourceChanged:
      prev.sourceKind !== next.sourceKind || prev.sourceIdentity !== next.sourceIdentity,
  };
}

/** Data tier installs skip interactive approval (except dev folders, §4.2 + §8.1). */
export function canAutoApproveOnInstall(
  execution: PluginAppExecution,
  sourceKind: PluginAppSourceKind,
): boolean {
  return execution === "data" && sourceKind !== "dev";
}
