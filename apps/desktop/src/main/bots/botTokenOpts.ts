/**
 * Pure token-efficiency helpers for Mcode Bots.
 *
 * Zero Electron / SQLite dependencies so every rule is unit-testable in
 * headless `bots-smoke`:
 *  - Scoped execution MCP resolution for `bot-worker` turns (P1-7)
 *  - Coordinator model & effort decoupling (P1-6)
 *  - Head+tail compact Worker wakeup excerpts (P0-2)
 *  - In-memory pending Zero-Wakeup Relayed Report handoff (P1-5)
 */
import type { Bot, BotWorkerCapability } from "@contracts/bot";
import type { StartTurnRequest } from "@contracts/provider";
import type { BotWorkerWorktreeState, EffortLevel } from "@contracts/runtime";
import type { Session } from "@contracts/session";

export interface ExecutionMcpSettings {
  browserDisabled?: boolean;
  desktopEnabled?: boolean;
  pluginsDisabled?: boolean;
  automationDisabled?: boolean;
  notifyDisabled?: boolean;
}

export interface ResolvedExecutionMcpFlags {
  browser: boolean;
  desktop: boolean;
  plugins: boolean;
  automation: boolean;
  notify: boolean;
}

/** Decide which built-in execution MCP servers should be mounted for a turn.
 *  - Bot Coordinator (`botMcpUrl` / `isBotInit`): NEVER mounts execution MCPs.
 *  - Bot Worker (`isBotWorker`): ALWAYS allows forwarded `@`-mentioned plugins
 *    (when globally enabled), while mounting `browser` / `desktop` /
 *    `automation` / `notify` ONLY when requested in `req.workerCapabilities`
 *    AND enabled in global MCP settings.
 *  - Regular sessions: preserves exact global MCP settings (zero behavior change). */
export function resolveExecutionMcpFlags(
  req: Pick<StartTurnRequest, "botMcpUrl" | "isBotInit" | "isBotWorker" | "workerCapabilities">,
  mcpState: ExecutionMcpSettings,
): ResolvedExecutionMcpFlags {
  const isBotCoordinator = Boolean(req.botMcpUrl) || Boolean(req.isBotInit);
  if (isBotCoordinator) {
    return {
      browser: false,
      desktop: false,
      plugins: false,
      automation: false,
      notify: false,
    };
  }
  if (req.isBotWorker) {
    const caps = new Set<BotWorkerCapability>(req.workerCapabilities ?? []);
    return {
      browser: !mcpState.browserDisabled && caps.has("browser"),
      desktop: Boolean(mcpState.desktopEnabled) && caps.has("desktop"),
      plugins: !mcpState.pluginsDisabled,
      automation: !mcpState.automationDisabled && caps.has("automation"),
      notify: !mcpState.notifyDisabled && caps.has("notify"),
    };
  }
  return {
    browser: !mcpState.browserDisabled,
    desktop: Boolean(mcpState.desktopEnabled),
    plugins: !mcpState.pluginsDisabled,
    automation: !mcpState.automationDisabled,
    notify: !mcpState.notifyDisabled,
  };
}

const BROWSER_INTENT_RE =
  /浏览器|打开网页|访问网页|打开页面|页面截图|网页截图|截图检查|登录网页|网页版|公众号后台|playwright|\bbrowser_|mcp__browser/i;
const DESKTOP_INTENT_RE =
  /桌面自动化|操作桌面|桌面控制|点击屏幕|操控窗口|\bdesktop_|mcp__mcode-desktop/i;
const AUTOMATION_INTENT_RE =
  /定时任务|自动巡检|automation_propose|automation_list|mcp__mcode-automation/i;
const NOTIFY_INTENT_RE =
  /钉钉通知|推送通知|发送通知|\bwebhook\b|notify_webhook|mcp__mcode-notify/i;

