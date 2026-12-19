/**
 * Unified loopback Streamable-HTTP MCP proxy (`mcode-plugins`) shared by all
 * 5 agent providers (Claude CLI / Pi / Antigravity ACP / OpenCode / Codex).
 *
 * Mirrors `DesktopMcpHost` in architecture and security model:
 *   - Pure Node (no direct Electron imports) so automated smoke tests can
 *     exercise the real HTTP server end-to-end.
 *   - Routing:
 *       - `POST /<token>/s/<sessionId>`  → per-session providers
 *         (Claude / Pi / Antigravity ACP)
 *       - `POST /<token>/p/<providerId>` → process-shared providers
 *         (OpenCode / Codex), resolved dynamically via the provider's active
 *         session binding.
 *       - `GET` → 405, `DELETE` → 204, notifications → 202 (stateless
 *         Streamable HTTP contract).
 *   - Loopback Host header validation + 48-hex-char random path token.
 *   - Single host-side gate for activation & riskLevel:
 *       - `readonly` tools execute immediately in every mode (even when
 *         `permissionMode` is `undefined` / `default`).
 *       - `write` tools require `bypassPermissions`/`dontAsk`, a session
 *         always-allow grant, or an explicit `requestApproval` allow decision.
 *         When no approval bridge is attached, `write` tools fail closed.
 *       - `on-mention` tools require the owning plugin to have been mentioned
 *         in the calling session (`getActivePluginToolKeys()`).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ApprovalRequest, ProviderApprovalDecision } from "@contracts/provider";
import type { PluginToolDefinition, PluginToolResult } from "@contracts/pluginApp";
import type { PermissionMode } from "@contracts/runtime";
import { PLUGIN_TOOLS_MCP_SERVER } from "./pluginToolsMcpNames.js";

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const SERVER_VERSION = "1.1.0";
const SERVER_INSTRUCTIONS =
  "Tools provided by user-installed Mcode plugins, namespaced plugin_<pluginId>_<tool>. " +
  "Readonly tools only read state and are auto-approved; write tools mutate plugin data and go through the host's approval prompt. " +
  "Results are plain text (JSON or Markdown) — summarize them for the user instead of echoing raw output.";

export interface PluginToolsMcpToolEntry {
  pluginKey: string;
  pluginId: string;
  qualifiedName: string;
  def: PluginToolDefinition;
}

export interface PluginToolsSessionBinding {
  sessionId: string;
  providerId: string;
  getActivePluginToolKeys: () => readonly string[];
  getPermissionMode: () => PermissionMode | undefined;
  isToolAlwaysAllowed?: (toolName: string) => boolean;
  requestApproval?: (req: ApprovalRequest) => Promise<ProviderApprovalDecision>;
}

export interface PluginToolsMcpHostDeps {
  listTools: () => PluginToolsMcpToolEntry[];
  callTool: (
    entry: PluginToolsMcpToolEntry,
    args: Record<string, unknown>,
    opts: { sessionId: string; signal: AbortSignal },
  ) => Promise<PluginToolResult>;
  /** Optional pre-boot hook invoked before `tools/list` / `tools/call` on
   *  `/s/<sessionId>` and `/p/<providerId>` so idle-shut-down workers with
   *  `always` (or newly mentioned) tools are ready before resolving tools. */
  ensureWorkersReady?: (
    activePluginToolKeys: readonly string[],
    opts?: { includeAll?: boolean },
  ) => Promise<void>;
  log?: {
    info(...args: unknown[]): void;
    warn(...args: unknown[]): void;
    error(...args: unknown[]): void;
  };
}

interface McpCallToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

const NOOP_LOG = {
  info() {},
  warn() {},
  error() {},
};

function isLoopbackHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.toLowerCase();
  return (
    h === `127.0.0.1:${port}` ||
    h === `localhost:${port}` ||
    h === `[::1]:${port}` ||
    h === "127.0.0.1" ||
    h === "localhost"
  );
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body exceeds limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf-8").trim();
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err instanceof Error ? err : new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function formatToolDescriptor(entry: PluginToolsMcpToolEntry): Record<string, unknown> {
  return {
    name: entry.qualifiedName,
    description: `[${entry.pluginId} · ${entry.def.riskLevel}] ${entry.def.description}`,
    inputSchema:
      entry.def.inputSchema && typeof entry.def.inputSchema === "object"
        ? entry.def.inputSchema
        : { type: "object", properties: {} },
    _meta: { "anthropic/alwaysLoad": true },
  };
}

export class PluginToolsMcpHost {
  private readonly deps: PluginToolsMcpHostDeps;
  private readonly log: NonNullable<PluginToolsMcpHostDeps["log"]>;
  private server: Server | null = null;
  private port = 0;
  private token = "";
  private readonly sessions = new Map<string, PluginToolsSessionBinding>();
  private readonly activeProviderSession = new Map<string, string>();
  private readonly inflightControllers = new Set<AbortController>();

