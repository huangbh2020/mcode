/**
 * Strict Coordinator allowlist guard for Bot sessions (`session.kind === "bot"`).
 *
 * A Bot coordinator is strictly a DISPATCHER — it NEVER executes hands-on work
 * itself (no shell commands, no project/external file reads or edits, no
 * browser automation, no desktop automation, no web search, no plugins, no
 * subagents). All real work MUST be delegated to an isolated Worker via
 * `bot_worker_start` / `bot_worker_send` (Workers have the full toolset).
 *
 * Permitted in a Bot Coordinator session:
 *  1. `mcode-bot` MCP tools (`bot_project_list`, `bot_worker_*`, `bot_item_*`,
 *     `bot_memory_forget`)
 *  2. Direct owner-question / lightweight status tools (`AskUserQuestion`,
 *     `ask_question`, `question`, `TodoWrite`, `update_steps`)
 *  3. File read/edit/write tools ONLY when the resolved target path is
 *     strictly inside the Bot's own home directory (`~/.mcode/bots/<slug>/`,
 *     i.e., `SOUL.md`, `MEMORY.md`, `memory/*`, `skills/*`).
 *
 * Everything else is HARD-BLOCKED with a redirect pointing the Coordinator to
 * `bot_worker_start` / `bot_worker_send`.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  BOT_TOOL_DELEGATE_LIST,
  BOT_TOOL_DELEGATE_SEND,
  BOT_TOOL_DELEGATE_START,
  BOT_TOOL_DELEGATE_STOP,
  BOT_TOOL_ITEM_GET,
  BOT_TOOL_ITEM_LIST,
  BOT_TOOL_ITEM_NEEDS_YOU,
  BOT_TOOL_ITEM_UPSERT,
  BOT_TOOL_MEMORY_FORGET,
  BOT_TOOL_PEER_LIST,
  BOT_TOOL_PROJECT_LIST,
  BOT_TOOL_PROVIDER_LIST,
  BOT_TOOL_ROUTINE_DELETE,
  BOT_TOOL_ROUTINE_LIST,
  BOT_TOOL_ROUTINE_UPSERT,
  BOT_TOOL_WORKER_LIST,
  BOT_TOOL_WORKER_SEND,
  BOT_TOOL_WORKER_START,
  BOT_TOOL_WORKER_STOP,
  isBotMcpTool,
} from "./botMcpNames.js";

export interface GuardProjectRef {
  id: string;
  name: string;
  path: string;
}

export interface BotCoordinatorGuardInput {
  /** Absolute path to the Bot's own home folder (`~/.mcode/bots/<slug>`). */
  botHomeDir: string;
  /** Non-hidden Mcode projects (used to give exact `projectId` redirect hints). */
  projects: ReadonlyArray<GuardProjectRef>;
  /** Optional absolute directories where pure read-only file tools (e.g.
   *  `read_file`, `list_dir`, `glob`, `grep`) are additionally permitted.
   *  Mutating tools and shell commands are NEVER allowed here. */
  readOnlyAllowedDirs?: ReadonlyArray<string>;
  /** Canonical normalized tool name (e.g. "Read", "Edit", "Bash", "WebSearch"). */
  toolName?: string | null;
  /** Optional provider-native tool name / title (e.g. "mcp_mcode-bot_bot_worker_start"). */
  rawToolName?: string | null;
  /** Target file or directory path from a file tool (Read/Edit/Write/Glob/Grep/etc.). */
  filePath?: string | null;
  /** Shell command string from Bash / run_command. */
  command?: string | null;
}

export interface BotCoordinatorGuardResult {
  blocked: boolean;
  reason?: string;
  matchedProject?: { id: string; name: string };
}

const BARE_BOT_TOOLS = new Set<string>([
  BOT_TOOL_PROJECT_LIST,
  BOT_TOOL_PROVIDER_LIST,
  BOT_TOOL_WORKER_START,
  BOT_TOOL_WORKER_SEND,
  BOT_TOOL_WORKER_LIST,
  BOT_TOOL_WORKER_STOP,
  BOT_TOOL_PEER_LIST,
  BOT_TOOL_DELEGATE_START,
  BOT_TOOL_DELEGATE_SEND,
  BOT_TOOL_DELEGATE_LIST,
  BOT_TOOL_DELEGATE_STOP,
  BOT_TOOL_ITEM_LIST,
  BOT_TOOL_ITEM_GET,
  BOT_TOOL_ITEM_UPSERT,
  BOT_TOOL_ITEM_NEEDS_YOU,
  BOT_TOOL_MEMORY_FORGET,
  BOT_TOOL_ROUTINE_LIST,
  BOT_TOOL_ROUTINE_UPSERT,
  BOT_TOOL_ROUTINE_DELETE,
]);