/** Conservative keyword safety net: infers built-in execution MCP capabilities
 *  when the prompt explicitly asks for browser/desktop/automation/notify work
 *  even if the Coordinator omitted `capabilities`. Pure code-editing & Q&A
 *  prompts match none of these and stay lightweight. */
export function inferWorkerCapabilitiesFromText(text: string): BotWorkerCapability[] {
  if (!text) return [];
  const caps: BotWorkerCapability[] = [];
  if (BROWSER_INTENT_RE.test(text)) caps.push("browser");
  if (DESKTOP_INTENT_RE.test(text)) caps.push("desktop");
  if (AUTOMATION_INTENT_RE.test(text)) caps.push("automation");
  if (NOTIFY_INTENT_RE.test(text)) caps.push("notify");
  return caps;
}

/** Merge Coordinator-supplied capabilities with the text safety net. */
export function mergeWorkerCapabilities(
  explicit: readonly BotWorkerCapability[] | undefined,
  text: string,
): BotWorkerCapability[] {
  const merged = new Set<BotWorkerCapability>(explicit ?? []);
  for (const inferred of inferWorkerCapabilitiesFromText(text)) {
    merged.add(inferred);
  }
  return Array.from(merged);
}

const VALID_EFFORT_LEVELS = new Set<EffortLevel>(["default", "low", "medium", "high", "xhigh", "max"]);

/** Resolve Coordinator-specific model and effort overrides (`kind === "bot"`).
 *  - Model: uses `bot.prefs.coordinatorModel` when configured and the session
 *    has not overridden the Bot's default model.
 *  - Effort: uses `bot.prefs.coordinatorEffort` when configured; otherwise
 *    defaults Coordinator turns with `session.effort === "default"` to `"low"`
 *    so intent routing & short summaries avoid heavy thinking overhead while
 *    Workers still run at full effort. */
export function resolveCoordinatorOverrides(
  session: Pick<Session, "kind" | "model" | "effort">,
  bot: Pick<Bot, "model" | "prefs"> | null | undefined,
): { model?: string; effort?: EffortLevel } {
  if (session.kind !== "bot" || !bot) return {};
  const out: { model?: string; effort?: EffortLevel } = {};

  const coordModel = bot.prefs.coordinatorModel?.trim();
  if (coordModel && (session.model === "default" || session.model === bot.model)) {
    out.model = coordModel;
  }

  const coordEffortRaw = bot.prefs.coordinatorEffort?.trim();
  if (coordEffortRaw && VALID_EFFORT_LEVELS.has(coordEffortRaw as EffortLevel)) {
    const eff = coordEffortRaw as EffortLevel;
    if (eff !== "default") out.effort = eff;
  } else if (session.effort === "default") {
    out.effort = "low";
  }

  return out;
}

/** Build a compact head+tail excerpt of a Worker's final text so Coordinator
 *  wakeups preserve both the opening summary and the closing verdict/next-step
 *  without ballooning Coordinator context. */
export function buildCompactWorkerExcerpt(text: string, maxChars = 2_000): string {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length <= maxChars) return trimmed;
  const marker = "\n\n...[middle omitted; full output is in the Worker card]...\n\n";
  const budget = Math.max(200, maxChars - marker.length);
  const headLen = Math.floor(budget * 0.65);
  const tailLen = budget - headLen;
  return `${trimmed.slice(0, headLen).trimEnd()}${marker}${trimmed.slice(trimmed.length - tailLen).trimStart()}`;
}

/* ── Worktree status prompt formatting ── */

/** Human- and LLM-readable summary of a Worker worktree's git merge state. */
export function describeWorktreeStateForPrompt(
  state: BotWorkerWorktreeState | null | undefined,
): string {
  switch (state) {
    case "dirty":
      return "dirty (uncommitted changes — NOT merged back yet)";
    case "unmerged":
      return "unmerged (committed changes ahead of main branch — NOT merged back yet)";
    case "merged":
      return "merged (already merged into main branch or no pending changes)";
    case "missing":
      return "missing (directory removed or pruned)";
    default:
      return "unknown";
  }
}

