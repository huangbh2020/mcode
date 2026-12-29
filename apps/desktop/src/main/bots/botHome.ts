/**
 * Bot home filesystem manager (`~/.mcode/bots/<slug>/`).
 *
 * Pure Node.js (no Electron imports) so unit/smoke scripts can test home
 * allocation, SOUL/MEMORY persistence, snapshot history, and containment
 * guards without launching Electron.
 *
 * Layout:
 *   ~/.mcode/bots/<slug>/
 *     SOUL.md
 *     MEMORY.md
 *     memory/
 *     skills/
 *     .mcode-meta/
 *       forget-blocklist.json
 *       memory-history/
 */
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import {
  BOT_SLUG_REGEX,
  type BotHomeFiles,
  type BotMemoryHistoryEntry,
  type BotMemorySnapshotDetail,
  type BotSkillSummary,
} from "@contracts/bot";

const MAX_HISTORY_SNAPSHOTS = 30;
const MEMORY_META_DIR = ".mcode-meta";
const MEMORY_HISTORY_DIR = "memory-history";
const SOUL_HISTORY_DIR = "soul-history";
const FORGET_BLOCKLIST_FILE = "forget-blocklist.json";

export function resolveBotsRootDir(opts?: { isDev?: boolean; env?: NodeJS.ProcessEnv }): string {
  const env = opts?.env ?? process.env;
  const override = env["MCODE_BOTS_DIR"]?.trim();
  if (override) return resolve(override);
  const folderName = opts?.isDev ? "bots-dev" : "bots";
  return join(homedir(), ".mcode", folderName);
}

/** Validate a stored bot slug (must never contain path separators or traversal). */
export function assertValidBotSlug(slug: string): void {
  if (!BOT_SLUG_REGEX.test(slug)) {
    throw new Error(`Invalid bot slug: "${slug}"`);
  }
}

/** Resolve `<botsRoot>/<slug>` with containment check. */
export function getBotHomeDir(botsRoot: string, slug: string): string {
  assertValidBotSlug(slug);
  const root = resolve(botsRoot);
  const target = resolve(root, slug);
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || rel.includes(sep)) {
    throw new Error(`Bot home escapes bots root: "${slug}"`);
  }
  return target;
}

/** Convert an arbitrary display name (ASCII or CJK) into a safe folder slug. */
export function slugifyBotName(name: string): string {
  const ascii = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  if (ascii && BOT_SLUG_REGEX.test(ascii)) {
    return ascii;
  }
  const suffix = randomBytes(3).toString("hex");
  return `bot-${suffix}`;
}

/** Atomically reserve a fresh `<botsRoot>/<slug>` directory (never reuses an
 *  already-existing folder so orphaned/external bots are never overwritten). */
export async function reserveBotHomeDir(
  botsRoot: string,
  preferredSlug: string,
): Promise<{ slug: string; homeDir: string }> {
  const root = resolve(botsRoot);
  await mkdir(root, { recursive: true });
  const baseSlug = BOT_SLUG_REGEX.test(preferredSlug)
    ? preferredSlug
    : slugifyBotName(preferredSlug);

  for (let n = 1; n <= 999; n++) {
    const candidate = n === 1 ? baseSlug : `${baseSlug}-${n}`;
    const target = getBotHomeDir(root, candidate);
    try {
      await mkdir(target);
      return { slug: candidate, homeDir: target };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
  }
  throw new Error(`Unable to allocate unique bot folder for slug "${baseSlug}"`);
}

export function buildDefaultSoul(name: string, description: string, soulSeed?: string): string {
  const seed = soulSeed?.trim();
  if (seed) {
    return `${seed}\n`;
  }
  const purpose = description.trim() || `Describe what ${name} is responsible for here.`;
  return [
    `# ${name}`,
    "",
    purpose,
    "",
    "## How I work",
    "- Coordinate work clearly and keep durable preferences and project facts in `MEMORY.md`.",
    "- Delegate repository code edits and builds to isolated Git worktree workers.",
    "",
    "## Never",
    "- Never store credentials, API keys, or secrets in `MEMORY.md` or `memory/`.",
    "- Never perform destructive actions or push/merge code without explicit confirmation.",
    "",
  ].join("\n");
}

export function buildDefaultMemory(name: string): string {
  return [
    `# ${name} Memory`,
    "",
    "<!-- Durable facts, project conventions, and user preferences only. Do not store transient task status or secrets here. -->",
    "",
  ].join("\n");
}

/** Atomic text write via temp file + rename so crashes never truncate files. */
async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, content, "utf8");
  await rename(tmpPath, filePath);
}