/** Non-execution interaction/planning tools safe for a Coordinator. */
const ALLOWED_INTERACTION_TOOLS = new Set<string>([
  "askuserquestion",
  "ask_question",
  "question",
  "todowrite",
  "update_steps",
]);

/** Directory-list / cwd-search tools safe when `filePath` is omitted (they
 *  default strictly to the Bot's own cwd, `botHomeDir`). */
const CWD_SAFE_OMITTED_PATH_TOOLS = new Set<string>([
  "ls",
  "list",
  "list_dir",
  "glob",
  "grep",
  "find_by_name",
  "grep_search",
]);

/** Pure read-only file tools permitted inside `botHomeDir` and, when
 *  explicitly provided, inside `readOnlyAllowedDirs`. */
const READ_ONLY_FILE_TOOLS = new Set<string>([
  "read",
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "glob",
  "grep",
  "ls",
  "list",
  "list_dir",
  "find_by_name",
  "grep_search",
]);

/** Explicitly mutating file tools — permitted ONLY inside `botHomeDir`,
 *  NEVER inside `readOnlyAllowedDirs`. */
const MUTATING_FILE_TOOLS = new Set<string>([
  "edit",
  "edit_file",
  "multiedit",
  "replace_file_content",
  "multi_replace_file_content",
  "write",
  "write_file",
  "write_to_file",
]);

/** File tools permitted ONLY when targeting files strictly inside `botHomeDir`. */
const HOME_SCOPED_FILE_TOOLS = new Set<string>([
  ...READ_ONLY_FILE_TOOLS,
  ...MUTATING_FILE_TOOLS,
]);

/** Tools that always represent shell / command execution. */
const SHELL_TOOLS = new Set<string>([
  "bash",
  "shell",
  "run_command",
  "powershell",
  "terminal",
  "execute",
  "command",
]);

function expandHome(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return resolve(homedir(), raw.slice(2));
  }
  return raw;
}

