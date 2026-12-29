/**
 * Bot memory governance service (pure Node.js, testable headlessly).
 *
 * Implements:
 *  - `forgetMemoryFact(homeDir, fact)`: removes matching lines from `MEMORY.md`,
 *    snapshots previous content for Undo, and appends the normalized fact
 *    fingerprint to `.mcode-meta/forget-blocklist.json`.
 *  - `enforceForgetBlocklist(homeDir)`: post-turn re-add guard that strips any
 *    line in `MEMORY.md` matching a previously forgotten fact so concurrent or
 *    resumed sessions can never silently resurrect forgotten items.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { recordMemorySnapshot, recordSoulSnapshot, saveMemoryTopicFile, writeBotHomeFile } from "./botHome.js";
import { recordGuardAudit } from "./botAuditService.js";
import { evaluateTidyMemoryGuard } from "./botTidyService.js";

const FORGET_META_REL = join(".mcode-meta", "forget-blocklist.json");
const MAX_BLOCKLIST_ENTRIES = 500;
const NEVER_HEADING_RE = /^##\s+(?:never\b|禁止|绝不|永不|红线|不要)/i;
const reconcileTails = new Map<string, Promise<unknown>>();

function serializeReconcile<T>(homeDir: string, work: () => Promise<T>): Promise<T> {
  const prev = reconcileTails.get(homeDir) ?? Promise.resolve();
  const next = prev.then(work, work);
  reconcileTails.set(
    homeDir,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

export interface ForgottenFactEntry {
  hash: string;
  normalized: string;
  excerpt: string;
  forgottenAt: number;
}

export function normalizeMemoryLine(raw: string): string {
  return raw
    .replace(/^[\s\-*•>]+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function hashFact(normalized: string): string {
  return createHash("sha256").update(normalized).digest("hex").slice(0, 24);
}

async function readBlocklist(homeDir: string): Promise<ForgottenFactEntry[]> {
  const filePath = join(homeDir, FORGET_META_REL);
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is ForgottenFactEntry =>
        Boolean(x) &&
        typeof x === "object" &&
        typeof (x as ForgottenFactEntry).hash === "string" &&
        typeof (x as ForgottenFactEntry).normalized === "string",
    );
  } catch {
    return [];
  }
}

async function writeBlocklist(homeDir: string, entries: ForgottenFactEntry[]): Promise<void> {
  const metaDir = join(homeDir, ".mcode-meta");
  await mkdir(metaDir, { recursive: true });
  const filePath = join(homeDir, FORGET_META_REL);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const trimmed = entries.slice(-MAX_BLOCKLIST_ENTRIES);
  await writeFile(tmpPath, `${JSON.stringify(trimmed, null, 2)}\n`, "utf8");
  await rename(tmpPath, filePath);
}

function lineMatchesFact(line: string, normalizedNeedle: string): boolean {
  if (!normalizedNeedle) return false;
  const normLine = normalizeMemoryLine(line);
  if (!normLine) return false;
  if (normLine === normalizedNeedle) return true;
  // Substring match only when the needle is specific enough (>= 6 chars) so
  // short words can't wipe unrelated memory lines.
  return normalizedNeedle.length >= 6 && normLine.includes(normalizedNeedle);
}

export async function forgetMemoryFact(
  homeDir: string,
  fact: string,
): Promise<{ removedLines: number; blocklistSize: number }> {
  const normalized = normalizeMemoryLine(fact);
  if (normalized.length < 3) {
    throw new Error("Fact text to forget must be at least 3 characters.");
  }

  const blocklist = await readBlocklist(homeDir);
  const h = hashFact(normalized);
  if (!blocklist.some((e) => e.hash === h)) {
    blocklist.push({
      hash: h,
      normalized,
      excerpt: fact.trim().slice(0, 120),
      forgottenAt: Date.now(),
    });
    await writeBlocklist(homeDir, blocklist);
  }

  const memoryPath = join(homeDir, "MEMORY.md");
  const current = await readFile(memoryPath, "utf8").catch(() => "");
  if (!current) {
    return { removedLines: 0, blocklistSize: blocklist.length };
  }

  const lines = current.split(/\r?\n/);
  const kept: string[] = [];
  let removedLines = 0;
  for (const line of lines) {
    if (lineMatchesFact(line, normalized)) {
      removedLines++;
    } else {
      kept.push(line);
    }
  }

  if (removedLines > 0) {
    await writeBotHomeFile(homeDir, "memory", kept.join("\n"), "forget");
  }
  return { removedLines, blocklistSize: blocklist.length };
}

export async function listForgottenFacts(homeDir: string): Promise<ForgottenFactEntry[]> {
  const entries = await readBlocklist(homeDir);
  return [...entries].reverse();
}

export async function removeForgottenFact(
  homeDir: string,
  hash: string,
): Promise<{ removed: boolean; blocklistSize: number }> {
  const blocklist = await readBlocklist(homeDir);
  const next = blocklist.filter((e) => e.hash !== hash);
  if (next.length === blocklist.length) {
    return { removed: false, blocklistSize: blocklist.length };
  }
  await writeBlocklist(homeDir, next);
  return { removed: true, blocklistSize: next.length };
}

/** Extract normalized bullet lines inside the `## Never` (or Chinese equivalent) section of a SOUL.md file. */
export function extractNeverBullets(soulContent: string): string[] {
  const lines = soulContent.split(/\r?\n/);
  const bullets: string[] = [];
  let inNever = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (NEVER_HEADING_RE.test(trimmed)) {
      inNever = true;
      continue;
    }
    if (inNever && /^#{1,2}\s+/.test(trimmed)) {
      inNever = false;
      continue;
    }
    if (inNever && /^[-*•]\s+/.test(trimmed)) {
      bullets.push(trimmed);
    }
  }
  return bullets;
}