const initializedBotHomes = new Set<string>();

function homeInitKey(homeDir: string): string {
  const r = resolve(homeDir);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

/** Clear the in-process home-initialized marker (e.g. after deleting a bot folder). */
export function markBotHomeUninitialized(homeDir: string): void {
  initializedBotHomes.delete(homeInitKey(homeDir));
}

/** Initialize `SOUL.md`, `MEMORY.md`, `memory/`, `skills/`, and `.mcode-meta/`.
 *  Skips repeated `mkdir`+`stat` syscalls once a given `homeDir` has been
 *  verified in this process (pass `force: true` to re-check on disk). */
export async function initBotHomeFiles(
  homeDir: string,
  opts: { name: string; description?: string; soulSeed?: string; force?: boolean },
): Promise<void> {
  const key = homeInitKey(homeDir);
  if (!opts.force && initializedBotHomes.has(key)) return;

  await Promise.all([
    mkdir(join(homeDir, "memory"), { recursive: true }),
    mkdir(join(homeDir, "skills"), { recursive: true }),
    mkdir(join(homeDir, MEMORY_META_DIR, MEMORY_HISTORY_DIR), { recursive: true }),
  ]);

  const soulPath = join(homeDir, "SOUL.md");
  const memoryPath = join(homeDir, "MEMORY.md");
  const forgetPath = join(homeDir, MEMORY_META_DIR, FORGET_BLOCKLIST_FILE);

  const [soulExists, memoryExists, forgetExists] = await Promise.all([
    stat(soulPath).then(() => true).catch(() => false),
    stat(memoryPath).then(() => true).catch(() => false),
    stat(forgetPath).then(() => true).catch(() => false),
  ]);

  const writes: Promise<void>[] = [];
  if (!soulExists) {
    writes.push(writeTextAtomic(soulPath, buildDefaultSoul(opts.name, opts.description ?? "", opts.soulSeed)));
  }
  if (!memoryExists) {
    writes.push(writeTextAtomic(memoryPath, buildDefaultMemory(opts.name)));
  }
  if (!forgetExists) {
    writes.push(writeTextAtomic(forgetPath, "[]\n"));
  }
  if (writes.length > 0) {
    await Promise.all(writes);
  }
  initializedBotHomes.add(key);
}

async function readTextSafe(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

/** Record a pre-change snapshot of `MEMORY.md` so the user can Undo edits or tidy-ups. */
export async function recordMemorySnapshot(
  homeDir: string,
  previousContent: string,
  reason: string,
): Promise<string | null> {
  if (!previousContent.trim()) return null;
  const histDir = join(homeDir, MEMORY_META_DIR, MEMORY_HISTORY_DIR);
  await mkdir(histDir, { recursive: true });

  const createdAt = Date.now();
  const id = `${createdAt}-${randomBytes(3).toString("hex")}`;
  const payload = {
    id,
    createdAt,
    reason,
    content: previousContent,
  };
  await writeTextAtomic(join(histDir, `${id}.json`), JSON.stringify(payload, null, 2));

  // Prune snapshots beyond MAX_HISTORY_SNAPSHOTS (oldest first).
  try {
    const names = (await readdir(histDir))
      .filter((n) => n.endsWith(".json"))
      .sort();
    if (names.length > MAX_HISTORY_SNAPSHOTS) {
      const toDelete = names.slice(0, names.length - MAX_HISTORY_SNAPSHOTS);
      await Promise.all(toDelete.map((n) => rm(join(histDir, n), { force: true })));
    }
  } catch {
    // Non-fatal pruning failure
  }
  return id;
}

export async function listMemoryHistory(homeDir: string): Promise<BotMemoryHistoryEntry[]> {
  const histDir = join(homeDir, MEMORY_META_DIR, MEMORY_HISTORY_DIR);
  let names: string[];
  try {
    names = (await readdir(histDir))
      .filter((n) => n.endsWith(".json"))
      .sort()
      .reverse();
  } catch {
    return [];
  }
  const entries: BotMemoryHistoryEntry[] = [];
  for (const name of names.slice(0, MAX_HISTORY_SNAPSHOTS)) {
    try {
      const raw = await readFile(join(histDir, name), "utf8");
      const parsed = JSON.parse(raw) as {
        id?: string;
        createdAt?: number;
        reason?: string;
        content?: string;
      };
      if (!parsed.id || typeof parsed.createdAt !== "number") continue;
      const preview = (parsed.content ?? "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#") && !l.startsWith("<!--"))
        .slice(0, 2)
        .join(" · ")
        .slice(0, 140);
      entries.push({
        id: parsed.id,
        createdAt: parsed.createdAt,
        reason: parsed.reason ?? "edit",
        preview: preview || "(empty)",
      });
    } catch {
      // Skip malformed snapshot
    }
  }
  return entries;
}

export async function readBotHomeFiles(homeDir: string): Promise<BotHomeFiles> {
  const [soul, memory, memoryDirEntries, history] = await Promise.all([
    readTextSafe(join(homeDir, "SOUL.md")),
    readTextSafe(join(homeDir, "MEMORY.md")),
    readdir(join(homeDir, "memory")).catch(() => [] as string[]),
    listMemoryHistory(homeDir),
  ]);
  const memoryFiles = memoryDirEntries
    .filter((f) => f.endsWith(".md"))
    .sort();
  return {
    homeDir,
    soul,
    memory,
    memoryFiles,
    history,
  };
}

/** Persist `SOUL.md` or `MEMORY.md` (with pre-write memory snapshot) WITHOUT
 *  re-reading all history snapshots back from disk. Used by post-turn guards
 *  and forget-fact mutations that discard the `BotHomeFiles` return value. */
export async function writeBotHomeFile(
  homeDir: string,
  file: "soul" | "memory",
  content: string,
  reason = "manual-edit",
): Promise<void> {
  await mkdir(homeDir, { recursive: true });
  const target = join(homeDir, file === "soul" ? "SOUL.md" : "MEMORY.md");
  if (file === "memory") {
    const prev = await readTextSafe(target);
    if (prev !== content) {
      await recordMemorySnapshot(homeDir, prev, reason);
    }
  }
  await writeTextAtomic(target, content);
}

export async function saveBotHomeFile(
  homeDir: string,
  file: "soul" | "memory",
  content: string,
  reason = "manual-edit",
): Promise<BotHomeFiles> {
  await writeBotHomeFile(homeDir, file, content, reason);
  return readBotHomeFiles(homeDir);
}

export async function getMemorySnapshot(
  homeDir: string,
  snapshotId: string,
): Promise<BotMemorySnapshotDetail> {
  const safeName = basename(snapshotId);
  if (!safeName || safeName !== snapshotId || !/^[a-z0-9-]+$/i.test(safeName)) {
    throw new Error(`Invalid snapshot id: "${snapshotId}"`);
  }
  const snapPath = join(homeDir, MEMORY_META_DIR, MEMORY_HISTORY_DIR, `${safeName}.json`);
  const raw = await readFile(snapPath, "utf8");
  const parsed = JSON.parse(raw) as {
    id?: string;
    createdAt?: number;
    reason?: string;
    content?: string;
  };
  if (typeof parsed.content !== "string") {
    throw new Error(`Corrupted memory snapshot: "${snapshotId}"`);
  }
  const preview = parsed.content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("<!--"))
    .slice(0, 2)
    .join(" · ")
    .slice(0, 140);
  return {
    id: parsed.id ?? safeName,
    createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
    reason: parsed.reason ?? "edit",
    preview: preview || "(empty)",
    content: parsed.content,
  };
}