function normalizeForCompare(absPath: string): string {
  const resolved = resolve(absPath).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Resolve symlinks up to the deepest existing ancestor so non-existent child
 *  paths inside a symlinked directory still resolve to their real target.
 *  Returns `null` if `realpathSync` fails so security-sensitive callers can fail closed. */
function tryResolveCanonicalPath(absPath: string): string | null {
  const start = resolve(absPath);
  const missing: string[] = [];
  let cur = start;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return start;
    missing.unshift(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    cur = parent;
  }
  try {
    const real = realpathSync(cur);
    return missing.length > 0 ? join(real, ...missing) : real;
  } catch {
    return null;
  }
}

function resolveCanonicalPath(absPath: string): string {
  return tryResolveCanonicalPath(absPath) ?? resolve(absPath);
}

function isProtectedMetaPath(canonicalAbs: string, canonicalHomeAbs: string): boolean {
  const cand = normalizeForCompare(canonicalAbs);
  const home = normalizeForCompare(canonicalHomeAbs);
  const rel = relative(home, cand);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const firstSeg = rel.split(/[\\/]/)[0]?.toLowerCase() ?? "";
  return firstSeg === ".mcode-meta";
}

function buildMetaProtectedMessage(): string {
  return (
    `Coordinator policy: ".mcode-meta/" contains host-managed governance metadata ` +
    `(forget-blocklist, guard audit log, snapshots, tidy state) and cannot be accessed or modified directly. ` +
    `Use bot_memory_forget to forget facts instead.`
  );
}

function isInsideOrEqual(candidateAbs: string, rootAbs: string): boolean {
  const cand = normalizeForCompare(candidateAbs);
  const root = normalizeForCompare(rootAbs);
  if (!root) return false;
  if (cand === root) return true;
  const rel = relative(root, cand);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Build alternative spellings of a project root path as they may appear inside
 *  shell commands on Windows (backslash, forward slash, and MSYS `/d/...`). */
function projectPathNeedles(projectPath: string): string[] {
  const resolved = resolve(projectPath).replace(/[\\/]+$/, "");
  if (!resolved) return [];
  const forward = resolved.split(sep).join("/");
  const needles = new Set<string>([forward]);
  const winDrive = /^([A-Za-z]):\/(.*)$/.exec(forward);
  if (winDrive) {
    const drv = winDrive[1]!.toLowerCase();
    const rest = winDrive[2]!;
    needles.add(`/${drv}/${rest}`);
    needles.add(`/mnt/${drv}/${rest}`);
  }
  return Array.from(needles);
}

function isBotCoordinatorMcpToolName(name: string | null | undefined): boolean {
  const trimmed = name?.trim();
  if (!trimmed) return false;
  if (isBotMcpTool(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  if (BARE_BOT_TOOLS.has(lower)) return true;
  // Also tolerate provider-formatted titles like "mcode-bot / bot_worker_start"
  for (const base of BARE_BOT_TOOLS) {
    if (lower.endsWith(`_${base}`) || lower.endsWith(`:${base}`) || lower.endsWith(`/${base}`)) {
      return true;
    }
  }
  return false;
}

function buildProjectRedirectMessage(project: GuardProjectRef): string {
  return (
    `Coordinator policy: You are a pure Coordinator and MUST NOT execute work or access files in project "${project.name}" directly. ` +
    `Immediately delegate to an isolated Worker via bot_worker_start({ projectId: "${project.id}", title: "<short task title>", spec: "<detailed instructions>" }) ` +
    `(or bot_worker_send on an existing worker), reply to the user in 1-2 short lines, and end your turn. ` +
    `Mcode will automatically wake you with the Worker's report once it completes.`
  );
}

function buildGenericShellRedirectMessage(): string {
  return (
    `Coordinator policy: Bot Coordinators NEVER execute shell or terminal commands directly. ` +
    `Delegate all investigation, scripting, builds, tests, or system work to a Worker via ` +
    `bot_worker_start({ projectId, title, spec }) or bot_worker_send({ workerSessionId, message }) — ` +
    `Workers have full terminal, file, browser, and desktop capabilities.`
  );
}

function buildExternalFileRedirectMessage(rawPath: string): string {
  return (
    `Coordinator policy: Bot Coordinators may ONLY read or edit their own home directory files ` +
    `(SOUL.md, MEMORY.md, memory/, skills/). Direct access to "${rawPath}" is blocked. ` +
    `Delegate this work to a Worker via bot_worker_start({ projectId, title, spec }) or bot_worker_send({ workerSessionId, message }).`
  );
}

function buildDisallowedToolMessage(displayName: string): string {
  return (
    `Coordinator policy: Tool "${displayName}" is NOT allowed for a Bot Coordinator. ` +
    `You are strictly a task Dispatcher/Coordinator — NEVER execute hands-on work yourself ` +
    `(no shell commands, no project/external files, no browser automation, no desktop control, no web search, no plugins, no subagents). ` +
    `Delegate the task to a Worker via bot_worker_start({ projectId, title, spec }) or forward follow-ups via bot_worker_send({ workerSessionId, message }). ` +
    `Workers have the full execution toolset and will report back to you automatically.`
  );
}

function matchProjectInCommand(
  rawCmd: string,
  homeAbs: string,
  projects: ReadonlyArray<GuardProjectRef>,
): GuardProjectRef | undefined {
  const normalizedCmd = rawCmd.replace(/\\+/g, "/");
  const haystack = process.platform === "win32" ? normalizedCmd.toLowerCase() : normalizedCmd;

  for (const proj of projects) {
    if (isInsideOrEqual(proj.path, homeAbs)) continue;
    for (const needle of projectPathNeedles(proj.path)) {
      const cmpNeedle = process.platform === "win32" ? needle.toLowerCase() : needle;
      if (cmpNeedle.length < 4) continue;
      const idx = haystack.indexOf(cmpNeedle);
      if (idx === -1) continue;
      const after = haystack[idx + cmpNeedle.length];
      if (
        after === undefined ||
        after === "/" ||
        after === '"' ||
        after === "'" ||
        after === " " ||
        after === "\t" ||
        after === "\n" ||
        after === "\r" ||
        after === ";" ||
        after === "&" ||
        after === "|" ||
        after === ")" ||
        after === "`"
      ) {
        return proj;
      }
    }
  }
  return undefined;
}

/** Pure strict allowlist check for Bot coordinator tool calls. */
export function checkBotCoordinatorBoundary(
  input: BotCoordinatorGuardInput,
): BotCoordinatorGuardResult {
  const homeAbs = resolve(input.botHomeDir);
  const projects = [...input.projects]
    .filter((p) => Boolean(p.path?.trim()))
    .sort((a, b) => b.path.length - a.path.length);

  const toolName = input.toolName?.trim() || "";
  const rawToolName = input.rawToolName?.trim() || "";
  const normLower = toolName.toLowerCase();
  const rawLower = rawToolName.toLowerCase();

  // 1. Always allow `mcode-bot` coordinator MCP tools & lightweight owner-interaction tools.
  if (isBotCoordinatorMcpToolName(toolName) || isBotCoordinatorMcpToolName(rawToolName)) {
    return { blocked: false };
  }
  if (
    (normLower && ALLOWED_INTERACTION_TOOLS.has(normLower)) ||
    (rawLower && ALLOWED_INTERACTION_TOOLS.has(rawLower))
  ) {
    return { blocked: false };
  }

  // 2. Shell / command execution is ALWAYS blocked for Bot Coordinators (zero exceptions).
  const rawCmd = input.command?.trim();
  const isShellTool =
    Boolean(rawCmd) ||
    (normLower !== "" && SHELL_TOOLS.has(normLower)) ||
    (rawLower !== "" && SHELL_TOOLS.has(rawLower));
  if (isShellTool) {
    const matchedProj = rawCmd ? matchProjectInCommand(rawCmd, homeAbs, projects) : undefined;
    if (matchedProj) {
      return {
        blocked: true,
        reason: buildProjectRedirectMessage(matchedProj),
        matchedProject: { id: matchedProj.id, name: matchedProj.name },
      };
    }
    return {
      blocked: true,
      reason: buildGenericShellRedirectMessage(),
    };
  }

  // 3. Home-scoped file tools: ONLY allowed when targeting files strictly inside `botHomeDir`.
  const hasToolName = normLower !== "" || rawLower !== "";
  const isHomeScopedFileTool =
    !hasToolName ||
    (normLower !== "" && HOME_SCOPED_FILE_TOOLS.has(normLower)) ||
    (rawLower !== "" && HOME_SCOPED_FILE_TOOLS.has(rawLower));

  if (isHomeScopedFileTool) {
    const rawPath = input.filePath?.trim();
    if (!rawPath) {
      // Only allow omitted paths for read-only cwd listing/search tools;
      // mutating or targeted file reads without a verifiable path are blocked.
      if (
        (normLower && CWD_SAFE_OMITTED_PATH_TOOLS.has(normLower)) ||
        (rawLower && CWD_SAFE_OMITTED_PATH_TOOLS.has(rawLower))
      ) {
        return { blocked: false };
      }
      return {
        blocked: true,
        reason: buildDisallowedToolMessage(toolName || rawToolName || "file-tool (missing path)"),
      };
    }
    const expanded = expandHome(rawPath);
    const candidateAbs = isAbsolute(expanded) ? resolve(expanded) : resolve(homeAbs, expanded);
    const canonicalHome = resolveCanonicalPath(homeAbs);
    const canonicalCandidate = resolveCanonicalPath(candidateAbs);
    if (isInsideOrEqual(candidateAbs, homeAbs)) {
      if (!isInsideOrEqual(canonicalCandidate, canonicalHome)) {
        return {
          blocked: true,
          reason: buildExternalFileRedirectMessage(`${rawPath} (symlink target escapes bot home)`),
        };
      }
      if (isProtectedMetaPath(canonicalCandidate, canonicalHome)) {
        return {
          blocked: true,
          reason: buildMetaProtectedMessage(),
        };
      }
      return { blocked: false };
    }
    const isMutatingFileTool =
      (normLower !== "" && MUTATING_FILE_TOOLS.has(normLower)) ||
      (rawLower !== "" && MUTATING_FILE_TOOLS.has(rawLower));
    const isPureReadOnlyFileTool =
      hasToolName &&
      !isMutatingFileTool &&
      (normLower !== ""
        ? READ_ONLY_FILE_TOOLS.has(normLower)
        : READ_ONLY_FILE_TOOLS.has(rawLower));
    if (isPureReadOnlyFileTool && input.readOnlyAllowedDirs?.length) {
      const canonicalCandidateStrict = tryResolveCanonicalPath(candidateAbs);
      for (const rawDir of input.readOnlyAllowedDirs) {
        const trimmedDir = rawDir.trim();
        if (!trimmedDir) continue;
        const expandedDir = expandHome(trimmedDir);
        if (!isAbsolute(expandedDir)) continue;
        const allowedAbs = resolve(expandedDir);
        if (!isInsideOrEqual(candidateAbs, allowedAbs)) continue;
        const canonicalAllowed = tryResolveCanonicalPath(allowedAbs);
        if (
          canonicalCandidateStrict === null ||
          canonicalAllowed === null ||
          !isInsideOrEqual(canonicalCandidateStrict, canonicalAllowed)
        ) {
          return {
            blocked: true,
            reason: buildExternalFileRedirectMessage(
              `${rawPath} (symlink target escapes allowed read-only directory)`,
            ),
          };
        }
        return { blocked: false };
      }
    }
    for (const proj of projects) {
      if (isInsideOrEqual(candidateAbs, proj.path) || isInsideOrEqual(canonicalCandidate, proj.path)) {
        return {
          blocked: true,
          reason: buildProjectRedirectMessage(proj),
          matchedProject: { id: proj.id, name: proj.name },
        };
      }
    }
    return {
      blocked: true,
      reason: buildExternalFileRedirectMessage(rawPath),
    };
  }

  // 4. Strict allowlist catch-all: ANY other execution tool (browser, desktop,
  //    plugins, web search/fetch, subagents, notebook, third-party MCP, etc.) is blocked.
  return {
    blocked: true,
    reason: buildDisallowedToolMessage(toolName || rawToolName),
  };
}