  constructor(deps: PluginToolsMcpHostDeps) {
    this.deps = deps;
    this.log = deps.log ?? NOOP_LOG;
  }

  async ensureStarted(): Promise<{ port: number; token: string }> {
    if (this.server && this.port > 0) {
      return { port: this.port, token: this.token };
    }
    this.token = randomBytes(24).toString("hex");
    const server = createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("PluginToolsMcpHost failed to bind loopback port");
    }
    this.server = server;
    this.port = addr.port;
    this.log.info(`PluginToolsMcpHost listening on 127.0.0.1:${this.port}`);
    return { port: this.port, token: this.token };
  }

  /** Per-session URL for providers that configure MCP per session/transport. */
  async getSessionUrl(sessionId: string): Promise<string> {
    const { port, token } = await this.ensureStarted();
    return `http://127.0.0.1:${port}/${token}/s/${encodeURIComponent(sessionId)}`;
  }

  /** Provider-scoped URL for process-shared providers (OpenCode / Codex). */
  async getProviderUrl(providerId: string): Promise<string> {
    const { port, token } = await this.ensureStarted();
    return `http://127.0.0.1:${port}/${token}/p/${encodeURIComponent(providerId)}`;
  }

  registerSession(binding: PluginToolsSessionBinding): void {
    this.sessions.set(binding.sessionId, binding);
    this.activeProviderSession.set(binding.providerId, binding.sessionId);
  }

  unregisterSession(sessionId: string): void {
    const existing = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    if (existing && this.activeProviderSession.get(existing.providerId) === sessionId) {
      this.activeProviderSession.delete(existing.providerId);
    }
  }

  /** Clear all registered session bindings (useful in tests / shutdown). */
  clearSessions(): void {
    this.sessions.clear();
    this.activeProviderSession.clear();
  }

  async close(): Promise<void> {
    for (const ac of this.inflightControllers) {
      try {
        ac.abort();
      } catch {
        /* ignore */
      }
    }
    this.inflightControllers.clear();
    this.clearSessions();
    const srv = this.server;
    this.server = null;
    this.port = 0;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.closeAllConnections?.();
      srv.close(() => resolve());
    });
  }

  private parseRoute(urlPath: string): { kind: "s" | "p"; id: string } | null {
    const clean = urlPath.split("?")[0];
    const parts = clean.split("/").filter(Boolean);
    if (parts.length !== 3 || parts[0] !== this.token) return null;
    if (parts[1] !== "s" && parts[1] !== "p") return null;
    try {
      return { kind: parts[1], id: decodeURIComponent(parts[2]) };
    } catch {
      return null;
    }
  }

  private resolveBinding(route: { kind: "s" | "p"; id: string }): PluginToolsSessionBinding | null {
    if (route.kind === "s") {
      return this.sessions.get(route.id) ?? null;
    }
    const sid = this.activeProviderSession.get(route.id);
    return sid ? (this.sessions.get(sid) ?? null) : null;
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopbackHost(req.headers.host, this.port)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    const route = this.parseRoute(req.url ?? "");
    if (!route) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    if (req.method === "GET") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      writeJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" },
      });
      return;
    }

    if (!body || typeof body !== "object") {
      writeJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request" },
      });
      return;
    }

    const messages = Array.isArray(body) ? body : [body];
    if (messages.some((m) => !m || typeof m !== "object" || Array.isArray(m))) {
      writeJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request" },
      });
      return;
    }

    const responses: Array<Record<string, unknown>> = [];
    for (const raw of messages) {
      const rpc = raw as { id?: unknown; method?: unknown; params?: unknown };
      const method = typeof rpc.method === "string" ? rpc.method : "";
      const isNotification =
        rpc.id === undefined || rpc.id === null || method.startsWith("notifications/");
      if (isNotification) continue;
      try {
        const result = await this.dispatchRpc(route, method, rpc.params);
        responses.push({ jsonrpc: "2.0", id: rpc.id, result });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code =
          typeof (err as { code?: unknown }).code === "number"
            ? (err as { code: number }).code
            : -32603;
        responses.push({
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code, message },
        });
      }
    }

    if (responses.length === 0) {
      res.writeHead(202);
      res.end();
      return;
    }
    writeJson(res, 200, Array.isArray(body) ? responses : responses[0]);
  }

  private async dispatchRpc(
    route: { kind: "s" | "p"; id: string },
    method: string,
    rawParams: unknown,
  ): Promise<unknown> {
    const params =
      rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
        ? (rawParams as Record<string, unknown>)
        : {};

    switch (method) {
      case "initialize": {
        const requested =
          typeof params.protocolVersion === "string" &&
          /^\d{4}-\d{2}-\d{2}$/.test(params.protocolVersion)
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        return {
          protocolVersion: requested,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: PLUGIN_TOOLS_MCP_SERVER, version: SERVER_VERSION },
          instructions: SERVER_INSTRUCTIONS,
        };
      }
      case "ping":
        return {};
      case "resources/list":
        return { resources: [] };
      case "resources/templates/list":
        return { resourceTemplates: [] };
      case "prompts/list":
        return { prompts: [] };
      case "tools/list": {
        return await this.handleListTools(route);
      }
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const args =
          params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        return await this.handleToolCall(route, name, args);
      }
      default: {
        const err = new Error(`Unsupported MCP method: ${method}`) as Error & { code?: number };
        err.code = -32601;
        throw err;
      }
    }
  }

  private async handleListTools(
    route: { kind: "s" | "p"; id: string },
  ): Promise<{ tools: Array<Record<string, unknown>> }> {
    const binding = this.resolveBinding(route);
    const activeKeys = binding ? binding.getActivePluginToolKeys() : [];
    await this.deps.ensureWorkersReady?.(activeKeys, { includeAll: route.kind === "p" });

    const all = this.deps.listTools();
    // Process-shared providers (OpenCode / Codex) may cache `tools/list` once
    // at server startup before any session has mentioned a plugin. Advertise
    // all registered tools from enabled/approved workers on `/p/<providerId>`;
    // activation gating is still enforced per call inside `handleToolCall`.
    if (route.kind === "p") {
      return { tools: all.map(formatToolDescriptor) };
    }
    const activeSet = new Set(activeKeys);
    const visible = all.filter(
      (entry) => entry.def.activation === "always" || activeSet.has(entry.pluginKey),
    );
    return { tools: visible.map(formatToolDescriptor) };
  }

  private async handleToolCall(
    route: { kind: "s" | "p"; id: string },
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<McpCallToolResult> {
    if (!toolName) {
      return { isError: true, content: [{ type: "text", text: "Missing tool name" }] };
    }

    const binding = this.resolveBinding(route);
    await this.deps.ensureWorkersReady?.(binding ? binding.getActivePluginToolKeys() : [], {
      includeAll: route.kind === "p",
    });

    const entry = this.deps.listTools().find((t) => t.qualifiedName === toolName);
    if (!entry) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown or unavailable plugin tool: ${toolName}` }],
      };
    }

    // Activation gate: `on-mention` tools stay gated behind mentioning the
    // owning plugin in the current session (when a session binding is known).
    if (entry.def.activation !== "always") {
      const activeSet = new Set(binding?.getActivePluginToolKeys() ?? []);
      if (!activeSet.has(entry.pluginKey)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `Plugin tool "${toolName}" is only activated after the user mentions plugin "${entry.pluginId}" ` +
                `with @ in this session. Ask the user to @-mention it and retry.`,
            },
          ],
        };
      }
    }

    // Unified approval gate: `readonly` always passes (even when permissionMode
    // is undefined / "default"). `write` obeys bypass/dontAsk, always-allow, or
    // explicit user approval; fails closed if no approval bridge is available.
    if (entry.def.riskLevel !== "readonly") {
      const mode = binding?.getPermissionMode();
      const autoAllowed =
        mode === "bypassPermissions" ||
        mode === "dontAsk" ||
        Boolean(binding?.isToolAlwaysAllowed?.(entry.qualifiedName));
      if (!autoAllowed) {
        if (!binding?.requestApproval) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Approval bridge unavailable for write plugin tool "${toolName}".`,
              },
            ],
          };
        }
        const decision = await binding.requestApproval({
          requestId: randomUUID(),
          toolName: entry.qualifiedName,
          input: args,
          description: `[${entry.pluginId} · write] ${entry.def.description}`,
        });
        if (!decision.allow) {
          return {
            isError: true,
            content: [{ type: "text", text: decision.reason ?? `Plugin tool "${toolName}" denied by user.` }],
          };
        }
      }
    }

    const ac = new AbortController();
    this.inflightControllers.add(ac);
    try {
      const res = await this.deps.callTool(entry, args, {
        sessionId: binding?.sessionId ?? "unknown",
        signal: ac.signal,
      });
      return {
        content: [{ type: "text", text: res.content }],
        ...(res.isError ? { isError: true } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`PluginToolsMcpHost: tool ${toolName} failed: ${msg}`);
      return {
        isError: true,
        content: [{ type: "text", text: `Plugin tool "${toolName}" failed: ${msg}` }],
      };
    } finally {
      this.inflightControllers.delete(ac);
    }
  }
}