/** Record a pre-change snapshot of `SOUL.md` into `.mcode-meta/soul-history/`. */
export async function recordSoulSnapshot(
  homeDir: string,
  previousContent: string,
  reason: string,
): Promise<string | null> {
  if (!previousContent.trim()) return null;
  const histDir = join(homeDir, MEMORY_META_DIR, SOUL_HISTORY_DIR);
  await mkdir(histDir, { recursive: true });
  const createdAt = Date.now();
  const id = `${createdAt}-${randomBytes(3).toString("hex")}`;
  await writeTextAtomic(
    join(histDir, `${id}.json`),
    JSON.stringify({ id, createdAt, reason, content: previousContent }, null, 2),
  );
  try {
    const names = (await readdir(histDir))
      .filter((n) => n.endsWith(".json"))
      .sort();
    if (names.length > MAX_HISTORY_SNAPSHOTS) {
      const toDelete = names.slice(0, names.length - MAX_HISTORY_SNAPSHOTS);
      await Promise.all(toDelete.map((n) => rm(join(histDir, n), { force: true })));
    }
  } catch {
    // Non-fatal pruning
  }
  return id;
}

function assertSafeMemoryTopicFileName(fileName: string): string {
  const trimmed = fileName.trim();
  const safe = basename(trimmed);
  if (!safe || safe !== trimmed || !safe.endsWith(".md") || safe.includes("..")) {
    throw new Error(`Invalid memory topic file name: "${fileName}"`);
  }
  return safe;
}

