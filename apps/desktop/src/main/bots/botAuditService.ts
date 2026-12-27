/**
 * Bot Coordinator Guard & Governance Audit Log (pure Node.js).
 *
 * Persists a bounded ring buffer of security/governance events inside
 * `<homeDir>/.mcode-meta/guard-audit.json` so users can inspect every tool
 * call blocked by the Coordinator boundary guard and every automatic
 * `SOUL.md` / `MEMORY.md` safeguard intervention.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { BotGuardAuditEntry, BotGuardAuditKind } from "@contracts/bot";

const AUDIT_META_REL = join(".mcode-meta", "guard-audit.json");
const MAX_AUDIT_ENTRIES = 100;
const auditWriteTails = new Map<string, Promise<unknown>>();

function serializeAuditWrite<T>(homeDir: string, work: () => Promise<T>): Promise<T> {
  const prev = auditWriteTails.get(homeDir) ?? Promise.resolve();
  const next = prev.then(work, work);
  auditWriteTails.set(
    homeDir,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

export async function listGuardAudit(homeDir: string): Promise<BotGuardAuditEntry[]> {
  const filePath = join(homeDir, AUDIT_META_REL);
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (x): x is BotGuardAuditEntry =>
          Boolean(x) &&
          typeof x === "object" &&
          typeof (x as BotGuardAuditEntry).id === "string" &&
          typeof (x as BotGuardAuditEntry).kind === "string" &&
          typeof (x as BotGuardAuditEntry).timestamp === "number",
      )
      .slice(-MAX_AUDIT_ENTRIES)
      .reverse();
  } catch {
    return [];
  }
}

export async function recordGuardAudit(
  homeDir: string,
  input: {
    kind: BotGuardAuditKind;
    sessionId?: string;
    toolName?: string;
    target?: string;
    detail: string;
  },
): Promise<BotGuardAuditEntry> {
  const entry: BotGuardAuditEntry = {
    id: `${Date.now()}-${randomBytes(3).toString("hex")}`,
    timestamp: Date.now(),
    kind: input.kind,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.toolName ? { toolName: input.toolName } : {}),
    ...(input.target ? { target: input.target.slice(0, 240) } : {}),
    detail: input.detail.slice(0, 400),
  };

  return serializeAuditWrite(homeDir, async () => {
    const metaDir = join(homeDir, ".mcode-meta");
    await mkdir(metaDir, { recursive: true });
    const filePath = join(homeDir, AUDIT_META_REL);

    let existing: BotGuardAuditEntry[] = [];
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        existing = parsed.filter(
          (x): x is BotGuardAuditEntry =>
            Boolean(x) && typeof x === "object" && typeof (x as BotGuardAuditEntry).id === "string",
        );
      }
    } catch {
      existing = [];
    }

    const next = [...existing, entry].slice(-MAX_AUDIT_ENTRIES);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(2).toString("hex")}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    await rename(tmpPath, filePath);
    return entry;
  });
}