/** Re-append any `## Never` bullet rules that disappeared during a Bot edit. */
export function restoreMissingNeverBullets(
  previousSoul: string,
  nextSoul: string,
): { content: string; restored: string[] } {
  const prevBullets = extractNeverBullets(previousSoul);
  if (prevBullets.length === 0) return { content: nextSoul, restored: [] };

  const nextNormSet = new Set(
    extractNeverBullets(nextSoul).map((b) => normalizeMemoryLine(b)),
  );
  const missing = prevBullets.filter((b) => !nextNormSet.has(normalizeMemoryLine(b)));
  if (missing.length === 0) return { content: nextSoul, restored: [] };

  const lines = nextSoul.split(/\r?\n/);
  const neverIdx = lines.findIndex((l) => NEVER_HEADING_RE.test(l.trim()));
  if (neverIdx >= 0) {
    let insertAt = neverIdx + 1;
    while (insertAt < lines.length && !/^#{1,2}\s+/.test(lines[insertAt]!.trim())) {
      insertAt++;
    }
    // Insert right before trailing blank lines prior to next heading.
    while (insertAt > neverIdx + 1 && !lines[insertAt - 1]!.trim()) {
      insertAt--;
    }
    const updated = [
      ...lines.slice(0, insertAt),
      ...missing,
      ...lines.slice(insertAt),
    ].join("\n");
    return { content: updated, restored: missing };
  }

  const trimmed = nextSoul.trimEnd();
  const appended = `${trimmed}\n\n## Never\n${missing.join("\n")}\n`;
  return { content: appended, restored: missing };
}

/** Post-turn governance hook for Bot coordinator sessions:
 *  1. Snapshots pre-turn `MEMORY.md` if the Bot edited it directly (enables Undo).
 *  2. For `tidy` runs, reverts unsafe edits (wipe, line-cap bloat, excessive net-new lines).
 *  3. Enforces `forget-blocklist.json` so forgotten facts cannot resurface.
 *  4. Snapshots pre-turn `SOUL.md` if edited directly & restores dropped `## Never` rules. */