export async function readMemoryTopicFile(
  homeDir: string,
  fileName: string,
): Promise<{ fileName: string; content: string }> {
  const safe = assertSafeMemoryTopicFileName(fileName);
  const target = resolve(homeDir, "memory", safe);
  const memRoot = resolve(homeDir, "memory");
  const rel = relative(memRoot, target);
  if (!rel || rel.startsWith("..") || rel.includes(sep)) {
    throw new Error(`Memory topic file escapes memory/: "${fileName}"`);
  }
  return { fileName: safe, content: await readTextSafe(target) };
}

export async function saveMemoryTopicFile(
  homeDir: string,
  fileName: string,
  content: string,
): Promise<{ fileName: string; content: string }> {
  const safe = assertSafeMemoryTopicFileName(fileName);
  const memRoot = resolve(homeDir, "memory");
  await mkdir(memRoot, { recursive: true });
  const target = resolve(memRoot, safe);
  const rel = relative(memRoot, target);
  if (!rel || rel.startsWith("..") || rel.includes(sep)) {
    throw new Error(`Memory topic file escapes memory/: "${fileName}"`);
  }
  await writeTextAtomic(target, content);
  return { fileName: safe, content };
}

export async function listBotSkills(homeDir: string): Promise<BotSkillSummary[]> {
  const skillsDir = join(homeDir, "skills");
  let entries: string[];
  try {
    entries = await readdir(skillsDir);
  } catch {
    return [];
  }
  const out: BotSkillSummary[] = [];
  for (const name of entries.sort()) {
    const skillPath = join(skillsDir, name, "SKILL.md");
    const st = await stat(skillPath).catch(() => null);
    if (!st || !st.isFile()) continue;
    const raw = await readTextSafe(skillPath);
    const excerpt = raw
      .replace(/^---[\s\S]*?---\s*/, "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .slice(0, 2)
      .join(" ")
      .slice(0, 160);
    out.push({
      name,
      relativePath: `skills/${name}/SKILL.md`,
      excerpt: excerpt || "(no description)",
    });
  }
  return out;
}

export async function restoreMemorySnapshot(
  homeDir: string,
  snapshotId: string,
): Promise<BotHomeFiles> {
  const snap = await getMemorySnapshot(homeDir, snapshotId);
  return saveBotHomeFile(homeDir, "memory", snap.content, "restore");
}

/** Remove a bot's home directory, strictly verifying containment inside `botsRoot`. */
export async function removeBotHomeDir(botsRoot: string, slug: string): Promise<void> {
  const target = getBotHomeDir(botsRoot, slug);
  await rm(target, { recursive: true, force: true });
}
