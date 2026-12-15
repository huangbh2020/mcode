/**
 * OpenCode's slice of Mcode's built-in browser MCP.
 *
 * Claude / Pi / Antigravity inject a per-session browser tool spec (the tools
 * close over that session's id, project root and turn number). The embedded
 * OpenCode server is a SINGLETON shared by every GUI session, and its `mcp`
 * config is injected once at boot via OPENCODE_CONFIG_CONTENT (part of the
 * server fingerprint), so a per-session spec cannot be injected. Instead we
 * run ONE loopback HTTP MCP server for the whole provider (reusing the same
 * in-process MCP host the raw Claude CLI talks to) and re-point its handlers
 * at the turn that is currently running via `bindOpenCodeBrowserTurn`.
 *
 * Tool names and JSON schemas never change across sessions — only the
 * handlers' captured context does — so swapping the tool array in place keeps
 * `tools/list` valid (the server advertises `listChanged: false`). The server
 * starts with a neutral scaffold so an early `tools/list` (before the first
 * turn binds) is never empty.
 *
 * The buildBrowserMcpTools spec is the single source of truth for tool
 * names/descriptions/schemas; this module only owns the provider-scoped
 * lifecycle and the current-turn context swap.
 */
import {
  startHostMcpServer,
  type HostMcpServer,
  type HostMcpServerOptions,
} from "@main/providers/claude-sdk/hostMcpHttp.js";
import { buildBrowserMcpTools, BROWSER_MCP_SERVER } from "@main/providers/browserMcpTools.js";
import { getMcpManagement } from "@main/lib/mcpConfig.js";
import { log } from "@main/lib/logger.js";

let serverPromise: Promise<HostMcpServer> | null = null;
let optsRef: HostMcpServerOptions | null = null;

/** Neutral scaffold: complete tool list with a harmless context, so the
 *  embedded server can connect and enumerate tools before any turn binds. */
function scaffoldOptions(cwd: string): HostMcpServerOptions {
  const spec = buildBrowserMcpTools(cwd, "", () => undefined);
  return {
    name: BROWSER_MCP_SERVER,
    version: spec.version,
    instructions: spec.instructions,
    alwaysLoad: spec.alwaysLoad,
    tools: spec.tools,
    log,
  };
}

async function ensureServer(cwd: string): Promise<HostMcpServer> {
  if (!serverPromise) {
    const opts = scaffoldOptions(cwd);
    optsRef = opts;
    serverPromise = startHostMcpServer(opts).catch((err: unknown) => {
      // Failed start must not be cached — a later turn (or a settings edit)
      // gets a fresh attempt.
      serverPromise = null;
      optsRef = null;
      throw err;
    });
  }
  return serverPromise;
}

/** The `mcp` config entry for the embedded OpenCode server, or null when the
 *  user switched the built-in browser off in MCP settings. Failures degrade
 *  to "no browser tools" — never block the turn. */
export async function collectOpenCodeBrowserMcp(
  cwd: string,
): Promise<{ type: "remote"; url: string } | null> {
  try {
    const management = await getMcpManagement();
    if (management.browserDisabled) return null;
    const server = await ensureServer(cwd);
    return { type: "remote", url: server.config.url };
  } catch (err) {
    log.warn(`opencode browser mcp: 启动失败:${(err as Error).message}`);
    return null;
  }
}

/** Point the provider-scoped handlers at the turn that is currently running.
 *  Called from startTurn right after the server was ensured. Rebuilding the
 *  spec here (rather than capturing a session at server start) gives every
 *  session its own project root / session id / turn number for screenshots
 *  and PDFs, matching the per-session behaviour of the other providers. */
export function bindOpenCodeBrowserTurn(
  projectPath: string,
  sessionId: string,
  getTurnNumber: () => number | undefined,
): void {
  const opts = optsRef;
  if (!opts) return;
  const spec = buildBrowserMcpTools(projectPath, sessionId, getTurnNumber);
  // In-place swap: startHostMcpServer reads opts.tools on every tools/list and
  // tools/call, so the live server picks the new handlers up immediately.
  opts.tools.splice(0, opts.tools.length, ...spec.tools);
  opts.instructions = spec.instructions;
}

/** Close the loopback server (app shutdown / tests). Idempotent. */
export async function disposeOpenCodeBrowserMcp(): Promise<void> {
  const p = serverPromise;
  serverPromise = null;
  optsRef = null;
  if (!p) return;
  try {
    await (await p).close();
  } catch {
    /* already closed */
  }
}
