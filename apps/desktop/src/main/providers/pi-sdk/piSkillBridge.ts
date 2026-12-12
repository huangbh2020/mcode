/**
 * Pure-Node skill bridge for Pi CLI (`--skill` / `--no-skills` + `/skill:name`).
 *
 * Replaces `DefaultResourceLoader` from `@earendil-works/pi-coding-agent` so
 * Mcode has zero SDK dependency:
 *   1. Collects existing Mcode skill roots (`~/.mcode/skills`, `<cwd>/.claude/skills`,
 *      `.agents/skills`, `.agent/skills`, and enabled plugin skill roots).
 *   2. Discovers skill names (`SKILL.md` frontmatter `name:` or directory/file
 *      basename) so `rewriteSkillPrefix` can rewrite leading `/name` pills to
 *      Pi's `/skill:name` syntax.
 *   3. When `allowNames` is provided, resolves only matching skill paths and
 *      passes `--no-skills --skill <path>...` to the CLI.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { agentSkillsRoots } from "@main/lib/agentSkills.js";
import { msysToWindowsPath } from "@main/lib/msysPath.js";

function mcodeSkillRoots(cwd: string): string[] {
  return [
    path.join(homedir(), ".mcode", "skills"),
    path.join(cwd, ".claude", "skills"),
    ...agentSkillsRoots(cwd),
  ];
}

function parseFrontmatterName(filePath: string): string | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) return null;
    const nameMatch = m[1].match(/^name:\s*(.+)$/m);
    if (!nameMatch) return null;
    const val = nameMatch[1].trim().replace(/^["']|["']$/g, "");
    return val || null;
  } catch {
    return null;
  }
}

interface DiscoveredSkill {
  name: string;
  /** Path passed to `--skill`: skill subdir (for SKILL.md) or `.md` file. */
  cliPath: string;
}

function scanSkillDir(dir: string, out: DiscoveredSkill[]): void {
  if (!existsSync(dir)) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const full = path.join(dir, entry);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      const skillMd = path.join(full, "SKILL.md");
      if (existsSync(skillMd)) {
        const name = parseFrontmatterName(skillMd) ?? entry;
        out.push({ name, cliPath: full });
      }
    } else if (st.isFile() && entry.endsWith(".md") && entry !== "README.md") {
      const name = parseFrontmatterName(full) ?? entry.replace(/\.md$/i, "");
      out.push({ name, cliPath: full });
    }
  }
}

export interface PiCliSkillsPlan {
  /** Whether to pass `--no-skills` (true when an explicit allowlist is active). */
  noSkills: boolean;
  /** Paths to pass via `--skill <path>`. */
  skillPaths: string[];
  /** Resolved skill names for `rewriteSkillPrefix`. */
  knownNames: Set<string>;
}

/**
 * Plan the CLI `--skill` / `--no-skills` flags and discovered skill names for
 * a Pi session.
 */
export function buildPiCliSkillsPlan(
  cwd: string,
  allowNames?: string[],
  extraSkillPaths?: string[],
): PiCliSkillsPlan {
  const roots = [...mcodeSkillRoots(cwd), ...(extraSkillPaths ?? [])].filter((p) =>
    existsSync(p),
  );
  const defaultPiRoots = [
    path.join(process.env.PI_CODING_AGENT_DIR ?? path.join(homedir(), ".pi", "agent"), "skills"),
    path.join(cwd, ".pi", "skills"),
  ].filter((p) => existsSync(p));

  const discovered: DiscoveredSkill[] = [];
  for (const root of [...defaultPiRoots, ...roots]) {
    scanSkillDir(root, discovered);
  }

  const allow = allowNames && allowNames.length > 0 ? new Set(allowNames) : undefined;
  if (allow) {
    const matched = discovered.filter((s) => allow.has(s.name));
    const uniquePaths = Array.from(new Set(matched.map((s) => s.cliPath)));
    return {
      noSkills: true,
      skillPaths: uniquePaths,
      knownNames: new Set(matched.map((s) => s.name)),
    };
  }

  return {
    noSkills: false,
    skillPaths: Array.from(new Set(roots)),
    knownNames: new Set(discovered.map((s) => s.name)),
  };
}

export function rewriteSkillPrefix(text: string, knownNames: Set<string>): string {
  if (!text.startsWith("/")) return text;
  if (text.startsWith("/skill:")) return text;
  const m = text.match(/^\/([A-Za-z0-9][A-Za-z0-9_-]*)/);
  if (!m) return text;
  const name = m[1];
  if (!knownNames.has(name)) return text;
  return `/skill:${name}${text.slice(1 + name.length)}`;
}

export function wslToWindowsPath(p: string): string {
  return msysToWindowsPath(p);
}