/** Build the single-line `Worktree: ...` metadata line injected into Bot
 *  Coordinator wakeup reports and relayed report handoffs. */
export function formatWorktreeReportLine(info: {
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  worktreeState?: BotWorkerWorktreeState | null;
}): string | null {
  if (!info.worktreePath) return null;
  const details: string[] = [];
  if (info.worktreeBranch) details.push(`branch: \`${info.worktreeBranch}\``);
  if (info.worktreeState) {
    details.push(`state: \`${info.worktreeState}\` — ${describeWorktreeStateForPrompt(info.worktreeState)}`);
  }
  return details.length > 0
    ? `Worktree: \`${info.worktreePath}\` (${details.join("; ")})`
    : `Worktree: \`${info.worktreePath}\``;
}

/* ── Zero-Wakeup Direct Relay handoff buffer (in-memory) ── */

export interface PendingRelayedReport {
  workerSessionId: string;
  title: string;
  projectName: string;
  providerId: string;
  modifiedFiles: string[];
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  worktreeState?: BotWorkerWorktreeState | null;
  excerpt: string;
  finishedAt: number;
}

const MAX_PENDING_RELAYED_PER_SESSION = 8;
const pendingRelayedByParent = new Map<string, PendingRelayedReport[]>();

export function recordPendingRelayedReport(
  parentSessionId: string,
  report: PendingRelayedReport,
): void {
  const list = pendingRelayedByParent.get(parentSessionId) ?? [];
  list.push(report);
  while (list.length > MAX_PENDING_RELAYED_PER_SESSION) {
    list.shift();
  }
  pendingRelayedByParent.set(parentSessionId, list);
}

export function consumePendingRelayedReports(parentSessionId: string): PendingRelayedReport[] {
  const list = pendingRelayedByParent.get(parentSessionId);
  if (!list || list.length === 0) return [];
  pendingRelayedByParent.delete(parentSessionId);
  return list;
}

export function clearPendingRelayedReports(parentSessionId: string): void {
  pendingRelayedByParent.delete(parentSessionId);
}

export function formatPendingRelayedReportsBlock(reports: readonly PendingRelayedReport[]): string {
  if (reports.length === 0) return "";
  const items = reports.map((r) => {
    const filesLine =
      r.modifiedFiles.length > 0
        ? ` | files(${r.modifiedFiles.length}): ${r.modifiedFiles.slice(0, 8).join(", ")}`
        : "";
    const wtParts: string[] = [];
    if (r.worktreePath) {
      wtParts.push(`worktree="${r.worktreePath}"`);
      if (r.worktreeBranch) wtParts.push(`branch="${r.worktreeBranch}"`);
      if (r.worktreeState) wtParts.push(`worktreeState="${r.worktreeState}"`);
    }
    const wtLine = wtParts.length > 0 ? ` | ${wtParts.join(" ")}` : "";
    const wtHint =
      r.worktreeState === "dirty" || r.worktreeState === "unmerged"
        ? `  Worktree status: ${describeWorktreeStateForPrompt(r.worktreeState)}.`
        : r.worktreeState === "merged" || r.worktreeState === "missing"
          ? `  Worktree status: ${describeWorktreeStateForPrompt(r.worktreeState)}.`
          : "";
    return [
      `- Worker "${r.title}" (workerSessionId="${r.workerSessionId}", project="${r.projectName}"${filesLine}${wtLine}) completed; its full reply was already shown directly to the owner.`,
      wtHint,
      r.excerpt ? `  Summary: ${r.excerpt}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  });
  return [
    "<mcode-relayed-worker-reports>",
    "[Mcode: Since your last turn, the Worker(s) below finished and their replies were relayed directly to the owner without an extra wakeup turn. Use `bot_worker_send(workerSessionId, ...)` if the owner's message below is a follow-up on one of them.]",
    ...items,
    "</mcode-relayed-worker-reports>",
  ].join("\n");
}