export function reconcileBotHomeAfterTurn(
  homeDir: string,
  baseline: { soul: string; memory: string } | null | undefined,
  sessionId?: string,
  opts?: { isTidyTurn?: boolean },
): Promise<{
  memorySnapshotted: boolean;
  soulSnapshotted: boolean;
  strippedLines: number;
  restoredNeverCount: number;
  tidyReverted: boolean;
  memoryChanged: boolean;
}> {
  return serializeReconcile(homeDir, async () => {
    let memorySnapshotted = false;
    let soulSnapshotted = false;
    let restoredNeverCount = 0;
    let tidyReverted = false;
    let memoryChanged = false;

    if (baseline) {
      const [curMemory, curSoul] = await Promise.all([
        readFile(join(homeDir, "MEMORY.md"), "utf8").catch(() => ""),
        readFile(join(homeDir, "SOUL.md"), "utf8").catch(() => ""),
      ]);

      if (curMemory !== baseline.memory) {
        memoryChanged = true;
        if (baseline.memory.trim()) {
          await recordMemorySnapshot(homeDir, baseline.memory, "bot-edit").catch(() => null);
          memorySnapshotted = true;
          await recordGuardAudit(homeDir, {
            kind: "memory-bot-snapshot",
            sessionId,
            target: "MEMORY.md",
            detail: "Captured pre-turn snapshot before Bot updated MEMORY.md.",
          }).catch(() => undefined);
        }

        if (opts?.isTidyTurn) {
          const guard = evaluateTidyMemoryGuard(baseline.memory, curMemory);
          if (guard.revert) {
            // writeBotHomeFile snapshots `curMemory` (the rejected draft) as "tidy-guard"
            // before restoring the pre-tidy `baseline.memory`.
            await writeBotHomeFile(homeDir, "memory", baseline.memory, "tidy-guard");
            tidyReverted = true;
            memoryChanged = false;
            await recordGuardAudit(homeDir, {
              kind: "memory-tidy-reverted",
              sessionId,
              target: "MEMORY.md",
              detail: guard.reason ?? "Reverted unsafe Tidy Up edit to MEMORY.md.",
            }).catch(() => undefined);
          }
        }
      }

      if (curSoul !== baseline.soul && baseline.soul.trim()) {
        await recordSoulSnapshot(homeDir, baseline.soul, "bot-edit").catch(() => null);
        soulSnapshotted = true;
        await recordGuardAudit(homeDir, {
          kind: "soul-bot-snapshot",
          sessionId,
          target: "SOUL.md",
          detail: "Captured pre-turn snapshot before Bot updated SOUL.md.",
        }).catch(() => undefined);

        const { content: guardedSoul, restored } = restoreMissingNeverBullets(baseline.soul, curSoul);
        if (restored.length > 0) {
          await writeBotHomeFile(homeDir, "soul", guardedSoul, "never-guard");
          restoredNeverCount = restored.length;
          await recordGuardAudit(homeDir, {
            kind: "soul-never-restored",
            sessionId,
            target: "SOUL.md",
            detail: `Restored ${restored.length} removed ## Never rule(s).`,
          }).catch(() => undefined);
        }
      }
    }

    const { strippedLines } = await enforceForgetBlocklist(homeDir);
    if (strippedLines > 0) {
      await recordGuardAudit(homeDir, {
        kind: "memory-readd-stripped",
        sessionId,
        target: "MEMORY.md",
        detail: `Removed ${strippedLines} line(s) matching forget-blocklist.json.`,
      }).catch(() => undefined);
    }

    return {
      memorySnapshotted,
      soulSnapshotted,
      strippedLines,
      restoredNeverCount,
      tidyReverted,
      memoryChanged,
    };
  });
}

/** Post-turn guard: strip any line in `MEMORY.md` and `memory/*.md` that
 *  resurrects a fact recorded in `.mcode-meta/forget-blocklist.json`. */
export async function enforceForgetBlocklist(
  homeDir: string,
): Promise<{ strippedLines: number }> {
  const blocklist = await readBlocklist(homeDir);
  if (blocklist.length === 0) return { strippedLines: 0 };

  const stripText = (raw: string): { text: string; removed: number } => {
    const lines = raw.split(/\r?\n/);
    const kept: string[] = [];
    let removed = 0;
    for (const line of lines) {
      const normLine = normalizeMemoryLine(line);
      const blocked =
        normLine.length > 0 &&
        blocklist.some(
          (entry) =>
            normLine === entry.normalized ||
            (entry.normalized.length >= 6 && normLine.includes(entry.normalized)),
        );
      if (blocked) {
        removed++;
      } else {
        kept.push(line);
      }
    }
    return { text: kept.join("\n"), removed };
  };

  let strippedLines = 0;
  const memoryPath = join(homeDir, "MEMORY.md");
  const current = await readFile(memoryPath, "utf8").catch(() => "");
  if (current) {
    const res = stripText(current);
    if (res.removed > 0) {
      strippedLines += res.removed;
      await writeBotHomeFile(homeDir, "memory", res.text, "readd-guard");
    }
  }

  const memDir = join(homeDir, "memory");
  const topicFiles = (await readdir(memDir).catch(() => [] as string[])).filter((f) =>
    f.endsWith(".md"),
  );
  for (const fileName of topicFiles) {
    const raw = await readFile(join(memDir, fileName), "utf8").catch(() => "");
    if (!raw) continue;
    const res = stripText(raw);
    if (res.removed > 0) {
      strippedLines += res.removed;
      await saveMemoryTopicFile(homeDir, fileName, res.text).catch(() => undefined);
    }
  }
  return { strippedLines };
}
